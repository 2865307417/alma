package me.yetone.alma.design

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Configuration
import android.os.Build
import android.view.MotionEvent
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityManager
import android.view.animation.DecelerateInterpolator
import android.view.animation.PathInterpolator
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionContext
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCompositionContext
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.AbstractComposeView
import androidx.core.graphics.Insets
import androidx.core.view.OnApplyWindowInsetsListener
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import java.util.WeakHashMap

/**
 * Something laid over the whole page in the page's own window.
 *
 * A Dialog is a window: the system has to add it, give it a surface, size it
 * and hand it the focus, several frames on the main thread before it shows
 * anything, and the page's refresh rate is up for grabs meanwhile
 * (postmortem 425). A layer is one more view over the page. It can also be
 * there before it is [shown]: composed, laid out and recorded, but clear,
 * untouchable and unread.
 *
 * It takes Back like a Dialog, hides the page from screen readers while it
 * is up, and goes with the same short fade. A touch on nothing of its own
 * closes it and ends there; not [modal], it goes on to the page under it.
 */
@Composable
internal fun PageLayer(
    host: ViewGroup, shown: Boolean, onDismiss: () -> Unit,
    modal: Boolean = true, leaveMs: Long = 150, content: @Composable () -> Unit,
) {
    val parent = rememberCompositionContext()
    val body by rememberUpdatedState(content)
    val dismiss by rememberUpdatedState(onDismiss)
    val layer = remember(host) { PageLayerView(host, parent, modal, leaveMs, { dismiss() }) { body() } }
    DisposableEffect(layer) {
        layer.arrive()
        onDispose { layer.leave() }
    }
    SideEffect { if (shown) layer.show() }
    BackHandler(enabled = shown) { onDismiss() }
}

internal object PageLayers {
    /**
     * Where a layer over [view]'s page goes, or null where only a window
     * will do: in a sheet or a cover, which is a window over the page
     * itself; with the keyboard up, which stands over everything in the
     * page's; and with a hardware keyboard or TalkBack, whose focus a
     * window takes and gives back by itself.
     */
    fun host(view: View): ViewGroup? {
        val decor = view.context.activity()?.window?.decorView ?: return null
        if (view.rootView !== decor) return null
        if (view.resources.configuration.keyboard != Configuration.KEYBOARD_NOKEYS) return null
        if (view.context.getSystemService(AccessibilityManager::class.java)?.isTouchExplorationEnabled == true) return null
        if (ViewCompat.getRootWindowInsets(view)?.isVisible(WindowInsetsCompat.Type.ime()) == true) return null
        return decor.findViewById(android.R.id.content)
    }

    fun activity(view: View): Activity? = view.context.activity()

    private tailrec fun Context.activity(): Activity? = when (this) {
        is Activity -> this
        is ContextWrapper -> baseContext.activity()
        else -> null
    }
}

internal class PageLayerView(
    private val host: ViewGroup, parent: CompositionContext,
    private val modal: Boolean, private val leaveMs: Long,
    private val beside: () -> Unit, private val typesInto: Boolean = false, private val body: @Composable () -> Unit,
) : AbstractComposeView(host.context) {
    /** On screen: it takes the touches and is read aloud. */
    var shown = false
        private set
    private var leaving = false
    private val quieted = ArrayList<Pair<View, Int>>()

    init {
        // Its own saved state, not the page's.
        id = View.generateViewId()
        setParentCompositionContext(parent)
        alpha = 0f
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }

    @Composable override fun Content() = AtTextSize { body() }

    fun arrive() {
        host.addView(this, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        // Composed by now, and asking for the insets; the system would only
        // hand them round with the next pass, after a frame laid out without.
        ViewCompat.getRootWindowInsets(host)?.let { ViewCompat.dispatchApplyWindowInsets(this, it) }
    }

    /** [fadeMs]: comes up over the page in that long, seen from its first frame on. */
    fun show(fadeMs: Long = 0) {
        if (shown) return
        shown = true
        if (fadeMs > 0) {
            alpha = 0.25f
            animate().alpha(1f).setDuration(fadeMs).setInterpolator(PathInterpolator(0.23f, 1f, 0.32f, 1f))
        } else alpha = 1f
        if (modal) for (i in 0 until host.childCount) {
            val v = host.getChildAt(i)
            if (v === this) break
            quieted += v to v.importantForAccessibility
            v.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
        holdPage()
        shieldPage()
    }

    /** [slide]: goes its own way, and says when it is off the screen. */
    fun leave(slide: ((done: () -> Unit) -> Unit)? = null) {
        if (!shown) return gone()
        shown = false
        leaving = true
        for ((v, was) in quieted) v.importantForAccessibility = was
        quieted.clear()
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        // As a Dialog's window goes (anim/window_exit.xml).
        if (slide != null) slide(::gone)
        else animate().alpha(0f).setDuration(leaveMs).setInterpolator(DecelerateInterpolator()).withEndAction(::gone)
    }

    // Not on the spot: the page may be going too, its views being walked.
    private fun gone() {
        host.post {
            leaving = false
            host.removeView(this)
            holdPage()
            shieldPage()
        }
    }

    /** What was being typed here is over: the keyboard goes as the layer does. */
    fun dropKeyboard() {
        val typing = findFocus() ?: return
        if (ViewCompat.getRootWindowInsets(this)?.isVisible(WindowInsetsCompat.Type.ime()) == true)
            ViewCompat.getWindowInsetsController(this)?.hide(WindowInsetsCompat.Type.ime())
        typing.clearFocus()
    }

    /**
     * The page is one picture while something fades over it. In a window of
     * its own the dimming left the page's surface alone; in the page's, every
     * step of it drew the whole page again, bars' blur and all. A page with
     * a video in it is a new picture every frame: left as it is.
     */
    private fun holdPage() {
        val all = (0 until host.childCount).map(host::getChildAt)
        val top = all.indexOfLast { it is PageLayerView && (it.shown || it.leaving) }
        all.forEachIndexed { i, v ->
            val held = i < top && (v !is PageLayerView || v.shown) && !plays(v)
            if ((v.layerType == LAYER_TYPE_HARDWARE) != held) v.setLayerType(if (held) LAYER_TYPE_HARDWARE else LAYER_TYPE_NONE, null)
        }
    }

    /** The keyboard called up in here is this layer's: over a page in a
     *  window of its own it never moved the page. */
    private fun shieldPage() {
        val all = (0 until host.childCount).map(host::getChildAt)
        val top = all.indexOfLast { it is PageLayerView && it.typesInto && it.shown }
        all.forEachIndexed { i, v -> KeyboardShield.over(v, i < top) }
    }

    private fun plays(v: View): Boolean = v is TextureView || v is ViewGroup && (0 until v.childCount).any { plays(v.getChildAt(it)) }

    // Before it shows, and on its way out, the page under it has the touches.
    override fun dispatchTouchEvent(e: MotionEvent): Boolean {
        if (!shown) return false
        if (super.dispatchTouchEvent(e)) return true
        if (e.actionMasked == MotionEvent.ACTION_DOWN) beside()
        return modal
    }
    override fun dispatchGenericMotionEvent(e: MotionEvent) = shown && super.dispatchGenericMotionEvent(e)
}

/** Stands between a view and the keyboard: its insets come through without
 *  it. Taken away once the keyboard has gone, or the page would still be
 *  handed the end of its way down. */
private class KeyboardShield(private val view: View) :
    WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_STOP), OnApplyWindowInsetsListener {
    private var wanted = true
    private var moving = 0

    override fun onApplyWindowInsets(v: View, insets: WindowInsetsCompat): WindowInsetsCompat {
        val bare = WindowInsetsCompat.Builder(insets)
        if (Build.VERSION.SDK_INT >= 30) {
            bare.setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE).setVisible(WindowInsetsCompat.Type.ime(), false)
            // A cover may put the status bar away: the page under it stays where it was.
            val status = WindowInsetsCompat.Type.statusBars()
            bare.setInsets(status, insets.getInsetsIgnoringVisibility(status)).setVisible(status, true)
        } else @Suppress("DEPRECATION") insets.systemWindowInsets.let { bare.setSystemWindowInsets(Insets.of(it.left, it.top, it.right, minOf(it.bottom, insets.stableInsets.bottom))) }
        return ViewCompat.onApplyWindowInsets(v, bare.build())
    }
    override fun onPrepare(animation: WindowInsetsAnimationCompat) { moving++ }
    override fun onProgress(insets: WindowInsetsCompat, running: List<WindowInsetsAnimationCompat>) = insets
    override fun onEnd(animation: WindowInsetsAnimationCompat) { moving = maxOf(0, moving - 1); if (!wanted && moving == 0) view.post { drop() } }

    private fun lift() {
        wanted = false
        val up = ViewCompat.getRootWindowInsets(view)?.isVisible(WindowInsetsCompat.Type.ime()) == true
        if (moving == 0 && !up) drop() else view.postDelayed({ drop() }, 600)
    }

    private fun drop() {
        if (wanted || all[view] !== this) return
        all.remove(view)
        ViewCompat.setOnApplyWindowInsetsListener(view, null)
        ViewCompat.setWindowInsetsAnimationCallback(view, null)
        ViewCompat.requestApplyInsets(view)
    }

    companion object {
        private val all = WeakHashMap<View, KeyboardShield>()

        fun over(view: View, wanted: Boolean) {
            val had = all[view]
            if (!wanted) { if (had?.wanted == true) had.lift(); return }
            if (had != null) { had.wanted = true; return }
            val shield = KeyboardShield(view)
            all[view] = shield
            ViewCompat.setOnApplyWindowInsetsListener(view, shield)
            ViewCompat.setWindowInsetsAnimationCallback(view, shield)
        }
    }
}
