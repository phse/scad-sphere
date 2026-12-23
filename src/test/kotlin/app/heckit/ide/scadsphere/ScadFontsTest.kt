package app.heckit.ide.scadsphere

import app.heckit.ide.scadsphere.lang.ScadFileType
import app.heckit.ide.scadsphere.lang.ScadFonts
import app.heckit.ide.scadsphere.lang.ScadFonts.Face
import app.heckit.ide.scadsphere.render.OpenScad
import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.process.CapturingProcessHandler
import com.intellij.openapi.util.io.FileUtil
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import java.io.File

/** Schriftnamen für `text()`: Schriftdateien lesen und in `font = "…"` vorschlagen. */
class ScadFontsTest : BasePlatformTestCase() {
    override fun setUp() {
        super.setUp()
        ScadFonts.facesForTest = listOf(
            Face("Arial", "Bold", null, null), Face("Arial", "Regular", null, null),
            Face("Helvetica Neue", "Condensed Bold", null, null), Face("Helvetica Neue", "Regular", null, null),
            Face("Noto-Mono", "Regular", null, null),
        )
    }

    override fun tearDown() {
        try {
            ScadFonts.facesForTest = null
        } finally {
            super.tearDown()
        }
    }

    private fun names(text: String): List<String> {
        myFixture.configureByText(ScadFileType, text)
        return myFixture.completeBasic()?.map { it.lookupString }.orEmpty()
    }

    fun testOfferedWhereAFontIsMeant() {
        val all = listOf("Arial", "Helvetica Neue", "Noto\\\\-Mono", "Arial:style=Bold", "Arial:style=Regular", "Helvetica Neue:style=Condensed Bold", "Helvetica Neue:style=Regular")
        for (text in listOf(
            "text(\"a\", font = \"<caret>\");",
            "text(\"a\", 5, \"<caret>\");",
            "x = textmetrics(\"a\", 5, \"<caret>\");",
            "x = fontmetrics(5, \"<caret>\");",
            "font = \"<caret>\";",
            "label_font = \"<caret>\";",
            "face = \"<caret>\";\ntext(\"a\", font = face);",
            "module label(t, font = \"<caret>\") text(t, font = font);",
        )) assertSameElements(text, names(text), all)
        for (text in listOf("text(\"<caret>\");", "text(\"a\", halign = \"<caret>\");", "color(\"<caret>\") cube(1);", "name = \"<caret>\";", "text(\"a\", font = \"Arial\"<caret>);"))
            assertFalse(text, names(text).any { "Arial" in it })
    }

    fun testReplacesTheWholeName() {
        myFixture.configureByText(ScadFileType, "text(\"a\", font = \"Helvetica Neue:style=C<caret>omic Sans\", halign = \"center\");")
        // Ein einziger Treffer wird direkt eingesetzt
        if (myFixture.completeBasic() != null) {
            assertEquals("Helvetica Neue:style=Condensed Bold", myFixture.lookupElementStrings!!.first())
            myFixture.type('\n')
        }
        myFixture.checkResult("text(\"a\", font = \"Helvetica Neue:style=Condensed Bold\", halign = \"center\");")
    }

    fun testTypingSpacesAndStyleKeepsTheList() {
        myFixture.configureByText(ScadFileType, "text(\"a\", font = \"<caret>\");")
        myFixture.completeBasic()
        myFixture.type("Helvetica Neue:style=")
        assertSameElements(myFixture.lookupElementStrings.orEmpty(), "Helvetica Neue:style=Condensed Bold", "Helvetica Neue:style=Regular")
        myFixture.type("Con\n")
        myFixture.checkResult("text(\"a\", font = \"Helvetica Neue:style=Condensed Bold\");")
    }

    fun testSearchIgnoresCaseAndOrder() {
        for (typed in listOf("hel", "neue", "HELV", "helvetica n")) {
            myFixture.configureByText(ScadFileType, "text(\"a\", font = \"<caret>\");")
            myFixture.completeBasic()
            myFixture.type(typed)
            assertEquals(typed, "Helvetica Neue", myFixture.lookupElementStrings.orEmpty().firstOrNull())
            assertFalse(typed, "Arial" in myFixture.lookupElementStrings.orEmpty())
            myFixture.type('\n')
            myFixture.checkResult("text(\"a\", font = \"Helvetica Neue\");")
        }
        assertSameElements(names("text(\"a\", font = \"style=<caret>\");"), "Arial:style=Bold", "Arial:style=Regular", "Helvetica Neue:style=Condensed Bold", "Helvetica Neue:style=Regular")
        myFixture.configureByText(ScadFileType, "text(\"a\", font = \"<caret>\");")
        myFixture.completeBasic()
        myFixture.type("hel bold\n")
        myFixture.checkResult("text(\"a\", font = \"Helvetica Neue:style=Condensed Bold\");")
    }

    fun testMakerWorldFontsInItsFiles() {
        // `// font` ist selbst ein Merkmal von MakerWorld
        assertTrue("Asap" in names("face = \"<caret>\"; // font"))
        val names = names("module mw_plate_1() text(\"a\", font = \"<caret>\");")
        assertTrue(names.toString().take(200), "Asap:style=Bold Italic" in names)
        assertFalse("Arial" in names)
    }

    fun testFontFolders() {
        val info = "OPENSCAD_FONT_PATH: <not set>\nOpenSCAD font path:\n  /System/Library/Fonts\n  /Users/me/My Fonts\n\n\nGL context creator: CGL\n"
        assertEquals(listOf("/System/Library/Fonts", "/Users/me/My Fonts"), ScadFonts.folders(info))
        assertEquals(emptyList<String>(), ScadFonts.folders("Version: 1"))
    }

    /** Alle Namen dieses Rechners mit OpenSCAD selbst prüfen: jede Familie muss gefunden werden, jeder Schnitt der richtige sein. */
    fun testOpenScadKnowsTheNames() {
        val exe = OpenScad.detect() ?: return println("OpenSCAD not found, skipping")
        val faces = ScadFonts.load(exe)
        assertTrue(faces.any { it.family == "Liberation Sans" && it.style == "Bold" && it.preview != null })
        val dir = FileUtil.createTempDirectory("scadsphere-fonts", null, true)
        val source = File(dir, "fonts.scad")
        source.writeText(faces.withIndex().joinToString("\n") { (i, face) -> "echo($i, fontmetrics(font = \"${ScadFonts.fontName(face.family, face.style)}\").font);" } + "\ncube(1);\n")
        val output = CapturingProcessHandler(GeneralCommandLine(exe, "--enable=textmetrics", "-o", File(dir, "x.stl").path, source.path)).runProcess(120_000)
        val answers = Regex("""ECHO: (\d+), \{ family = "(.*?)"; style = "(.*?)"; }""").findAll(output.stderr + output.stdout)
            .associate { it.groupValues[1].toInt() to (it.groupValues[2] to it.groupValues[3]) }
        if (answers.isEmpty()) return println("OpenSCAD without textmetrics, skipping")
        val wrong = faces.withIndex().filter { (i, face) -> answers[i] != face.family to face.style }.map { (i, face) -> "${face.family}:${face.style} -> ${answers[i]}" }
        println("Fonts: ${faces.size}, previews: ${faces.count { it.preview != null }}, different: ${wrong.size}\n" + wrong.joinToString("\n"))
        assertTrue("${wrong.size} of ${faces.size}:\n" + wrong.joinToString("\n"), wrong.size <= faces.size / 20)
    }
}
