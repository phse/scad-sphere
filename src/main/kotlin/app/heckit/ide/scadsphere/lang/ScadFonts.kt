package app.heckit.ide.scadsphere.lang

import app.heckit.ide.scadsphere.render.OpenScad
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.util.SystemInfo
import org.jetbrains.annotations.TestOnly
import java.awt.Font
import java.awt.GraphicsEnvironment
import java.io.File
import java.io.RandomAccessFile
import java.nio.charset.Charset
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * Schriften, die `text()` benutzen kann, mit den Namen, unter denen OpenSCAD (Fontconfig) sie kennt. Die Schriftliste
 * von Java reicht dafür nicht: sie nennt unter macOS nur PostScript-Namen (`Arial-BoldMT`), und bei einem unbekannten
 * Stil nimmt OpenSCAD ohne Meldung den normalen Schnitt. Darum stehen die Namen hier so da wie in den Schriftdateien
 * selbst, aus genau den Ordnern, die OpenSCAD durchsucht (`openscad --info`).
 */
object ScadFonts {
    /** Ein Schnitt; [postScript] dient nur dazu, ihn für die Vorschau in der Schriftliste von Java zu finden. */
    data class Face(val family: String, val style: String, val postScript: String?, val file: File?) {
        /** Schrift für die Vorschau, null = keine Vorschau. */
        var preview: Font? = null
    }

    private class Loaded(val key: String, val time: Long, val faces: List<Face>)

    @Volatile
    private var loaded: Loaded? = null
    private var loading: CompletableFuture<List<Face>>? = null

    @TestOnly
    @Volatile
    var facesForTest: List<Face>? = null

    /**
     * Die Schriften; beim ersten Mal werden sie im Hintergrund gelesen und höchstens [WAIT_MS] abgewartet (leer, wenn es
     * länger dauert). Danach kommt die gemerkte Liste sofort, eine alte wird nebenbei erneuert. Nicht auf dem EDT aufrufen.
     */
    fun faces(): List<Face> {
        facesForTest?.let { return it }
        val exe = OpenScad.executable()
        val key = "$exe@${exe?.let { File(it).lastModified() }}"
        val current = loaded?.takeIf { it.key == key }
        if (current != null && System.currentTimeMillis() - current.time < KEEP_MS) return current.faces
        val future = synchronized(this) {
            loading ?: CompletableFuture<List<Face>>().also { future ->
                loading = future
                ApplicationManager.getApplication().executeOnPooledThread {
                    val faces = runCatching { load(exe) }.onFailure { logger<ScadFonts>().warn("Reading the fonts failed", it) }.getOrDefault(emptyList())
                    loaded = Loaded(key, System.currentTimeMillis(), faces)
                    synchronized(this) { loading = null }
                    future.complete(faces)
                }
            }
        }
        if (current != null) return current.faces
        val end = System.currentTimeMillis() + WAIT_MS
        while (System.currentTimeMillis() < end) {
            ProgressManager.checkCanceled()
            try {
                return future.get(50, TimeUnit.MILLISECONDS)
            } catch (_: TimeoutException) {
            }
        }
        return emptyList()
    }

    internal fun load(exe: String?): List<Face> {
        val bundled = exe?.let(::bundledFolder)
        val folders = (exe?.let { folders(OpenScad.info(it)) }.orEmpty().ifEmpty { defaultFolders() }.map(::File) + listOfNotNull(bundled)).distinct()
        val faces = folders.asSequence()
            .filter { it.isDirectory }
            .flatMap { folder -> folder.walkTopDown().maxDepth(8).filter { it.isFile && it.extension.lowercase() in EXTENSIONS } }
            .distinctBy { it.path }
            .flatMap { file -> runCatching { read(file) }.getOrDefault(emptyList()) }
            // Namen mit Punkt am Anfang sind Systemschriften, die nicht zur Auswahl gedacht sind
            .filter { !it.family.startsWith(".") }
            .distinctBy { it.family.lowercase() to it.style.lowercase() }
            .toList()
        val installed = runCatching { GraphicsEnvironment.getLocalGraphicsEnvironment().allFonts.associateBy { it.psName } }.getOrDefault(emptyMap())
        for (face in faces) {
            // Nur die mitgelieferten Schriften (Liberation) eigens öffnen, alle anderen kennt Java schon
            face.preview = installed[face.postScript]
                ?: face.file?.takeIf { bundled != null && it.startsWith(bundled) }?.let { runCatching { Font.createFont(Font.TRUETYPE_FONT, it) }.getOrNull() }
        }
        return faces.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER, Face::family).thenBy { it.style.lowercase() })
    }

    /** Ordner hinter „OpenSCAD font path:“ in der Ausgabe von `--info` (eingerückt, bis zur ersten Zeile ohne Pfad). */
    fun folders(info: String): List<String> = info.lines()
        .dropWhile { !it.trim().startsWith("OpenSCAD font path", ignoreCase = true) }.drop(1)
        .takeWhile { it.isNotBlank() && it.first().isWhitespace() }
        .map { it.trim() }

    private fun defaultFolders(): List<String> {
        val home = System.getProperty("user.home")
        return when {
            SystemInfo.isMac -> listOf("/System/Library/Fonts", "/Library/Fonts", "$home/Library/Fonts")
            SystemInfo.isWindows -> listOfNotNull(
                (System.getenv("WINDIR") ?: "C:\\Windows") + "\\Fonts",
                System.getenv("LOCALAPPDATA")?.let { "$it\\Microsoft\\Windows\\Fonts" },
            )
            else -> listOf("/usr/share/fonts", "/usr/local/share/fonts", "$home/.local/share/fonts", "$home/.fonts")
        }
    }

    /** Schriften, die OpenSCAD selbst mitbringt (Liberation); in `--info` stehen sie nicht. */
    private fun bundledFolder(exe: String): File? {
        val dir = File(exe).parentFile ?: return null
        return listOf(File(dir.parentFile ?: dir, "Resources/fonts"), File(dir, "fonts"), File(dir.parentFile ?: dir, "share/openscad/fonts"))
            .firstOrNull { it.isDirectory }
    }

    /** Alle Schnitte einer Schriftdatei (.ttc enthält mehrere). */
    fun read(file: File): List<Face> = RandomAccessFile(file, "r").use { input ->
        val offsets = if (input.readInt() == TTCF) {
            input.skipBytes(4)
            val count = input.readInt()
            if (count !in 1..1000) return emptyList()
            List(count) { input.readInt().toLong() and 0xffffffffL }
        } else listOf(0L)
        offsets.mapNotNull { offset -> face(input, offset, file) }
    }

    private fun face(input: RandomAccessFile, offset: Long, file: File): Face? {
        input.seek(offset)
        if (input.readInt() !in SIGNATURES) return null
        val tables = input.readUnsignedShort()
        input.skipBytes(6)
        var table = -1L
        repeat(tables) {
            val tag = input.readInt()
            input.skipBytes(4)
            val start = input.readInt().toLong() and 0xffffffffL
            input.skipBytes(4)
            if (tag == NAME) table = start
        }
        if (table < 0) return null
        input.seek(table + 2)
        val count = input.readUnsignedShort()
        val strings = table + input.readUnsignedShort()
        class Entry(val id: Int, val rank: Int, val charset: Charset, val length: Int, val offset: Int)

        val best = HashMap<Int, Entry>()
        repeat(count) {
            val platform = input.readUnsignedShort()
            val encoding = input.readUnsignedShort()
            val language = input.readUnsignedShort()
            val id = input.readUnsignedShort()
            val length = input.readUnsignedShort()
            val start = input.readUnsignedShort()
            if (id !in IDS) return@repeat
            // Englisch zuerst, so wie Fontconfig die Namen als erste nennt
            val (rank, charset) = when {
                platform == 3 && language == 0x409 -> 0 to Charsets.UTF_16BE
                platform == 1 && encoding == 0 && language == 0 -> 1 to MAC_ROMAN
                platform == 0 -> 2 to Charsets.UTF_16BE
                platform == 3 -> 3 to Charsets.UTF_16BE
                else -> return@repeat
            }
            if (rank < (best[id]?.rank ?: Int.MAX_VALUE)) best[id] = Entry(id, rank, charset, length, start)
        }
        fun name(id: Int): String? = best[id]?.let { entry ->
            val bytes = ByteArray(entry.length)
            input.seek(strings + entry.offset)
            input.readFully(bytes)
            String(bytes, entry.charset).trim { it <= ' ' }.ifEmpty { null }
        }

        // 16/17: Familie und Schnitt, wie Schriftprogramme sie zeigen; 1/2 kennt je Familie nur vier Schnitte
        val family = name(16) ?: name(1) ?: return null
        return Face(family, name(17) ?: name(2) ?: "Regular", name(6), file)
    }

    /** Wert für `font = "…"`; Zeichen mit Bedeutung in Fontconfig-Namen brauchen einen Backslash (in OpenSCAD `\\`). */
    fun fontName(family: String, style: String? = null): String =
        escape(family, "-:,\\") + if (style == null) "" else ":style=" + escape(style, ":,\\")

    private fun escape(text: String, special: String) = buildString {
        for (c in text) {
            if (c in special) append("\\\\")
            append(if (c == '"') "\\\"" else c)
        }
    }

    private const val WAIT_MS = 4_000L
    private const val KEEP_MS = 5 * 60_000L
    private val EXTENSIONS = setOf("ttf", "otf", "ttc", "otc")
    private const val TTCF = 0x74746366
    private const val NAME = 0x6e616d65
    /** TrueType, `OTTO` (OpenType mit CFF), `true` (ältere Apple-Schriften) */
    private val SIGNATURES = setOf(0x00010000, 0x4f54544f, 0x74727565)
    private val IDS = setOf(1, 2, 6, 16, 17)
    private val MAC_ROMAN: Charset = runCatching { Charset.forName("x-MacRoman") }.getOrDefault(Charsets.ISO_8859_1)
}
