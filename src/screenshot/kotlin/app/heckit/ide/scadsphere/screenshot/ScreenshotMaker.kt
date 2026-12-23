package app.heckit.ide.scadsphere.screenshot

import app.heckit.ide.scadsphere.ScadFileStates
import app.heckit.ide.scadsphere.ScadSphereSettings
import app.heckit.ide.scadsphere.customizer.CustomizerVisibilityListener
import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.editor.ScadSplitEditor
import app.heckit.ide.scadsphere.export.ExportDialog
import app.heckit.ide.scadsphere.export.ExportFormat
import app.heckit.ide.scadsphere.render.OpenScad
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.ide.ui.LafManager
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.TextEditorWithPreview
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.guessProjectDir
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.openapi.wm.WindowManager
import com.intellij.openapi.wm.ex.ToolWindowEx
import java.awt.image.BufferedImage
import java.io.File
import javax.imageio.ImageIO
import javax.swing.JFrame

/**
 * Erzeugt Screenshots in der Sandbox-IDE (./gradlew runIde -Pscreenshots=...). Zeichnet den Frame selbst in ein
 * Bild, braucht also keine Bildschirmaufnahme-Rechte. Welche Dateien, steht in marketplace/screenshots.txt
 * (bzw. `screenshots.txt` im Projekt bei -PscreenshotProject), je Zeile
 * `bildname: pfad [dark] [preview|editor] [messages] [nocustomizer] [customizerbottom] [set:name=wert …] [export:stl] [section:x:0.5[:flip]] [measure:[angle:|diameter:|hole:|area:]x,y,z;x,y,z] [up:y] [select:teil] [transform] [caret:text] [module:name] [print] [view:below] [keep] [dimensions] [split] [rendertime] [problems] [complete:text]` (`set:` ändert
 * Customizer-Werte, `keep` behält die Messung, `dimensions` zeigt die Maße, `split` teilt am Schnitt und nimmt die erzeugte
 * Datei auf, `export:` nimmt zusätzlich den Export-Dialog für das Format auf, als `bildname-dialog.png`).
 * Ist nur in Builds mit -Pscreenshots enthalten.
 */
object ScreenshotMaker {
    private const val SCALE = 2.0
    private val log = logger<ScreenshotMaker>()

    @JvmStatic
    fun start(project: Project, dir: String) {
        val out = File(dir).apply { mkdirs() }
        Thread({
            try {
                run(project, out)
            } catch (e: Throwable) {
                log.error("Screenshots failed", e)
            }
        }, "SCAD Sphere screenshots").start()
    }

    private fun run(project: Project, out: File) {
        val frame = edt { WindowManager.getInstance().getFrame(project) } ?: error("no frame")
        val laf = LafManager.getInstance()
        val previousTheme = laf.currentUIThemeLookAndFeel
        val base = edt { project.guessProjectDir() } ?: error("no project dir")
        val stepsFile = System.getProperty("scadsphere.screenshotSteps")?.let(::File) ?: File(base.path, "screenshots.txt")
        val steps = stepsFile.takeIf { it.isFile }?.readLines()
            ?.map { it.trim() }?.filter { it.isNotEmpty() && !it.startsWith("#") } ?: error("$stepsFile missing")
        edt {
            frame.extendedState = JFrame.NORMAL
            frame.setBounds(60, 40, 1280, 860)
            // Projektbaum schmal für mehr Platz im Editor
            (ToolWindowManager.getInstance(project).getToolWindow("Project") as? ToolWindowEx)?.let { window ->
                window.stretchWidth(260 - window.component.width)
            }
        }
        Thread.sleep(3000)
        for (step in steps) {
            val name = step.substringBefore(':').trim()
            val words = step.substringAfter(':').trim().split(Regex("\\s+"))
            val path = words.first()
            val dark = "dark" in words
            val layout = when {
                "preview" in words -> TextEditorWithPreview.Layout.SHOW_PREVIEW
                "editor" in words -> TextEditorWithPreview.Layout.SHOW_EDITOR
                else -> TextEditorWithPreview.Layout.SHOW_EDITOR_AND_PREVIEW
            }
            val file = edt { base.findFileByRelativePath(path) } ?: error("$path missing")
            val overrides = words.filter { it.startsWith("set:") }.associate { it.removePrefix("set:").substringBefore('=') to it.substringAfter('=') }
            edt {
                ScadSphereSettings.showCustomizer = "nocustomizer" !in words
                ApplicationManager.getApplication().messageBus.syncPublisher(CustomizerVisibilityListener.TOPIC).changed()
                ScadFileStates.of(project).setCustomizer(file, overrides, null, null)
                theme(laf, dark)
                // up:y bzw. up:x: Achse oben für Mesh-Dateien (wie vom Nutzer im Viewer gewählt)
                words.firstOrNull { it.startsWith("up:") }?.let {
                    com.intellij.ide.util.PropertiesComponent.getInstance().setValue("scadsphere.upAxis.${file.path}", it.removePrefix("up:"), "z")
                }
                // Nur die Datei des Schritts offen (auch kein „What's New“)
                FileEditorManager.getInstance(project).openFiles.forEach { FileEditorManager.getInstance(project).closeFile(it) }
                FileEditorManager.getInstance(project).openFile(file, true)
                FileEditorManager.getInstance(project).getEditors(file).filterIsInstance<ScadSplitEditor>().firstOrNull()?.setLayout(layout)
            }
            Thread.sleep(if (file.extension == "scad") 9000 else 5000)
            if ("customizerbottom" in words) {
                edt {
                    val preview = FileEditorManager.getInstance(project).getEditors(file).filterIsInstance<ScadSplitEditor>().firstOrNull()?.preview
                    val scroll = preview?.component?.let { com.intellij.util.ui.UIUtil.findComponentsOfType(it, javax.swing.JScrollPane::class.java) }?.lastOrNull()
                    scroll?.verticalScrollBar?.let { it.value = it.maximum }
                }
                Thread.sleep(500)
            }
            // section:x:0.5[:flip] und measure:x,y,z;x,y,z stellen den Viewer ein
            val section = words.firstOrNull { it.startsWith("section:") }?.split(':')
            // measure:angle:… bzw. measure:diameter:… nehmen drei Punkte, ohne Art ist es der Abstand
            val measureWord = words.firstOrNull { it.startsWith("measure:") }?.removePrefix("measure:")
            val measureMode = measureWord?.substringBefore(':', "")?.takeIf { it == "angle" || it == "diameter" || it == "hole" || it == "area" } ?: "distance"
            val measure = measureWord?.removePrefix("$measureMode:")
                ?.split(';')?.map { point -> point.split(',').map { it.toDouble() } }
            if (section != null || measure != null) {
                edt {
                    // Vorschau einer .scad-Datei oder Viewer einer Modelldatei
                    val editors = FileEditorManager.getInstance(project).getEditors(file)
                    val invoke: (String, Any?) -> Unit = { function, argument ->
                        editors.filterIsInstance<ScadSplitEditor>().firstOrNull()?.preview?.invokeViewer(function, argument)
                            ?: editors.filterIsInstance<app.heckit.ide.scadsphere.editor.ModelFileEditor>().firstOrNull()?.invokeViewer(function, argument)
                    }
                    section?.let { invoke("setSection", mapOf("axis" to it[1], "fraction" to it[2].toDouble(), "flip" to (it.getOrNull(3) == "flip"))) }
                    measure?.let { invoke("setMeasure", mapOf("mode" to measureMode, "points" to it)) }
                }
                Thread.sleep(800)
            }
            // select:teil und transform stellen den Viewer einer Modelldatei ein
            val selectPart = words.firstOrNull { it.startsWith("select:") }?.removePrefix("select:")
            if (selectPart != null || "transform" in words) {
                edt {
                    val editor = FileEditorManager.getInstance(project).getEditors(file).filterIsInstance<app.heckit.ide.scadsphere.editor.ModelFileEditor>().firstOrNull()
                    selectPart?.let { editor?.invokeViewer("selectPart", it) }
                    if ("transform" in words) editor?.invokeViewer("openTransform", listOf("origin", "move", "rotate", "scale"))
                }
                Thread.sleep(800)
            }
            // module:name zeigt nur dieses Modul (wie das Symbol am Zeilenrand), print öffnet die Druckprüfung, view:… die Ansicht
            words.firstOrNull { it.startsWith("module:") }?.removePrefix("module:")?.let { module ->
                edt { FileEditorManager.getInstance(project).getEditors(file).filterIsInstance<ScadSplitEditor>().firstOrNull()?.preview?.showModule(module) }
                Thread.sleep(8000)
            }
            val view = words.firstOrNull { it.startsWith("view:") }?.removePrefix("view:")
            if ("print" in words || view != null) {
                edt {
                    val editors = FileEditorManager.getInstance(project).getEditors(file)
                    val invoke: (String, Any?) -> Unit = { function, argument ->
                        editors.filterIsInstance<ScadSplitEditor>().firstOrNull()?.preview?.invokeViewer(function, argument)
                            ?: editors.filterIsInstance<app.heckit.ide.scadsphere.editor.ModelFileEditor>().firstOrNull()?.invokeViewer(function, argument)
                    }
                    if ("print" in words) invoke("setPrint", true)
                    view?.let { invoke("fit", it) }
                }
                Thread.sleep(1500)
            }
            // keep behält die Messung im Bild, dimensions zeigt die Maße des Modells
            if ("keep" in words || "dimensions" in words) {
                edt {
                    if ("keep" in words) {
                        invokeViewer(project, file, "keepMeasure", null)
                        invokeViewer(project, file, "setMeasure", false)
                    }
                    if ("dimensions" in words) {
                        invokeViewer(project, file, "setDimensions", true)
                        invokeViewer(project, file, "fit", null)
                    }
                }
                Thread.sleep(800)
            }
            // call:funktion oder call:funktion=json ruft window.scadSphere.funktion(json) im Viewer auf (mehrere nacheinander)
            val calls = words.filter { it.startsWith("call:") }.map { it.removePrefix("call:") }
            if (calls.isNotEmpty()) {
                for (call in calls) {
                    val function = call.substringBefore('=')
                    val argument = call.substringAfter('=', "").takeIf { it.isNotEmpty() }?.let { com.google.gson.JsonParser.parseString(it) }
                    edt { invokeViewer(project, file, function, argument) }
                    Thread.sleep(1500)
                }
            }
            // split: wie die Schere im Schnitt-Feld - das Plugin legt <name>-split.scad an und öffnet sie
            var shotFile = file
            if ("split" in words) {
                edt { invokeViewer(project, file, "requestSplit", null) }
                val deadline = System.currentTimeMillis() + 30_000
                while (System.currentTimeMillis() < deadline) {
                    val selected = edt { FileEditorManager.getInstance(project).selectedFiles.firstOrNull { it.name.startsWith("${file.nameWithoutExtension}-split") } }
                    if (selected != null) { shotFile = selected; break }
                    Thread.sleep(500)
                }
                check(shotFile != file) { "split file not opened" }
                Thread.sleep(12000)
            }
            // caret:text setzt die Schreibmarke auf das erste Vorkommen von text (hebt den Aufruf in der Vorschau hervor)
            words.firstOrNull { it.startsWith("caret:") }?.removePrefix("caret:")?.let { needle ->
                edt {
                    val editor = FileEditorManager.getInstance(project).getEditors(file).filterIsInstance<ScadSplitEditor>().firstOrNull()?.textEditor?.editor
                    val offset = editor?.document?.text?.indexOf(needle) ?: -1
                    if (editor != null && offset >= 0) {
                        editor.caretModel.moveToOffset(offset + 1)
                        editor.scrollingModel.scrollToCaret(com.intellij.openapi.editor.ScrollType.CENTER)
                    }
                }
                Thread.sleep(4000)
            }
            // rendertime: wie „Measure Render Time“ - wartet, bis alle Zeiten an den Zeilen stehen
            if ("rendertime" in words) {
                val document = edt { com.intellij.openapi.fileEditor.FileDocumentManager.getInstance().getDocument(file) } ?: error("no document")
                edt { app.heckit.ide.scadsphere.editor.RenderTimeAction.measure(project, file, document) }
                val times = app.heckit.ide.scadsphere.render.RenderTimes.getInstance(project)
                val deadline = System.currentTimeMillis() + 120_000
                Thread.sleep(2000)
                while (System.currentTimeMillis() < deadline) {
                    val current = edt { times.forFile(file.path, document) }
                    if (current != null && current.measuring == null && current.entries.isNotEmpty()) break
                    Thread.sleep(500)
                }
                Thread.sleep(1500)
            }
            // complete:text öffnet die Vervollständigung hinter dem ersten Vorkommen von text (`_` steht für ein Leerzeichen)
            words.firstOrNull { it.startsWith("complete:") }?.removePrefix("complete:")?.replace('_', ' ')?.let { needle ->
                edt {
                    val editor = FileEditorManager.getInstance(project).getEditors(file).filterIsInstance<ScadSplitEditor>().first().textEditor.editor
                    editor.caretModel.moveToOffset(editor.document.text.indexOf(needle) + needle.length)
                    editor.contentComponent.requestFocusInWindow()
                    com.intellij.codeInsight.completion.CodeCompletionHandlerBase(com.intellij.codeInsight.completion.CompletionType.BASIC).invokeCompletion(project, editor)
                }
                Thread.sleep(5000)
                val lookup = edt { com.intellij.codeInsight.lookup.LookupManager.getInstance(project).activeLookup }
                log.warn("SCAD Sphere: completion ${if (lookup == null) "not shown" else "with ${lookup.items.size} items"}")
            }
            // problems: Problems-Fenster mit den Meldungen der Datei
            if ("problems" in words) {
                edt { ToolWindowManager.getInstance(project).getToolWindow("Problems View")?.show() }
                Thread.sleep(3000)
            }
            if ("messages" in words) {
                edt { FileEditorManager.getInstance(project).getEditors(file).filterIsInstance<ScadSplitEditor>().firstOrNull()?.preview?.expandMessages() }
                Thread.sleep(800)
            }
            // Hinweise (z. B. „Split created“) nicht im Bild
            edt {
                com.intellij.notification.NotificationsManager.getNotificationsManager()
                    .getNotificationsOfType(com.intellij.notification.Notification::class.java, project).forEach { it.expire() }
            }
            Thread.sleep(500)
            shot(frame.rootPane, File(out, "$name.png"), edt { com.intellij.codeInsight.lookup.LookupManager.getInstance(project).activeLookup as? com.intellij.codeInsight.lookup.impl.LookupImpl }?.component)
            // Maße sind eine gespeicherte Ansichtsoption - für die folgenden Bilder wieder aus
            if ("dimensions" in words) edt { invokeViewer(project, file, "setDimensions", false) }
            words.firstOrNull { it.startsWith("export:") }?.let { word ->
                val format = ExportFormat.byExtension(word.removePrefix("export:")) ?: error("$word: unknown format")
                val features = OpenScad.features(OpenScad.executable() ?: error("OpenSCAD missing"))
                val dialog = edt {
                    ExportDialog(
                        project, format, ScadSphereBundle.message("export.dialog.title", format.label), ScadSphereBundle.message("export.dialog.ok"),
                        java.io.File(base.path, "${file.nameWithoutExtension}.${format.extension}"), emptyList(), format.choices(features),
                        ScadSphereBundle.message("export.dialog.customizer", overrides.size),
                    ).also { it.isModal = false; it.show() }
                }
                Thread.sleep(1000)
                shot((dialog.window as javax.swing.RootPaneContainer).rootPane, File(out, "$name-dialog.png"))
                edt { dialog.close(DialogWrapper.CANCEL_EXIT_CODE) }
            }
            edt {
                if ("problems" in words) ToolWindowManager.getInstance(project).getToolWindow("Problems View")?.hide()
                FileEditorManager.getInstance(project).closeFile(file)
                if (shotFile != file) FileEditorManager.getInstance(project).closeFile(shotFile)
            }
            Thread.sleep(800)
        }
        edt {
            previousTheme?.let { laf.setCurrentLookAndFeel(it, false); laf.updateUI() }
            ScadSphereSettings.showCustomizer = true
        }
        log.warn("SCAD Sphere: screenshots written to $out")
    }

    /** Funktion im Viewer der Vorschau einer .scad-Datei oder einer Modelldatei aufrufen. */
    private fun invokeViewer(project: Project, file: com.intellij.openapi.vfs.VirtualFile, function: String, argument: Any?) {
        val editors = FileEditorManager.getInstance(project).getEditors(file)
        editors.filterIsInstance<ScadSplitEditor>().firstOrNull()?.preview?.invokeViewer(function, argument)
            ?: editors.filterIsInstance<app.heckit.ide.scadsphere.editor.ModelFileEditor>().firstOrNull()?.invokeViewer(function, argument)
    }

    private fun theme(laf: LafManager, dark: Boolean) {
        if (laf.currentUIThemeLookAndFeel?.isDark == dark) return
        val target = laf.installedThemes.firstOrNull { it.isDark == dark } ?: return
        laf.setCurrentLookAndFeel(target, false)
        laf.updateUI()
    }

    /** [popup]: Liste in einem eigenen Fenster, wird an ihrer Stelle über das Frame-Bild gemalt. */
    private fun shot(root: javax.swing.JRootPane, file: File, popup: javax.swing.JComponent? = null) = edt {
        val image = BufferedImage((root.width * SCALE).toInt(), (root.height * SCALE).toInt(), BufferedImage.TYPE_INT_ARGB)
        val g = image.createGraphics()
        g.scale(SCALE, SCALE)
        root.paint(g)
        if (popup != null && popup.isShowing && popup.rootPane != root) {
            val origin = root.locationOnScreen
            val place = popup.locationOnScreen
            g.translate(place.x - origin.x, place.y - origin.y)
            popup.paint(g)
        }
        g.dispose()
        ImageIO.write(image, "png", file)
    }

    private fun <T> edt(block: () -> T): T {
        var result: Result<T>? = null
        ApplicationManager.getApplication().invokeAndWait { result = runCatching(block) }
        return result!!.getOrThrow()
    }
}
