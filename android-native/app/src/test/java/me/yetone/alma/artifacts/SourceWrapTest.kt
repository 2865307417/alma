package me.yetone.alma.artifacts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// The file preview wraps a long line at the phone's width instead of making
// the page scroll sideways (X: @LinChristi58144).
class SourceWrapTest {
    private fun rows(s: String, columns: Int, wide: Float = 2f): List<String> {
        var start = 0
        return SourceWrap.breaks(s, 0, s.length, columns.toFloat(), wide).map { e -> s.substring(start, e).also { start = e } }
    }

    @Test fun shortAndEmptyLinesAreOneRow() {
        assertEquals(listOf("abc"), rows("abc", 10))
        assertEquals(listOf(""), rows("", 10))
    }

    @Test fun longLinesBreakAtASpaceNearTheEnd() {
        assertEquals(listOf("2026-12-04 ", "23:00:12 ", "[INFO] ok"), rows("2026-12-04 23:00:12 [INFO] ok", 12))
        // No space near the end: cut at the width.
        assertEquals(listOf("abcdefgh", "ijklmnop", "qr"), rows("abcdefghijklmnopqr", 8))
    }

    @Test fun wideCharactersTakeTwoColumns() {
        val line = "这是一段很长的中文会议纪要没有手动换行"
        val r = rows(line, 10)
        assertTrue(r.all { it.length <= 5 })
        assertEquals(line, r.joinToString(""))
        // A font that draws them 1.7 columns wide fits more to a row.
        assertEquals(listOf("这是一段很", "长的中文会"), rows("这是一段很长的中文会", 9, 1.7f))
    }

    @Test fun aSpaceAtTheBreakEndsTheRowInsteadOfStartingTheNext() {
        assertEquals(listOf("controlled ", "remotely"), rows("controlled remotely", 10))
    }

    @Test fun aRowNeverStartsWithAClosingMark() {
        assertEquals(listOf("一二三", "四，五"), rows("一二三四，五", 8))
        assertEquals(listOf("abc", "d) e"), rows("abcd) e", 4))
    }

    @Test fun neverSplitsASurrogatePair() {
        val line = "ab😀😀😀😀"
        val r = rows(line, 4)
        assertEquals(listOf("ab😀", "😀😀", "😀"), r)
    }

    private fun blocks(text: String, columns: Int = 20) = buildSourceBlocks(text, "text", false, columns.toFloat(), 2f)
    private fun copied(b: List<SourceBlock>) = SourceBlock.copied(b.joinToString("") { it.text.text })

    @Test fun eightRowsToAText() {
        val b = blocks((1..20).joinToString("\n") { "line $it" })
        assertEquals(listOf(8, 8, 4), b.map { it.rows })
        assertEquals("9\n10\n11\n12\n13\n14\n15\n16", b[1].numbers)
        // Every row of the numbers stands beside its row of text.
        b.forEach { x -> assertEquals(x.rows, x.numbers.split('\n').size); assertEquals(x.rows, x.text.text.split('\n').size) }
    }

    @Test fun aWrappedLineHasOneNumber() {
        val b = blocks("short\n" + "abcdefghij".repeat(5) + "\nend")
        assertEquals("1\n2\n\n\n3", b.single().numbers)
    }

    @Test fun aCopyIsTheFilesOwnLines() {
        val lines = listOf("first", "", "abcdefghij".repeat(30), "这是一段很长的中文会议纪要没有手动换行，后面还有", "ab😀😀😀😀😀😀😀😀😀😀😀😀", "", "", "x") + (1..30).map { "row $it" }
        val text = lines.joinToString("\n")
        assertEquals(text, copied(blocks(text)))
        // Windows line ends read as lines too.
        assertEquals(text, copied(blocks(lines.joinToString("\r\n"))))
        // A copy that ends at a block's end has no line end hanging from it.
        val first = blocks((1..20).joinToString("\n") { "line $it" })[0]
        assertEquals((1..8).joinToString("\n") { "line $it" }, SourceBlock.copied(first.text.text))
    }

    @Test fun anEmptyFileIsOneRow() {
        assertEquals(listOf("1"), blocks("").map { it.numbers })
        assertEquals(listOf(1), blocks("").map { it.rows })
    }

    @Test fun oneVeryLongLineIsManyBlocks() {
        val text = "0123456789".repeat(40_000)
        val b = blocks(text, 40)
        assertTrue(b.size > 1000 && b.all { it.rows <= SourceBlock.ROWS && it.text.length < 8 * 42 })
        assertEquals(text, copied(b))
    }
}
