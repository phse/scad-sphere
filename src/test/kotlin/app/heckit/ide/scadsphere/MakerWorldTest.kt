package app.heckit.ide.scadsphere

import app.heckit.ide.scadsphere.lang.MakerWorld
import app.heckit.ide.scadsphere.lang.ScadFileType
import app.heckit.ide.scadsphere.lang.ScadMakerWorldInspection
import com.intellij.testFramework.fixtures.BasePlatformTestCase

/** Prüfung für MakerWorlds Parametric Model Maker. */
class MakerWorldTest : BasePlatformTestCase() {
    override fun setUp() {
        super.setUp()
        myFixture.enableInspections(ScadMakerWorldInspection())
    }

    private fun check(text: String) {
        // Sonst meldet der Annotator „File not found“ für die Bibliotheken
        for (path in listOf("BOSL2/std.scad", "parts/helpers.scad", "helpers.scad")) myFixture.addFileToProject(path, "")
        myFixture.configureByText(ScadFileType, text)
        myFixture.checkHighlighting(true, false, true)
    }

    fun testFontsAndLibraries() {
        assertTrue(MakerWorld.hasFont("Roboto"))
        assertTrue(MakerWorld.hasFont("liberation sans"))
        assertTrue(MakerWorld.hasFont("Asap:style=Bold Italic"))
        assertFalse(MakerWorld.hasFont("Asap:style=Wide"))
        assertFalse(MakerWorld.hasFont("Comic Sans MS"))
        assertTrue(MakerWorld.isBundled("BOSL2/std.scad"))
        assertTrue(MakerWorld.isBundled("threads-scad/threads.scad"))
        assertFalse(MakerWorld.isBundled("threads.scad"))
        assertFalse(MakerWorld.isBundled("parts/helpers.scad"))
    }

    fun testChecks() = check(
        """
        include <BOSL2/std.scad>
        use <<warning descr="MakerWorld cannot include ‘parts/helpers.scad’: only its own libraries are there (BOSL2, UB, KeyV2, gridfinity-rebuilt-openscad, threads-scad, Getriebe, knurledFinishLib_v2). Copy what you need into this file.">parts/helpers.scad</warning>>
        label = "Hi";
        <weak_warning descr="Add // font after ‘font_name’ so that MakerWorld offers a font picker for it">font_name</weak_warning> = <warning descr="MakerWorld does not have the font ‘Comic Sans MS’.">"Comic Sans MS"</warning>;
        body = "#2F80ED"; // color
        <weak_warning descr="Add // color after ‘accent’ so that MakerWorld offers a color picker for it">accent</weak_warning> = "#F2994A";
        logo = "default.svg";
        // preview[view:south]
        module mw_plate_1() {
            color(body) linear_extrude(2) text(label, font = font_name);
            color(accent) linear_extrude(1) import(logo);
            color(accent) cube(1);
            import(<warning descr="MakerWorld does not have ‘knob.stl’: uploaded files are always called default.stl, default.svg or default.png.">"knob.stl"</warning>);
            text("x", 5, "Roboto:style=Bold");
        }
        <weak_warning descr="MakerWorld calls mw_plate_1() itself to build the output - call a module of your own here instead">mw_plate_1</weak_warning>();
        """.trimIndent().replace("// preview[view:south]", "<warning descr=\"MakerWorld ignores // preview[…] comments\">// preview[view:south]</warning>"),
    )

    fun testOnlyFilesMeantForMakerWorld() = check("use <helpers.scad>\nimport(\"knob.stl\");\ntext(\"a\", font = \"Comic Sans MS\");\n")

    fun testAddTagFix() {
        myFixture.configureByText(ScadFileType, "logo = \"default.svg\";\nfont_<caret>name = \"Roboto\";\ntext(\"a\", font = font_name);\n")
        myFixture.launchAction(myFixture.findSingleIntention("Add // font"))
        myFixture.checkResult("logo = \"default.svg\";\nfont_name = \"Roboto\"; // font\ntext(\"a\", font = font_name);\n")
    }
}
