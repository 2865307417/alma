package me.yetone.alma.agents

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import me.yetone.alma.artifacts.TerminalScheme
import org.junit.Assert.assertEquals
import org.junit.Test

/** The scheme chosen in Settings → Terminal paints an agent's screen
 *  (postmortem 495: it only tinted the selection there). */
class ScreenSchemeTest {
    private val scheme = TerminalScheme(
        id = "test", title = "Test", isDark = true,
        background = 0x101112, foreground = 0xE0E1E2, selection = 0x303132,
        ansi = (0..15).map { 0x200000 + it },
    )
    private fun rgb(hex: Int) = Color(0xFF000000.toInt() or hex)
    private val colors = AnsiColors(rgb(0xE0E1E2), rgb(0xE0E1E2).copy(alpha = 0.6f), rgb(0x101112), scheme)
    private val e = "\u001b["

    private fun AnnotatedString.colorOf(word: String): Color? {
        val at = text.indexOf(word)
        return spanStyles.lastOrNull { it.start <= at && it.end > at && it.item.color != Color.Unspecified }?.item?.color
    }

    @Test
    fun theSixteenColoursAreTheSchemes() {
        val out = ANSIText.parse("${e}31mred${e}0m ${e}91mbright${e}0m ${e}30mblack${e}0m ${e}37mwhite${e}0m plain", colors)
        assertEquals(rgb(0x200001), out.colorOf("red"))
        assertEquals(rgb(0x200009), out.colorOf("bright"))
        assertEquals(rgb(0x200000), out.colorOf("black"))
        assertEquals(rgb(0x200007), out.colorOf("white"))
        // Plain words carry no colour of their own: the page draws them in the ink.
        assertEquals(null, out.colorOf("plain"))
    }

    @Test
    fun inverseAndDimUseItsGround() {
        val out = ANSIText.parse("${e}7minverse${e}0m ${e}2mdim${e}0m", colors)
        assertEquals(rgb(0x101112), out.colorOf("inverse"))
        assertEquals(colors.secondary, out.colorOf("dim"))
    }

    @Test
    fun withoutASchemeThePageColoursStay() {
        val page = AnsiColors(Color.White, Color.Gray, Color.Black)
        val out = ANSIText.parse("${e}37mwhite${e}0m ${e}30mblack${e}0m", page)
        assertEquals(Color.White, out.colorOf("white"))
        assertEquals(Color.Gray, out.colorOf("black"))
    }
}
