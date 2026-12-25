// Short replies picked with one gesture: hold Send, slide up to a phrase, let
// go and it fills the message, which Send then sends (X: @iamforu_); with
// Send Right Away on it goes out at once (Discord: Alex). iOS:
// Chat/QuickPhrases.swift.

package me.yetone.alma.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties
import kotlinx.coroutines.delay
import me.yetone.alma.design.IosFont
import me.yetone.alma.design.LocalReduceMotion
import me.yetone.alma.design.Motion
import me.yetone.alma.design.T
import me.yetone.alma.design.Theme
import me.yetone.alma.design.semibold
import me.yetone.alma.support.Defaults
import me.yetone.alma.support.DevFlags
import me.yetone.alma.support.Haptics
import me.yetone.alma.support.L10n
import kotlin.math.PI
import kotlin.math.hypot
import kotlin.math.sin
import me.yetone.alma.support.sharedStateOf

object QuickPhrases {
    const val KEY = "composer.quickPhrases"
    /** More than this and the arc outgrows a phone's height. */
    const val LIMIT = 8

    val defaults: List<String>
        get() = listOf("Continue", "OK, go ahead", "Commit and push", "Explain that again, simpler", "Stop, don't change anything yet", "Thanks!").map(L10n::tr)

    // Read on first use, so the pure helpers below run without a Context.
    private val stored by lazy { sharedStateOf(Defaults.string(KEY)) }
    private var raw: String?
        get() = stored.value
        set(v) { stored.value = v }

    /** The phrases the hold offers; the defaults until the list is edited. */
    val phrases: List<String> get() = decode(raw)
    val edited: Boolean get() = raw != null

    fun set(list: List<String>?) {
        raw = list?.let(::encode)
        Defaults.set(KEY, raw)
    }

    /** A picked phrase fills the field and Send sends it (X: @iamforu_);
     *  with Send Right Away on it goes out on release (Discord: Alex). Same
     *  key and default as iOS's QuickPhrases.sendsKey. */
    const val SENDS_KEY = "composer.quickPhrases.sends"
    private val sendsState by lazy { sharedStateOf(Defaults.bool(SENDS_KEY)) }
    var sends: Boolean
        get() = sendsState.value
        set(v) { sendsState.value = v; Defaults.set(SENDS_KEY, v) }

    fun decode(raw: String?): List<String> =
        raw?.split('\n')?.map { it.trim() }?.filter { it.isNotEmpty() } ?: defaults

    fun encode(list: List<String>): String =
        list.map { it.replace('\n', ' ').trim() }.filter { it.isNotEmpty() }.joinToString("\n")

    // The arc's geometry (dp), as on iOS.
    const val ROW_HEIGHT = 44f
    /** How far the finger moves before the first phrase lights up. */
    const val DEAD_ZONE = 12f
    /** A phrase moves two rows for every row the finger travels (Alex: 1:2). */
    const val GEARING = 2f
    /** How far the arc bows to the left at its middle: a thumb pivoting
     *  from the phone's lower corner. */
    const val BOW = 34f

    /** The phrase `rise` dp above where the finger went down; null in the
     *  dead zone (let go there and nothing is sent). */
    fun index(rise: Float, count: Int): Int? {
        if (count <= 0 || rise <= DEAD_ZONE) return null
        return minOf(((rise - DEAD_ZONE) * GEARING / ROW_HEIGHT).toInt(), count - 1)
    }

    /** Leftward offset (dp, negative) of row `i` of `count`, row 0 nearest the button. */
    fun bowOffset(i: Int, count: Int): Float =
        if (count <= 1) 0f else (-BOW * sin(PI * (i + 1) / (count + 1))).toFloat()
}

/**
 * Send, which a hold turns into the quick-phrase arc. A tap is Send; held,
 * the phrases rise from the button along the thumb's arc; sliding up picks
 * one, letting go sends it, letting go back at the button sends nothing.
 */
@Composable
fun PhraseSendButton(
    phrases: List<String>,
    onTap: () -> Unit,
    onPhrase: (String) -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val shown = phrases.take(QuickPhrases.LIMIT)
    // ALMA_DEV_PHRASES_OPEN=i: the arc held open with row i lit, for screenshots.
    val dev = remember { DevFlags.env("ALMA_DEV_PHRASES_OPEN")?.toIntOrNull() }
    var open by remember { mutableStateOf(dev != null && shown.isNotEmpty()) }
    var selected by remember { mutableStateOf(dev) }
    var pressed by remember { mutableStateOf(false) }
    val tap by rememberUpdatedState(onTap)
    val pick by rememberUpdatedState(onPhrase)
    val list by rememberUpdatedState(shown)
    val scale by animateFloatAsState(if (pressed && !open) 0.97f else 1f, tween(120, easing = Motion.enter), label = "send-press")

    Box(
        modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .semantics(mergeDescendants = true) {
                onClick { tap(); true }
                customActions = shown.map { p -> CustomAccessibilityAction(p) { pick(p); true } }
            }
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    pressed = true
                    val slop = 24.dp.toPx()
                    var moved = 0f
                    var sent: String? = null
                    var tapped = false
                    try {
                        // 1: let go before the hold; 2: dragged off; null: held.
                        val early: Int? = withTimeoutOrNull(320) {
                            var r = 0
                            while (r == 0) {
                                val c = awaitPointerEvent().changes.firstOrNull { it.id == down.id }
                                r = when {
                                    c == null -> 2
                                    !c.pressed -> 1
                                    (c.position - down.position).getDistance() > slop -> 2
                                    else -> 0
                                }
                            }
                            r
                        }
                        if (early == 1) { tapped = true; return@awaitEachGesture }
                        if (early == 2 || list.isEmpty()) {
                            // No arc: a long press still sends if it never left the button.
                            while (true) {
                                val c = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                                moved = (c.position - down.position).getDistance()
                                if (!c.pressed) { tapped = early == null && moved < slop; break }
                            }
                            return@awaitEachGesture
                        }
                        Haptics.impact(Haptics.Impact.Medium)
                        open = true
                        while (true) {
                            val c = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                            c.consume()
                            if (!c.pressed) {
                                sent = selected?.let { list.getOrNull(it) }
                                break
                            }
                            val i = QuickPhrases.index((down.position.y - c.position.y).toDp().value, list.size)
                            if (i != selected) {
                                selected = i
                                if (i != null) Haptics.selection()
                            }
                        }
                    } finally {
                        // Also when the system takes the touch: close, send nothing.
                        pressed = false
                        open = false
                        selected = null
                        if (tapped) tap() else sent?.let(pick)
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        content()
        if (shown.isNotEmpty()) {
            // The popup outlives `open` by the chips' fade.
            var alive by remember { mutableStateOf(open) }
            LaunchedEffect(open) {
                if (open) alive = true else { delay(140); alive = false }
            }
            if (alive || open) {
                val lift = with(LocalDensity.current) { (36 + 8).dp.roundToPx() }
                Popup(
                    alignment = Alignment.BottomEnd,
                    offset = IntOffset(0, -lift),
                    properties = PopupProperties(focusable = false, clippingEnabled = false),
                ) {
                    me.yetone.alma.design.AtTextSize { PhraseArc(shown, selected, open) }
                }
            }
        }
    }
}

@Composable
private fun PhraseArc(phrases: List<String>, selected: Int?, open: Boolean) {
    val reduce = LocalReduceMotion.current
    val n = phrases.size
    // Room on the left for the bow, inside the popup's window; a phrase
    // longer than the screen leaves room for is cut short with an ellipsis
    // rather than run off its left edge (Discord: Been).
    val room = LocalConfiguration.current.screenWidthDp.dp - 32.dp
    Column(Modifier.widthIn(max = room).padding(start = (QuickPhrases.BOW + 8).dp), horizontalAlignment = Alignment.End) {
        for (i in phrases.indices.reversed()) {
            Box(Modifier.height(QuickPhrases.ROW_HEIGHT.dp), contentAlignment = Alignment.CenterEnd) {
                var shownNow by remember { mutableStateOf(false) }
                LaunchedEffect(open) { shownNow = open }
                androidx.compose.animation.AnimatedVisibility(
                    shownNow,
                    enter = if (reduce) fadeIn(tween(150)) else
                        fadeIn(tween(220, i * 25, Motion.enter)) +
                            scaleIn(tween(220, i * 25, Motion.enter), 0.92f, TransformOrigin(1f, 1f)),
                    exit = fadeOut(tween(120, easing = Motion.enter)),
                ) {
                    PhraseChip(phrases[i], selected == i, Modifier.offset(x = QuickPhrases.bowOffset(i, n).dp))
                }
            }
        }
    }
}

@Composable
private fun PhraseChip(text: String, lit: Boolean, modifier: Modifier = Modifier) {
    val scale by animateFloatAsState(if (lit) 1.06f else 1f, tween(100, easing = Motion.enter), label = "chip")
    val shape = RoundedCornerShape(50)
    Box(
        modifier
            .graphicsLayer { scaleX = scale; scaleY = scale; transformOrigin = TransformOrigin(1f, 0.5f) }
            .height(36.dp)
            .then(
                // Solid, not glass: the chat runs under the arc.
                if (lit) Modifier.background(Theme.Personal.primary, shape)
                else Modifier.background(Theme.Personal.chip, shape).border(0.5.dp, Theme.Personal.hairline, shape)
            )
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        T(text, if (lit) IosFont.callout.semibold else IosFont.callout, if (lit) Theme.Personal.onPrimary else Theme.Personal.ink, maxLines = 1)
    }
}
