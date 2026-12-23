package app.heckit.ide.scadsphere.lang

import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.psi.Namespace
import app.heckit.ide.scadsphere.psi.ScadAssignment
import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.psi.ScadImportStatement
import app.heckit.ide.scadsphere.psi.ScadModuleCall
import app.heckit.ide.scadsphere.psi.ScadReferenceExpression
import app.heckit.ide.scadsphere.psi.ScadResolver
import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.codeInspection.LocalInspectionTool
import com.intellij.codeInspection.LocalQuickFix
import com.intellij.codeInspection.ProblemDescriptor
import com.intellij.codeInspection.ProblemHighlightType
import com.intellij.codeInspection.ProblemsHolder
import com.intellij.ide.util.PropertiesComponent
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.fileTypes.FileTypeRegistry
import com.intellij.openapi.project.DumbAwareToggleAction
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiComment
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiElementVisitor
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiWhiteSpace

/**
 * Was MakerWorlds „Parametric Model Maker“ (OpenSCAD im Browser) anders macht als OpenSCAD am Rechner. Bambu hat dazu
 * keine Doku; Grundlage sind die Release-Beiträge im Bambu-Forum (v0.8.0 Uploads, v0.9.0 Farben, v0.10.0 Platten und
 * Schriften, v1.1.0 Backend), Antworten von Mitarbeitern dort und die Listen, die MakerWorld selbst lädt
 * (`libraries-0.8.0.json`, `fonts-0.8.0.json`). Stand 2026-12-08.
 */
object MakerWorld {
    /** Mitgelieferte Bibliotheken: Ordner (mit `/`) bzw. Datei, wie MakerWorld sie einbindet. */
    val LIBRARIES = listOf("BOSL2/", "KeyV2/", "gridfinity-rebuilt-openscad/", "threads-scad/threads.scad", "ub.scad", "Getriebe.scad", "knurledFinishLib_v2.scad")
    val LIBRARY_NAMES = "BOSL2, UB, KeyV2, gridfinity-rebuilt-openscad, threads-scad, Getriebe, knurledFinishLib_v2"

    /** Hochgeladene Dateien heißen in MakerWorld immer so. */
    val UPLOADS = setOf("default.stl", "default.svg", "default.png")

    /** Schriften in MakerWorlds Schreibweise (`Asap`, `Asap:style=Bold`). */
    val fontNames: List<String> by lazy {
        MakerWorld::class.java.getResourceAsStream("/makerworld/fonts.txt")?.bufferedReader()?.useLines { lines ->
            lines.map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("#") }.toList()
        }.orEmpty()
    }
    private val fonts: Set<String> by lazy { fontNames.map(::normalizeFont).toSet() }
    private val families: Set<String> by lazy { fonts.map { it.substringBefore(':') }.toSet() }

    private fun normalizeFont(name: String) = name.split(':').joinToString(":") { it.trim().replace(Regex("\\s+"), " ") }.lowercase()

    /** Gibt es die Schrift (`Roboto`, `Roboto:style=Bold`) in MakerWorld? */
    fun hasFont(name: String): Boolean {
        val normalized = normalizeFont(name)
        return if (':' in normalized) normalized in fonts else normalized in families
    }

    fun isBundled(path: String): Boolean {
        val clean = path.replace('\\', '/').removePrefix("./")
        return LIBRARIES.any { if (it.endsWith("/")) clean.startsWith(it) else clean == it }
    }

    /** Merkmale, an denen man ein Skript für MakerWorld erkennt. */
    private val MARKERS = Regex("""\bmw_plate_\d+\b|\bmw_assembly_view\b|//\s*(font|color)\s*$|"default\.(stl|svg|png)"""", RegexOption.MULTILINE)

    private fun key(file: VirtualFile) = "scadsphere.makerworld:" + file.path

    fun isMarked(project: Project, file: VirtualFile): Boolean = PropertiesComponent.getInstance(project).getBoolean(key(file), false)

    fun setMarked(project: Project, file: VirtualFile, marked: Boolean) {
        PropertiesComponent.getInstance(project).setValue(key(file), marked, false)
        PsiManager.getInstance(project).findFile(file)?.let { DaemonCodeAnalyzer.getInstance(project).restart(it, "SCAD Sphere: MakerWorld check") }
    }

    /** Für MakerWorld gedacht: von Hand eingeschaltet oder an `mw_plate_1`, `// font`, `"default.stl"` … erkannt. */
    fun isTargeted(file: ScadFile): Boolean {
        val virtualFile = file.originalFile.virtualFile
        if (virtualFile != null && isMarked(file.project, virtualFile)) return true
        return MARKERS.containsMatchIn(file.text)
    }
}

/** Zeigt, was in MakerWorlds Parametric Model Maker nicht geht ([MakerWorld]); nur in Dateien, die dafür gedacht sind. */
class ScadMakerWorldInspection : LocalInspectionTool() {
    override fun buildVisitor(holder: ProblemsHolder, isOnTheFly: Boolean): PsiElementVisitor {
        val file = holder.file as? ScadFile ?: return PsiElementVisitor.EMPTY_VISITOR
        if (!MakerWorld.isTargeted(file)) return PsiElementVisitor.EMPTY_VISITOR
        return object : PsiElementVisitor() {
            /** Je Variable nur eine Meldung, auch wenn sie mehrmals als Farbe/Schrift benutzt wird. */
            private val tagged = HashSet<ScadAssignment>()

            override fun visitElement(element: PsiElement) {
                when (element) {
                    is ScadImportStatement -> library(element)
                    is ScadModuleCall -> call(element)
                }
            }

            override fun visitComment(comment: PsiComment) {
                if (comment.text.startsWith("//") && comment.text.removePrefix("//").trimStart().startsWith("preview[")) {
                    holder.registerProblem(comment, ScadSphereBundle.message("inspection.makerworld.preview"), ProblemHighlightType.LIKE_UNUSED_SYMBOL)
                }
            }

            private fun library(statement: ScadImportStatement) {
                val path = statement.path ?: return
                if (MakerWorld.isBundled(path)) return
                holder.registerProblem(statement, statement.pathRange ?: return, ScadSphereBundle.message("inspection.makerworld.library", path, MakerWorld.LIBRARY_NAMES))
            }

            private fun call(call: ScadModuleCall) {
                val name = call.moduleName ?: return
                when {
                    name == "import" || name == "surface" -> argument(call, "file", 0)?.let { upload(call, it) }
                    name == "text" -> argument(call, "font", 2)?.let { font(it) }
                    name == "color" -> argument(call, "c", 0)?.let { color(it) }
                    name == "mw_assembly_view" || PLATE.matches(name) ->
                        holder.registerProblem(call.nameElement ?: call, ScadSphereBundle.message("inspection.makerworld.plateCall", name), ProblemHighlightType.WEAK_WARNING)
                }
            }

            private fun upload(call: ScadModuleCall, value: PsiElement) {
                val (literal, path) = stringValue(value) ?: return
                if (path.substringAfterLast('/') in MakerWorld.UPLOADS && '/' !in path) return
                val target = if (literal.containingFile == call.containingFile) literal else value
                holder.registerProblem(target, ScadSphereBundle.message("inspection.makerworld.upload", path))
            }

            private fun font(value: PsiElement) {
                val (literal, font) = stringValue(value) ?: return
                if (!MakerWorld.hasFont(font)) holder.registerProblem(literal, ScadSphereBundle.message("inspection.makerworld.font", font))
                // Schrift in einer Variablen auf oberster Ebene: mit `// font` bekommt sie in MakerWorld eine Auswahl
                topLevelAssignment(value)?.let { assignment -> missingTag(assignment, "font") }
            }

            private fun color(value: PsiElement) {
                val assignment = topLevelAssignment(value) ?: return
                val (_, color) = stringValue(value) ?: return
                if (HEX.matches(color)) missingTag(assignment, "color")
            }

            private fun missingTag(assignment: ScadAssignment, tag: String) {
                val comment = trailingComment(assignment)
                if (comment != null && comment.text.removePrefix("//").trim() == tag) return
                if (!tagged.add(assignment)) return
                val fix = if (comment == null) AddTagFix(tag) else null
                val message = ScadSphereBundle.message("inspection.makerworld.tag.$tag", assignment.name ?: "")
                val anchor = assignment.nameIdentifier ?: assignment
                if (fix != null) holder.registerProblem(anchor, message, ProblemHighlightType.WEAK_WARNING, fix)
                else holder.registerProblem(anchor, message, ProblemHighlightType.WEAK_WARNING)
            }
        }
    }

    private class AddTagFix(private val tag: String) : LocalQuickFix {
        override fun getFamilyName(): String = ScadSphereBundle.message("fix.makerworld.tag", tag)

        override fun applyFix(project: Project, descriptor: ProblemDescriptor) {
            val assignment = descriptor.psiElement.parent as? ScadAssignment ?: descriptor.psiElement as? ScadAssignment ?: return
            val file = assignment.containingFile
            val document = PsiDocumentManager.getInstance(project).getDocument(file) ?: return
            val end = assignment.textRange.endOffset
            val lineEnd = document.getLineEndOffset(document.getLineNumber(end))
            // Hinter das Semikolon bzw. ans Zeilenende, wenn danach nur Leerraum kommt
            val rest = document.charsSequence.subSequence(end, lineEnd)
            if (rest.isNotBlank()) return
            document.insertString(end, " // $tag")
            PsiDocumentManager.getInstance(project).commitDocument(document)
        }
    }

    companion object {
        private val PLATE = Regex("""mw_plate_\d+""")
        private val HEX = Regex("""#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})""")

        /** Wert eines Arguments nach Name oder Position. */
        fun argument(call: ScadModuleCall, name: String, position: Int): PsiElement? {
            val arguments = call.arguments
            arguments.firstOrNull { it.argumentName?.text == name }?.let { return it.value }
            return arguments.filter { it.argumentName == null }.getOrNull(position)?.value
        }

        /** Zuweisung auf oberster Ebene, auf die [value] verweist (`font = font_name` → `font_name = "…";`). */
        fun topLevelAssignment(value: PsiElement): ScadAssignment? {
            val reference = value as? ScadReferenceExpression ?: return null
            val name = reference.identifier.text
            return ScadResolver.resolve(reference, name, Namespace.VARIABLE).filterIsInstance<ScadAssignment>()
                .lastOrNull { it.parent is ScadFile }
        }

        /** Text eines String-Literals, direkt oder über eine Variable auf oberster Ebene; mit dem Literal selbst. */
        fun stringValue(value: PsiElement): Pair<PsiElement, String>? {
            val literal = if (value is ScadReferenceExpression) topLevelAssignment(value)?.value ?: return null else value
            val token = literal.node.firstChildNode ?: literal.node
            if (literal.node.elementType != ScadTypes.LITERAL_EXPRESSION || token.elementType != ScadTypes.STRING) return null
            val text = token.text
            if (text.length < 2) return null
            return literal to text.substring(1, text.length - 1).replace("\\\"", "\"").replace("\\\\", "\\")
        }

        /** `// …` hinter der Zuweisung in derselben Zeile. */
        fun trailingComment(assignment: ScadAssignment): PsiComment? {
            var next = assignment.nextSibling
            while (next is PsiWhiteSpace && '\n' !in next.text) next = next.nextSibling
            return next as? PsiComment
        }
    }
}

/** Per Datei einschalten, dass [ScadMakerWorldInspection] auch ohne erkennbare Merkmale prüft. */
class MakerWorldCheckAction : DumbAwareToggleAction(
    ScadSphereBundle.messagePointer("action.makerWorld"), ScadSphereBundle.messagePointer("action.makerWorld.description"), null,
) {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT

    private fun file(e: AnActionEvent): VirtualFile? =
        e.getData(CommonDataKeys.VIRTUAL_FILE)?.takeIf { FileTypeRegistry.getInstance().isFileOfType(it, ScadFileType) }

    override fun update(e: AnActionEvent) {
        super.update(e)
        e.presentation.isEnabledAndVisible = e.project != null && file(e) != null
    }

    override fun isSelected(e: AnActionEvent): Boolean {
        val project = e.project ?: return false
        val file = file(e) ?: return false
        return MakerWorld.isMarked(project, file)
    }

    override fun setSelected(e: AnActionEvent, state: Boolean) {
        val project = e.project ?: return
        val file = file(e) ?: return
        MakerWorld.setMarked(project, file, state)
    }
}
