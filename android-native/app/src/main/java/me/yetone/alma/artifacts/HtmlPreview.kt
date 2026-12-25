// An HTML file from the workspace, rendered as a page. The agent's
// generated pages (artifacts mode writes index.html + style.css + script.js)
// used to open as highlighted source only: there was no way to see the
// page on the phone. The page loads from a private https origin whose
// every request is answered with the workspace file at that path, read
// from the Mac through the same files-binary endpoint the preview already
// uses, so relative stylesheets, scripts, images and fetch() resolve the
// way they do in the desktop preview, direct or through the relay.

package me.yetone.alma.artifacts

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import me.yetone.alma.design.ContentUnavailable
import me.yetone.alma.design.UnavailableActionButton
import me.yetone.alma.networking.AlmaApi
import me.yetone.alma.networking.ApiError

/** Serves workspace files under [HtmlPreview.HOST]. */
object HtmlPreview {
    /** Replaces the page's viewport tag, or adds one (iOS WorkspacePageView.desktopViewport). */
    const val DESKTOP_VIEWPORT = "(function(){var m=document.querySelector('meta[name=viewport]');" +
        "if(!m){m=document.createElement('meta');m.name='viewport';(document.head||document.documentElement).appendChild(m);}" +
        "m.setAttribute('content','width=1280');})();"

    private val androidUaRe = Regex("\\([^)]*Android[^)]*\\)")
    private val winDriveSlashRe = Regex("^[A-Za-z]:/")

    /** A desktop browser's user agent from the WebView's own: no "Mobile", no Android device. */
    fun desktopUserAgent(ua: String): String =
        ua.replace(androidUaRe, "(X11; Linux x86_64)").replace(" Mobile", "")

    const val HOST = "alma-workspace.local"

    /** The page's URL: the workspace-relative path under the private origin. */
    fun url(path: String): String =
        Uri.Builder().scheme("https").authority(HOST).path("/" + path.trimStart('/')).build().toString()

    /**
     * The file a request asks for when the page is the computer's own file
     * outside any workspace (a reply's link to `/Users/me/out/report.html`):
     * the absolute path the URL spells, its assets beside it.
     */
    fun absolutePath(url: Uri): String? {
        val rel = workspacePath(url) ?: return null
        return if (winDriveSlashRe.containsMatchIn(rel)) rel else "/$rel"
    }

    /**
     * Whether [page], the computer's own file outside any workspace, may load
     * [path]: only what sits in the page's folder or below it (the desktop's
     * absPageURL rule). Without it a downloaded page could read any file of
     * the computer and send it off. Hidden files and folders below the page
     * (`.ssh`, `.env`) stay closed too, and a page at the top of a drive
     * reaches only its neighbours.
     */
    fun besidePage(path: String, page: String): Boolean {
        val file = path.replace('\\', '/')
        // As a request spells it: a link's `//` and `/./` are gone from the URL.
        val self = page.replace('\\', '/').split('/').filterIndexed { i, part -> i == 0 || (part.isNotEmpty() && part != ".") }.joinToString("/")
        if (file == self) return true
        val folder = self.substringBeforeLast('/', "")
        // Windows paths don't tell case apart; the letter a link was written with may differ.
        if (!file.startsWith("$folder/", ignoreCase = winDriveSlashRe.containsMatchIn(self))) return false
        val below = file.substring(folder.length + 1).split('/')
        if (below.any { it.isEmpty() || it.startsWith('.') }) return false
        return below.size == 1 || (folder.isNotEmpty() && !folder.endsWith(':'))
    }

    /**
     * The workspace-relative path a request on the private origin asks for,
     * or null for any other URL. `..` segments are already resolved by the
     * URL parser; a path still climbing out is refused here too (the Mac
     * refuses it as well).
     */
    fun workspacePath(url: Uri): String? {
        if (url.scheme != "https" || url.host != HOST) return null
        val segments = url.pathSegments ?: return null
        if (segments.isEmpty() || segments.any { it == ".." || it == "." }) return null
        return segments.joinToString("/")
    }

    /** What the bytes are, by extension: module scripts and stylesheets are refused under a wrong type. */
    fun mimeType(path: String): String = when (FileKind.pathExtension(path).lowercase()) {
        "html", "htm" -> "text/html"
        "js", "mjs", "cjs" -> "text/javascript"
        "css" -> "text/css"
        "json", "map" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "avif" -> "image/avif"
        "ico" -> "image/x-icon"
        "wasm" -> "application/wasm"
        "woff" -> "font/woff"
        "woff2" -> "font/woff2"
        "ttf" -> "font/ttf"
        "otf" -> "font/otf"
        "mp4" -> "video/mp4"
        "webm" -> "video/webm"
        "mp3" -> "audio/mpeg"
        "wav" -> "audio/wav"
        "txt", "md", "csv" -> "text/plain"
        "xml" -> "application/xml"
        else -> android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(FileKind.pathExtension(path).lowercase())
            ?: "application/octet-stream"
    }

    /**
     * An SVG on its own lays out at its intrinsic size from the top-left
     * corner, often far wider than the phone; framed in a page it fits the
     * screen, centred, and still zooms.
     */
    fun svgFrame(name: String): String {
        val src = Uri.encode(name)
        return "<!doctype html><html><head><meta charset=\"utf-8\">" +
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
            "<style>html,body{margin:0;height:100%;background:#fff}" +
            "body{display:flex;align-items:center;justify-content:center}" +
            "img{max-width:100%;max-height:100%;object-fit:contain}</style></head>" +
            "<body><img src=\"$src\"></body></html>"
    }

    /**
     * The page scrolls itself. In the workspace sheet, the sheet's own drag
     * (and the swipe-back edge) took every vertical drag past the slop and
     * cancelled it in the page, so a long page never moved (Discord: "无法
     * 下拉滚动"). The sheet still drags by its bar.
     */
    @SuppressLint("ClickableViewAccessibility")
    fun keepDrags(web: WebView) {
        web.setOnTouchListener { v, e ->
            if (e.actionMasked == android.view.MotionEvent.ACTION_DOWN) v.parent?.requestDisallowInterceptTouchEvent(true)
            false
        }
    }

    fun isTextual(mime: String): Boolean =
        mime.startsWith("text/") || mime == "application/json" || mime == "application/xml" || mime == "image/svg+xml"
}

/** Where the client reads from; swapped in place when the binding changes. [page] is the shown file when it is outside any workspace. */
private class WorkspaceTarget(@Volatile var api: AlmaApi?, @Volatile var workspaceId: String?, @Volatile var page: String? = null)

private class HtmlPreviewClient(
    private val target: WorkspaceTarget,
    private val onGone: () -> Unit,
    /** The page itself could not be read: shown as an error, not a blank page. */
    private val onPageFailed: (String) -> Unit,
    /** Laid out as on a computer: the page's viewport tag gives way to a 1280-wide one. */
    private val desktop: Boolean = false,
) : WebViewClient() {
    override fun onPageFinished(view: WebView, url: String?) {
        if (desktop) view.evaluateJavascript(HtmlPreview.DESKTOP_VIEWPORT, null)
    }

    /**
     * The renderer died (memory pressure, or the page crashed it). Unless
     * every WebView it served answers true, Android kills the app with it;
     * this view is unusable now, so the host builds a new one.
     */
    override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail?): Boolean {
        onGone()
        return true
    }

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (url.host != HtmlPreview.HOST) return null // CDN scripts and the like go to the network.
        val page = target.page
        val absolute = page != null
        val path = (if (absolute) HtmlPreview.absolutePath(url) else HtmlPreview.workspacePath(url)) ?: return status(403, "Forbidden")
        if (page != null && !HtmlPreview.besidePage(path, page)) {
            if (request.isForMainFrame) view.post { onPageFailed("This file is outside the page's folder.") }
            return status(403, "Forbidden")
        }
        val api = target.api
        val wid = target.workspaceId
        if (api == null || (wid == null && !absolute)) return status(503, "Service Unavailable")
        // Called on a WebView worker thread, never the main one.
        return try {
            // Bounded: a request the link never answers left the page blank for good.
            val bytes = runBlocking(Dispatchers.IO) {
                withTimeout(60_000) { if (absolute) api.absoluteFileBytes(path) else api.fileBytes(wid!!, path) }
            }
            val mime = HtmlPreview.mimeType(path)
            WebResourceResponse(
                mime, if (HtmlPreview.isTextual(mime)) "utf-8" else null, 200, "OK",
                // No Access-Control-Allow-Origin: a frame from another site must not read these files.
                mapOf("Cache-Control" to "no-store"),
                bytes.inputStream(),
            )
        } catch (e: ApiError) {
            if (request.isForMainFrame) view.post { onPageFailed(e.message ?: "HTTP ${e.status}") }
            if (e.status == 404) status(404, "Not Found") else status(502, "Bad Gateway")
        } catch (e: Throwable) {
            if (request.isForMainFrame) view.post { onPageFailed(me.yetone.alma.support.ErrorText.of(e, e.toString())) }
            status(502, "Bad Gateway")
        }
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
        if (request.isForMainFrame && request.url.host == HtmlPreview.HOST) onPageFailed(error.description?.toString() ?: "The page didn't load.")
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url
        // Links between the workspace's own pages stay in the preview.
        if (url.host == HtmlPreview.HOST) return false
        // Everything else (an external site, mailto:) leaves for the app that opens it.
        if (request.isForMainFrame) {
            runCatching { view.context.startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            return true
        }
        return false
    }

    private fun status(code: Int, reason: String) =
        WebResourceResponse("text/plain", "utf-8", code, reason, emptyMap(), "".byteInputStream())
}

/**
 * [path] rendered as a page. [revision] changes when the Mac reports the
 * file rewritten, and the page reloads.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun HtmlDocumentView(ws: WorkspaceModel, path: String, revision: Int, modifier: Modifier = Modifier, desktop: Boolean = false) {
    val target = remember { WorkspaceTarget(ws.api, ws.workspaceId) }
    target.api = ws.api
    target.workspaceId = ws.workspaceId
    target.page = path.takeIf { WorkspaceLinks.isAbsolute(it) }
    val url = HtmlPreview.url(path)
    // What the view last loaded, so recompositions only reload on a change.
    // Bumped when the renderer dies: a fresh WebView replaces the dead one.
    var generation by remember { mutableIntStateOf(0) }
    /** Renderer deaths in a row: a page that kills it every time gets an error, not an endless blank reload. */
    var crashes by remember(path) { mutableIntStateOf(0) }
    var pageError by remember(path, revision) { mutableStateOf<String?>(null) }
    pageError?.let { err ->
        Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            ContentUnavailable("Couldn't open", "doc.questionmark", err) {
                UnavailableActionButton("Try Again") { pageError = null; crashes = 0; generation++ }
            }
        }
        return
    }
    key(generation, desktop) {
    val loaded = remember { arrayOfNulls<Any>(2) }
    AndroidView(
        modifier = modifier.fillMaxSize(),
        factory = { ctx ->
            WebView(ctx).apply {
                // A page with no background of its own is drawn on white, as in a browser.
                setBackgroundColor(AndroidColor.WHITE)
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                // A page without a viewport tag lays out at desktop width and fits the screen.
                settings.useWideViewPort = true
                settings.loadWithOverviewMode = true
                settings.builtInZoomControls = true
                settings.displayZoomControls = false
                // Laid out as on a computer (Discord: EC): a desktop user
                // agent and a 1280-wide viewport, fitted and zoomable.
                if (desktop) settings.userAgentString = HtmlPreview.desktopUserAgent(settings.userAgentString)
                webViewClient = HtmlPreviewClient(
                    target,
                    onGone = { if (++crashes >= 2) pageError = "The page stopped the viewer." else generation++ },
                    onPageFailed = { pageError = it },
                    desktop = desktop,
                )
                HtmlPreview.keepDrags(this)
            }
        },
        update = { web ->
            fun open() {
                if (FileKind.isSVG(path)) {
                    // Framed in a page from the file's own folder, so the image resolves on the private origin.
                    val dir = path.trimStart('/').substringBeforeLast('/', "")
                    val base = HtmlPreview.url(if (dir.isEmpty()) "" else "$dir/")
                    web.loadDataWithBaseURL(base, HtmlPreview.svgFrame(path.substringAfterLast('/')), "text/html", "utf-8", null)
                } else {
                    web.loadUrl(url)
                }
            }
            if (loaded[0] != url) {
                loaded[0] = url
                loaded[1] = revision
                open()
            } else if (loaded[1] != revision) {
                loaded[1] = revision
                open()
            }
        },
        onRelease = { it.destroy() },
    )
    }
}
