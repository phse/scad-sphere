package app.heckit.ide.scadsphere

import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.render.OpenScad
import app.heckit.ide.scadsphere.render.OpenScadRender
import app.heckit.ide.scadsphere.render.RenderProfile
import com.intellij.openapi.util.io.FileUtil
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import java.io.File

/** Renderzeit je Zeile: Plan aus dem PSI und eine Messung mit dem installierten OpenSCAD (sonst übersprungen). */
class RenderProfileTest : BasePlatformTestCase() {
    private fun plan(code: String): RenderProfile.Plan = RenderProfile.plan(myFixture.configureByText("p.scad", code) as ScadFile)

    private fun describe(nodes: List<RenderProfile.Node>): String =
        nodes.joinToString(", ") { node -> "${node.line + 1}:${node.label}" + if (node.children.isEmpty()) "" else " [${describe(node.children)}]" }

    fun testPlanFollowsBlocksBranchesAndModules() {
        val plan = plan(
            """
            include <x.scad>
            size = 4;
            module part(r) {
                cube(r);
                if (r > 2) sphere(r);
                else { cylinder(r = r); }
            }
            translate([1, 0, 0]) rotate(5) difference() {
                part(3);
                *cube(9);
                %sphere(9);
            }
            echo("no geometry");
            !cube(1);
            """.trimIndent(),
        )
        assertEquals(
            "8:translate([1, 0, 0]) [9:part(3) [4:cube(r), 5:if (r > 2) [5:sphere(r), 6:cylinder(r = r)]]], 14:cube(1)",
            describe(plan.roots),
        )
        // Eigenes `!` abgeschaltet, sonst würde immer nur dieser Teil gerechnet
        assertTrue(plan.text.endsWith(" cube(1);"))
    }

    fun testRecursiveModuleStops() {
        val plan = plan("module r(n) { cube(n); if (n > 0) r(n - 1); }\nr(3);\n")
        assertEquals("2:r(3) [1:cube(n), 1:if (n > 0) [1:r(n - 1)]]", describe(plan.roots))
    }

    fun testMeasureFindsTheSlowPart() {
        val exe = OpenScad.detect() ?: return println("OpenSCAD not found, skipping")
        val dir = FileUtil.createTempDirectory("scadsphere-profile", null, true)
        try {
            val code = """
                function slow(n) = n <= 0 ? 0 : slow(n - 1) + sin(n);
                module heavy() { cube(1 + 0 * [for (i = [0:2500]) slow(400)][0]); }
                module main() {
                    cube(5);
                    translate([10, 0, 0]) heavy();
                    translate([0, 10, 0]) sphere(2);
                }
                main();
            """.trimIndent()
            val file = File(dir, "slow.scad").apply { writeText(code) }
            val plan = plan(code)
            val profile = RenderProfile.measure(OpenScadRender(exe), file, plan, emptyList(), cancelled = { false })
            val lines = profile.entries.associate { it.line + 1 to it.seconds }
            assertTrue("total ${profile.total}", profile.total > 0.2)
            assertTrue("entries $lines", lines.keys.containsAll(listOf(4, 5, 6)))
            assertTrue("heavy part ${lines[5]} vs cube ${lines[4]}", lines.getValue(5) > 3 * lines.getValue(4))
            // Der Verursacher ist die Zeile im Modul, nicht der Aufruf darum
            assertEquals(2, RenderProfile.culprit(profile)!!.line + 1)
        } finally {
            FileUtil.delete(dir)
        }
    }
}
