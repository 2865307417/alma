package me.yetone.alma.artifacts

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What a page outside any workspace may load: its own folder, nothing above or hidden. */
class HtmlPreviewTest {
    private val page = "/Users/me/out/report.html"

    @Test fun aPageLoadsItselfAndWhatSitsBesideIt() {
        assertTrue(HtmlPreview.besidePage(page, page))
        assertTrue(HtmlPreview.besidePage("/Users/me/out/style.css", page))
        assertTrue(HtmlPreview.besidePage("/Users/me/out/img/a b.png", page))
    }

    @Test fun aLinkWithDoubledSlashesStillOpens() {
        val page = "/Users/me//out/./report.html"
        assertTrue(HtmlPreview.besidePage("/Users/me/out/report.html", page))
        assertTrue(HtmlPreview.besidePage("/Users/me/out/style.css", page))
        assertFalse(HtmlPreview.besidePage("/Users/me/notes.txt", page))
    }

    @Test fun nothingAboveOrBesideItsFolder() {
        assertFalse(HtmlPreview.besidePage("/Users/me/.ssh/id_ed25519", page))
        assertFalse(HtmlPreview.besidePage("/Users/me/notes.txt", page))
        assertFalse(HtmlPreview.besidePage("/Users/me/output/a.txt", page))
        assertFalse(HtmlPreview.besidePage("/etc/hosts", page))
        assertFalse(HtmlPreview.besidePage("/Users/me/OUT/a.txt", page))
    }

    @Test fun hiddenFilesStayClosed() {
        val home = "/Users/me/report.html"
        assertTrue(HtmlPreview.besidePage("/Users/me/style.css", home))
        assertFalse(HtmlPreview.besidePage("/Users/me/.ssh/id_ed25519", home))
        assertFalse(HtmlPreview.besidePage("/Users/me/out/.env", home))
        // A page that is itself in a hidden folder still loads its neighbours.
        assertTrue(HtmlPreview.besidePage("/Users/me/.cache/r/a.css", "/Users/me/.cache/r/index.html"))
        assertTrue(HtmlPreview.besidePage("/Users/me/out/.draft.html", "/Users/me/out/.draft.html"))
    }

    @Test fun aPageAtTheTopOfADriveReachesOnlyItsNeighbours() {
        assertTrue(HtmlPreview.besidePage("/a.css", "/index.html"))
        assertFalse(HtmlPreview.besidePage("/etc/hosts", "/index.html"))
        assertTrue(HtmlPreview.besidePage("C:/a.css", "C:\\index.html"))
        assertFalse(HtmlPreview.besidePage("C:/Users/me/a.txt", "C:\\index.html"))
    }

    @Test fun windowsPathsInEitherSlashAndCase() {
        val win = "C:\\Users\\me\\out\\report.html"
        assertTrue(HtmlPreview.besidePage("C:/Users/me/out/report.html", win))
        assertTrue(HtmlPreview.besidePage("c:/users/me/out/img/a.png", win))
        assertFalse(HtmlPreview.besidePage("C:/Users/me/secret.txt", win))
        assertFalse(HtmlPreview.besidePage("D:/Users/me/out/a.png", win))
    }
}
