package app.heckit.ide.scadsphere.render

import com.intellij.openapi.components.Service
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.RangeMarker
import com.intellij.openapi.project.Project
import java.util.concurrent.ConcurrentHashMap

/**
 * Gemessene Renderzeiten ([RenderProfile]) je Datei, für die Anzeige am Zeilenende. Sie gelten nur für den Text, der
 * gemessen wurde: Nach der ersten Änderung fallen sie weg, sonst stünden alte Zahlen an geändertem Code.
 */
@Service(Service.Level.PROJECT)
class RenderTimes(private val project: Project) {
    class Marked(val entry: RenderProfile.Entry, val marker: RangeMarker)

    /** [measuring]: Zeile (ab 0), die gerade gerechnet wird; null, wenn fertig. */
    class FileTimes(val stamp: Long, val total: Double, val entries: List<Marked>, val measuring: Int?)

    private val byPath = ConcurrentHashMap<String, FileTimes>()

    /** Zwischenstand oder Ergebnis für [document] (gemessen beim Stand [stamp]); auf dem EDT aufrufen. */
    fun update(path: String, document: Document, stamp: Long, total: Double, entries: List<RenderProfile.Entry>, measuring: Int?) {
        if (document.modificationStamp != stamp) return clear(path, document)
        val marked = entries.filter { it.start < document.textLength }.map { Marked(it, document.createRangeMarker(it.start, it.start)) }
        byPath.put(path, FileTimes(stamp, total, marked, measuring))?.entries?.forEach { it.marker.dispose() }
        repaint(document)
    }

    fun clear(path: String, document: Document?) {
        byPath.remove(path)?.entries?.forEach { it.marker.dispose() }
        document?.let { repaint(it) }
    }

    /** Zeiten für [path], solange der Text noch der gemessene ist. */
    fun forFile(path: String, document: Document): FileTimes? {
        val times = byPath[path] ?: return null
        if (times.stamp != document.modificationStamp) {
            byPath.remove(path)?.entries?.forEach { it.marker.dispose() }
            return null
        }
        return times
    }

    fun has(path: String): Boolean = byPath.containsKey(path)

    private fun repaint(document: Document) {
        EditorFactory.getInstance().getEditors(document, project).forEach { it.contentComponent.repaint() }
    }

    companion object {
        fun getInstance(project: Project): RenderTimes = project.getService(RenderTimes::class.java)
    }
}
