package app.heckit.ide.scadsphere.editor

import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.ScadSphereSettings
import app.heckit.ide.scadsphere.customizer.formatNumber
import app.heckit.ide.scadsphere.editor.PrintHardware.Kind
import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.psi.ScadModuleCall
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.DumbAwareAction
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.ComboBox
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.psi.PsiDocumentManager
import com.intellij.ui.dsl.listCellRenderer.textListCellRenderer
import com.intellij.ui.dsl.builder.AlignX
import com.intellij.ui.dsl.builder.panel
import com.intellij.ui.layout.ComponentPredicate
import java.awt.event.ItemEvent
import javax.swing.JComponent
import javax.swing.JSpinner
import javax.swing.SpinnerNumberModel

/**
 * Bausteine für Druck-Hardware: Schraubenlöcher (auch mit Senkkopf), Mutterfallen, Löcher für Gewindeeinsätze,
 * Magnettaschen, Schnapphaken, Scharniere (in einem Stück gedruckt oder als Filmscharnier), Fase gegen den Elefantenfuß
 * und Box mit Deckel. Eingefügt wird ein Aufruf an der Schreibmarke und - einmal je Datei - ein eigenes
 * Modul am Dateiende, ohne Bibliothek. Taschen und Löcher zeigen von z = 0 nach unten (an die Oberfläche setzen und per
 * `difference()` abziehen); das Spiel kommt aus den Einstellungen ([ScadSphereSettings.fitClearance]).
 */
object PrintHardware {
    enum class Kind(val module: String) {
        SCREW("screw_hole"), COUNTERSUNK("screw_hole"), NUT("nut_trap"), INSERT("heat_insert_hole"), MAGNET("magnet_pocket"), SNAP("snap_hook"),
        HINGE("print_in_place_hinge"), LIVING_HINGE("living_hinge"), CHAMFER("elephant_foot_chamfer"), BOX("box_with_lid");

        /** Wird abgezogen (Löcher, Taschen); die anderen sind eigene Teile bzw. die Fase um ein Teil herum. */
        val isCutout: Boolean get() = this <= MAGNET

        val label: String get() = ScadSphereBundle.message("hardware.kind.${name.lowercase()}")
    }

    /** Gewindegrößen mit Schlüsselweite und Höhe der Mutter (ISO 4032) */
    val SIZES = listOf(2.0, 2.5, 3.0, 4.0, 5.0, 6.0, 8.0)

    /** Werte des Dialogs; ungenutzte Felder bleiben unbeachtet. */
    data class Choice(
        val kind: Kind,
        val size: Double = 3.0,
        val length: Double = 10.0,
        val slot: Double = 0.0,
        val diameter: Double = 6.0,
        val height: Double = 3.0,
        val width: Double = 5.0,
        val thickness: Double = 1.5,
        val overhang: Double = 1.0,
        val film: Double = 0.4,
        val chamfer: Double = 0.4,
        val inner: List<Double> = listOf(60.0, 40.0, 25.0),
        val radius: Double = 4.0,
    )

    /** Spiel, mit dem ein Scharnier nach dem Druck noch beweglich ist; mehr als bei gesteckten Teilen. */
    const val HINGE_CLEARANCE = 0.4

    /** Aufruf an der Schreibmarke, z. B. `screw_hole(m = 3, length = 10);`. */
    fun call(choice: Choice, clearance: Double): String {
        val c = n(clearance)
        val m = n(choice.size)
        return when (choice.kind) {
            Kind.SCREW -> "screw_hole(m = $m, length = ${n(choice.length)}, clearance = $c);"
            Kind.COUNTERSUNK -> "screw_hole(m = $m, length = ${n(choice.length)}, countersunk = true, clearance = $c);"
            Kind.NUT -> if (choice.slot > 0) "nut_trap(m = $m, slot = ${n(choice.slot)}, clearance = $c);" else "nut_trap(m = $m, clearance = $c);"
            Kind.INSERT -> "heat_insert_hole(m = $m);"
            Kind.MAGNET -> "magnet_pocket(d = ${n(choice.diameter)}, h = ${n(choice.height)}, clearance = $c);"
            Kind.SNAP -> "snap_hook(length = ${n(choice.length)}, width = ${n(choice.width)}, thickness = ${n(choice.thickness)}, overhang = ${n(choice.overhang)});"
            Kind.HINGE -> "print_in_place_hinge(length = ${n(choice.length)}, width = ${n(choice.width)}, thickness = ${n(choice.thickness)}, clearance = $c);"
            Kind.LIVING_HINGE -> "living_hinge(length = ${n(choice.length)}, width = ${n(choice.width)}, thickness = ${n(choice.thickness)}, film = ${n(choice.film)});"
            // Ohne Semikolon: steht vor dem Teil, dessen Unterkante sie abschrägt
            Kind.CHAMFER -> "elephant_foot_chamfer(size = ${n(choice.chamfer)})"
            Kind.BOX -> "box_with_lid(inner = [${choice.inner.joinToString(", ") { n(it) }}], radius = ${n(choice.radius)}, wall = ${n(choice.thickness)}, clearance = $c);"
        }
    }

    /** Modul zum Aufruf; steht `module <name>(` schon in der Datei, wird es nicht noch einmal angehängt. */
    fun module(kind: Kind): String = when (kind) {
        Kind.SCREW, Kind.COUNTERSUNK -> """
            |// Hole for a metric screw (SCAD Sphere): from z = 0 downwards, subtract it with difference().
            |// m = thread size, countersunk = 90° head (DIN 7991) at z = 0, clearance = extra room.
            |module screw_hole(m = 3, length = 10, countersunk = false, clearance = 0.2) {
            |    d = m + 2 * clearance;
            |    translate([0, 0, -length]) cylinder(d = d, h = length + 1, ${'$'}fn = 32);
            |    if (countersunk) {
            |        head = 2 * m + 2 * clearance;
            |        translate([0, 0, -(head - d) / 2]) cylinder(d1 = d, d2 = head, h = (head - d) / 2 + 0.01, ${'$'}fn = 32);
            |        cylinder(d = head, h = 1, ${'$'}fn = 32);
            |    }
            |}
            """
        Kind.NUT -> """
            |// Pocket for a hex nut (ISO 4032, SCAD Sphere): from z = 0 downwards, subtract it with difference().
            |// slot > 0 opens it towards +X, so the nut slides in from the side.
            |module nut_trap(m = 3, slot = 0, clearance = 0.2) {
            |    sizes = [[2, 4, 1.6], [2.5, 5, 2], [3, 5.5, 2.4], [4, 7, 3.2], [5, 8, 4], [6, 10, 5], [8, 13, 6.5]];
            |    row = sizes[search(m, sizes)[0]];
            |    flats = row[1] + 2 * clearance;
            |    depth = row[2] + clearance;
            |    translate([0, 0, -depth]) {
            |        cylinder(d = flats / cos(30), h = depth + 1, ${'$'}fn = 6);
            |        if (slot > 0) translate([0, -flats / 2, 0]) cube([slot, flats, depth]);
            |    }
            |}
            """
        Kind.INSERT -> """
            |// Hole for a heat-set threaded insert (common sizes, SCAD Sphere): from z = 0 downwards, subtract it.
            |// 1 mm deeper than the insert, for the plastic it pushes down. Check the size of your inserts.
            |module heat_insert_hole(m = 3) {
            |    sizes = [[2, 3.2, 4], [2.5, 3.6, 5.7], [3, 4, 5.7], [4, 5.6, 8.1], [5, 6.4, 9.5], [6, 8, 12.7], [8, 9.6, 12.7]];
            |    row = sizes[search(m, sizes)[0]];
            |    translate([0, 0, -row[2] - 1]) cylinder(d = row[1], h = row[2] + 2, ${'$'}fn = 32);
            |}
            """
        Kind.MAGNET -> """
            |// Pocket for a round magnet (SCAD Sphere): from z = 0 downwards, subtract it with difference().
            |module magnet_pocket(d = 6, h = 3, clearance = 0.2) {
            |    translate([0, 0, -h - clearance]) cylinder(d = d + 2 * clearance, h = h + clearance + 1, ${'$'}fn = 48);
            |}
            """
        Kind.SNAP -> """
            |// Snap-fit hook (SCAD Sphere): a beam along +Z with the hook at the top pointing towards +X.
            |// Add it to the part (union); the counterpart needs an edge of overhang + clearance to catch on.
            |module snap_hook(length = 10, width = 5, thickness = 1.5, overhang = 1) {
            |    translate([0, width, 0]) rotate([90, 0, 0]) linear_extrude(height = width)
            |        polygon([[0, 0], [thickness, 0], [thickness, length], [thickness + overhang, length],
            |                 [thickness, length + 2 * overhang], [0, length + 2 * overhang]]);
            |}
            """
        Kind.HINGE -> """
            |// Hinge printed in one piece (SCAD Sphere): two leaves flat on the bed, the axis along Y at x = 0.
            |// width = one leaf from the axis outwards, clearance = gap between the moving parts: 0.3 to 0.5 mm,
            |// bend it carefully after printing. angle = 0 (flat, for printing) to 180 (closed) shows it folded.
            |module print_in_place_hinge(length = 40, width = 20, thickness = 3, clearance = 0.4, angle = 0) {
            |    r = max(thickness, 3) + clearance / 2;
            |    count = max(3, 2 * floor(length / 16) + 1);
            |    knuckle = (length - (count - 1) * clearance) / count;
            |    base = r - 0.8;
            |    cone = min(base * 0.8, knuckle * 0.4);
            |    // 45° cones: with this shift the gap is as wide as the clearance
            |    shift = clearance * sqrt(2);
            |    module pin(y, extra = 0) translate([0, y, r]) rotate([-90, 0, 0])
            |        cylinder(r1 = base + extra, r2 = base - cone, h = cone + extra, ${'$'}fn = 48);
            |    module leaf(side) difference() {
            |        union() {
            |            translate([side > 0 ? r + clearance : -width, 0, 0]) cube([width - r - clearance, length, thickness]);
            |            for (i = [(side > 0 ? 0 : 1) : 2 : count - 1]) {
            |                y = i * (knuckle + clearance);
            |                translate([0, y, r]) rotate([-90, 0, 0]) cylinder(r = r, h = knuckle, ${'$'}fn = 48);
            |                translate([side > 0 ? 0 : -r - clearance - 0.01, y, 0]) cube([r + clearance + 0.01, knuckle, thickness]);
            |                if (i < count - 1) pin(y + knuckle - 0.01);
            |            }
            |        }
            |        // Sockets for the cones of the neighbors
            |        for (i = [(side > 0 ? 2 : 1) : 2 : count - 1]) pin(i * (knuckle + clearance) - clearance, shift);
            |    }
            |    leaf(1);
            |    translate([0, 0, r]) rotate([0, angle, 0]) translate([0, 0, -r]) leaf(-1);
            |}
            """
        Kind.LIVING_HINGE -> """
            |// Living hinge (SCAD Sphere): a thin film between two edges, flat on the bed, the bend along Y at x = 0.
            |// Join the edges at x = -width / 2 and x = width / 2 to the parts. Folds upwards by 180°.
            |// film = two layers; PP and TPU bend for a long time, PETG for a while, PLA breaks soon.
            |module living_hinge(length = 40, width = 12, thickness = 2, film = 0.4) {
            |    gap = 2 * thickness;
            |    edge = max(1, (width - gap) / 2);
            |    translate([-gap / 2 - edge, 0, 0]) cube([gap + 2 * edge, length, film]);
            |    for (x = [-gap / 2 - edge, gap / 2]) translate([x, 0, 0]) cube([edge, length, thickness]);
            |}
            """
        Kind.CHAMFER -> """
            |// 45° chamfer at the bottom edge against elephant's foot (SCAD Sphere): the first layers get squeezed wider.
            |// Put it before a part that stands on z = 0: elephant_foot_chamfer(size = 0.4) cube(20);
            |module elephant_foot_chamfer(size = 0.4, layer = 0.1) {
            |    steps = max(1, ceil(size / layer));
            |    step = size / steps;
            |    difference() {
            |        children();
            |        for (i = [0 : steps - 1]) translate([0, 0, i == 0 ? -1 : i * step]) linear_extrude(height = i == 0 ? 1 + step : step + 0.001)
            |            difference() {
            |                offset(delta = size) projection(cut = true) translate([0, 0, -0.01]) children();
            |                offset(delta = -(steps - i) * step) projection(cut = true) translate([0, 0, -0.01]) children();
            |            }
            |    }
            |}
            """
        Kind.BOX -> """
            |// Box with rounded corners and a push-on lid (SCAD Sphere). inner = usable size [x, y, z] below the lid,
            |// radius = outer corner radius, clearance = gap between the rim of the lid and the wall (smaller = tighter).
            |// part = "both" (for printing), "box", "lid" or "closed".
            |module box_with_lid(inner = [60, 40, 25], radius = 4, wall = 2, clearance = 0.2, part = "both") {
            |    outer = [inner[0] + 2 * wall, inner[1] + 2 * wall];
            |    corner = max(0.01, min(radius, outer[0] / 2 - 0.01, outer[1] / 2 - 0.01));
            |    rim = min(5, inner[2] / 2);
            |    module outline(inset) translate([inset, inset]) {
            |        r = max(0.01, corner - inset);
            |        translate([r, r]) offset(r = r, ${'$'}fn = 64) square([outer[0] - 2 * inset - 2 * r, outer[1] - 2 * inset - 2 * r]);
            |    }
            |    module box() difference() {
            |        linear_extrude(height = wall + inner[2] + rim) outline(0);
            |        translate([0, 0, wall]) linear_extrude(height = inner[2] + rim + 1) outline(wall);
            |    }
            |    // Lies on its top side, the rim points up
            |    module lid() {
            |        linear_extrude(height = wall) outline(0);
            |        translate([0, 0, wall - 0.01]) linear_extrude(height = rim - clearance + 0.01) difference() {
            |            outline(wall + clearance);
            |            outline(2 * wall + clearance);
            |        }
            |    }
            |    if (part == "both" || part == "box" || part == "closed") box();
            |    if (part == "both") translate([outer[0] + 5, 0, 0]) lid();
            |    if (part == "lid") lid();
            |    if (part == "closed") translate([0, outer[1], 2 * wall + inner[2] + rim]) rotate([180, 0, 0]) lid();
            |}
            """
    }.trimMargin().trim() + "\n"

    /** Text an der Schreibmarke und am Dateiende einfügen (eine Undo-Einheit). */
    fun insert(project: Project, editor: Editor, choice: Choice, clearance: Double) {
        val document = editor.document
        WriteCommandAction.writeCommandAction(project).withName(ScadSphereBundle.message("hardware.command")).run<RuntimeException> {
            val text = document.charsSequence
            val kind = choice.kind
            if (!Regex("""\bmodule\s+${kind.module}\s*\(""").containsMatchIn(text)) {
                // Schreibmarke in einer leeren letzten Zeile: der Aufruf braucht diese Zeile für sich
                val atEnd = editor.caretModel.offset == text.length && (text.isEmpty() || text.endsWith("\n"))
                val tail = if (atEnd) "\n\n" else if (text.endsWith("\n\n")) "" else if (text.endsWith("\n")) "\n" else "\n\n"
                document.insertString(document.textLength, tail + module(kind))
            }
            PsiDocumentManager.getInstance(project).commitDocument(document)
            val offset = editor.caretModel.offset
            if (kind == Kind.CHAMFER) {
                insertWrapper(project, editor, call(choice, clearance))
                return@run
            }
            val line = document.getLineNumber(offset)
            val lineStart = document.getLineStartOffset(line)
            val before = document.charsSequence.subSequence(lineStart, offset).toString()
            val indent = before.takeWhile { it == ' ' || it == '\t' }
            val call = call(choice, clearance)
            // Mitten in einer Zeile mit Code: eigene Zeile darunter
            val insertion = if (before.isBlank()) call else "\n$indent$call"
            val at = if (before.isBlank()) offset else document.getLineEndOffset(line)
            document.insertString(at, insertion)
            editor.caretModel.moveToOffset(at + insertion.length)
            PsiDocumentManager.getInstance(project).commitDocument(document)
        }
    }

    /** [call] vor die Anweisung in der Zeile der Schreibmarke setzen; steht dort keine, mit leerem Block. */
    private fun insertWrapper(project: Project, editor: Editor, call: String) {
        val document = editor.document
        val text = document.charsSequence
        val line = document.getLineNumber(editor.caretModel.offset)
        val start = document.getLineStartOffset(line)
        val end = document.getLineEndOffset(line)
        val first = (start until end).firstOrNull { !text[it].isWhitespace() }
        val file = PsiDocumentManager.getInstance(project).getPsiFile(document)
        val statement = first?.let { file?.findElementAt(it) }?.let { leaf ->
            generateSequence(leaf.parent) { it.parent }.takeWhile { it !is ScadFile && it.textRange.startOffset == first }.filterIsInstance<ScadModuleCall>().lastOrNull()
        }
        if (statement != null) {
            document.insertString(first, "$call ")
            editor.caretModel.moveToOffset(first)
        } else {
            val indent = text.subSequence(start, first ?: end).toString()
            val block = "$call {\n$indent    "
            val at = if (first == null) end else document.getLineEndOffset(line)
            document.insertString(at, (if (first == null) "" else "\n$indent") + "$block\n$indent}")
            editor.caretModel.moveToOffset(at + (if (first == null) 0 else 1 + indent.length) + block.length)
        }
        PsiDocumentManager.getInstance(project).commitDocument(document)
    }

    private fun n(value: Double) = formatNumber(Math.round(value * 1000) / 1000.0)
}

/** Generate (⌘N) im OpenSCAD-Editor: Druck-Hardware einfügen. */
class InsertPrintHardwareAction : DumbAwareAction(ScadSphereBundle.messagePointer("action.insertHardware"), ScadSphereBundle.messagePointer("action.insertHardware.description"), null as javax.swing.Icon?) {
    override fun getActionUpdateThread() = ActionUpdateThread.EDT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.getData(CommonDataKeys.EDITOR) != null && e.scadFile() != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val dialog = PrintHardwareDialog(project)
        if (!dialog.showAndGet()) return
        val choice = dialog.choice()
        // Das größere Spiel eines Scharniers gilt nicht für das nächste Schraubenloch
        if (choice.kind != PrintHardware.Kind.HINGE) ScadSphereSettings.fitClearance = dialog.clearance
        PrintHardware.insert(project, editor, choice, dialog.clearance)
    }
}

internal class PrintHardwareDialog(project: Project) : DialogWrapper(project) {
    internal val kind = ComboBox(PrintHardware.Kind.entries.toTypedArray()).apply {
        renderer = textListCellRenderer { it?.label ?: "" }
        selectedItem = lastKind
    }
    private val size = ComboBox(PrintHardware.SIZES.toTypedArray()).apply {
        renderer = textListCellRenderer { it?.let { size -> "M" + formatNumber(size) } ?: "" }
        selectedItem = 3.0
    }
    private val length = spinner(10.0, 1.0, 200.0, 1.0)
    private val slot = spinner(0.0, 0.0, 100.0, 1.0)
    private val diameter = spinner(6.0, 1.0, 50.0, 0.5)
    private val height = spinner(3.0, 0.5, 30.0, 0.5)
    private val width = spinner(5.0, 1.0, 50.0, 0.5)
    private val thickness = spinner(1.5, 0.4, 10.0, 0.1)
    private val overhang = spinner(1.0, 0.2, 10.0, 0.1)
    private val clearanceSpinner = spinner(ScadSphereSettings.fitClearance, 0.0, 2.0, 0.05)

    private val hingeLength = spinner(40.0, 15.0, 500.0, 5.0)
    private val hingeWidth = spinner(20.0, 8.0, 200.0, 1.0)
    private val hingeThickness = spinner(3.0, 1.0, 6.0, 0.5)
    private val hingeClearance = spinner(PrintHardware.HINGE_CLEARANCE, 0.1, 1.0, 0.05)
    private val filmWidth = spinner(12.0, 4.0, 100.0, 1.0)
    private val filmThickness = spinner(2.0, 0.8, 10.0, 0.5)
    private val film = spinner(0.4, 0.1, 1.0, 0.05)
    private val chamfer = spinner(0.4, 0.1, 3.0, 0.1)
    private val inner = listOf(60.0, 40.0, 25.0).map { spinner(it, 5.0, 500.0, 5.0) }
    private val radius = spinner(4.0, 0.0, 100.0, 1.0)
    private val wall = spinner(2.0, 0.8, 10.0, 0.2)

    val clearance: Double get() = ((if (kind.selectedItem == PrintHardware.Kind.HINGE) hingeClearance else clearanceSpinner).value as Number).toDouble()

    init {
        title = ScadSphereBundle.message("hardware.title")
        init()
    }

    private fun spinner(value: Double, min: Double, max: Double, step: Double) =
        JSpinner(SpinnerNumberModel(value.coerceIn(min, max), min, max, step)).apply { editor = JSpinner.NumberEditor(this, "0.###") }

    private fun shownFor(vararg kinds: PrintHardware.Kind) = object : ComponentPredicate() {
        override fun invoke() = kind.selectedItem in kinds
        override fun addListener(listener: (Boolean) -> Unit) {
            kind.addItemListener { if (it.stateChange == ItemEvent.SELECTED) listener(invoke()) }
        }
    }

    override fun createCenterPanel(): JComponent = panel {
        val k = PrintHardware.Kind.entries
        row(ScadSphereBundle.message("hardware.kind")) { cell(kind).align(AlignX.FILL) }
        row(ScadSphereBundle.message("hardware.size")) { cell(size) }.visibleIf(shownFor(k[0], k[1], k[2], k[3]))
        row(ScadSphereBundle.message("hardware.length")) { cell(length); label("mm") }.visibleIf(shownFor(k[0], k[1], k[5]))
        row(ScadSphereBundle.message("hardware.slot")) { cell(slot); label("mm") }.visibleIf(shownFor(k[2]))
            .rowComment(ScadSphereBundle.message("hardware.slot.comment"))
        row(ScadSphereBundle.message("hardware.diameter")) { cell(diameter); label("mm") }.visibleIf(shownFor(k[4]))
        row(ScadSphereBundle.message("hardware.height")) { cell(height); label("mm") }.visibleIf(shownFor(k[4]))
        row(ScadSphereBundle.message("hardware.width")) { cell(width); label("mm") }.visibleIf(shownFor(k[5]))
        row(ScadSphereBundle.message("hardware.thickness")) { cell(thickness); label("mm") }.visibleIf(shownFor(k[5]))
        row(ScadSphereBundle.message("hardware.overhang")) { cell(overhang); label("mm") }.visibleIf(shownFor(k[5]))
        row(ScadSphereBundle.message("hardware.length")) { cell(hingeLength); label("mm") }.visibleIf(shownFor(Kind.HINGE, Kind.LIVING_HINGE))
        row(ScadSphereBundle.message("hardware.leaf")) { cell(hingeWidth); label("mm") }.visibleIf(shownFor(Kind.HINGE))
        row(ScadSphereBundle.message("hardware.thickness")) { cell(hingeThickness); label("mm") }.visibleIf(shownFor(Kind.HINGE))
        row(ScadSphereBundle.message("hardware.clearance")) { cell(hingeClearance); label("mm") }.visibleIf(shownFor(Kind.HINGE))
        row(ScadSphereBundle.message("hardware.width")) { cell(filmWidth); label("mm") }.visibleIf(shownFor(Kind.LIVING_HINGE))
        row(ScadSphereBundle.message("hardware.thickness")) { cell(filmThickness); label("mm") }.visibleIf(shownFor(Kind.LIVING_HINGE))
        row(ScadSphereBundle.message("hardware.film")) { cell(film); label("mm") }.visibleIf(shownFor(Kind.LIVING_HINGE))
        row(ScadSphereBundle.message("hardware.chamfer")) { cell(chamfer); label("mm") }.visibleIf(shownFor(Kind.CHAMFER))
        row(ScadSphereBundle.message("hardware.inner")) { inner.forEach { cell(it) }; label("mm") }.visibleIf(shownFor(Kind.BOX))
        row(ScadSphereBundle.message("hardware.radius")) { cell(radius); label("mm") }.visibleIf(shownFor(Kind.BOX))
        row(ScadSphereBundle.message("hardware.wall")) { cell(wall); label("mm") }.visibleIf(shownFor(Kind.BOX))
        row(ScadSphereBundle.message("hardware.clearance")) { cell(clearanceSpinner); label("mm") }.visibleIf(shownFor(k[0], k[1], k[2], k[4], Kind.BOX))
            .rowComment(ScadSphereBundle.message("hardware.clearance.comment"))
        for (kind in listOf(Kind.CHAMFER, Kind.HINGE, Kind.LIVING_HINGE, Kind.BOX)) {
            row { comment(ScadSphereBundle.message("hardware.comment.${kind.name.lowercase()}")) }.visibleIf(shownFor(kind))
        }
        row { comment(ScadSphereBundle.message("hardware.comment.snap")) }.visibleIf(shownFor(Kind.SNAP))
        row { comment(ScadSphereBundle.message("hardware.comment")) }.visibleIf(shownFor(*k.filter { it.isCutout }.toTypedArray()))
    }

    fun choice(): PrintHardware.Choice {
        val selected = kind.selectedItem as PrintHardware.Kind
        lastKind = selected
        fun value(spinner: JSpinner) = (spinner.value as Number).toDouble()
        val values = PrintHardware.Choice(
            kind = selected,
            size = size.selectedItem as Double,
            length = value(length),
            slot = value(slot),
            diameter = value(diameter),
            height = value(height),
            width = value(width),
            thickness = value(thickness),
            overhang = value(overhang),
            film = value(film),
            chamfer = value(chamfer),
            inner = inner.map(::value),
            radius = value(radius),
        )
        return when (selected) {
            Kind.HINGE -> values.copy(length = value(hingeLength), width = value(hingeWidth), thickness = value(hingeThickness))
            Kind.LIVING_HINGE -> values.copy(length = value(hingeLength), width = value(filmWidth), thickness = value(filmThickness))
            Kind.BOX -> values.copy(thickness = value(wall))
            else -> values
        }
    }

    companion object {
        private var lastKind = PrintHardware.Kind.SCREW
    }
}
