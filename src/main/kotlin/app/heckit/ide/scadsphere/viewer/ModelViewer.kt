package app.heckit.ide.scadsphere.viewer

import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.ScadSphereSettings
import app.heckit.ide.scadsphere.ViewerSettingsListener
import app.heckit.ide.scadsphere.render.RenderMessage
import com.google.gson.Gson
import com.google.gson.JsonParser
import com.intellij.ide.ui.LafManagerListener
import com.intellij.ide.util.PropertiesComponent
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.editor.colors.EditorColorsListener
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.util.Disposer
import com.intellij.ui.JBColor
import com.intellij.ui.components.JBLabel
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.NamedColorUtil
import com.intellij.util.ui.UIUtil
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.callback.CefContextMenuParams
import org.cef.callback.CefMenuModel
import org.cef.handler.CefContextMenuHandlerAdapter
import java.awt.Color
import java.io.File
import java.util.Base64
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger
import javax.swing.JComponent
import javax.swing.SwingConstants

/**
 * 3D-Ansicht im eingebetteten Chromium (three.js, siehe web/). Das Modell geht als Datei über eine eigene
 * Adresse hinein ([ViewerResources]), Befehle per JavaScript; Rückmeldungen (bereit, Zeile öffnen,
 * Link angeklickt) kommen über eine [JBCefJSQuery].
 */
class ModelViewer(parent: Disposable) : Disposable {
    private val browser: JBCefBrowser? = if (JBCefApp.isSupported()) JBCefBrowser.createBuilder().build() else null
    private val query: JBCefJSQuery? = browser?.let { JBCefJSQuery.create(it as JBCefBrowserBase) }
    private val gson = Gson()

    /** Modell und ggf. die #/%-Teile (3MF), abrufbar unter `model/<id>` */
    @Volatile
    private var models: Map<String, ByteArray> = emptyMap()
    private val modelCounter = AtomicInteger()

    /** JavaScript-Aufrufe, bis die Seite bereit ist. */
    private val pending = mutableListOf<String>()
    private var ready = false

    @Volatile
    private var disposed = false

    /** Klick auf eine Meldung mit Datei und Zeile. */
    var onNavigate: ((file: String?, line: Int) -> Unit)? = null

    /** Knopf „Bild speichern“: die aktuelle Ansicht als PNG. */
    var onImage: ((ByteArray) -> Unit)? = null

    /** Animationsleiste: `play`, `pause`, `frame` (Schritt) oder `steps` (Anzahl). */
    var onAnimation: ((String, Int?) -> Unit)? = null

    /** Animationsleiste zeigen (`frame`, `steps`, `playing`) oder mit null ausblenden. */
    fun setAnimation(state: Map<String, Any>?) = call("setAnimation", state)

    /** Schnitt: „Hier teilen…“ mit Achse, Lage, Ausdehnung und Stiften (Koordinaten der Datei); null blendet den Knopf aus. */
    var onSplit: ((com.google.gson.JsonObject) -> Unit)? = null
        set(value) {
            field = value
            call("setSplit", value != null)
        }

    /** Druckprüfung: Stützsäulen einfügen (`[x, y, von, bis]` je Säule, Koordinaten der Datei). */
    var onPillars: ((List<DoubleArray>) -> Unit)? = null

    /** Druckprüfung: in eine vorgeschlagene Lage drehen (Matrix 3×4, zeilenweise, Koordinaten der Datei). */
    var onOrient: ((DoubleArray) -> Unit)? = null

    /** Werkzeug „Text auf eine Fläche“: angeklickter Punkt, Normale und Randkanten der Fläche (Koordinaten der Datei). */
    var onFaceText: ((point: DoubleArray, normal: DoubleArray, edges: DoubleArray) -> Unit)? = null

    /** Knopf „Text auf eine Fläche“ zeigen bzw. ausblenden. */
    fun setFaceTextEnabled(enabled: Boolean) = call("setFaceTextEnabled", enabled)

    /** Hervorhebung der angeklickten Fläche wegnehmen. */
    fun clearFaceText() = call("clearFaceText", null)

    /** Gespeicherte Drehung bzw. Animation als GIF (Bytes). */
    var onGif: ((ByteArray) -> Unit)? = null

    /** Was die Druckprüfung anbieten darf: Säulen einfügen (.scad) und Drehen (`scad`, `mesh` oder null). */
    fun setPrintActions(pillars: Boolean, orient: String?) = call("setPrintActions", mapOf("pillars" to pillars, "orient" to orient))

    /** Offene Anfragen an [describe], nach Kennung */
    private val descriptions = java.util.concurrent.ConcurrentHashMap<Int, java.util.concurrent.CompletableFuture<com.google.gson.JsonObject>>()
    private val descriptionCounter = AtomicInteger()

    /**
     * Was der Nutzer gerade sieht: Bild der Ansicht (PNG, Base64-Daten-URL) und Zustand (Blickrichtung, Schnitt, behaltene
     * Messungen, Druckprüfung, gewähltes Teil). [image]: Größe des Bilds (längere Seite) oder 0 für keins.
     */
    fun describe(image: Int): java.util.concurrent.CompletableFuture<com.google.gson.JsonObject> {
        val id = descriptionCounter.incrementAndGet()
        val future = java.util.concurrent.CompletableFuture<com.google.gson.JsonObject>()
        if (browser == null) {
            future.completeExceptionally(IllegalStateException("no JCEF"))
            return future
        }
        descriptions[id] = future
        future.whenComplete { _, _ -> descriptions.remove(id) }
        call("describe", mapOf("id" to id, "image" to image))
        return future
    }

    /** Klick auf einen Link im Hinweis (z. B. „settings“). */
    var onAction: ((String) -> Unit)? = null

    val component: JComponent = browser?.component ?: JBLabel(ScadSphereBundle.message("viewer.noJcef"), SwingConstants.CENTER)

    init {
        Disposer.register(parent, this)
        if (browser != null && query != null) {
            Disposer.register(this, browser)
            Disposer.register(this, query)
            query.addHandler { request ->
                ApplicationManager.getApplication().invokeLater({ onMessage(request) }, { disposed })
                JBCefJSQuery.Response("")
            }
            browser.jbCefClient.addRequestHandler(ViewerResources(::initScript) { id -> models[id] ?: siblingFile(id) }, browser.cefBrowser)
            browser.jbCefClient.addContextMenuHandler(NoContextMenu, browser.cefBrowser)
            val connection = ApplicationManager.getApplication().messageBus.connect(this)
            connection.subscribe(LafManagerListener.TOPIC, LafManagerListener { applyTheme() })
            connection.subscribe(EditorColorsManager.TOPIC, EditorColorsListener { applyTheme() })
            connection.subscribe(ViewerSettingsListener.TOPIC, ViewerSettingsListener { call("setBed", ScadSphereSettings.bed()) })
            browser.loadURL(ViewerResources.START_URL)
        }
    }

    /**
     * Modell anzeigen; [format]: `stl`, `3mf`, `obj`, `off`, `amf` oder `svg` (2D von OpenSCAD). [keepCamera]: Blickwinkel behalten.
     * [mtl]: Materialdateien einer OBJ (Name relativ zur OBJ → Inhalt, z. B. der ungespeicherte Stand im Editor);
     * [siblings] liefert weitere Dateien neben der OBJ (Texturen aus der MTL).
     */
    fun showModel(
        bytes: ByteArray,
        format: String,
        keepCamera: Boolean,
        overlay: ByteArray? = null,
        mtl: Map<String, ByteArray> = emptyMap(),
        siblings: ((String) -> ByteArray?)? = null,
    ) {
        shownFormat = format
        val number = modelCounter.incrementAndGet()
        val id = "$number.$format"
        val overlayId = "$number-overlay.3mf"
        val next = linkedMapOf(id to bytes)
        if (overlay != null) next[overlayId] = overlay
        mtl.forEach { (name, content) -> next["$number/files/$name"] = content }
        models = next
        siblingFiles = siblings?.let { "$number/files/" to it }
        call("load", mapOf(
            "url" to "${ViewerResources.ORIGIN}/model/$id",
            "format" to format,
            "keepCamera" to keepCamera,
            "overlayUrl" to overlay?.let { "${ViewerResources.ORIGIN}/model/$overlayId" },
            "mtl" to mtl.keys.map { "${ViewerResources.ORIGIN}/model/$number/files/${encodePath(it)}" },
            "resourceBase" to "${ViewerResources.ORIGIN}/model/$number/files/",
            "fileKey" to fileKey,
            "up" to fileKey?.let { PropertiesComponent.getInstance().getValue(UP_KEY + it, defaultUp(format)) },
        ))
    }

    /** Den Aufruf an der Schreibmarke (3MF) durchsichtig über dem Modell zeigen; null nimmt ihn weg. */
    fun setCaretOverlay(bytes: ByteArray?) {
        if (bytes == null) return call("setCaret", null)
        val id = "${modelCounter.incrementAndGet()}-caret.3mf"
        models = models.filterKeys { !it.endsWith("-caret.3mf") } + (id to bytes)
        call("setCaret", "${ViewerResources.ORIGIN}/model/$id")
    }

    /** Kennung der Datei (Pfad): Darunter merkt sich die IDE die Achse oben (`PropertiesComponent`). */
    @Volatile
    var fileKey: String? = null

    /** Format des zuletzt gezeigten Modells (Standard der Achse oben) */
    @Volatile
    private var shownFormat: String? = null

    @Volatile
    private var siblingFiles: Pair<String, (String) -> ByteArray?>? = null

    private fun siblingFile(id: String): ByteArray? {
        val (prefix, resolve) = siblingFiles ?: return null
        if (!id.startsWith(prefix)) return null
        val name = id.removePrefix(prefix)
        if (name.split('/', '\\').any { it == ".." }) return null
        return resolve(name)
    }

    private fun encodePath(path: String): String =
        path.split('/').joinToString("/") { java.net.URLEncoder.encode(it, Charsets.UTF_8).replace("+", "%20") }

    /** Farben der Teile für die Seitenleiste (OBJ, 3MF); null blendet sie aus. */
    fun setPalette(palette: Any?) = call("setPalette", palette)

    /** Teil wählen, sobald das neu geladene Modell es hat (nach dem Umbenennen). */
    fun selectPart(name: String) = call("selectPart", name)

    /** Farbe eines Eintrags sofort zeigen, auch während ein modaler Farbwähler offen ist (null: zurück zur Datei). */
    fun previewColor(key: String, color: String?) {
        if (ready) execute("window.scadSphere && window.scadSphere.previewColor(${gson.toJson(mapOf("key" to key, "color" to color))})")
    }

    /** ⌘Z bzw. ⇧⌘Z im Viewer (true: Wiederherstellen). */
    var onUndo: ((redo: Boolean) -> Unit)? = null

    /** Seitenleiste „Teile“: `color` (Farbe wählen), `separate` (eigenes Material für [part]), `create` (MTL anlegen). */
    var onPalette: ((action: String, key: String?, part: String?) -> Unit)? = null

    /** Werkzeug „Transformieren“: Matrix (3×4, zeilenweise, Koordinaten der Datei) für [part] bzw. null = ganzes Modell. */
    var onTransform: ((part: String?, matrix: DoubleArray) -> Unit)? = null

    /** Kleiner Hinweis oben links mit Ladekreis (z. B. „Rechnet…“); null blendet ihn aus. */
    fun setStatus(text: String?) = call("setStatus", text)

    /** Hinweis statt Modell, optional mit Link, der [onAction] mit [action] auslöst. */
    fun showEmpty(text: String, linkLabel: String? = null, action: String? = null, keepModel: Boolean = false) {
        if (!keepModel) models = emptyMap()
        val link = if (linkLabel != null && action != null) mapOf("label" to linkLabel, "action" to action) else null
        call("showEmpty", mapOf("text" to text, "link" to link, "keepModel" to keepModel))
    }

    /**
     * Knöpfe der Vorschau in der Werkzeugleiste: Neu rechnen (bzw. Abbrechen, solange [rendering]) und Customizer
     * ein/aus ([customizerEnabled]: die Datei hat Parameter). Klicks kommen als Aktion `render` bzw. `customizer`.
     */
    fun setTools(rendering: Boolean, customizerShown: Boolean, customizerEnabled: Boolean) =
        call("setTools", mapOf("render" to true, "rendering" to rendering, "customizer" to customizerShown, "customizerEnabled" to customizerEnabled))

    /** Beliebigen Aufruf an `window.scadSphere` schicken (Screenshots, Tests), z. B. `setSection` mit Argument. */
    fun invoke(function: String, argument: Any?) = call(function, argument)

    /** Meldungsliste aufklappen (von selbst nur bei Fehlern). */
    fun expandMessages() = call("expandMessages", null)

    fun setMessages(messages: List<RenderMessage>) {
        call("setMessages", messages.map { message ->
            mapOf(
                "level" to message.level.name.lowercase(),
                "text" to message.text,
                "file" to message.file,
                "line" to message.line,
                "where" to message.line?.let { line -> "${message.file?.let { File(it).name } ?: ""}:$line" },
            )
        })
    }

    private fun call(function: String, argument: Any?) {
        val script = "window.scadSphere && window.scadSphere.$function(${gson.toJson(argument)})"
        ApplicationManager.getApplication().invokeLater({
            if (ready) execute(script) else pending += script
        }, { disposed })
    }

    private fun execute(script: String) {
        browser?.cefBrowser?.executeJavaScript(script, ViewerResources.ORIGIN, 0)
    }

    private fun onMessage(request: String) {
        val message = runCatching { JsonParser.parseString(request).asJsonObject }.getOrNull() ?: return
        when (message.get("type")?.asString) {
            "ready" -> {
                ready = true
                applyTheme()
                pending.forEach(::execute)
                pending.clear()
            }
            "navigate" -> {
                val line = message.get("line")?.takeIf { !it.isJsonNull }?.asInt ?: return
                val file = message.get("file")?.takeIf { !it.isJsonNull }?.asString
                onNavigate?.invoke(file, line)
            }
            "action" -> message.get("action")?.asString?.let { onAction?.invoke(it) }
            "animation" -> message.get("action")?.asString?.let { action ->
                onAnimation?.invoke(action, message.get("value")?.takeIf { !it.isJsonNull }?.asInt)
            }
            "image" -> message.get("data")?.asString?.substringAfter("base64,", "")?.takeIf { it.isNotEmpty() }
                ?.let { runCatching { Base64.getDecoder().decode(it) }.getOrNull() }?.let { onImage?.invoke(it) }
            "palette" -> message.get("action")?.asString?.let { action ->
                onPalette?.invoke(action, message.get("key")?.takeIf { !it.isJsonNull }?.asString, message.get("part")?.takeIf { !it.isJsonNull }?.asString)
            }
            "transform" -> message.get("matrix")?.takeIf { it.isJsonArray }?.asJsonArray?.map { it.asDouble }?.takeIf { it.size == 12 }?.let { matrix ->
                onTransform?.invoke(message.get("part")?.takeIf { !it.isJsonNull }?.asString, matrix.toDoubleArray())
            }
            "up" -> message.get("value")?.asString?.let { value ->
                fileKey?.let { PropertiesComponent.getInstance().setValue(UP_KEY + it, value, defaultUp(shownFormat)) }
            }
            "split" -> onSplit?.invoke(message)
            "pillars" -> message.get("pillars")?.takeIf { it.isJsonArray }?.asJsonArray
                ?.mapNotNull { pillar -> pillar.takeIf { it.isJsonArray }?.asJsonArray?.map { it.asDouble }?.toDoubleArray()?.takeIf { it.size == 4 || it.size == 5 } }
                ?.let { onPillars?.invoke(it) }
            "orient" -> message.get("matrix")?.takeIf { it.isJsonArray }?.asJsonArray?.map { it.asDouble }?.takeIf { it.size == 12 }
                ?.let { onOrient?.invoke(it.toDoubleArray()) }
            "faceText" -> {
                fun numbers(key: String) = message.get(key)?.takeIf { it.isJsonArray }?.asJsonArray?.map { it.asDouble }?.toDoubleArray() ?: DoubleArray(0)
                val point = numbers("point")
                val normal = numbers("normal")
                val edges = numbers("edges")
                if (point.size == 3 && normal.size == 3 && edges.size % 6 == 0) onFaceText?.invoke(point, normal, edges)
            }
            "gif" -> message.get("data")?.asString?.substringAfter("base64,", "")?.takeIf { it.isNotEmpty() }
                ?.let { runCatching { Base64.getDecoder().decode(it) }.getOrNull() }?.let { onGif?.invoke(it) }
            "description" -> message.get("id")?.asInt?.let { descriptions[it]?.complete(message) }
            "undo" -> onUndo?.invoke(message.get("redo")?.asBoolean == true)
            "error" -> thisLogger().warn("Viewer: ${message.get("message")}")
        }
    }

    /** Start-Skript vor allen Skripten der Seite: Texte, Farben und die Brücke zum Plugin. */
    private fun initScript(): String {
        val init = mapOf(
            "labels" to labels(),
            "theme" to theme(),
            "locale" to Locale.getDefault().toLanguageTag(),
            "bed" to ScadSphereSettings.bed(),
        )
        val send = query?.inject("JSON.stringify(message)") ?: ""
        return """
            window.__scadSphereInit = ${gson.toJson(init)};
            window.scadSphereHost = { send(message) { $send } };
        """.trimIndent()
    }

    private fun labels(): Map<String, String> = listOf(
        "tool.fit", "tool.iso", "tool.top", "tool.front", "tool.right", "tool.colors", "tool.colors.none", "tool.edges", "tool.ortho", "tool.grid",
        "tool.render", "tool.stop", "tool.customizer", "tool.customizer.none",
        "messages.error", "messages.warning", "messages.echo", "triangles", "points", "parseError", "noWebGl",
        "tool.bed", "tool.bed.none", "tool.measure", "tool.measure.none", "tool.measure.playing", "tool.measureDistance", "tool.measureAngle", "tool.measureDiameter", "tool.measureHole", "measure.holeHint", "measure.noHole", "measure.hole", "measure.pin", "measure.length", "measure.cone", "measure.sphere", "measure.sphereHole", "measure.circumference", "measure.torus", "measure.torusGroove", "measure.outerInner", "measure.tube", "measure.centerline", "tool.measureArea", "measure.areaHint", "measure.perimeter", "measure.areaCount", "measure.planar", "measure.outline", "measure.cylinderWall", "measure.coneWall", "measure.sphereWall", "measure.torusWall", "measure.collinear", "tool.section", "tool.section.none",
        "tool.print", "tool.print.none", "print.title", "print.overhang", "print.overhangTip", "print.none", "print.contact", "print.contactTip", "print.closed", "print.open", "print.nonManifold", "print.openTip", "print.solidTip", "print.thin", "print.thinTip", "print.off", "section.split", "tool.dimensions", "tool.dimensions.none", "tool.measureKeep", "tool.measureKeep.none", "tool.measureClearKept", "tool.measureClearKept.none",
        "section.flip", "bed.tooLarge", "bed.outside", "bed.below",
        "print.islands", "print.islandsTip", "print.pillars", "print.pillarsTip", "print.orient", "print.orientTip", "print.orientRow", "print.orientNow", "print.orientKeep", "print.orientApply",
        "split.connector.pins", "split.connector.filament", "split.connector.pegs", "split.connector.dovetail", "split.connectorTip", "split.addCut", "split.clearCuts", "split.propose", "split.proposeTip", "split.cuts", "split.editHint", "split.editHintDovetail", "split.viewHint", "split.removeCut", "section.splitCuts", "section.valueTip", "measure.keepHere", "measure.removeKept",
        "tool.faceText", "tool.faceText.none", "faceText.hint", "faceText.round",
        "tool.imagePng", "tool.gifTurntable", "tool.gifAnimation", "tool.gifAnimation.none", "gif.recording",
        "tool.image", "tool.image.none", "animation.play", "animation.pause", "animation.steps", "tool.views", "tool.display", "tool.more", "tool.left", "tool.back", "tool.bottom",
        "tool.parts", "tool.parts.none", "parts.title", "parts.pick", "parts.separate", "parts.empty", "parts.create", "parts.count",
        "parts.selected", "parts.renameTip", "parts.hideTip", "parts.deleteTip", "parts.assignTip", "parts.hideAllTip", "parts.search", "parts.noMaterial", "close", "parts.whole", "parts.separateTip", "tool.transform", "transform.title", "transform.move", "transform.rotate", "transform.scale", "transform.rel", "transform.abs", "transform.apply", "transform.absHint.rotate", "transform.absHint.scale", "transform.sync", "transform.origin", "transform.origin.x", "transform.origin.y", "transform.origin.z", "transform.originTip.x", "transform.originTip.y", "transform.originTip.z", "transform.noAbsRotation", "transform.layFlatTip", "transform.layFlatHint", "transform.layFlatDone", "transform.layFlatAlready", "tool.up", "tool.upZ", "tool.upY", "tool.upX",
    ).associateWith { ScadSphereBundle.message("viewer.$it") }

    private fun applyTheme() {
        if (!ready) return
        execute("window.scadSphere && window.scadSphere.setTheme(${gson.toJson(theme())})")
    }

    /** Farben passend zum IDE-Theme; Hintergrund wie der Editor. */
    private fun theme(): Map<String, Any> {
        val scheme = EditorColorsManager.getInstance().globalScheme
        val dark = !JBColor.isBright()
        val background = scheme.defaultBackground
        val font = UIUtil.getLabelFont()
        return mapOf(
            "dark" to dark,
            "bg" to css(background),
            "fg" to css(scheme.defaultForeground),
            "muted" to css(UIUtil.getContextHelpForeground()),
            "panel" to css(background, 0.92),
            "border" to css(JBColor.border()),
            "hover" to if (dark) "rgba(255, 255, 255, 0.08)" else "rgba(0, 0, 0, 0.06)",
            "active" to css(JBUI.CurrentTheme.Link.Foreground.ENABLED),
            "error" to css(NamedColorUtil.getErrorForeground()),
            "warning" to if (dark) "#e5a00d" else "#b26b00",
            "model" to "#f9d72c",
            "grid" to if (dark) "#393b40" else "#dcdfe5",
            "gridMajor" to if (dark) "#4e5157" else "#b8bcc6",
            "edges" to if (dark) "#101113" else "#2b2d30",
            "font" to font.family,
            "fontSize" to font.size,
        )
    }

    /** Deckend als `#rrggbb` (versteht auch three.js), sonst `rgba(…)`. */
    private fun css(color: Color, alpha: Double = color.alpha / 255.0): String =
        if (alpha >= 1.0) "#%02x%02x%02x".format(color.red, color.green, color.blue)
        else "rgba(${color.red}, ${color.green}, ${color.blue}, $alpha)"

    override fun dispose() {
        disposed = true
    }

}

private const val UP_KEY = "scadsphere.upAxis."

/** Achse oben, solange der Nutzer nichts gewählt hat: glTF ist laut Spezifikation Y-oben, alles andere Z. */
private fun defaultUp(format: String?) = if (format == "gltf" || format == "glb") "y" else "z"

/** Chromiums Kontextmenü (Zurück, Neu laden, …) hat im Viewer nichts verloren. */
private object NoContextMenu : CefContextMenuHandlerAdapter() {
    override fun onBeforeContextMenu(browser: CefBrowser?, frame: CefFrame?, params: CefContextMenuParams?, model: CefMenuModel?) {
        model?.clear()
    }
}
