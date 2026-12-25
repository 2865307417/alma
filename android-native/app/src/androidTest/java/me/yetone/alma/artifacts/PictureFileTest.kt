package me.yetone.alma.artifacts

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Matrix
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.unit.IntSize
import androidx.core.content.FileProvider
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import me.yetone.alma.agents.AgentFilePreview
import me.yetone.alma.agents.AgentFilesModel
import me.yetone.alma.app.AppModel
import me.yetone.alma.app.LocalApp
import me.yetone.alma.chat.Lightbox
import me.yetone.alma.chat.LocalLightbox
import me.yetone.alma.design.ProvideGlass
import me.yetone.alma.networking.Backend
import me.yetone.alma.networking.BackendSocket
import me.yetone.alma.networking.HttpResponse
import me.yetone.alma.relay.RelayResponseHead
import me.yetone.alma.relay.TunnelBody
import me.yetone.alma.support.ImageCache
import me.yetone.alma.support.Turn
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.util.zip.CRC32
import java.util.zip.Deflater
import java.util.zip.DeflaterOutputStream

/** A picture file opens with the pixels its page shows (postmortem 496). */
@RunWith(AndroidJUnit4::class)
class PictureFileTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    internal class Files(val body: ByteArray) : Backend {
        override val displayName = "test"
        override val isEncrypted = false
        override suspend fun request(method: String, path: String, headers: Map<String, String>, body: ByteArray?): HttpResponse =
            HttpResponse(200, mapOf("content-type" to "image/png"), this.body)
        override suspend fun stream(method: String, path: String, headers: Map<String, String>, body: ByteArray?): Pair<RelayResponseHead, TunnelBody> = error("no")
        override suspend fun socket(path: String): BackendSocket = error("no")
        override suspend fun shutdown() {}
    }

    /** A grey w x h picture, written row by row: 48 million pixels in a few kilobytes. */
    private fun png(w: Int, h: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val data = DataOutputStream(out)
        data.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
        fun chunk(name: String, body: ByteArray) {
            data.writeInt(body.size)
            val named = name.toByteArray() + body
            data.write(named)
            data.writeInt(CRC32().apply { update(named) }.value.toInt())
        }
        chunk("IHDR", ByteArrayOutputStream().also { b ->
            DataOutputStream(b).apply { writeInt(w); writeInt(h); write(byteArrayOf(8, 0, 0, 0, 0)) }
        }.toByteArray())
        chunk("IDAT", ByteArrayOutputStream().also { b ->
            DeflaterOutputStream(b, Deflater(1)).use { z ->
                val row = ByteArray(w + 1) { if (it == 0) 0 else 0x80.toByte() }
                repeat(h) { z.write(row) }
            }
        }.toByteArray())
        chunk("IEND", ByteArray(0))
        return out.toByteArray()
    }

    private fun shown(name: String) = rule.waitUntil(20_000) {
        rule.onAllNodesWithContentDescription(name).fetchSemanticsNodes().isNotEmpty()
    }

    /** Red at the top left, blue at the bottom right, 80 x 40, as a camera
     *  writes it for a phone held as [said] has it. */
    private fun jpeg(said: Int): ByteArray {
        val upright = Bitmap.createBitmap(80, 40, Bitmap.Config.ARGB_8888).apply {
            for (y in 0 until 40) for (x in 0 until 80) setPixel(x, y, if (x < 40 && y < 20) Color.RED else if (x >= 40 && y >= 20) Color.BLUE else Color.WHITE)
        }
        // The sensor's side of it: the turn undone.
        val turn = Turn.entries.first { it.said == said }
        val m = Matrix().apply { postRotate(-turn.degrees); if (turn.mirrored) postScale(-1f, 1f) }
        val sensor = Bitmap.createBitmap(upright, 0, 0, 80, 40, m, true)
        val body = ByteArrayOutputStream().also { sensor.compress(Bitmap.CompressFormat.JPEG, 100, it) }.toByteArray()
        val exif = "Exif\u0000\u0000MM\u0000*".toByteArray() + byteArrayOf(0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, said.toByte(), 0, 0, 0, 0, 0, 0)
        val size = exif.size + 2
        return body.copyOfRange(0, 2) + byteArrayOf(0xFF.toByte(), 0xE1.toByte(), (size shr 8).toByte(), size.toByte()) + exif + body.copyOfRange(2, body.size)
    }

    @Test fun aPhotoStandsUpright() {
        for (said in 1..8) for ((how, b) in listOf(
            "page" to ImageCache.decodePage(jpeg(said), 40, 40, 1f, null),
            "whole page" to ImageCache.decodePage(jpeg(said), 400, 400, 1f, null),
            "zoomed" to ImageCache.decodePage(jpeg(said), 40, 40, 2f, null),
            "chat" to ImageCache.decode(jpeg(said), 2424 to 700),
            "full" to ImageCache.decode(jpeg(said), null),
        )) {
            val p = b!!.copy(Bitmap.Config.ARGB_8888, false)
            assertEquals("$how, $said", 2f, p.width / p.height.toFloat(), 0.01f)
            fun at(x: Float, y: Float) = p.getPixel((p.width * x).toInt(), (p.height * y).toInt())
            at(0.2f, 0.25f).let { assertTrue("$how, $said: red at the top left", Color.red(it) > 200 && Color.blue(it) < 60) }
            at(0.8f, 0.75f).let { assertTrue("$how, $said: blue at the bottom right", Color.blue(it) > 200 && Color.red(it) < 60) }
        }
    }

    @Test fun aPageHoldsWhatItShowsAndMoreWhenItGrows() = runBlocking {
        val data = png(4032, 3024)
        val picture = PictureFile().apply { room = IntSize(1080, 2200) }
        assertTrue(picture.open(data))
        assertEquals(1080, picture.shown!!.width)
        val file = pictureCopy(ApplicationProvider.getApplicationContext(), "/w/a/photo.png", data)
        val first = picture.shown
        picture.fill(file)
        assertSame("nothing more to show", first, picture.shown)
        picture.room = IntSize(2400, 1000)
        picture.fill(file)
        assertEquals("turned: as tall as the page", 1000f, picture.shown!!.height.toFloat(), 1f)
        picture.room = IntSize(2400, 2400)
        picture.fill(file)
        assertEquals(2400, picture.shown!!.width)
        assertFalse(picture.open(byteArrayOf(1, 2, 3)))
    }

    @Test fun copiesGoAfterADay() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val old = pictureCopy(context, "/w/old/photo.png", png(8, 8))
        assertTrue(old.parentFile!!.setLastModified(System.currentTimeMillis() - 25 * 3600_000L))
        val a = pictureCopy(context, "/w/one/photo.png", png(8, 8))
        val b = pictureCopy(context, "/w/two/photo.png", png(9, 9))
        assertFalse(old.exists())
        assertTrue(a.exists() && b.exists() && a != b && a.name == "photo.png")
        // What the share sheet hands on has an address.
        FileProvider.getUriForFile(context, context.packageName + ".files", a)
    }

    @Test fun theViewerZoomsInToTheFilesOwnPixels() {
        val file = pictureCopy(ApplicationProvider.getApplicationContext(), "/w/b/photo.png", png(4032, 3024))
        val small = Bitmap.createBitmap(1080, 810, Bitmap.Config.ARGB_8888)
        runBlocking {
            assertEquals(4032, ImageCache.page("/w/b/photo.png", null, 1080, 2200, 5f, small, file)!!.width)
            assertNull("no computer, no copy", ImageCache.page("/w/b/photo.png", null, 1080, 2200, 5f, small))
        }
    }

    @Test fun aPictureOfFortyEightMillionPixelsOpensInAnAgentsFiles() {
        val model = AgentFilesModel("p1", Files(png(8064, 6048)))
        val box = Lightbox()
        rule.setContent {
            ProvideGlass { CompositionLocalProvider(LocalLightbox provides box) { AgentFilePreview(model, "/w/big.png") { _, _ -> } } }
        }
        shown("big.png")
        rule.waitForIdle()
    }

    @Test fun aPictureOfFortyEightMillionPixelsOpensInTheWorkspace() {
        val app = AppModel().apply { useBackendForTesting(Files(png(8064, 6048)), asBackend = true) }
        val ws = WorkspaceModel("t1", app)
        val box = Lightbox()
        rule.setContent {
            ProvideGlass {
                CompositionLocalProvider(LocalApp provides app, LocalLightbox provides box) { FilePreviewView(ws, "/w/big.png") }
            }
        }
        shown("big.png")
        rule.waitForIdle()
    }
}
