package app.heckit.ide.scadsphere.editor

import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.customizer.ScadCustomizer
import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.render.OpenScad
import app.heckit.ide.scadsphere.render.OpenScadRender
import app.heckit.ide.scadsphere.render.RenderProfile
import app.heckit.ide.scadsphere.render.RenderTimes
import com.intellij.icons.AllIcons
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.DumbAwareAction
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Computable
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiDocumentManager
import java.io.File

/**
 * Misst, wie lange die Teile des Modells beim Rendern brauchen ([RenderProfile]), und zeigt die Zeiten am Ende der
 * Zeilen. Für langsame Modelle mit viel `minkowski`/`hull`: Wo lohnt sich `$fn` kleiner oder ein `render()`?
 */
class RenderTimeAction : DumbAwareAction(
    ScadSphereBundle.messagePointer("action.renderTime"), ScadSphereBundle.messagePointer("action.renderTime.description"), AllIcons.Actions.Profile,
) {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null && e.scadFile() != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val file = e.scadFile() ?: return
        val document = FileDocumentManager.getInstance().getDocument(file) ?: return
        measure(project, file, document)
    }

    companion object {
        /** Datei, die gerade gemessen wird - ein zweiter Start bricht nur den Hinweis ab. */
        private val running = java.util.Collections.newSetFromMap(java.util.concurrent.ConcurrentHashMap<String, Boolean>())

        fun measure(project: Project, file: VirtualFile, document: Document) {
            val exe = OpenScad.executable() ?: return notFound(project)
            if (!running.add(file.path)) return notify(project, ScadSphereBundle.message("renderTime.running"), NotificationType.INFORMATION)
            PsiDocumentManager.getInstance(project).commitDocument(document)
            val stamp = document.modificationStamp
            val plan = ApplicationManager.getApplication().runReadAction(Computable<RenderProfile.Plan?> {
                (PsiDocumentManager.getInstance(project).getPsiFile(document) as? ScadFile)?.let { RenderProfile.plan(it) }
            })
            if (plan == null) { running.remove(file.path); return }
            val defines = ScadCustomizer.defines(project, file)
            val times = RenderTimes.getInstance(project)
            times.clear(file.path, document)
            object : Task.Backgroundable(project, ScadSphereBundle.message("renderTime.progress", file.name), true) {
                private var profile: RenderProfile.Profile? = null
                private var failure: RenderProfile.Failure? = null
                private val render = OpenScadRender(exe)

                override fun run(indicator: ProgressIndicator) {
                    indicator.isIndeterminate = true
                    indicator.text2 = ScadSphereBundle.message("renderTime.whole")
                    try {
                        profile = RenderProfile.measure(render, File(file.path), plan, defines, cancelled = {
                            if (indicator.isCanceled) render.cancel()
                            indicator.isCanceled
                        }) { entries, total, measuring, runs ->
                            indicator.text2 = measuring?.let { ScadSphereBundle.message("renderTime.measuring", it.line + 1, it.label, runs) }
                            ApplicationManager.getApplication().invokeLater {
                                if (!project.isDisposed) times.update(file.path, document, stamp, total, entries, measuring?.line)
                            }
                        }
                    } catch (error: RenderProfile.Failure) {
                        failure = error
                    }
                }

                override fun onFinished() {
                    running.remove(file.path)
                }

                override fun onSuccess() {
                    failure?.let { error ->
                        val first = error.messages.firstOrNull()
                        val detail = first?.let { it.text + (it.line?.let { line -> " (" + ScadSphereBundle.message("renderTime.line", line) + ")" } ?: "") } ?: ""
                        return notify(project, ScadSphereBundle.message("renderTime.failed", detail), NotificationType.WARNING)
                    }
                    val result = profile ?: return
                    times.update(file.path, document, stamp, result.total, result.entries, null)
                    report(project, file, document, result)
                }

                override fun onCancel() {
                    // Bisher Gemessenes bleibt stehen, nur der Hinweis „wird gerechnet“ verschwindet
                    times.forFile(file.path, document)?.let { current ->
                        times.update(file.path, document, stamp, current.total, current.entries.map { it.entry }, null)
                    }
                }
            }.queue()
        }

        private fun report(project: Project, file: VirtualFile, document: Document, profile: RenderProfile.Profile) {
            val culprit = RenderProfile.culprit(profile)
            val text = buildString {
                append(ScadSphereBundle.message("renderTime.total", file.name, RenderProfile.seconds(profile.total), profile.runs))
                culprit?.let { append("<br>").append(ScadSphereBundle.message("renderTime.slowest", it.line + 1, escape(it.label), RenderProfile.seconds(it.seconds), Math.round(it.share * 100))) }
                append("<br>").append(ScadSphereBundle.message("renderTime.baseline", RenderProfile.seconds(profile.baseline)))
                if (profile.incomplete) append("<br>").append(ScadSphereBundle.message("renderTime.incomplete"))
            }
            NotificationGroupManager.getInstance().getNotificationGroup(NOTIFICATIONS)
                .createNotification(ScadSphereBundle.message("renderTime.title"), text, NotificationType.INFORMATION)
                .addAction(NotificationAction.createSimpleExpiring(ScadSphereBundle.message("renderTime.clear")) {
                    RenderTimes.getInstance(project).clear(file.path, document)
                })
                .addAction(NotificationAction.createSimple(ScadSphereBundle.message("renderTime.again")) {
                    measure(project, file, document)
                })
                .notify(project)
        }

        private fun escape(text: String) = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    }
}
