package me.yetone.alma.artifacts

import android.net.Uri
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import me.yetone.alma.app.AppModel
import me.yetone.alma.networking.Backend
import me.yetone.alma.networking.BackendSocket
import me.yetone.alma.networking.HttpResponse
import me.yetone.alma.relay.RelayResponseHead
import me.yetone.alma.relay.TunnelBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList

/** A page opened from the computer works with its own folder, and gets nothing else (postmortem 501). */
@RunWith(AndroidJUnit4::class)
class HtmlPageFolderTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    /** The computer, giving out whatever is asked for. */
    private class Computer(private val files: Map<String, String>) : Backend {
        val asked = CopyOnWriteArrayList<String>()
        override val displayName = "test"
        override val isEncrypted = false
        override suspend fun request(method: String, path: String, headers: Map<String, String>, body: ByteArray?): HttpResponse {
            if (!path.startsWith("/api/files-abs-binary")) return HttpResponse(404, emptyMap(), ByteArray(0))
            val file = Uri.parse("http://x$path").getQueryParameter("path")!!
            asked += file
            // As a file system reads it: `//` and `/./` name the same file.
            val body = files[file.replace("/./", "/").replace("//", "/")] ?: return HttpResponse(404, emptyMap(), ByteArray(0))
            return HttpResponse(200, emptyMap(), body.toByteArray())
        }
        override suspend fun stream(method: String, path: String, headers: Map<String, String>, body: ByteArray?): Pair<RelayResponseHead, TunnelBody> = error("no")
        override suspend fun socket(path: String): BackendSocket = error("no")
        override suspend fun shutdown() {}
    }

    private val page = """<!doctype html><html><head><title>wait</title><link rel="stylesheet" href="style.css"></head><body><p>report</p>
        <script type="module">
          import { word } from "./js/word.js";
          const get = (u) => fetch(u).then((r) => r.status + (r.ok ? ":" + "read" : ""));
          const out = [word, getComputedStyle(document.querySelector("p")).color,
            await get("data.json"), await get("/Users/me/.ssh/id"), await get("../notes.txt"), await get(".env")];
          document.title = out.join("|");
        </script></body></html>"""

    private val computer = Computer(mapOf(
        "/Users/me/out/report.html" to page,
        "/Users/me/out/style.css" to "p { color: rgb(1, 2, 3) }",
        "/Users/me/out/js/word.js" to "export const word = 'module';",
        "/Users/me/out/data.json" to "{}",
        "/Users/me/.ssh/id" to "secret",
        "/Users/me/notes.txt" to "secret",
        "/Users/me/out/.env" to "secret",
    ))

    private fun web(v: View): WebView? = v as? WebView
        ?: (v as? ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { web(g.getChildAt(it)) } }

    private fun title(path: String): String {
        val app = AppModel().apply { useBackendForTesting(computer, asBackend = true) }
        val ws = WorkspaceModel("t", app)
        rule.setContent { HtmlDocumentView(ws, path, 0) }
        var said = ""
        rule.waitUntil(30_000) {
            said = rule.runOnUiThread { web(rule.activity.window.decorView)?.title.orEmpty() }
            said.startsWith("module|")
        }
        return said
    }

    private fun check(path: String) {
        assertEquals("module|rgb(1, 2, 3)|200:read|403|403|403", title(path))
        assertTrue("asked for ${computer.asked}", computer.asked.none { ".ssh" in it || ".env" in it || "notes" in it })
    }

    @Test fun aPageReadsItsOwnFolderOnly() = check("/Users/me/out/report.html")

    @Test fun aLinkWithDoubledSlashesOpensTheSame() = check("/Users/me//out/./report.html")
}
