package app.heckit.ide.scadsphere.lang

import app.heckit.ide.scadsphere.psi.ScadArgument
import app.heckit.ide.scadsphere.psi.ScadAssignment
import app.heckit.ide.scadsphere.psi.ScadCallExpression
import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.psi.ScadModuleCall
import app.heckit.ide.scadsphere.psi.ScadParameter
import app.heckit.ide.scadsphere.psi.ScadReferenceExpression
import com.intellij.codeInsight.AutoPopupController
import com.intellij.codeInsight.completion.CompletionParameters
import com.intellij.codeInsight.completion.CompletionProvider
import com.intellij.codeInsight.completion.CompletionResultSet
import com.intellij.codeInsight.completion.InsertHandler
import com.intellij.codeInsight.completion.PrefixMatcher
import com.intellij.codeInsight.completion.PrioritizedLookupElement
import com.intellij.codeInsight.completion.impl.CamelHumpMatcher
import com.intellij.codeInsight.editorActions.TypedHandlerDelegate
import com.intellij.codeInsight.lookup.CharFilter
import com.intellij.codeInsight.lookup.Lookup
import com.intellij.codeInsight.lookup.LookupElement
import com.intellij.codeInsight.lookup.LookupElementBuilder
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.psi.util.elementType
import com.intellij.ui.scale.JBUIScale
import com.intellij.util.ProcessingContext
import com.intellij.util.ui.GraphicsUtil
import java.awt.Component
import java.awt.Font
import java.awt.Graphics
import java.awt.Graphics2D
import javax.swing.Icon

/** Was in der Liste steht: Wert für `font` und die Schrift für die Vorschau. */
private data class FontItem(val name: String)

/**
 * Suche in Schriftnamen: Groß- und Kleinschreibung egal, die getippten Wörter dürfen irgendwo im Namen stehen
 * (`hel bold` findet `Helvetica Neue:style=Condensed Bold`). Die Einstellung der IDE verlangt sonst den ersten Buchstaben genau.
 */
private class FontNameMatcher(prefix: String) : PrefixMatcher(prefix) {
    private val words = prefix.split(' ', ':', '=').filter { it.isNotEmpty() }
    private val humps = CamelHumpMatcher(prefix, false)

    override fun prefixMatches(name: String) = words.all { name.contains(it, ignoreCase = true) } || humps.prefixMatches(name)
    override fun isStartMatch(name: String) = name.startsWith(prefix, ignoreCase = true)
    override fun cloneWithPrefix(prefix: String) = FontNameMatcher(prefix)
}

/** Schriftnamen in `font = "…"`: die installierten, in Dateien für MakerWorld die von MakerWorld. */
internal class ScadFontCompletionProvider : CompletionProvider<CompletionParameters>() {
    override fun addCompletions(parameters: CompletionParameters, context: ProcessingContext, result: CompletionResultSet) {
        val literal = parameters.position.parent ?: return
        if (!isFontValue(literal)) return
        val original = parameters.originalFile
        val token = original.findElementAt(parameters.offset - 1)?.takeIf { it.elementType == ScadTypes.STRING } ?: return
        val caret = parameters.offset - token.textRange.startOffset
        val text = token.text
        // Hinter dem schließenden Anführungszeichen ist die Schreibmarke nicht mehr im Text
        val closed = text.length > 1 && text.endsWith('"')
        if (caret < 1 || closed && caret >= text.length) return

        val fonts = result.withPrefixMatcher(FontNameMatcher(text.substring(1, caret)))
        val previews = ScadFonts.faces()
        if (original is ScadFile && MakerWorld.isTargeted(original)) {
            val known = previews.associateBy { ScadFonts.fontName(it.family, it.style).lowercase() }
            for (name in MakerWorld.fontNames) {
                val font = known[name.lowercase()] ?: known["$name:style=regular".lowercase()]
                fonts.addElement(item(name, "MakerWorld", font?.preview, closed))
            }
            return
        }
        for ((family, faces) in previews.groupBy { it.family }) {
            val normal = faces.firstOrNull { it.style.lowercase() in NORMAL } ?: faces.first()
            fonts.addElement(item(ScadFonts.fontName(family), null, normal.preview, closed))
            if (faces.size > 1) for (face in faces) fonts.addElement(item(ScadFonts.fontName(family, face.style), null, face.preview, closed))
        }
    }

    private fun item(name: String, tail: String?, font: Font?, closed: Boolean): LookupElement {
        val builder = LookupElementBuilder.create(FontItem(name), name)
            .withTailText(tail?.let { "  $it" }, true)
            .withTypeText("", font?.let(::FontPreviewIcon), false)
            .withTypeIconRightAligned(true)
            .withInsertHandler(if (closed) REPLACE_REST else null)
        // Familien vor ihren einzelnen Schnitten
        return PrioritizedLookupElement.withPriority(builder, if (":style=" in name) 0.0 else 10.0)
    }

    companion object {
        private val NORMAL = setOf("regular", "normal", "book", "roman", "plain")

        /** Den alten Namen hinter der Schreibmarke bis zum Anführungszeichen ersetzen. */
        private val REPLACE_REST = InsertHandler<LookupElement> { context, _ ->
            val text = context.document.charsSequence
            var end = context.tailOffset
            while (end < text.length && text[end] != '"' && text[end] != '\n') end += if (text[end] == '\\') 2 else 1
            if (end < text.length && text[end] == '"') context.document.deleteString(context.tailOffset, end)
        }

        private val POSITIONS = mapOf("text" to 2, "textmetrics" to 2, "fontmetrics" to 1)

        /** Steht das String-Literal dort, wo eine Schrift gemeint ist? */
        fun isFontValue(literal: PsiElement): Boolean = when (val parent = literal.parent) {
            is ScadArgument -> isFontArgument(parent)
            is ScadParameter -> isFontVariable(parent.name)
            is ScadAssignment -> isFontVariable(parent.name) ||
                ScadMakerWorldInspection.trailingComment(parent)?.text?.removePrefix("//")?.trim() == "font" ||
                isUsedAsFont(parent)
            else -> false
        }

        private fun isFontVariable(name: String?) = name != null && Regex("(^|_)font(_?name|_?family|_?face)?$|Font(Name|Family|Face)?$").containsMatchIn(name)

        private fun isFontArgument(argument: ScadArgument): Boolean {
            argument.argumentName?.let { return isFontVariable(it.text) }
            val owner = argument.parent?.parent
            val name = when (owner) {
                is ScadModuleCall -> owner.moduleName
                is ScadCallExpression -> owner.callee?.text
                else -> null
            }
            val arguments = argument.parent.children.filterIsInstance<ScadArgument>().filter { it.argumentName == null }
            return POSITIONS[name] == arguments.indexOf(argument)
        }

        private fun isUsedAsFont(assignment: ScadAssignment): Boolean {
            val name = assignment.name ?: return false
            return PsiTreeUtil.findChildrenOfType(assignment.containingFile, ScadArgument::class.java)
                .any { (it.value as? ScadReferenceExpression)?.text == name && isFontArgument(it) }
        }
    }
}

/** Kurzes Muster in der Schrift selbst, rechts in der Liste. */
private class FontPreviewIcon(private val font: Font) : Icon {
    override fun getIconWidth() = JBUIScale.scale(72)
    override fun getIconHeight() = JBUIScale.scale(16)

    override fun paintIcon(component: Component?, graphics: Graphics, x: Int, y: Int) {
        // Symbolschriften haben keine Buchstaben
        if (font.canDisplayUpTo(SAMPLE) >= 0) return
        val g = graphics.create(x, y, iconWidth, iconHeight) as Graphics2D
        try {
            GraphicsUtil.setupAntialiasing(g)
            g.color = component?.foreground ?: g.color
            g.font = font.deriveFont(JBUIScale.scale(13f))
            val metrics = g.fontMetrics
            g.drawString(SAMPLE, maxOf(0, iconWidth - metrics.stringWidth(SAMPLE)), (iconHeight - metrics.height) / 2 + metrics.ascent)
        } finally {
            g.dispose()
        }
    }

    private companion object {
        const val SAMPLE = "Abc 123"
    }
}

/** Leerzeichen, `:`, `=` und `-` gehören zum Schriftnamen und schließen die Liste nicht. */
class ScadFontCharFilter : CharFilter() {
    override fun acceptChar(c: Char, prefixLength: Int, lookup: Lookup): Result? {
        if (!lookup.isCompletion || lookup.items.none { it.`object` is FontItem }) return null
        return when {
            c == '"' -> Result.HIDE_LOOKUP
            c >= ' ' -> Result.ADD_TO_PREFIX
            else -> null
        }
    }
}

/** Liste gleich beim öffnenden Anführungszeichen zeigen; an anderen Stellen findet die Vervollständigung nichts. */
class ScadFontTypedHandler : TypedHandlerDelegate() {
    override fun checkAutoPopup(charTyped: Char, project: Project, editor: Editor, file: PsiFile): Result {
        if (charTyped == '"' && file is ScadFile) AutoPopupController.getInstance(project).scheduleAutoPopup(editor)
        return Result.CONTINUE
    }
}
