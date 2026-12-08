package app.heckit.ide.scadsphere.render

import app.heckit.ide.scadsphere.lang.ScadTypes
import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.psi.ScadModuleCall
import app.heckit.ide.scadsphere.psi.ScadModuleDeclaration
import com.intellij.lang.ASTNode
import com.intellij.openapi.util.text.StringUtil
import com.intellij.psi.util.PsiTreeUtil
import java.io.File

/**
 * Wo die Renderzeit hingeht. OpenSCAD misst nur das Ganze, darum rechnet [RenderProfile] Teile einzeln: Für eine
 * Anweisung werden alle ihre Geschwister (und die Geschwister ihrer Eltern) per `*` abgeschaltet, sodass nur sie und
 * die Operationen um sie herum gerechnet werden. Ein Lauf ohne jedes Objekt ([Profile.baseline]: Start, include,
 * Variablen) wird von allen Zeiten abgezogen. Teile, die einen großen Anteil haben, werden weiter aufgeteilt: Blöcke,
 * Zweige von `if` und der Rumpf eines Moduls aus derselben Datei.
 */
object RenderProfile {
    /** Ab diesem Anteil an der Gesamtzeit (und mindestens [MIN_SECONDS]) wird ein Teil weiter aufgeteilt. */
    private const val DRILL_SHARE = 0.1
    private const val MIN_SECONDS = 0.2
    private const val MAX_RUNS = 60
    private const val MAX_DEPTH = 12
    private const val MAX_NODES = 2000

    /** Eine Anweisung, die Geometrie erzeugt: Modulaufruf, `if` oder Block. [disable] schaltet sie ab, eingefügt bei [start]. */
    class Node(val start: Int, val line: Int, val label: String, val disable: String, val children: List<Node>)

    /** Was gemessen werden kann: [text] mit abgeschalteten `!` (Stellen gleich), Anweisungen der obersten Ebene. */
    class Plan(val text: String, val roots: List<Node>)

    /** Gemessene Zeit einer Anweisung (Zeile ab 0) ohne die Grundzeit; [depth] 0 = oberste Ebene. */
    class Entry(val start: Int, val line: Int, val label: String, val seconds: Double, val share: Double, val depth: Int)

    class Profile(
        /** Ganzes Modell ohne Grundzeit */
        val total: Double,
        /** Start, include/use, Variablen der obersten Ebene */
        val baseline: Double,
        val entries: List<Entry>,
        val runs: Int,
        /** Abgebrochen oder nach [MAX_RUNS] Läufen aufgehört */
        val incomplete: Boolean,
    )

    class Failure(val messages: List<RenderMessage>) : Exception()

    /** Plan aus dem PSI der Datei; im Lesezugriff aufrufen. */
    fun plan(file: ScadFile): Plan {
        val text = file.text
        val chars = text.toCharArray()
        // Eigene `!` abschalten: Bei mehreren gewinnt in OpenSCAD die erste, gemessen würde immer nur sie
        for (call in PsiTreeUtil.findChildrenOfType(file, ScadModuleCall::class.java)) {
            call.node.findChildByType(ScadTypes.NOT)?.startOffset?.let { if (it < chars.size && chars[it] == '!') chars[it] = ' ' }
        }
        val modules = file.children.filterIsInstance<ScadModuleDeclaration>().filter { it.name != null }.associateBy { it.name!! }
        val builder = Builder(text, modules)
        return Plan(String(chars), builder.statements(file.node, 0, emptySet()))
    }

    private class Builder(val text: String, val modules: Map<String, ScadModuleDeclaration>) {
        var count = 0

        fun statements(container: ASTNode, depth: Int, onPath: Set<String>): List<Node> {
            if (depth > MAX_DEPTH) return emptyList()
            val result = mutableListOf<Node>()
            var child = container.firstChildNode
            while (child != null) {
                node(child, depth, onPath)?.let { result += it }
                child = child.treeNext
            }
            return result
        }

        /** Einzelne Anweisung (z. B. Rumpf eines Moduls ohne Klammern) als Liste. */
        fun single(statement: ASTNode, depth: Int, onPath: Set<String>): List<Node> =
            if (statement.elementType == ScadTypes.BLOCK) statements(statement, depth, onPath) else listOfNotNull(node(statement, depth, onPath))

        fun node(statement: ASTNode, depth: Int, onPath: Set<String>): Node? {
            if (count >= MAX_NODES) return null
            return when (statement.elementType) {
                ScadTypes.MODULE_CALL -> call(statement, depth, onPath)
                ScadTypes.IF_STATEMENT -> {
                    count++
                    val branches = branches(statement).flatMap { single(it, depth + 1, onPath) }
                    Node(statement.startOffset, line(statement.startOffset), head(statement), "*", branches)
                }
                ScadTypes.BLOCK -> {
                    count++
                    Node(statement.startOffset, line(statement.startOffset), "{ … }", "*union()", statements(statement, depth + 1, onPath))
                }
                else -> null
            }
        }

        private fun call(statement: ASTNode, depth: Int, onPath: Set<String>): Node? {
            val call = statement.psi as? ScadModuleCall ?: return null
            // Schon abgeschaltet oder Hintergrund (%): wird nicht gerechnet
            if (statement.findChildByType(ScadTypes.MUL) != null || statement.findChildByType(ScadTypes.MOD) != null) return null
            val name = call.moduleName
            // echo/assert ohne Kinder erzeugen nichts
            if ((name == "echo" || name == "assert") && statement.findChildByType(ScadTypes.EMPTY_STATEMENT) != null) return null
            count++
            return Node(statement.startOffset, line(statement.startOffset), head(statement), "*", inner(statement, depth + 1, onPath))
        }

        /**
         * Was in einem Aufruf steckt: Bei einer Kette (`translate() rotate() difference() { … }`) die Anweisungen im
         * Block am Ende, bei einem Modul aus dieser Datei die Anweisungen in seinem Rumpf.
         */
        private fun inner(statement: ASTNode, depth: Int, onPath: Set<String>): List<Node> {
            var current = statement
            while (true) {
                val name = (current.psi as? ScadModuleCall)?.moduleName
                val module = name?.let { modules[it] }
                if (module != null && name !in onPath) {
                    val body = module.node.lastChildNode?.let { last -> generateSequence(last) { it.treePrev }.firstOrNull { it.elementType in BODY } }
                    return body?.let { single(it, depth, onPath + name) }.orEmpty()
                }
                val next = generateSequence(current.firstChildNode) { it.treeNext }.firstOrNull { it.elementType in BODY } ?: return emptyList()
                when (next.elementType) {
                    ScadTypes.MODULE_CALL -> current = next
                    ScadTypes.BLOCK -> return statements(next, depth, onPath)
                    ScadTypes.IF_STATEMENT -> return branches(next).flatMap { single(it, depth, onPath) }
                    else -> return emptyList()
                }
            }
        }

        private fun branches(statement: ASTNode): List<ASTNode> =
            generateSequence(statement.firstChildNode) { it.treeNext }.filter { it.elementType in BODY }.toList()

        /** Kopf der Anweisung für die Anzeige: bis zum Block bzw. Kind, gekürzt. */
        private fun head(statement: ASTNode): String {
            val end = generateSequence(statement.firstChildNode) { it.treeNext }.firstOrNull { it.elementType in BODY }?.startOffset
                ?: statement.textRange.endOffset
            val raw = text.substring(statement.startOffset, end).replace(Regex("\\s+"), " ").trim().trimStart('#', '!', ' ').removeSuffix(";").trimEnd()
            return StringUtil.shortenTextWithEllipsis(raw, 40, 0)
        }

        private fun line(offset: Int): Int = StringUtil.offsetToLineNumber(text, offset)

        companion object {
            val BODY = setOf(ScadTypes.MODULE_CALL, ScadTypes.BLOCK, ScadTypes.IF_STATEMENT)
        }
    }

    /** Fortschritt für die Anzeige: bisherige Ergebnisse und die Zeile, die gerade gerechnet wird. */
    fun interface Listener {
        fun update(entries: List<Entry>, total: Double, measuring: Node?, runs: Int)
    }

    /**
     * Misst [plan] mit [render]. [defines] wie in der Vorschau. Wirft [Failure], wenn schon das ganze Modell nicht
     * oder nur mit Fehlern rechnet. Hört bei [cancelled] auf und liefert, was bis dahin gemessen ist.
     */
    fun measure(render: OpenScadRender, file: File, plan: Plan, defines: List<String>, cancelled: () -> Boolean, listener: Listener? = null): Profile {
        var runs = 0
        var flat = false
        fun source(disabled: Collection<Node>): String {
            val builder = StringBuilder(plan.text)
            for (node in disabled.sortedByDescending { it.start }) builder.insert(node.start, node.disable)
            return builder.toString()
        }
        fun time(disabled: Collection<Node>): OpenScadRender.TimedRun {
            runs++
            return render.timed(file, source(disabled), defines, flat)
        }

        var full = time(emptyList())
        if (!full.produced && full.output.any { it.contains("top level object is not a 3D object") }) {
            flat = true
            full = time(emptyList())
        }
        // Auch mit Ergebnis: Nach einem ERROR (z. B. assert als Anweisung) rechnet OpenSCAD weiter, gemessen würde ein anderes Modell
        val errors = OpenScadRender.parseMessages(full.output, file).filter { it.level == RenderMessage.Level.ERROR }
        if (!full.produced || errors.isNotEmpty()) throw Failure(errors)
        val baseline = if (plan.roots.isEmpty()) 0.0 else time(plan.roots).seconds
        val total = (full.seconds - baseline).coerceAtLeast(0.0)
        val entries = mutableListOf<Entry>()
        var incomplete = false
        val threshold = maxOf(MIN_SECONDS, total * DRILL_SHARE)

        fun add(node: Node, seconds: Double, depth: Int) {
            // Läufe schwanken: Ein Teil allein kann etwas länger brauchen als das ganze Modell - nie über 100 %
            val capped = if (total > 0) minOf(seconds, total) else seconds
            entries += Entry(node.start, node.line, node.label, capped, if (total > 0) capped / total else 0.0, depth)
        }

        fun level(children: List<Node>, disabled: Set<Node>, parentSeconds: Double, parentLine: Int, depth: Int) {
            val measured = mutableListOf<Pair<Node, Double>>()
            if (children.size == 1) {
                // Allein in seinem Block: kostet so viel wie das Ganze darum, kein eigener Lauf
                val only = children[0]
                if (only.line != parentLine) add(only, parentSeconds, depth)
                measured += only to parentSeconds
            } else {
                for (child in children) {
                    if (cancelled() || runs >= MAX_RUNS) { incomplete = true; return }
                    listener?.update(entries.toList(), total, child, runs)
                    val run = time(disabled + children.filter { it !== child })
                    if (!run.produced && run.exitCode != 0 && run.output.none { EMPTY.containsMatchIn(it) }) continue
                    val seconds = (run.seconds - baseline).coerceAtLeast(0.0)
                    add(child, seconds, depth)
                    measured += child to seconds
                }
            }
            listener?.update(entries.toList(), total, null, runs)
            for ((child, seconds) in measured.sortedByDescending { it.second }) {
                if (seconds < threshold || child.children.isEmpty()) continue
                if (cancelled() || runs >= MAX_RUNS) { incomplete = true; return }
                level(child.children, disabled + children.filter { it !== child }, seconds, child.line, depth + 1)
            }
        }

        level(plan.roots, emptySet(), total, -1, 0)
        return Profile(total, baseline, entries, runs, incomplete)
    }

    /**
     * Der eigentliche Verursacher: der am tiefsten gemessene Teil mit mindestens 40 % - nicht nur der Modulaufruf auf
     * oberster Ebene, in dem er steckt. Sonst der langsamste.
     */
    fun culprit(profile: Profile): Entry? =
        profile.entries.filter { it.share >= 0.4 }.maxWithOrNull(compareBy<Entry> { it.depth }.thenBy { it.seconds })
            ?: profile.entries.maxByOrNull { it.seconds }

    private val EMPTY = Regex("""top level object is empty""", RegexOption.IGNORE_CASE)

    /** `2.4 s`, `0.35 s`, `< 0.05 s`, `1:12 min`. */
    fun seconds(value: Double): String = when {
        value < 0.05 -> "< 0.05 s"
        value < 1 -> String.format(java.util.Locale.ROOT, "%.2f s", value)
        value < 60 -> String.format(java.util.Locale.ROOT, "%.1f s", value)
        else -> String.format(java.util.Locale.ROOT, "%d:%02d min", value.toInt() / 60, value.toInt() % 60)
    }

    /** Text am Zeilenende: `⏱ 2.4 s · 61 %`. */
    fun label(entry: Entry): String {
        val percent = (entry.share * 100).let { if (it >= 1) "${Math.round(it)} %" else "< 1 %" }
        return "⏱ ${seconds(entry.seconds)} · $percent"
    }
}
