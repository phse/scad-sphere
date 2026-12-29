package app.heckit.ide.scadsphere.editor

import app.heckit.ide.scadsphere.ScadSphereBundle
import app.heckit.ide.scadsphere.ScadSphereConfigurable
import app.heckit.ide.scadsphere.ScadSphereSettings
import app.heckit.ide.scadsphere.ScadSphereSettings.RenderMode
import app.heckit.ide.scadsphere.customizer.CustomizerPanel
import app.heckit.ide.scadsphere.customizer.CustomizerParameter
import app.heckit.ide.scadsphere.customizer.CustomizerVisibilityListener
import app.heckit.ide.scadsphere.customizer.ParameterSets
import app.heckit.ide.scadsphere.customizer.ScadCustomizer
import app.heckit.ide.scadsphere.customizer.ToggleCustomizerAction
import app.heckit.ide.scadsphere.export.ExportFormat
import app.heckit.ide.scadsphere.export.SplitForPrint
import app.heckit.ide.scadsphere.lang.ScadFileType
import app.heckit.ide.scadsphere.lang.ScadTypes
import app.heckit.ide.scadsphere.psi.ScadFile
import app.heckit.ide.scadsphere.psi.ScadModuleCall
import app.heckit.ide.scadsphere.psi.ScadModuleDeclaration
import app.heckit.ide.scadsphere.customizer.formatNumber
import app.heckit.ide.scadsphere.render.CsgOverlay
import app.heckit.ide.scadsphere.render.OpenScad
import app.heckit.ide.scadsphere.render.OpenScadRender
import app.heckit.ide.scadsphere.render.RenderMessages
import app.heckit.ide.scadsphere.render.RenderResult
import app.heckit.ide.scadsphere.viewer.ModelViewer
import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.ide.BrowserUtil
import com.intellij.openapi.actionSystem.ActionGroup
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.DefaultActionGroup
import com.intellij.openapi.actionSystem.Separator
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.editor.ScrollType
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.components.service
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorPolicy
import com.intellij.openapi.fileEditor.FileEditorProvider
import com.intellij.openapi.fileEditor.FileEditorState
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.fileEditor.TextEditorWithPreview
import com.intellij.openapi.fileEditor.TextEditorWithPreviewProvider
import com.intellij.openapi.fileTypes.FileTypeRegistry
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Computable
import com.intellij.openapi.util.Key
import com.intellij.openapi.util.UserDataHolderBase
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.vfs.newvfs.BulkFileListener
import com.intellij.openapi.vfs.newvfs.events.VFileContentChangeEvent
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiManager
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.ui.EditorNotificationPanel
import com.intellij.ui.OnePixelSplitter
import com.intellij.util.Alarm
import com.intellij.util.concurrency.AppExecutorUtil
import java.awt.event.HierarchyEvent
import java.beans.PropertyChangeListener
import java.io.File
import java.awt.BorderLayout
import javax.swing.JComponent
import javax.swing.JPanel

/**
 * Vorschau einer .scad-Datei: OpenSCAD rechnet im Hintergrund (Text ungespeichert über stdin), das Ergebnis
 * erscheint im 3D-Viewer. Gerechnet wird nur, solange die Vorschau sichtbar ist; der Blickwinkel bleibt erhalten.
 * Rechts daneben der Customizer, sofern die Datei Parameter hat.
 */
class ScadPreviewEditor(private val project: Project, private val file: VirtualFile) : UserDataHolderBase(), FileEditor {
    private val viewer = ModelViewer(this).also { it.fileKey = file.path }
    private val alarm = Alarm(this)
    private val parseAlarm = Alarm(this)
    private val document = FileDocumentManager.getInstance().getDocument(file)
    private val customizer = CustomizerPanel(project, file, this) { onCustomizerChanged() }
    private val splitter = OnePixelSplitter(false, "ScadSphere.Customizer.Proportion", 0.55f).apply {
        firstComponent = viewer.component
        setHonorComponentsMinimumSize(true)
    }

    /** Nur dieses Modul zeigen (Symbol am Zeilenrand): Für die Vorschau wird `!name();` angehängt. */
    var focusModule: String? = null
        private set
    private val focusBanner = EditorNotificationPanel(EditorNotificationPanel.Status.Info).apply {
        isVisible = false
        createActionLabel(ScadSphereBundle.message("preview.module.showAll")) { showModule(null) }
    }
    private val root = JPanel(BorderLayout()).apply {
        add(focusBanner, BorderLayout.NORTH)
        add(splitter, BorderLayout.CENTER)
    }
    /** Beim nächsten Modell die Kamera neu einpassen (anderes Modul gewählt) */
    private var fitNext = false

    @Volatile
    private var current: OpenScadRender? = null
    private var generation = 0
    /** Neu rechnen, sobald die Vorschau sichtbar wird */
    private var dirty = true
    /** Es wird schon ein Modell gezeigt (dann Blickwinkel behalten) */
    private var hasModel = false
    /** Dateien, die der letzte Lauf gelesen hat (include/use/import) */
    private var dependencies: Set<String> = emptySet()

    @Volatile
    private var disposed = false

    /** Animation über `$t`: nur, wenn der Code `$t` verwendet. Bilder je Schritt gemerkt, bis sich etwas ändert. */
    private var animated = false
    private var steps = DEFAULT_STEPS
    private var frame = 0
    private var playing = false
    private val frames = HashMap<Int, RenderResult>()
    private val playAlarm = Alarm(this)

    /** Aufruf an der Schreibmarke des Editors daneben: wird getrennt gerechnet und über dem Modell gezeigt. */
    private var caretOffset = -1
    private val caretAlarm = Alarm(this)
    @Volatile
    private var caretRender: OpenScadRender? = null
    /** Wofür das Overlay gerechnet wurde (Stand des Texts, Stelle des Aufrufs, Werte) */
    private var caretKey: Any? = null
    private var caretShown = false
    /** Änderungsstand des Texts, aus dem das gezeigte Modell stammt */
    private var shownStamp: Long? = null

    val isRendering: Boolean get() = current != null

    internal val viewerForTest: JComponent get() = viewer.component

    /** Die Datei hat Parameter für den Customizer. */
    val hasParameters: Boolean get() = customizer.hasParameters

    init {
        viewer.onNavigate = ::navigate
        viewer.onAction = ::onAction
        viewer.onImage = { saveViewImage(project, file, it) }
        viewer.onGif = { saveViewImage(project, file, it, "gif") }
        viewer.onPillars = { pillars -> PrintFixes.insertPillars(project, file, pillars) }
        viewer.onOrient = { matrix -> PrintFixes.applyOrientation(project, file, matrix) }
        viewer.setPrintActions(pillars = true, orient = "scad")
        // Text auf eine Fläche, Stützsäulen, Drehen: dort zurücknehmen, wo geklickt wurde - und gleich neu rechnen
        installViewerUndo(project, this, viewer) { schedule(0) }
        viewer.onFaceText = ::onFaceText
        updateFaceText()
        viewer.onSplit = { message ->
            val request = SplitForPrint.Request.of(message)
            val exe = OpenScad.executable()
            if (request != null && exe != null) {
                document?.let { FileDocumentManager.getInstance().saveDocument(it) }
                SplitForPrint.createForScad(project, exe, file, ScadCustomizer.defines(project, file), request)
            }
        }
        document?.addDocumentListener(object : DocumentListener {
            override fun documentChanged(event: DocumentEvent) {
                frames.clear()
                if (ScadSphereSettings.renderMode == RenderMode.TYPING) schedule(ScadSphereSettings.renderDelay)
                parseAlarm.cancelAllRequests()
                parseAlarm.addRequest(::parseParameters, PARSE_DELAY)
            }
        }, this)
        val connection = ApplicationManager.getApplication().messageBus.connect(this)
        connection.subscribe(VirtualFileManager.VFS_CHANGES, object : BulkFileListener {
            override fun after(events: List<VFileEvent>) = onFilesChanged(events)
        })
        connection.subscribe(CustomizerVisibilityListener.TOPIC, CustomizerVisibilityListener { updateCustomizerVisibility() })
        viewer.component.addHierarchyListener { event ->
            if (event.changeFlags and HierarchyEvent.SHOWING_CHANGED.toLong() != 0L && viewer.component.isShowing && dirty) schedule(0)
        }
        viewer.onAnimation = ::onAnimation
        parseParameters()
    }

    /** Parameter für den Customizer und die Module der obersten Ebene aus dem (gerade committeten) Code lesen. */
    private fun parseParameters() {
        ReadAction.nonBlocking<Pair<List<CustomizerParameter>, Set<String>>> {
            val psi = PsiManager.getInstance(project).findFile(file) as? ScadFile
            val parameters = psi?.let { ScadCustomizer.parameters(it).map { parsed -> parsed.parameter } }.orEmpty()
            parameters to psi?.children?.filterIsInstance<ScadModuleDeclaration>()?.mapNotNull { it.name }.orEmpty().toSet()
        }
            .withDocumentsCommitted(project)
            .expireWith(this)
            .finishOnUiThread(ModalityState.nonModal()) { (parameters, modules) ->
                // Gewähltes Modul umbenannt oder gelöscht: wieder die ganze Datei
                if (focusModule != null && focusModule !in modules) showModule(null)
                updateAnimated()
                customizer.update(parameters)
                updateCustomizerVisibility()
            }
            .submit(AppExecutorUtil.getAppExecutorService())
    }

    private fun updateCustomizerVisibility() {
        val show = ScadSphereSettings.showCustomizer && customizer.hasParameters
        if (show && splitter.secondComponent == null) splitter.secondComponent = customizer
        else if (!show && splitter.secondComponent != null) splitter.secondComponent = null
        updateTools()
    }

    /** Neu rechnen/Abbrechen und Customizer in der Werkzeugleiste des Viewers. */
    private fun updateTools() = viewer.setTools(isRendering, ScadSphereSettings.showCustomizer, customizer.hasParameters)

    /** Ein Wert im Customizer wurde geändert: neu rechnen (außer „nur auf Knopfdruck“). */
    private fun onCustomizerChanged() {
        if (ScadSphereSettings.renderMode != RenderMode.MANUAL) schedule(CUSTOMIZER_DELAY)
    }

    private fun onFilesChanged(events: List<VFileEvent>) {
        val setsPath = file.parent?.path?.let { "$it/${ParameterSets.fileName(file)}" }
        if (setsPath != null && events.any { it.path == setsPath }) customizer.reloadSets()
        val mode = ScadSphereSettings.renderMode
        if (mode == RenderMode.MANUAL) return
        val changed = events.filterIsInstance<VFileContentChangeEvent>()
        if (changed.isEmpty()) return
        val own = changed.any { it.file == file }
        // Beim Tippen rechnet schon der DocumentListener; gespeichert wird danach nur noch der gleiche Text
        if (own && mode == RenderMode.SAVE) return schedule(0)
        if (changed.any { it.file != file && runCatching { File(it.file.path).canonicalPath }.getOrNull() in dependencies }) schedule(300)
    }

    /** Nur das Modul [name] zeigen bzw. mit null wieder die ganze Datei. */
    fun showModule(name: String?) {
        if (name == focusModule) return
        focusModule = name
        file.putUserData(FOCUS_MODULE, name)
        focusBanner.text = name?.let { ScadSphereBundle.message("preview.module.only", it) } ?: ""
        focusBanner.isVisible = name != null
        root.revalidate()
        updateFaceText()
        fitNext = true
        caretKey = null
        // Symbol am Zeilenrand (zeigen / wieder alles zeigen) auffrischen
        PsiManager.getInstance(project).findFile(file)?.let { DaemonCodeAnalyzer.getInstance(project).restart(it, "SCAD Sphere: module shown in the preview") }
        schedule(0)
    }

    /**
     * „Text auf eine Fläche“ nur für das ganze, stehende Modell: Bei einem einzeln gezeigten Modul oder mitten in einer
     * Animation passen die Koordinaten der Ansicht nicht zur Datei.
     */
    private fun updateFaceText() = viewer.setFaceTextEnabled(focusModule == null && !animated)

    /** Fläche angeklickt: nach dem Text fragen und ihn in die Datei schreiben. */
    private fun onFaceText(point: DoubleArray, normal: DoubleArray, edges: DoubleArray) {
        val doc = document ?: return viewer.clearFaceText()
        // Seit dem gezeigten Stand geändert: Die Fläche liegt vielleicht schon woanders
        if (isRendering || doc.modificationStamp != shownStamp) {
            viewer.clearFaceText()
            FaceText.notify(project, ScadSphereBundle.message("faceText.stale"))
            if (!isRendering) schedule(0)
            return
        }
        val dialog = FaceTextDialog(project, FaceText.Face(point, normal, edges))
        val accepted = dialog.showAndGet()
        viewer.clearFaceText()
        if (!accepted) return
        val inserted = FaceText.insert(project, file, dialog.face, dialog.choice(), ScadCustomizer.defines(project, file).isNotEmpty()) ?: return
        // Zeigt den neuen Code im Editor daneben; bei „nur beim Speichern/auf Knopfdruck“ käme das Modell sonst nicht nach
        project.service<FileEditorManager>().getEditors(file).filterIsInstance<TextEditorWithPreview>().firstOrNull()?.textEditor?.editor?.let { editor ->
            editor.caretModel.moveToOffset(inserted.coerceAtMost(doc.textLength))
            editor.scrollingModel.scrollToCaret(ScrollType.MAKE_VISIBLE)
        }
        schedule(0)
    }

    /** Text für einen Lauf: mit gewähltem Modul immer über stdin (`!` macht den Aufruf zur Wurzel), sonst nur ungespeichert. */
    private fun sourceText(unsaved: Boolean): String? {
        val focus = focusModule ?: return if (unsaved) document?.text else null
        val code = document?.text ?: runCatching { File(file.path).readText() }.getOrNull() ?: ""
        return withoutRoots(code) + focusSuffix(focus)
    }

    /**
     * Eigene `!` der Datei durch Leerzeichen ersetzen (Stellen bleiben gleich): Bei mehreren gewinnt in OpenSCAD die erste,
     * das gewählte Modul käme also nie dran. Nur, wenn der PSI-Stand zum Text passt.
     */
    private fun withoutRoots(code: String): String {
        val doc = document ?: return code
        val manager = PsiDocumentManager.getInstance(project)
        if (!manager.isCommitted(doc) || doc.text != code) return code
        val roots = ApplicationManager.getApplication().runReadAction(Computable {
            val psi = manager.getPsiFile(doc) as? ScadFile ?: return@Computable emptyList<Int>()
            PsiTreeUtil.findChildrenOfType(psi, ScadModuleCall::class.java).mapNotNull { it.node.findChildByType(ScadTypes.NOT)?.startOffset }
        })
        if (roots.isEmpty()) return code
        val chars = code.toCharArray()
        for (offset in roots) if (offset < chars.size && chars[offset] == '!') chars[offset] = ' '
        return String(chars)
    }

    /** Neu rechnen nach [delay] ms (spätere Aufrufe verschieben das). */
    fun schedule(delay: Int) {
        dirty = true
        frames.clear()
        alarm.cancelAllRequests()
        alarm.addRequest({ if (viewer.component.isShowing) render() }, delay)
    }

    /** Sofort neu rechnen (Knopf in der Werkzeugleiste). */
    fun render() {
        frames.clear()
        renderFrame()
    }

    /** Aktuellen Stand rechnen; bei einer Animation den aktuellen Schritt (aus dem Speicher, wenn schon gerechnet). */
    private fun renderFrame() {
        if (animated) frames[frame]?.let { cached ->
            dirty = false
            generation++
            current?.cancel()
            current = null
            viewer.setStatus(null)
            updateTools()
            show(cached, null)
            continuePlaying(cached = true)
            return
        }
        val exe = OpenScad.executable()
        if (exe == null) {
            viewer.showEmpty(ScadSphereBundle.message("preview.notFound"), ScadSphereBundle.message("preview.notFound.settings"), "settings")
            return
        }
        dirty = false
        current?.cancel()
        val render = OpenScadRender(exe)
        current = render
        val run = ++generation
        val unsaved = document != null && FileDocumentManager.getInstance().isDocumentUnsaved(document)
        val text = sourceText(unsaved)
        val stamp = document?.modificationStamp
        val source = File(file.path)
        val step = frame.takeIf { animated }
        val defines = defines()
        viewer.setStatus(ScadSphereBundle.message("preview.rendering"))
        updateTools()
        ApplicationManager.getApplication().executeOnPooledThread {
            val result = runCatching { render.render(source, text, defines, values = ScadSphereSettings.valuesInline) }
            ApplicationManager.getApplication().invokeLater({
                if (run != generation) return@invokeLater
                current = null
                viewer.setStatus(null)
                updateTools()
                result.onSuccess {
                    if (step != null && !it.cancelled && it.bytes != null) frames[step] = it
                    show(it, stamp)
                    if (step != null) continuePlaying(cached = false)
                }.onFailure {
                    stopPlaying()
                    viewer.showEmpty(ScadSphereBundle.message("preview.error", it.message ?: it.javaClass.simpleName), keepModel = hasModel)
                }
            }, { disposed })
        }
    }

    /** Werte für `-D`: Customizer und bei einer Animation der aktuelle Schritt als `$t`. */
    private fun defines(): List<String> =
        ScadCustomizer.defines(project, file) + listOfNotNull(frame.takeIf { animated }?.let { "${'$'}t=${formatNumber(it.toDouble() / steps)}" })

    /** Die Schreibmarke im Editor steht jetzt an [offset]. */
    fun caretMoved(offset: Int) {
        caretOffset = offset
        scheduleCaret()
    }

    private fun scheduleCaret() {
        caretAlarm.cancelAllRequests()
        if (!ScadSphereSettings.caretHighlight) return clearCaret()
        caretAlarm.addRequest(::updateCaret, CARET_DELAY)
    }

    private fun clearCaret() {
        caretRender?.cancel()
        caretRender = null
        caretKey = null
        if (caretShown) viewer.setCaretOverlay(null)
        caretShown = false
    }

    /** Aufruf an der Schreibmarke suchen - nur, wenn das gezeigte Modell zum Text passt. */
    private fun updateCaret() {
        val offset = caretOffset
        if (document == null || offset < 0 || !viewer.component.isShowing || !hasModel || isRendering || document.modificationStamp != shownStamp) return clearCaret()
        ReadAction.nonBlocking<Int?> { (PsiManager.getInstance(project).findFile(file) as? ScadFile)?.let { caretCallStart(it, offset) } }
            .withDocumentsCommitted(project)
            .expireWith(this)
            .finishOnUiThread(ModalityState.nonModal()) { start -> showCaret(start) }
            .submit(AppExecutorUtil.getAppExecutorService())
    }

    /** Aufruf ab [start] getrennt rechnen (CSG-Baum, dann nur dieses Teil) und über dem Modell zeigen. */
    private fun showCaret(start: Int?) {
        val exe = OpenScad.executable()
        if (document == null || start == null || exe == null || isRendering || document.modificationStamp != shownStamp || start > document.textLength) return clearCaret()
        val defines = defines()
        val key = listOf(shownStamp, start, defines, focusModule)
        if (key == caretKey) return
        caretRender?.cancel()
        caretKey = key
        val render = OpenScadRender(exe)
        caretRender = render
        val marked = CsgOverlay.markCall(focusModule?.let { withoutRoots(document.text) + focusSuffix(it) } ?: document.text, start)
        val source = File(file.path)
        ApplicationManager.getApplication().executeOnPooledThread {
            val bytes = runCatching { render.caretOverlay(source, marked, defines) }.getOrNull()
            ApplicationManager.getApplication().invokeLater({
                if (caretRender !== render) return@invokeLater
                caretRender = null
                if (bytes != null || caretShown) viewer.setCaretOverlay(bytes)
                caretShown = bytes != null
            }, { disposed })
        }
    }

    fun expandMessages() = viewer.expandMessages()

    /** Bild und Zustand der Ansicht (MCP-Werkzeug scad_view). */
    fun describeView(image: Int) = viewer.describe(image)

    /** Aufruf an den Viewer (Screenshot-Helfer). */
    fun invokeViewer(function: String, argument: Any?) = viewer.invoke(function, argument)

    fun cancel() {
        stopPlaying()
        generation++
        current?.cancel()
        current = null
        viewer.setStatus(null)
        updateTools()
    }

    private fun show(result: RenderResult, stamp: Long?) {
        if (result.cancelled) return
        if (stamp != null) shownStamp = stamp
        // Ein neues Modell nimmt die Hervorhebung im Viewer mit weg - für den neuen Stand neu suchen
        caretRender?.cancel()
        caretRender = null
        caretKey = null
        if (caretShown) viewer.setCaretOverlay(null)
        caretShown = false
        scheduleCaret()
        dependencies = result.dependencies
        viewer.setMessages(result.messages.filter { it.level != app.heckit.ide.scadsphere.render.RenderMessage.Level.VALUE })
        RenderMessages.getInstance(project).update(this, file, result.messages, stamp)
        val bytes = result.bytes
        when {
            bytes != null -> {
                viewer.showModel(bytes, result.format, keepCamera = hasModel && !fitNext, overlay = result.overlay)
                hasModel = true
                fitNext = false
                file.putUserData(ExportFormat.LAST_RENDER_FORMAT, result.format)
            }
            result.empty -> {
                viewer.showEmpty(ScadSphereBundle.message("preview.empty"))
                hasModel = false
            }
            // Bei Fehlern bleibt das letzte Modell stehen, die Meldungen erscheinen darüber
            !hasModel -> viewer.showEmpty(ScadSphereBundle.message("preview.failed"))
        }
    }

    private fun navigate(path: String?, line: Int) {
        val target = path?.let { LocalFileSystem.getInstance().findFileByPath(it) } ?: file
        OpenFileDescriptor(project, target, (line - 1).coerceAtLeast(0), 0).navigate(true)
    }

    private fun onAction(action: String) {
        when (action) {
            "settings" -> ShowSettingsUtil.getInstance().showSettingsDialog(project, ScadSphereConfigurable::class.java)
            "download" -> BrowserUtil.browse("https://openscad.org/downloads.html")
            "render" -> if (isRendering) cancel() else render()
            "customizer" -> ToggleCustomizerAction.setVisible(!ScadSphereSettings.showCustomizer)
        }
    }

    /** Der Code verwendet `$t` (ohne Kommentare und Zeichenketten): Animationsleiste zeigen. */
    private fun updateAnimated() {
        val now = document?.let { CsgOverlay.usesTime(it.text) } ?: false
        if (now == animated) return
        animated = now
        updateFaceText()
        frames.clear()
        if (!now) stopPlaying()
        frame = 0
        updateAnimation()
        // Ohne Animation rechnet OpenSCAD mit $t = 0 - der erste Schritt ist also schon zu sehen
    }

    private fun updateAnimation() =
        viewer.setAnimation(if (animated) mapOf("frame" to frame, "steps" to steps, "playing" to playing) else null)

    private fun onAnimation(action: String, value: Int?) {
        when (action) {
            "play" -> { playing = true; updateAnimation(); renderFrame() }
            "pause" -> stopPlaying()
            "frame" -> {
                stopPlaying()
                frame = (value ?: 0).coerceIn(0, steps - 1)
                updateAnimation()
                renderFrame()
            }
            "steps" -> {
                val new = (value ?: DEFAULT_STEPS).coerceIn(2, 360)
                if (new == steps) return
                // gleiche Stelle der Animation behalten
                frame = (frame * new / steps).coerceIn(0, new - 1)
                steps = new
                frames.clear()
                updateAnimation()
                renderFrame()
            }
        }
    }

    /** Beim Abspielen den nächsten Schritt holen: gemerkte Bilder im festen Takt, neue so schnell OpenSCAD rechnet. */
    private fun continuePlaying(cached: Boolean) {
        if (!playing) return
        playAlarm.cancelAllRequests()
        playAlarm.addRequest({
            if (!playing || !viewer.component.isShowing) return@addRequest stopPlaying()
            frame = (frame + 1) % steps
            updateAnimation()
            renderFrame()
        }, if (cached) FRAME_MS else 0)
    }

    private fun stopPlaying() {
        playAlarm.cancelAllRequests()
        if (!playing) return
        playing = false
        updateAnimation()
    }

    override fun getComponent(): JComponent = root
    override fun getPreferredFocusedComponent(): JComponent? = null
    override fun getName(): String = ScadSphereBundle.message("editor.preview")
    override fun getFile(): VirtualFile = file
    override fun setState(state: FileEditorState) = Unit
    override fun isModified(): Boolean = false
    override fun isValid(): Boolean = file.isValid
    override fun addPropertyChangeListener(listener: PropertyChangeListener) = Unit
    override fun removePropertyChangeListener(listener: PropertyChangeListener) = Unit

    override fun dispose() {
        disposed = true
        current?.cancel()
        caretRender?.cancel()
        RenderMessages.getInstance(project).clear(this, file)
        if (focusModule != null) file.putUserData(FOCUS_MODULE, null)
    }

    companion object {
        /** In der Vorschau gewähltes Modul der Datei (für das Symbol am Zeilenrand) */
        val FOCUS_MODULE = Key.create<String>("scadsphere.focusModule")

        private fun focusSuffix(module: String) = "\n!$module();\n"

        private const val PARSE_DELAY = 300
        private const val CUSTOMIZER_DELAY = 300
        private const val DEFAULT_STEPS = 24
        private const val FRAME_MS = 100
        private const val CARET_DELAY = 350
    }
}

/**
 * Anfang des Modulaufrufs, in dessen Kopf (Modifikator, Name, Argumente) [offset] liegt - nicht in seinen Kindern,
 * sonst wäre in einem Block immer alles hervorgehoben. `echo`, `assert`, `let` und `each` erzeugen nichts, mit `*` und
 * `!` markierte Aufrufe ändern, was gerechnet wird.
 */
internal fun caretCallStart(file: ScadFile, offset: Int): Int? {
    for (at in listOf(offset, offset - 1)) {
        if (at < 0) continue
        val call = PsiTreeUtil.getParentOfType(file.findElementAt(at), ScadModuleCall::class.java, false) ?: continue
        val name = call.nameElement ?: continue
        val type = name.node.elementType
        if (type != ScadTypes.IDENTIFIER && type != ScadTypes.FOR) continue
        if (call.node.findChildByType(ScadTypes.MUL) != null || call.node.findChildByType(ScadTypes.NOT) != null) continue
        val headEnd = (call.argumentList ?: name).textRange.endOffset
        if (offset in call.textRange.startOffset..headEnd) return call.textRange.startOffset
    }
    return null
}

/** Editor und Vorschau nebeneinander (umschaltbar oben rechts, wie bei Markdown). */
class ScadSplitEditor(editor: TextEditor, val preview: ScadPreviewEditor) : TextEditorWithPreview(
    editor, preview, "OpenSCAD",
    if (ScadSphereSettings.showPreview) Layout.SHOW_EDITOR_AND_PREVIEW else Layout.SHOW_EDITOR,
) {
    init {
        // Die Vorschau hebt den Aufruf an der Schreibmarke hervor
        val caretModel = editor.editor.caretModel
        preview.caretMoved(caretModel.offset)
        caretModel.addCaretListener(object : CaretListener {
            override fun caretPositionChanged(event: CaretEvent) = preview.caretMoved(event.editor.caretModel.offset)
        }, preview)
    }

    override fun createLeftToolbarActionGroup(): ActionGroup {
        val actions = ActionManager.getInstance()
        // Neu rechnen und Customizer stehen in der Leiste des Viewers rechts oben
        return DefaultActionGroup(
            actions.getAction("ScadSphere.Export"), actions.getAction("ScadSphere.OpenInSlicer"), actions.getAction("ScadSphere.OpenInOpenScad"),
            actions.getAction("ScadSphere.RenderTime"),
        )
    }

}

class ScadSplitEditorProvider : TextEditorWithPreviewProvider(ScadPreviewEditorProvider()) {
    override fun createSplitEditor(firstEditor: TextEditor, secondEditor: FileEditor): FileEditor =
        ScadSplitEditor(firstEditor, secondEditor as ScadPreviewEditor)
}

class ScadPreviewEditorProvider : FileEditorProvider, DumbAware {
    override fun accept(project: Project, file: VirtualFile): Boolean = FileTypeRegistry.getInstance().isFileOfType(file, ScadFileType)
    override fun acceptRequiresReadAction(): Boolean = false
    override fun createEditor(project: Project, file: VirtualFile): FileEditor = ScadPreviewEditor(project, file)
    override fun getEditorTypeId(): String = "scadsphere-preview"
    override fun getPolicy(): FileEditorPolicy = FileEditorPolicy.PLACE_AFTER_DEFAULT_EDITOR
}
