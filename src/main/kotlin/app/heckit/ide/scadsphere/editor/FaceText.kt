package app.heckit.ide.scadsphere.editor

import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.customizer.formatNumber
import app.heckit.ide.scadsphere.lang.ScadTypes
import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.psi.ScadModuleCall
import com.intellij.lang.ASTNode
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiComment
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiWhiteSpace
import java.awt.Font
import java.awt.font.FontRenderContext
import java.awt.geom.Rectangle2D
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * Text auf einer ebenen Fläche des Modells: `linear_extrude() text()`, auf die Fläche gedreht und verschoben. Erhaben steht
 * er als eigene Anweisung am Dateiende; graviert schneidet ihn ein kleines Modul aus jedem Objekt der obersten Ebene
 * (`engraved_text_1() part();`) - so bleibt der übrige Code, wie er ist, und Zuweisungen dazwischen gelten weiter.
 */
object FaceText {
    /** Der Text beginnt etwas in der Fläche bzw. ragt beim Gravieren etwas heraus: Deckungsgleiche Flächen und gerundete Zahlen ergäben sonst Spalte oder dünne Häute. */
    const val OVERLAP = 0.1

    /**
     * Angeklickte Fläche in Koordinaten der Datei. Auf ihr gilt ein eigenes Koordinatensystem, wie man sie von außen
     * ansieht: [u] nach rechts (immer waagerecht), [v] nach oben. [edges]: Randkanten, sechs Zahlen je Kante.
     */
    class Face(private val click: DoubleArray, normal: DoubleArray, edges: DoubleArray) {
        /** Neigung aus der Waagerechten und Richtung in Grad: `rotate([tilt, 0, azimuth])` dreht Text auf die Fläche. */
        val tilt: Double
        val azimuth: Double
        val u: DoubleArray
        val v: DoubleArray

        /** Rand als Kanten (u1, v1, u2, v2), bezogen auf die Mitte. */
        val outline: List<DoubleArray>
        val width: Double
        val height: Double
        /** Der angeklickte Punkt, bezogen auf die Mitte. */
        val clicked: Pair<Double, Double>
        private val center: Pair<Double, Double>

        init {
            val flat = abs(normal[2]) > 1 - 1e-7
            tilt = angle(Math.toDegrees(acos(normal[2].coerceIn(-1.0, 1.0))))
            azimuth = if (flat) 0.0 else angle(Math.toDegrees(atan2(normal[0], -normal[1])))
            // Mit den gerundeten Winkeln weiterrechnen: So liegen Text und Fläche in derselben Ebene
            val t = Math.toRadians(tilt)
            val a = Math.toRadians(azimuth)
            u = doubleArrayOf(cos(a), sin(a), 0.0)
            v = doubleArrayOf(-sin(a) * cos(t), cos(a) * cos(t), sin(t))
            val points = List(edges.size / 3) { i ->
                val d = DoubleArray(3) { edges[i * 3 + it] - click[it] }
                dot(d, u) to dot(d, v)
            }.ifEmpty { listOf(0.0 to 0.0) }
            val minU = points.minOf { it.first }
            val maxU = points.maxOf { it.first }
            val minV = points.minOf { it.second }
            val maxV = points.maxOf { it.second }
            center = (minU + maxU) / 2 to (minV + maxV) / 2
            width = maxU - minU
            height = maxV - minV
            clicked = -center.first to -center.second
            outline = points.chunked(2).filter { it.size == 2 }.map { (p, q) ->
                doubleArrayOf(p.first - center.first, p.second - center.second, q.first - center.first, q.second - center.second)
            }
        }

        /** Punkt ([x], [y] ab der Mitte der Fläche) in Koordinaten der Datei. */
        fun at(x: Double, y: Double): DoubleArray = DoubleArray(3) { click[it] + u[it] * (center.first + x) + v[it] * (center.second + y) }

        private fun dot(a: DoubleArray, b: DoubleArray) = a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

        /** Auf Tausendstel, fast ganze Winkel ganz: Die Netze rechnen mit einfacher Genauigkeit. */
        private fun angle(degrees: Double): Double {
            val whole = Math.round(degrees).toDouble()
            val value = if (abs(degrees - whole) < 0.005) whole else Math.round(degrees * 1000) / 1000.0
            return if (value == -180.0) 180.0 else value + 0.0
        }
    }

    /** [size]: Höhe der Großbuchstaben, [depth]: Tiefe der Gravur bzw. Höhe über der Fläche (mm), [x]/[y]: Bezugspunkt des Texts ab der Mitte der Fläche. */
    data class Choice(
        val text: String,
        val engraved: Boolean,
        val size: Double,
        val depth: Double,
        /** Wert für `font` (schon so maskiert wie in der .scad), leer: Standardschrift von OpenSCAD */
        val font: String = "",
        val angle: Double = 0.0,
        val x: Double = 0.0,
        val y: Double = 0.0,
        /** Lage des Texts zum Bezugspunkt, wie in `text()` */
        val halign: String = "center",
        val valign: String = "center",
    )

    /** Der Text als Körper an seinem Platz, eine Anweisung in zwei Zeilen. */
    fun solid(face: Face, choice: Choice, indent: String = ""): String {
        val turn = if (face.tilt == 0.0 && face.azimuth == 0.0) "" else "rotate([${n(face.tilt)}, 0, ${n(face.azimuth)}]) "
        val spin = if (choice.angle == 0.0) "" else "rotate(${n(choice.angle)}) "
        val font = if (choice.font.isBlank()) "" else ", font = \"${choice.font}\""
        val start = if (choice.engraved) -choice.depth else -OVERLAP
        return "${indent}translate([${face.at(choice.x, choice.y).joinToString(", ") { n(it) }}]) ${turn}translate([0, 0, ${n(start)}])\n" +
            "$indent    linear_extrude(height = ${n(choice.depth + OVERLAP)}) ${spin}text(\"${escape(choice.text)}\", size = ${n(choice.size)}$font, " +
            "halign = \"${choice.halign}\", valign = \"${choice.valign}\");\n"
    }

    /** Modul, das den Text aus seinen Kindern schneidet. */
    fun engraving(name: String, face: Face, choice: Choice): String =
        "// ${comment(choice)}\nmodule $name() {\n    difference() {\n        children();\n${solid(face, choice, "        ")}    }\n}\n"

    private fun comment(choice: Choice) =
        if (choice.engraved) "Text engraved ${n(choice.depth)} mm deep. The position does not follow changes of the model."
        else "Text raised by ${n(choice.depth)} mm. The position does not follow changes of the model."

    private fun escape(text: String) = text.replace("\\", "\\\\").replace("\"", "\\\"").replace(Regex("""\s*[\r\n]+\s*"""), " ").replace("\t", " ")

    /** Anweisungen der obersten Ebene, die Geometrie erzeugen: je die Stelle, an der ein Aufruf davor gehört (hinter `#` und `!`). */
    private fun targets(file: ScadFile): List<Int> = file.children.mapNotNull { child ->
        when (child.node.elementType) {
            ScadTypes.MODULE_CALL -> {
                if ((child as ScadModuleCall).moduleName in setOf("echo", "assert")) return@mapNotNull null
                var node: ASTNode? = child.node.firstChildNode
                while (node != null && (node.elementType in ScadTypes.MODIFIERS || node.psi is PsiWhiteSpace || node.psi is PsiComment)) {
                    // `*` schaltet ab, `%` zeigt nur im Hintergrund: beides gehört nicht zum Modell
                    if (node.elementType == ScadTypes.MUL || node.elementType == ScadTypes.MOD) return@mapNotNull null
                    node = node.treeNext
                }
                node?.startOffset
            }
            ScadTypes.IF_STATEMENT, ScadTypes.BLOCK -> child.textRange.startOffset
            else -> null
        }
    }

    /**
     * Text in die Datei schreiben (eine Undo-Einheit); liefert die Stelle des neuen Codes oder null, wenn es nichts zu
     * gravieren gibt. [overridden]: Der Customizer hat Werte geändert, die Lage passt also zu diesen.
     */
    fun insert(project: Project, file: VirtualFile, face: Face, choice: Choice, overridden: Boolean = false): Int? {
        val document = FileDocumentManager.getInstance().getDocument(file) ?: return null
        val documents = PsiDocumentManager.getInstance(project)
        documents.commitDocument(document)
        val psi = PsiManager.getInstance(project).findFile(file) as? ScadFile ?: return null
        val targets = targets(psi)
        if (choice.engraved && targets.isEmpty()) {
            notify(project, ScadSphereBundle.message("faceText.noTarget"), NotificationType.WARNING)
            return null
        }
        val conditional = psi.children.any { it.node.elementType == ScadTypes.IF_STATEMENT }
        var added = 0
        WriteCommandAction.writeCommandAction(project).withName(ScadSphereBundle.message("faceText.command")).run<RuntimeException> {
            val text = document.charsSequence
            val gap = if (text.isEmpty() || text.endsWith("\n\n")) "" else if (text.endsWith("\n")) "\n" else "\n\n"
            if (choice.engraved) {
                val name = generateSequence(1) { it + 1 }.map { "engraved_text_$it" }
                    .first { !Regex("""\bmodule\s+$it\s*\(""").containsMatchIn(text) }
                added = document.textLength + gap.length + targets.size * (name.length + 3)
                document.insertString(document.textLength, gap + engraving(name, face, choice))
                for (at in targets.sortedDescending()) document.insertString(at, "$name() ")
            } else {
                added = document.textLength + gap.length
                document.insertString(document.textLength, "$gap// ${comment(choice)}\n" + solid(face, choice))
            }
            documents.commitDocument(document)
        }
        val message = StringBuilder(ScadSphereBundle.message(if (choice.engraved) "faceText.done.engraved" else "faceText.done.raised", targets.size))
        message.append(' ').append(ScadSphereBundle.message(if (overridden) "faceText.done.values" else "faceText.done.position"))
        if (conditional) message.append(' ').append(ScadSphereBundle.message("faceText.done.conditional"))
        notify(project, message.toString())
        return added
    }

    fun notify(project: Project, text: String, type: NotificationType = NotificationType.INFORMATION) {
        NotificationGroupManager.getInstance().getNotificationGroup("SCAD Sphere").createNotification(text, type).notify(project)
    }

    // --- Größe -------------------------------------------------------------------------------------------------------

    private val CONTEXT = FontRenderContext(null, true, true)

    /** Umriss von [text] bei `size = 1` in mm (y nach oben): OpenSCAD rechnet mit 100/72 der Schriftgröße, so wird `size` etwa die Höhe der Großbuchstaben. */
    fun bounds(text: String, font: Font?): Rectangle2D {
        if (text.isBlank()) return Rectangle2D.Double()
        // Ohne Schrift (noch nicht geladen, kein OpenSCAD) grob geschätzt
        if (font == null) return Rectangle2D.Double(-text.length * 0.38, -0.5, text.length * 0.76, 1.0)
        val b = font.deriveFont(1000f).createGlyphVector(CONTEXT, text).visualBounds
        val scale = 100.0 / 72 / 1000
        return Rectangle2D.Double(-b.width * scale / 2, -b.height * scale / 2, b.width * scale, b.height * scale)
    }

    /**
     * Größe, mit der der Text gut auf die Fläche passt: höchstens 80 % der Breite und 60 % der Höhe, auf halbe mm.
     * [marginX]/[marginY]: gewünschter Abstand zum Rand, der auch auf der anderen Seite frei bleibt.
     */
    fun fit(face: Face, bounds: Rectangle2D, angle: Double, marginX: Double = 0.0, marginY: Double = 0.0): Double {
        val (w, h) = turned(bounds, angle)
        if (w <= 0 || h <= 0 || face.width <= 0 || face.height <= 0) return 10.0
        val wide = min(face.width * 0.8, face.width - 2 * marginX).coerceAtLeast(face.width * 0.1)
        val high = min(face.height * 0.6, face.height - 2 * marginY).coerceAtLeast(face.height * 0.1)
        val size = min(wide / w, high / h)
        return if (size >= 1) min(200.0, floor(size * 2) / 2) else max(0.5, floor(size * 10) / 10)
    }

    /** Breite und Höhe des um [angle] Grad gedrehten Umrisses. */
    fun turned(bounds: Rectangle2D, angle: Double): Pair<Double, Double> {
        val c = abs(cos(Math.toRadians(angle)))
        val s = abs(sin(Math.toRadians(angle)))
        return bounds.width * c + bounds.height * s to bounds.width * s + bounds.height * c
    }

    // --- Ausrichtung -------------------------------------------------------------------------------------------------

    /** Woran der Text ausgerichtet ist: [START] links bzw. unten, [END] rechts bzw. oben. */
    enum class Align { START, CENTER, END }

    /** Mitte eines Texts der Ausdehnung [extent] auf einer Fläche der Ausdehnung [total]: [distance] mm vom Rand bzw. ab der Mitte. */
    fun position(align: Align, distance: Double, extent: Double, total: Double): Double = when (align) {
        Align.START -> (extent - total) / 2 + distance
        Align.CENTER -> distance
        Align.END -> (total - extent) / 2 - distance
    }

    /** Umkehrung von [position]: Abstand zum Rand bzw. zur Mitte, wenn die Mitte des Texts bei [position] liegt. */
    fun distance(align: Align, position: Double, extent: Double, total: Double): Double = when (align) {
        Align.START -> position - (extent - total) / 2
        Align.CENTER -> position
        Align.END -> (total - extent) / 2 - position
    }

    /** Leerraum der Schrift vor dem ersten und nach dem letzten Buchstaben bei `size = 1` in mm. */
    fun bearings(text: String, font: Font?): Pair<Double, Double> {
        if (font == null || text.isBlank()) return 0.0 to 0.0
        val glyphs = font.deriveFont(1000f).createGlyphVector(CONTEXT, text)
        val b = glyphs.visualBounds
        val scale = 100.0 / 72 / 1000
        return b.x * scale to (glyphs.getGlyphPosition(glyphs.numGlyphs).x - b.maxX) * scale
    }

    /**
     * [choice] so ausgerichtet, dass die sichtbaren Buchstaben um ([x], [y]) liegen (ab der Mitte der Fläche). OpenSCAD zählt bei
     * `halign` den Leerraum der Schrift mit ([bearings], bei 10 mm gut 1 mm), bei `valign` nicht. Ungedreht bekommt der Text die
     * passende Ausrichtung auch im Code: Ein anderer Text behält dann seinen Abstand zum Rand.
     */
    fun aligned(choice: Choice, horizontal: Align, vertical: Align, x: Double, y: Double, font: Font?): Choice {
        val bounds = bounds(choice.text, font)
        val (before, after) = bearings(choice.text, font).let { (a, b) -> a * choice.size to b * choice.size }
        val w = bounds.width * choice.size / 2
        val h = bounds.height * choice.size / 2
        val shift = (before - after) / 2
        if (choice.angle % 360 != 0.0) {
            val a = Math.toRadians(choice.angle)
            return choice.copy(x = x - shift * cos(a), y = y - shift * sin(a))
        }
        val (atX, halign) = when (horizontal) {
            Align.START -> x - w - before to "left"
            Align.CENTER -> x - shift to "center"
            Align.END -> x + w + after to "right"
        }
        val (atY, valign) = when (vertical) {
            Align.START -> y - h to "bottom"
            Align.CENTER -> y to "center"
            Align.END -> y + h to "top"
        }
        return choice.copy(x = atX, y = atY, halign = halign, valign = valign)
    }

    private fun n(value: Double): String {
        val rounded = Math.round(value * 1000) / 1000.0
        return formatNumber(if (rounded == -0.0) 0.0 else rounded)
    }
}
