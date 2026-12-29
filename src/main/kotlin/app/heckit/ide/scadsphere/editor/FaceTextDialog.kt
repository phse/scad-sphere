package app.heckit.ide.scadsphere.editor

import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.customizer.formatNumber
import app.heckit.ide.scadsphere.lang.ScadFonts
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.ComboBox
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.ValidationInfo
import com.intellij.ui.DocumentAdapter
import com.intellij.ui.JBColor
import com.intellij.ui.components.ActionLink
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBRadioButton
import com.intellij.ui.components.JBTextField
import com.intellij.ui.dsl.builder.AlignX
import com.intellij.ui.dsl.builder.panel
import com.intellij.util.ui.GraphicsUtil
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.NamedColorUtil
import com.intellij.util.ui.UIUtil
import java.awt.BasicStroke
import java.awt.Cursor
import java.awt.Font
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.event.ItemEvent
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import java.awt.font.FontRenderContext
import java.awt.geom.AffineTransform
import java.awt.geom.Line2D
import javax.swing.DefaultComboBoxModel
import javax.swing.JComponent
import javax.swing.JSpinner
import javax.swing.SpinnerNumberModel
import javax.swing.event.DocumentEvent
import javax.swing.text.JTextComponent

/**
 * Text für eine angeklickte Fläche: Inhalt, graviert oder erhaben, Größe, Tiefe, Schrift, Drehung und Ausrichtung. Die Vorschau
 * zeigt den Umriss der Fläche mit dem Text in richtiger Größe; Ziehen verschiebt ihn und ändert die Abstände. Bis jemand die
 * Größe ändert, passt sie sich an.
 */
internal class FaceTextDialog(project: Project, val face: FaceText.Face) : DialogWrapper(project) {
    internal val text = JBTextField(lastText, 24)
    internal val engraved = JBRadioButton(ScadSphereBundle.message("faceText.engraved"), lastEngraved)
    internal val raised = JBRadioButton(ScadSphereBundle.message("faceText.raised"), !lastEngraved)
    internal val textSize = spinner(10.0, 0.5, 500.0, 0.5)
    internal val depth = spinner(lastDepth, 0.1, 50.0, 0.1)
    internal val angle = spinner(0.0, -360.0, 360.0, 15.0)
    private val font = ComboBox(DefaultComboBoxModel(arrayOf("", lastFont).distinct().toTypedArray())).apply {
        isEditable = true
        selectedItem = lastFont
    }
    internal val horizontal = Placement("faceText.left", "faceText.right")
    internal val vertical = Placement("faceText.bottom", "faceText.top")
    private val info = JBLabel()
    private val preview = Preview()

    /** Schriften nach ihrem Namen in der .scad; leer, bis sie im Hintergrund gelesen sind. */
    private var fonts: Map<String, Font> = emptyMap()
    internal val fontsLoaded get() = fonts.isNotEmpty()
    private var autoSize = true
    /** Felder ändern sich gerade durch das Programm, nicht durch den Nutzer */
    private var adjusting = false
    /** Breite und Höhe des (gedrehten) Texts, Lage seiner Mitte ab der Mitte der Fläche (mm) */
    private var textWidth = 0.0
    private var textHeight = 0.0
    private val textX get() = FaceText.position(horizontal.align, value(horizontal.distance), textWidth, face.width)
    private val textY get() = FaceText.position(vertical.align, value(vertical.distance), textHeight, face.height)

    init {
        title = ScadSphereBundle.message("faceText.title")
        text.document.addDocumentListener(object : DocumentAdapter() {
            override fun textChanged(e: DocumentEvent) = update()
        })
        textSize.addChangeListener { if (!adjusting) { autoSize = false; update() } }
        depth.addChangeListener { update() }
        angle.addChangeListener { update() }
        engraved.addChangeListener { update() }
        font.addActionListener { update() }
        (font.editor.editorComponent as? JTextComponent)?.document?.addDocumentListener(object : DocumentAdapter() {
            override fun textChanged(e: DocumentEvent) = update()
        })
        init()
        update()
        loadFonts()
    }

    /** Ausrichtung in einer Richtung: an welchem Rand (oder mittig) und mit welchem Abstand. */
    internal inner class Placement(start: String, end: String) {
        val start = JBRadioButton(ScadSphereBundle.message(start))
        val center = JBRadioButton(ScadSphereBundle.message("faceText.center"), true)
        val end = JBRadioButton(ScadSphereBundle.message(end))
        val distance = spinner(0.0, -500.0, 500.0, 0.5).apply { toolTipText = ScadSphereBundle.message("faceText.distance.tip") }
        /** Zuletzt gewählter Abstand zum Rand */
        private var margin = 3.0
        val align get() = when {
            start.isSelected -> FaceText.Align.START
            end.isSelected -> FaceText.Align.END
            else -> FaceText.Align.CENTER
        }
        /** Abstand zum Rand, den auch die angepasste Größe frei lässt */
        val free get() = if (align == FaceText.Align.CENTER) 0.0 else value(distance).coerceAtLeast(0.0)

        init {
            for (button in listOf(this.start, center, this.end)) button.addItemListener { if (it.stateChange == ItemEvent.SELECTED) onAlign() }
            distance.addChangeListener {
                if (adjusting) return@addChangeListener
                if (align != FaceText.Align.CENTER) margin = value(distance)
                update()
            }
        }

        private fun onAlign() {
            set(if (align == FaceText.Align.CENTER) 0.0 else margin)
            update()
        }

        fun set(value: Double) {
            adjusting = true
            distance.value = value
            adjusting = false
        }

        /** Nach dem Ziehen: Abstand auf halbe mm, passend zur gewählten Ausrichtung. */
        fun moveTo(position: Double, extent: Double, total: Double) {
            set(Math.round(FaceText.distance(align, position, extent, total) * 2) / 2.0)
            if (align != FaceText.Align.CENTER) margin = value(distance)
        }
    }

    private fun spinner(value: Double, min: Double, max: Double, step: Double) =
        JSpinner(SpinnerNumberModel(value.coerceIn(min, max), min, max, step)).apply { editor = JSpinner.NumberEditor(this, "0.###") }

    /** Beim ersten Mal liest das alle Schriftdateien, darum im Hintergrund; die Liste erscheint, sobald sie da ist. */
    private fun loadFonts() {
        val modality = ModalityState.stateForComponent(preview)
        ApplicationManager.getApplication().executeOnPooledThread {
            val faces = runCatching { ScadFonts.faces() }.getOrDefault(emptyList())
            val names = faces.groupBy { it.family }.flatMap { (family, all) ->
                val normal = all.firstOrNull { it.style.lowercase() in NORMAL } ?: all.first()
                listOf(ScadFonts.fontName(family) to normal) + if (all.size > 1) all.map { ScadFonts.fontName(family, it.style) to it } else emptyList()
            }
            ApplicationManager.getApplication().invokeLater({
                if (isDisposed || names.isEmpty()) return@invokeLater
                fonts = names.mapNotNull { (name, face) -> face.preview?.let { name to it } }.toMap()
                val selected = fontName()
                font.model = DefaultComboBoxModel((listOf("") + names.map { it.first }).toTypedArray())
                font.selectedItem = selected
                update()
            }, modality)
        }
    }

    private fun fontName(): String = ((font.editor.editorComponent as? JTextComponent)?.text ?: font.selectedItem as? String ?: "").trim()

    /** Schrift für Vorschau und Maße; ohne Angabe nimmt OpenSCAD Liberation Sans. */
    private fun previewFont(): Font? = fonts[fontName().ifEmpty { DEFAULT_FONT }] ?: fonts[DEFAULT_FONT]

    private fun value(spinner: JSpinner) = (spinner.value as Number).toDouble()

    /** [refit]: Größe anpassen, solange sie niemand geändert hat - nicht beim Ziehen, sonst wüchse der Text unter der Maus. */
    private fun update(refit: Boolean = true) {
        val bounds = FaceText.bounds(text.text, previewFont())
        if (refit && autoSize && text.text.isNotBlank()) {
            adjusting = true
            textSize.value = FaceText.fit(face, bounds, value(angle), horizontal.free, vertical.free)
            adjusting = false
        }
        val (w, h) = FaceText.turned(bounds, value(angle)).let { (w, h) -> w * value(textSize) to h * value(textSize) }
        textWidth = w
        textHeight = h
        val outside = kotlin.math.abs(textX) + w / 2 > face.width / 2 + 0.01 || kotlin.math.abs(textY) + h / 2 > face.height / 2 + 0.01
        info.text = ScadSphereBundle.message(if (outside) "faceText.info.outside" else "faceText.info", mm(w), mm(h), mm(face.width), mm(face.height))
        info.foreground = if (outside) NamedColorUtil.getErrorForeground() else UIUtil.getContextHelpForeground()
        preview.repaint()
    }

    private fun mm(value: Double) = formatNumber(Math.round(value * 10) / 10.0)

    override fun createCenterPanel(): JComponent = panel {
        row(ScadSphereBundle.message("faceText.text")) { cell(text).align(AlignX.FILL) }
        buttonsGroup { row("") { cell(engraved); cell(raised) } }
        row(ScadSphereBundle.message("faceText.size")) {
            cell(textSize); label("mm")
            cell(ActionLink(ScadSphereBundle.message("faceText.fit")) {
                autoSize = true
                for (placement in listOf(horizontal, vertical)) if (placement.align == FaceText.Align.CENTER) placement.set(0.0)
                update()
            })
        }
        row(ScadSphereBundle.message("faceText.depth")) { cell(depth); label("mm") }
        row(ScadSphereBundle.message("faceText.font")) { cell(font).align(AlignX.FILL) }
            .rowComment(ScadSphereBundle.message("faceText.font.comment"))
        row(ScadSphereBundle.message("faceText.angle")) { cell(angle); label("°") }
        buttonsGroup {
            row(ScadSphereBundle.message("faceText.horizontal")) {
                with(horizontal) { cell(start); cell(center); cell(end); label(ScadSphereBundle.message("faceText.distance")); cell(distance); label("mm") }
            }
        }
        buttonsGroup {
            row(ScadSphereBundle.message("faceText.vertical")) {
                with(vertical) { cell(end); cell(center); cell(start); label(ScadSphereBundle.message("faceText.distance")); cell(distance); label("mm") }
            }
        }
        row { cell(preview).align(AlignX.FILL) }
        row { cell(info) }
        row { comment(ScadSphereBundle.message("faceText.comment")) }
    }

    override fun getPreferredFocusedComponent(): JComponent = text

    override fun doValidate(): ValidationInfo? =
        if (text.text.isBlank()) ValidationInfo(ScadSphereBundle.message("faceText.empty"), text) else null

    fun choice(): FaceText.Choice {
        lastText = text.text
        lastEngraved = engraved.isSelected
        lastDepth = value(depth)
        lastFont = fontName()
        val choice = FaceText.Choice(text.text.trim(), engraved.isSelected, value(textSize), value(depth), fontName(), value(angle))
        return FaceText.aligned(choice, horizontal.align, vertical.align, textX, textY, previewFont())
    }

    /** Umriss der Fläche von außen gesehen, darauf der Text; Ziehen verschiebt ihn. */
    private inner class Preview : JComponent() {
        init {
            preferredSize = JBUI.size(360, 180)
            minimumSize = JBUI.size(200, 100)
            cursor = Cursor.getPredefinedCursor(Cursor.MOVE_CURSOR)
            val mouse = object : MouseAdapter() {
                private var from: Pair<Double, Double>? = null

                override fun mousePressed(e: MouseEvent) {
                    from = textX - e.x / scale() to textY + e.y / scale()
                }

                override fun mouseDragged(e: MouseEvent) {
                    val (dx, dy) = from ?: return
                    // Die Mitte bleibt auf der Fläche
                    horizontal.moveTo((dx + e.x / scale()).coerceIn(-face.width / 2, face.width / 2), textWidth, face.width)
                    vertical.moveTo((dy - e.y / scale()).coerceIn(-face.height / 2, face.height / 2), textHeight, face.height)
                    update(refit = false)
                }

                override fun mouseReleased(e: MouseEvent) {
                    from = null
                }
            }
            addMouseListener(mouse)
            addMouseMotionListener(mouse)
        }

        /** Bildpunkte je mm */
        private fun scale(): Double {
            val margin = JBUI.scale(12) * 2
            return minOf((width - margin) / maxOf(face.width, 0.1), (height - margin) / maxOf(face.height, 0.1)).coerceAtLeast(0.001)
        }

        /** Gestrichelte Linien vom Rand der Fläche zum Text, wo ein Abstand zum Rand gilt. */
        private fun paintDistances(g: Graphics2D, view: AffineTransform) {
            val stroke = g.stroke
            g.stroke = BasicStroke(1f, BasicStroke.CAP_BUTT, BasicStroke.JOIN_MITER, 10f, floatArrayOf(JBUI.scale(3).toFloat()), 0f)
            fun side(align: FaceText.Align) = if (align == FaceText.Align.START) -1 else 1
            if (horizontal.align != FaceText.Align.CENTER) side(horizontal.align).let {
                g.draw(view.createTransformedShape(Line2D.Double(it * face.width / 2, textY, textX + it * textWidth / 2, textY)))
            }
            if (vertical.align != FaceText.Align.CENTER) side(vertical.align).let {
                g.draw(view.createTransformedShape(Line2D.Double(textX, it * face.height / 2, textX, textY + it * textHeight / 2)))
            }
            g.stroke = stroke
        }

        override fun paintComponent(graphics: Graphics) {
            val g = graphics.create() as Graphics2D
            try {
                GraphicsUtil.setupAAPainting(g)
                g.color = UIUtil.getTextFieldBackground()
                g.fillRect(0, 0, width, height)
                g.color = JBColor.border()
                g.drawRect(0, 0, width - 1, height - 1)
                val view = AffineTransform.getTranslateInstance(width / 2.0, height / 2.0).apply { scale(scale(), -scale()) }
                g.stroke = BasicStroke(JBUI.scale(1).toFloat())
                g.color = UIUtil.getContextHelpForeground()
                for (edge in face.outline) g.draw(view.createTransformedShape(Line2D.Double(edge[0], edge[1], edge[2], edge[3])))
                if (text.text.isNotBlank()) paintDistances(g, view)
                val font = previewFont() ?: UIUtil.getLabelFont()
                if (text.text.isBlank()) return
                val glyphs = font.deriveFont(1000f).createGlyphVector(FontRenderContext(null, true, true), text.text)
                val b = glyphs.visualBounds
                val factor = this@FaceTextDialog.value(textSize) * 100 / 72 / 1000
                view.translate(textX, textY)
                view.rotate(Math.toRadians(this@FaceTextDialog.value(angle)))
                view.scale(factor, -factor)
                view.translate(-b.centerX, -b.centerY)
                val shape = view.createTransformedShape(glyphs.outline)
                g.color = JBUI.CurrentTheme.Link.Foreground.ENABLED
                if (raised.isSelected) g.fill(shape) else g.draw(shape)
            } finally {
                g.dispose()
            }
        }
    }

    companion object {
        private const val DEFAULT_FONT = "Liberation Sans"
        private val NORMAL = setOf("regular", "normal", "book", "roman", "plain")
        private var lastText = ""
        private var lastEngraved = true
        private var lastDepth = 0.6
        private var lastFont = ""
    }
}
