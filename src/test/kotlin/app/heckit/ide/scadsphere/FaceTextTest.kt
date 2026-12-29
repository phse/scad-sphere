package app.heckit.ide.scadsphere

import app.heckit.ide.scadsphere.editor.FaceText
import app.heckit.ide.scadsphere.editor.FaceText.Choice
import app.heckit.ide.scadsphere.editor.FaceText.Face
import app.heckit.ide.scadsphere.editor.FaceTextDialog
import app.heckit.ide.scadsphere.lang.ScadFonts
import app.heckit.ide.scadsphere.render.ExportOptions
import app.heckit.ide.scadsphere.render.OpenScad
import app.heckit.ide.scadsphere.render.OpenScadRender
import app.heckit.ide.scadsphere.render.PrintAnalysis
import com.intellij.openapi.actionSystem.IdeActions
import com.intellij.openapi.progress.EmptyProgressIndicator
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.io.FileUtil
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import java.io.File
import kotlin.math.abs

/** Text auf eine Fläche (1.12.0). Läufe mit OpenSCAD werden ohne OpenSCAD übersprungen. */
class FaceTextTest : BasePlatformTestCase() {
    private lateinit var dir: File

    override fun setUp() {
        super.setUp()
        dir = FileUtil.createTempDirectory("scadsphere-facetext", null, true)
    }

    override fun tearDown() {
        try {
            FileUtil.delete(dir)
        } finally {
            super.tearDown()
        }
    }

    private fun exe(): String? = OpenScad.detect().also { if (it == null) println("OpenSCAD not found, skipping") }

    private fun triangles(exe: String, code: String): DoubleArray {
        val source = File(dir, "model.scad").apply { writeText(code) }
        val out = File(dir, "model.stl")
        val result = OpenScadRender(exe).export(source, out, ExportOptions(), emptyList(), EmptyProgressIndicator())
        assertTrue(result.messages.joinToString { it.text } + "\n" + code, result.ok)
        return PrintAnalysis.trianglesOfStl(out.readBytes())
    }

    private fun volume(t: DoubleArray): Double = (0 until t.size / 9).sumOf { i ->
        val a = i * 9
        (t[a] * (t[a + 4] * t[a + 8] - t[a + 5] * t[a + 7]) - t[a + 1] * (t[a + 3] * t[a + 8] - t[a + 5] * t[a + 6]) + t[a + 2] * (t[a + 3] * t[a + 7] - t[a + 4] * t[a + 6])) / 6
    }

    /** Offene Kanten nach Eckpunkten: 0 = geschlossen. */
    private fun openEdges(t: DoubleArray): Int {
        val count = HashMap<Pair<String, String>, Int>()
        fun key(i: Int) = (0..2).joinToString(",") { "%.4f".format(java.util.Locale.ROOT, t[i + it] + 0.0) }
        for (i in 0 until t.size / 9) for (k in 0..2) {
            val a = key(i * 9 + k * 3)
            val b = key(i * 9 + (k + 1) % 3 * 3)
            count.merge(a to b, 1, Int::plus)
        }
        return count.entries.sumOf { (edge, n) -> maxOf(0, n - (count[edge.second to edge.first] ?: 0)) }
    }

    private class Side(val name: String, val normal: DoubleArray, val corners: List<DoubleArray>)

    private fun face(normal: DoubleArray, corners: List<DoubleArray>): Face {
        val edges = corners.indices.flatMap { corners[it].toList() + corners[(it + 1) % corners.size].toList() }.toDoubleArray()
        // Angeklickt wird irgendwo, nicht in der Mitte
        val click = DoubleArray(3) { corners[0][it] * 0.7 + corners[2][it] * 0.3 }
        return Face(click, normal, edges)
    }

    private fun p(x: Number, y: Number, z: Number) = doubleArrayOf(x.toDouble(), y.toDouble(), z.toDouble())

    /** Quader 60 x 40 x 30, eine Ecke im Ursprung. */
    private val sides = listOf(
        Side("top", p(0, 0, 1), listOf(p(0, 0, 30), p(60, 0, 30), p(60, 40, 30), p(0, 40, 30))),
        Side("bottom", p(0, 0, -1), listOf(p(0, 0, 0), p(0, 40, 0), p(60, 40, 0), p(60, 0, 0))),
        Side("front", p(0, -1, 0), listOf(p(0, 0, 0), p(60, 0, 0), p(60, 0, 30), p(0, 0, 30))),
        Side("back", p(0, 1, 0), listOf(p(60, 40, 0), p(0, 40, 0), p(0, 40, 30), p(60, 40, 30))),
        Side("right", p(1, 0, 0), listOf(p(60, 0, 0), p(60, 40, 0), p(60, 40, 30), p(60, 0, 30))),
        Side("left", p(-1, 0, 0), listOf(p(0, 40, 0), p(0, 0, 0), p(0, 0, 30), p(0, 40, 30))),
    )

    fun testReadableRotations() {
        val expected = mapOf("top" to (0.0 to 0.0), "bottom" to (180.0 to 0.0), "front" to (90.0 to 0.0), "back" to (90.0 to 180.0),
            "right" to (90.0 to 90.0), "left" to (90.0 to -90.0))
        for (side in sides) {
            val face = face(side.normal, side.corners)
            assertEquals(side.name, expected[side.name], face.tilt to face.azimuth)
            val center = DoubleArray(3) { axis -> side.corners.sumOf { it[axis] } / 4 }
            face.at(0.0, 0.0).forEachIndexed { i, value -> assertEquals(side.name, center[i], value, 1e-6) }
            assertEquals(side.name, if (side.name in setOf("left", "right")) 40.0 else 60.0, face.width, 1e-6)
        }
        // Netze liefern Normalen mit einfacher Genauigkeit
        val noisy = Face(p(0, 0, 0), doubleArrayOf(1e-7, -0.99999994, 2e-8), DoubleArray(0))
        assertEquals(90.0 to 0.0, noisy.tilt to noisy.azimuth)
    }

    fun testCode() {
        val face = face(sides[2].normal, sides[2].corners)
        assertEquals("translate([30, 0, 15]) rotate([90, 0, 0]) translate([0, 0, -0.6])\n" +
            "    linear_extrude(height = 0.7) text(\"Say \\\"hi\\\" \\\\o/\", size = 8, halign = \"center\", valign = \"center\");\n",
            FaceText.solid(face, Choice("Say \"hi\" \\o/", true, 8.0, 0.6)))
        assertEquals("translate([32, 0, 14]) rotate([90, 0, 0]) translate([0, 0, -0.1])\n" +
            "    linear_extrude(height = 0.9) rotate(90) text(\"A\", size = 8, font = \"Arial:style=Bold\", halign = \"center\", valign = \"center\");\n",
            FaceText.solid(face, Choice("A", false, 8.0, 0.8, "Arial:style=Bold", 90.0, 2.0, -1.0)))
    }

    private fun insert(code: String, choice: Choice, side: Side = sides[2]): String? {
        val file = myFixture.configureByText("model.scad", code).virtualFile
        val at = FaceText.insert(project, file, face(side.normal, side.corners), choice)
        val text = myFixture.editor.document.text
        if (at != null) assertTrue(text.substring(at), text.substring(at).startsWith("// Text "))
        return text.takeIf { at != null }
    }

    fun testEngravingLeavesTheCodeAsItIs() {
        val code = """
            width = 60;
            #cube([width, 40, 30]);
            * sphere(5);
            % sphere(6);
            height = 10; // zwischen zwei Objekten
            echo(height);
            if (height > 5) cube(height);
            else sphere(height);
            module part() cube(1);
            { part(); }
        """.trimIndent() + "\n"
        val once = insert(code, Choice("A", true, 8.0, 0.6))!!
        assertTrue(once, once.contains("\n#engraved_text_1() cube([width, 40, 30]);\n* sphere(5);\n% sphere(6);\nheight = 10;"))
        assertTrue(once, once.contains("\necho(height);\nengraved_text_1() if (height > 5) cube(height);\nelse sphere(height);\nmodule part() cube(1);\nengraved_text_1() { part(); }\n\n// Text engraved 0.6 mm"))
        val twice = insert(once, Choice("B", true, 8.0, 0.6))!!
        assertTrue(twice, twice.contains("#engraved_text_2() engraved_text_1() cube("))
        assertTrue(twice, twice.contains("module engraved_text_2() {"))
        // Aufrufe und Modul sind ein Schritt für Rückgängig
        myFixture.performEditorAction(IdeActions.ACTION_UNDO)
        assertEquals(once, myFixture.editor.document.text)
    }

    fun testRaisedTextAndFilesWithoutObjects() {
        val raised = insert("cube(1);", Choice("A", false, 8.0, 0.8))!!
        assertTrue(raised, raised.startsWith("cube(1);\n\n// Text raised by 0.8 mm."))
        assertNull(insert("include <parts.scad>\nx = 1;\n", Choice("A", true, 8.0, 0.6)))
        assertEquals("include <parts.scad>\nx = 1;\n", myFixture.editor.document.text)
    }

    /**
     * Mit OpenSCAD auf allen Seiten eines Quaders und auf einer Schräge: Graviert fehlt Material, erhaben kommt es außen dazu,
     * das Netz ist geschlossen, und ein „L“ steht aufrecht und nicht gespiegelt (Balken links, Fuß unten).
     */
    fun testOnEverySide() {
        val exe = exe() ?: return
        val cube = "cube([60, 40, 30]);\n"
        // Keil mit 30° geneigter Oberseite, um 20° um Z gedreht
        val wedge = "rotate([0, 0, 20]) rotate([90, 0, 90]) linear_extrude(60) polygon([[0, 0], [40, 0], [40, 23.094], [0, 0.001]]);\n"
        val a = Math.toRadians(20.0)
        fun turned(x: Double, y: Double, z: Double) = doubleArrayOf(x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a), z)
        val slope = Side("slope", turned(0.0, -0.5, Math.sqrt(0.75)), listOf(turned(0.0, 0.0, 0.0), turned(60.0, 0.0, 0.0), turned(60.0, 40.0, 23.094), turned(0.0, 40.0, 23.094)))
        for ((side, code) in sides.map { it to cube } + (slope to wedge)) {
            val plain = volume(triangles(exe, code))
            val face = face(side.normal, side.corners)
            val raised = triangles(exe, insert(code, Choice("L", false, 12.0, 0.8), side)!!)
            val engraved = triangles(exe, insert(code, Choice("L", true, 12.0, 0.6), side)!!)
            val area = (volume(raised) - plain) / 0.8
            assertTrue("${side.name}: $area", area in 20.0..60.0)
            assertEquals(side.name, area, (plain - volume(engraved)) / 0.6, area * 0.02)
            assertEquals(side.name, 0, openEdges(raised))
            assertEquals(side.name, 0, openEdges(engraved))
            // Ecken 0,8 mm über der Fläche: der Umriss des Buchstabens, von außen gesehen
            val c = face.at(0.0, 0.0)
            val top = (0 until raised.size / 3).map { i -> DoubleArray(3) { raised[i * 3 + it] - c[it] } }
                .filter { abs(it[0] * side.normal[0] + it[1] * side.normal[1] + it[2] * side.normal[2] - 0.8) < 0.01 }
            assertTrue(side.name, top.isNotEmpty())
            fun along(d: DoubleArray, axis: DoubleArray) = d[0] * axis[0] + d[1] * axis[1] + d[2] * axis[2]
            // „Rechts“ und „oben“ unabhängig vom Code: rechts × oben = Normale, oben zeigt bei stehenden Flächen aufwärts
            val points = top.map { along(it, face.u) to along(it, face.v) }
            val cross = doubleArrayOf(face.u[1] * face.v[2] - face.u[2] * face.v[1], face.u[2] * face.v[0] - face.u[0] * face.v[2], face.u[0] * face.v[1] - face.u[1] * face.v[0])
            assertEquals(side.name, 1.0, along(cross, side.normal), 1e-6)
            if (abs(side.normal[2]) < 0.99) assertTrue(side.name, face.v[2] > 0)
            val left = points.minOf { it.first }
            val right = points.maxOf { it.first }
            val high = points.maxOf { it.second }
            assertTrue(side.name, points.none { it.first > (left + right) / 2 && it.second > high - 1 })
            assertTrue(side.name, points.any { it.first < left + 0.1 && it.second > high - 0.1 })
        }
    }

    fun testDialogFitsTheSizeUntilItIsChanged() {
        ScadFonts.facesForTest = emptyList()
        val dialog = FaceTextDialog(project, face(sides[2].normal, sides[2].corners))
        try {
            dialog.text.text = "Hi"
            val short = (dialog.textSize.value as Number).toDouble()
            dialog.text.text = "A much longer text"
            val long = (dialog.textSize.value as Number).toDouble()
            assertTrue("$short > $long", short > long && long >= 1)
            dialog.textSize.value = 7.0
            dialog.text.text = "Hi"
            dialog.raised.isSelected = true
            assertFalse(dialog.engraved.isSelected)
            dialog.angle.value = 90.0
            val choice = dialog.choice()
            assertEquals(Choice("Hi", false, 7.0, choice.depth, "", 90.0), choice)
        } finally {
            Disposer.dispose(dialog.disposable)
            ScadFonts.facesForTest = null
        }
    }

    /** Im Dialog ausgerichtet: Der Abstand zum Rand stimmt im fertigen Modell, auch gedreht. */
    fun testDistancesToTheEdge() {
        val exe = exe() ?: return
        val faces = ScadFonts.load(exe).filter { it.family == "Liberation Sans" && it.style == "Regular" }
        if (faces.firstOrNull()?.preview == null) return
        ScadFonts.facesForTest = faces
        val front = face(sides[2].normal, sides[2].corners)
        fun raised(change: FaceTextDialog.() -> Unit): Pair<String, List<Double>> {
            val dialog = FaceTextDialog(project, front)
            try {
                // Die Schriften kommen aus dem Hintergrund
                val end = System.currentTimeMillis() + 10_000
                while (!dialog.fontsLoaded && System.currentTimeMillis() < end) {
                    com.intellij.testFramework.PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue()
                    Thread.sleep(10)
                }
                assertTrue(dialog.fontsLoaded)
                dialog.raised.isSelected = true
                dialog.depth.value = 1.0
                dialog.text.text = "HAjy"
                dialog.textSize.value = 8.0
                dialog.change()
                val code = FaceText.solid(front, dialog.choice())
                val t = triangles(exe, "cube([60, 40, 30]);\n$code")
                val top = (0 until t.size / 3).filter { abs(t[it * 3 + 1] + 1) < 0.01 }
                val xs = top.map { t[it * 3] }
                val zs = top.map { t[it * 3 + 2] }
                // Abstände links, rechts, unten, oben
                return code to listOf(xs.min(), 60 - xs.max(), zs.min(), 30 - zs.max())
            } finally {
                Disposer.dispose(dialog.disposable)
            }
        }
        try {
            val (code, left) = raised { horizontal.start.isSelected = true; horizontal.distance.value = 3.0 }
            assertTrue(code, code.contains("halign = \"left\", valign = \"center\""))
            assertEquals(3.0, left[0], 0.05)
            assertEquals(left[2], left[3], 0.05)
            val (_, corner) = raised { horizontal.end.isSelected = true; horizontal.distance.value = 2.0; vertical.end.isSelected = true; vertical.distance.value = 4.0 }
            assertEquals(2.0, corner[1], 0.05)
            assertEquals(4.0, corner[3], 0.05)
            val (_, center) = raised { }
            assertEquals(center[0], center[1], 0.4)
            assertEquals(center[2], center[3], 0.05)
            val (_, turned) = raised { angle.value = 90.0; horizontal.start.isSelected = true; vertical.start.isSelected = true; vertical.distance.value = 1.0 }
            assertEquals(3.0, turned[0], 0.05)
            assertEquals(1.0, turned[2], 0.3)
        } finally {
            ScadFonts.facesForTest = null
        }
    }

    fun testAlignmentInTheDialog() {
        ScadFonts.facesForTest = emptyList()
        val dialog = FaceTextDialog(project, face(sides[2].normal, sides[2].corners))
        fun size() = (dialog.textSize.value as Number).toDouble()
        try {
            dialog.text.text = "Some text"
            val centered = size()
            // An den Rand: 3 mm Vorgabe, die Größe passt weiter; ein großer Abstand macht den Text kleiner
            dialog.horizontal.start.isSelected = true
            assertEquals(3.0, dialog.horizontal.distance.value)
            assertEquals(centered, size())
            dialog.horizontal.distance.value = 15.0
            assertTrue("${size()} < $centered", size() < centered)
            assertEquals("left" to "center", dialog.choice().let { it.halign to it.valign })
            assertEquals(-15.0, dialog.choice().x, 1e-6)
            // Anderer Rand behält den Abstand, mittig beginnt bei 0
            dialog.horizontal.end.isSelected = true
            assertEquals(15.0, dialog.choice().x, 1e-6)
            dialog.horizontal.center.isSelected = true
            assertEquals(0.0, dialog.choice().x, 1e-6)
            assertEquals(centered, size())
        } finally {
            Disposer.dispose(dialog.disposable)
            ScadFonts.facesForTest = null
        }
    }

    fun testPositionAndDistance() {
        for (align in FaceText.Align.entries) assertEquals(4.0, FaceText.distance(align, FaceText.position(align, 4.0, 10.0, 60.0), 10.0, 60.0), 1e-9)
        assertEquals(-21.0, FaceText.position(FaceText.Align.START, 4.0, 10.0, 60.0), 1e-9)
        assertEquals(21.0, FaceText.position(FaceText.Align.END, 4.0, 10.0, 60.0), 1e-9)
    }

    /** ⌘Z in der 3D-Ansicht (nicht nur im Editor daneben) nimmt den Text zurück, ⇧⌘Z bringt ihn wieder. */
    fun testUndoFromThePreview() {
        val before = "cube([60, 40, 30]);\n"
        val preview = app.heckit.ide.scadsphere.editor.ScadPreviewEditor(project, myFixture.configureByText("model.scad", before).virtualFile)
        try {
            val after = insert(before, Choice("A", true, 8.0, 0.6))!!
            val actions = com.intellij.openapi.actionSystem.ex.ActionUtil.getActions(preview.viewerForTest)
                .filterIsInstance<app.heckit.ide.scadsphere.editor.ViewerUndoAction>()
            assertEquals(2, actions.size)
            val event = com.intellij.testFramework.TestActionEvent.createTestEvent()
            actions[0].actionPerformed(event)
            assertEquals(before, myFixture.editor.document.text)
            actions[1].actionPerformed(event)
            assertEquals(after, myFixture.editor.document.text)
        } finally {
            Disposer.dispose(preview)
        }
    }

    /** Die Vorschau im Dialog rechnet mit Javas Schrift: Maße wie in OpenSCAD. */
    fun testMeasuresLikeOpenScad() {
        val exe = exe() ?: return
        val font = ScadFonts.load(exe).first { it.family == "Liberation Sans" && it.style == "Regular" }.preview ?: return
        val t = triangles(exe, "linear_extrude(1) text(\"Hello gY\", size = 10);\n")
        val stats = (0..1).map { axis -> (axis until t.size step 3).let { range -> range.maxOf { t[it] } - range.minOf { t[it] } } }
        val bounds = FaceText.bounds("Hello gY", font)
        assertEquals(stats[0], bounds.width * 10, 0.4)
        assertEquals(stats[1], bounds.height * 10, 0.3)
        val face = face(sides[2].normal, sides[2].corners)
        val size = FaceText.fit(face, bounds, 0.0)
        assertTrue("$size", bounds.width * size <= 48 && bounds.height * size <= 18 && size > 5)
        assertTrue(FaceText.fit(face, bounds, 90.0) < size)
    }
}
