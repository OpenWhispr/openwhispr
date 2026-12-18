package com.openwhispr.dictation

import android.content.Context
import android.graphics.*
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.TextUtils
import android.util.TypedValue
import android.view.*
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView

/** A small overlay window that never takes focus, so the text box keeps its caret and selection. */
internal fun overlayParams() = WindowManager.LayoutParams(
  WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
  WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
  WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
  PixelFormat.TRANSLUCENT,
).apply { gravity = Gravity.TOP or Gravity.START }.withoutMoveAnimation()

/**
 * Turns off the system's move animation for an overlay window. Android otherwise slides a window from
 * its old spot whenever it moves while changing size, so the right-docked bubble jumped out and back
 * each time its ✕ or menu appeared, or a dot grew back under a finger (Josh, 20 Nov). The overlays
 * place themselves and animate their own content.
 */
internal fun WindowManager.LayoutParams.withoutMoveAnimation() = apply {
  if (Build.VERSION.SDK_INT >= 34) setCanPlayMoveAnimation(false)
  // PRIVATE_FLAG_NO_MOVE_ANIMATION, which setCanPlayMoveAnimation sets on newer Android.
  else runCatching { WindowManager.LayoutParams::class.java.getField("privateFlags").let { it.setInt(this, it.getInt(this) or 0x40) } }
}

/** The three brand-blue bars at the start of the status tab. */
private class TabGlyph(context: Context) : View(context) {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  init {
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    BubbleColors.themed(this) { paint.color = BubbleColors.brand }
  }
  override fun onDraw(canvas: Canvas) {
    val u = width / 14f
    val r = 1.1f * u
    canvas.drawRoundRect(2 * u, 5 * u, 4.2f * u, 9 * u, r, r, paint)
    canvas.drawRoundRect(6 * u, 2 * u, 8.2f * u, 12 * u, r, r, paint)
    canvas.drawRoundRect(10 * u, 5 * u, 12.2f * u, 9 * u, r, r, paint)
  }
}

/** Concentric 32 dp circular icon badge at the trailing end of the 40 dp status tab (16 dp + 4 dp = 20 dp). */
private class TabActionBadge(context: Context) : FrameLayout(context) {
  private val glyph = TabActionGlyph(context)
  var icon: TabActionIcon
    get() = glyph.icon
    set(value) { glyph.icon = value }

  init {
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    clipChildren = false; clipToPadding = false
    BubbleColors.themed(this) {
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(BubbleColors.brandTint)
      }
    }
    addView(glyph, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  /** Crisp ease-out settle on the inner glyph while the 32 dp concentric circle stays steady. */
  fun pop() = glyph.pop()
}

private class TabActionGlyph(context: Context) : View(context) {
  private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND
  }
  private val backSheet = Path()
  private val checkPath = Path()
  var icon: TabActionIcon = TabActionIcon.COPY
    set(value) { if (field != value) { field = value; invalidate() } }

  init {
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    BubbleColors.themed(this) { stroke.color = BubbleColors.brand }
  }

  fun pop() {
    animate().cancel()
    if (BubbleMotion.reduced(context)) { scaleX = 1f; scaleY = 1f; alpha = 1f; return }
    scaleX = 0.92f; scaleY = 0.92f; alpha = 0f
    animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(160).setInterpolator(BubbleMotion.easeOut).start()
  }

  override fun onDraw(canvas: Canvas) {
    val w = width.toFloat(); val h = height.toFloat()
    // 15 dp glyph inside the 32 dp circle, drawn on a 24-unit grid to match the Lucide strokes.
    val glyphSize = minOf(w, h) * 15f / 32f
    val ox = (w - glyphSize) / 2f; val oy = (h - glyphSize) / 2f
    val u = glyphSize / 24f
    when (icon) {
      TabActionIcon.COPY -> {
        stroke.strokeWidth = 1.85f * u
        val cr = 2.4f * u
        canvas.drawRoundRect(ox + 9f * u, oy + 9f * u, ox + 20f * u, oy + 20f * u, cr, cr, stroke)
        backSheet.reset()
        backSheet.moveTo(ox + 5f * u, oy + 15f * u)
        backSheet.lineTo(ox + 4.4f * u, oy + 15f * u)
        backSheet.cubicTo(ox + 3.63f * u, oy + 15f * u, ox + 3f * u, oy + 14.37f * u, ox + 3f * u, oy + 13.6f * u)
        backSheet.lineTo(ox + 3f * u, oy + 4.4f * u)
        backSheet.cubicTo(ox + 3f * u, oy + 3.63f * u, ox + 3.63f * u, oy + 3f * u, ox + 4.4f * u, oy + 3f * u)
        backSheet.lineTo(ox + 13.6f * u, oy + 3f * u)
        backSheet.cubicTo(ox + 14.37f * u, oy + 3f * u, ox + 15f * u, oy + 3.63f * u, ox + 15f * u, oy + 4.4f * u)
        backSheet.lineTo(ox + 15f * u, oy + 5f * u)
        canvas.drawPath(backSheet, stroke)
      }
      TabActionIcon.COPIED_CHECK -> {
        stroke.strokeWidth = 2.1f * u
        checkPath.reset()
        checkPath.moveTo(ox + 5.5f * u, oy + 12.5f * u)
        checkPath.lineTo(ox + 10f * u, oy + 17f * u)
        checkPath.lineTo(ox + 18.5f * u, oy + 7.5f * u)
        canvas.drawPath(checkPath, stroke)
      }
    }
  }
}

/** What a status tab says: its words, and at most one brand-blue action (text or concentric icon badge). */
data class TabMessage(
  val label: CharSequence,
  val action: CharSequence? = null,
  val onAction: (() -> Unit)? = null,
  /** Tapping the words themselves (Saved copies the text from either). */
  val onLabel: (() -> Unit)? = null,
  /** Concentric 32 dp icon badge in place of a text action (Saved's Copy icon and Copied's ✓). */
  val actionIcon: TabActionIcon? = null,
  /** Spoken name for [actionIcon], announced with [label] by TalkBack. */
  val actionDescription: CharSequence? = null,
  /** Whether it leaves by itself after [holdMs]; "Still writing…" stays until the words land. */
  val leaves: Boolean = true,
  /** Grey words, for a settled state such as the Dictionary's "Won't learn “Synty”" after Undo. */
  val muted: Boolean = false,
  /** Another 14 dp glyph in place of the brand bars (the Dictionary's book). */
  val glyph: ((Context) -> View)? = null,
  /** No glyph at all (the first-time hint). */
  val plain: Boolean = false,
  /** How long it stays out when nothing touches it. */
  val holdMs: Long = BubbleMenuPolicy.TAB_HOLD_MS,
)

/**
 * The status tab beside the bubble (Variant 1, V1/Status tab): its own small white pill with the
 * glass edge, 40 dp tall at every bubble size, 8 dp from the bubble's edge, mirrored when docked left.
 * It slides 16 dp toward the middle of the screen and fades in (240 ms ease-out, a light tick), stays
 * 4 s (longer while a finger is on it), then slides back and fades (180 ms ease-out). It never touches
 * or resizes the bubble, and never takes focus.
 *
 * Shared by the dictation messages and the Dictionary's "Learned" tab: both call [show] with the
 * bubble's visible rectangle on screen.
 */
class StatusTab(private val context: Context, private val windows: OverlayWindows, private val font: Typeface) {
  private val handler = Handler(Looper.getMainLooper())
  private var window: FrameLayout? = null
  private var pill: LinearLayout? = null
  private var label: TextView? = null
  private var action: TextView? = null
  private var badge: TabActionBadge? = null
  private val params = overlayParams()
  private var anchor = Rect()
  private var dockRight = true
  private var touching = false
  private var pressedScale = false
  private var shownAt = 0L
  private var releasedAt: Long? = null
  private var message: TabMessage? = null
  private var onGone: (() -> Unit)? = null
  private var pendingRemoved: (() -> Unit)? = null
  /** Leaving by itself (untouched) is the only way [onGone] runs, once the 180 ms exit finishes; an action or [hide] doesn't. */
  private val leave = Runnable { val gone = onGone; hide(onRemoved = gone) }

  /** Size & look's see-through, which the bubble's status follows too. */
  var opacity = 1f
    set(value) { field = value; window?.alpha = value }

  val showing get() = message != null
  /** The words out now, so a caller can tell its own tab from another's. */
  val currentLabel get() = message?.label

  private fun dp(value: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.resources.displayMetrics)
  private val room get() = dp(12f).toInt()

  /**
   * Slides the tab out beside [bubble] (screen coordinates of the bubble's visible circle). A tab
   * already out changes its words in place; an exiting tab reverses cleanly from its current frame.
   * [gone] runs only if it leaves by itself.
   */
  fun show(next: TabMessage, bubble: Rect, right: Boolean, gone: (() -> Unit)? = null) {
    handler.removeCallbacks(leave)
    pendingRemoved = null
    val previousIcon = message?.actionIcon
    val wasShowing = message != null
    val attached = window?.isAttachedToWindow == true
    if (attached && !wasShowing) {
      pill?.animate()?.withEndAction(null)?.cancel()
    }
    message = next; onGone = gone; anchor = Rect(bubble); dockRight = right
    if (!attached) build()
    apply(next, wasShowing && attached && previousIcon != null && next.actionIcon != null && previousIcon != next.actionIcon)
    place()
    // Added only once it knows where it goes, so its first frame is already beside the bubble.
    if (!attached) window?.let { windows.addView(it, params) }
    shownAt = SystemClock.uptimeMillis(); releasedAt = null
    schedule()
    pill?.announceForAccessibility(listOfNotNull(next.label, next.action ?: next.actionDescription).joinToString(" · "))
    if (!wasShowing) slideIn(retarget = attached)
  }

  /** Follows the bubble when it moves or shrinks. */
  fun follow(bubble: Rect, right: Boolean) {
    if (message == null) return
    anchor = Rect(bubble); dockRight = right
    place()
  }

  /** Slides the tab back and removes its window. */
  fun hide(animate: Boolean = true, onRemoved: (() -> Unit)? = null) {
    handler.removeCallbacks(leave)
    pendingRemoved = onRemoved
    val view = window ?: return
    val content = pill
    val alreadyExiting = message == null
    message = null; onGone = null; touching = false
    if (pressedScale || (content != null && (content.scaleX != 1f || content.scaleY != 1f))) {
      pressedScale = false
      if (!alreadyExiting) content?.animate()?.cancel()
      content?.scaleX = 1f; content?.scaleY = 1f
    }
    content?.apply { setOnClickListener(null); isClickable = false; isFocusable = false }
    label?.apply { setOnClickListener(null); isClickable = false }
    action?.apply { setOnClickListener(null); isClickable = false }
    val remove = {
      if (message == null) {
        val after = pendingRemoved; pendingRemoved = null
        runCatching { windows.removeView(view) }
        if (window === view) { window = null; pill = null; label = null; action = null; badge = null }
        after?.invoke()
      }
    }
    if (!animate || content == null || !view.isAttachedToWindow || BubbleMotion.reduced(context)) {
      content?.animate()?.withEndAction(null)?.cancel()
      remove()
    } else if (!alreadyExiting) {
      content.animate().translationX(slideFrom()).alpha(0f).setDuration(180).setInterpolator(BubbleMotion.easeOut)
        .withEndAction(remove).start()
    }
  }

  private fun slideFrom() = if (dockRight) dp(16f) else -dp(16f)

  private fun build() {
    val holder = FrameLayout(context).apply { setPadding(room, room, room, room); clipToPadding = false; clipChildren = false; alpha = opacity }
    val content = object : LinearLayout(context) {
      // Tracks a finger across the pill and any clickable child, and gives whole-pill button press feedback.
      override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (message == null) return false
        when (event.actionMasked) {
          MotionEvent.ACTION_DOWN -> {
            touching = true; handler.removeCallbacks(leave)
            if (isClickable && !BubbleMotion.reduced(context)) {
              pressedScale = true
              animate().scaleX(0.97f).scaleY(0.97f).setDuration(140).setInterpolator(BubbleMotion.easeOut).start()
            }
          }
          MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
            touching = false; releasedAt = SystemClock.uptimeMillis()
            if (pressedScale || scaleX != 1f || scaleY != 1f) {
              pressedScale = false
              animate().scaleX(1f).scaleY(1f).setDuration(110).setInterpolator(BubbleMotion.easeOut).start()
            }
          }
        }
        super.dispatchTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) schedule()
        return true
      }

      override fun onDetachedFromWindow() {
        touching = false; pressedScale = false
        super.onDetachedFromWindow()
      }
    }.apply {
      orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
      BubbleColors.themed(this) {
        background = GradientDrawable().apply {
          setColor(BubbleColors.surface); cornerRadius = dp(20f); setStroke(dp(1f).toInt().coerceAtLeast(1), BubbleColors.hairline)
        }
      }
      elevation = dp(3f)
      setPaddingRelative(dp(12f).toInt(), 0, dp(14f).toInt(), 0)
    }
    content.addView(TabGlyph(context), LinearLayout.LayoutParams(dp(14f).toInt(), dp(14f).toInt()))
    val words = text { if (message?.muted == true) BubbleColors.secondary else BubbleColors.ink }
    content.addView(words, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.MATCH_PARENT).apply { marginStart = dp(8f).toInt() })
    val button = text { BubbleColors.brand }
    content.addView(button, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.MATCH_PARENT).apply { marginStart = dp(8f).toInt() })
    val iconBadge = TabActionBadge(context)
    content.addView(iconBadge, LinearLayout.LayoutParams(dp(32f).toInt(), dp(32f).toInt()).apply { marginStart = dp(10f).toInt() })
    holder.addView(content, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, dp(40f).toInt()))
    window = holder; pill = content; label = words; action = button; badge = iconBadge
    // Once laid out (and whenever new words change its width), place it again from its real width.
    content.addOnLayoutChangeListener { _, left, _, right, _, oldLeft, _, oldRight, _ ->
      if (right - left != oldRight - oldLeft && message != null) place()
    }
  }

  private fun text(color: () -> Int) = TextView(context).apply {
    BubbleColors.themed(this) { setTextColor(color()) }
    typeface = font; setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
    maxLines = 1; ellipsize = TextUtils.TruncateAt.END; gravity = Gravity.CENTER_VERTICAL
    maxWidth = dp(200f).toInt()
  }

  private fun apply(next: TabMessage, popBadge: Boolean = false) {
    val iconMode = next.actionIcon != null
    val wholePillClickable = iconMode && next.onAction != null
    pill?.let { content ->
      val icon = next.glyph?.invoke(context) ?: TabGlyph(context)
      content.removeViewAt(0)
      content.addView(icon, 0, LinearLayout.LayoutParams(dp(14f).toInt(), dp(14f).toInt()))
      icon.visibility = if (next.plain) View.GONE else View.VISIBLE
      // Concentric 4 dp trailing inset around the 32 dp circular icon badge (16 dp + 4 dp = 20 dp).
      val endPad = if (iconMode) 4f else 14f
      content.setPaddingRelative(dp(if (next.plain) 14f else 12f).toInt(), 0, dp(endPad).toInt(), 0)
      content.setOnClickListener(if (wholePillClickable) View.OnClickListener { next.onAction?.invoke() } else null)
      content.isClickable = wholePillClickable
      content.isFocusable = wholePillClickable
      if (!wholePillClickable && (pressedScale || content.scaleX != 1f || content.scaleY != 1f)) {
        pressedScale = false
        if (BubbleMotion.reduced(context)) { content.scaleX = 1f; content.scaleY = 1f }
        else content.animate().scaleX(1f).scaleY(1f).setDuration(110).setInterpolator(BubbleMotion.easeOut).start()
      }
      content.contentDescription = when {
        wholePillClickable -> listOfNotNull(next.label, next.actionDescription).joinToString(", ")
        iconMode -> next.label
        else -> null
      }
    }
    var actionWidth = 0
    action?.apply {
      text = if (iconMode) "" else next.action ?: ""
      visibility = if (iconMode || next.action == null) View.GONE else View.VISIBLE
      val actionActs = !iconMode && next.onAction != null
      setOnClickListener(if (actionActs) View.OnClickListener { next.onAction?.invoke() } else null)
      isClickable = actionActs
      // A tab action is a 40 dp target, not just its words.
      val pad = dp(6f).toInt(); setPaddingRelative(pad, 0, pad, 0)
      if (visibility == View.VISIBLE) {
        measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        actionWidth = measuredWidth
      }
    }
    val screenW = context.resources.displayMetrics.widthPixels
    val availableForLabel = when {
      iconMode -> (screenW - anchor.width() - dp(96f).toInt()).coerceAtLeast(dp(96f).toInt())
      actionWidth > 0 -> minOf(dp(200f).toInt(), (screenW - anchor.width() - actionWidth - dp(62f).toInt()).coerceAtLeast(dp(84f).toInt()))
      else -> minOf(dp(220f).toInt(), (screenW - anchor.width() - dp(56f).toInt()).coerceAtLeast(dp(96f).toInt()))
    }
    label?.apply {
      (layoutParams as? LinearLayout.LayoutParams)?.marginStart = if (next.plain) 0 else dp(8f).toInt()
      maxWidth = availableForLabel
      setTextColor(if (next.muted) BubbleColors.secondary else BubbleColors.ink)
      text = next.label
      val labelActs = !wholePillClickable && next.onLabel != null
      setOnClickListener(if (labelActs) View.OnClickListener { next.onLabel?.invoke() } else null)
      isClickable = labelActs
      importantForAccessibility = if (iconMode) View.IMPORTANT_FOR_ACCESSIBILITY_NO else View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    }
    badge?.apply {
      visibility = if (iconMode) View.VISIBLE else View.GONE
      if (next.actionIcon != null) {
        icon = next.actionIcon
        if (popBadge) pop()
      }
    }
  }

  /**
   * Puts the pill 8 dp from the bubble's edge. Uses the pill's laid-out width once it has one: a
   * measure taken before layout came out short on the A73, and the tab overlapped the bubble.
   */
  private fun place() {
    val view = window ?: return
    val content = pill ?: return
    val tabWidth = if (content.width > 0) content.width else {
      view.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
      view.measuredWidth - 2 * room
    }
    val gap = dp(8f).toInt()
    params.x = if (dockRight) anchor.left - gap - tabWidth - room else anchor.right + gap - room
    params.y = anchor.centerY() - dp(20f).toInt() - room
    if (view.isAttachedToWindow) runCatching { windows.updateViewLayout(view, params) }
  }

  private fun slideIn(retarget: Boolean = false) {
    val content = pill ?: return
    if (BubbleMotion.reduced(context)) {
      content.translationX = 0f; content.alpha = 1f
    } else {
      if (!retarget) {
        content.translationX = slideFrom(); content.alpha = 0f
      }
      content.animate().translationX(0f).alpha(1f).setDuration(if (retarget) 200 else 240).setInterpolator(BubbleMotion.easeOut).start()
    }
    content.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
  }

  private fun schedule() {
    handler.removeCallbacks(leave)
    if (message?.leaves != true) return
    val at = BubbleMenuPolicy.tabLeavesAt(shownAt, releasedAt, touching, message?.holdMs ?: BubbleMenuPolicy.TAB_HOLD_MS) ?: return
    handler.postAtTime(leave, at)
  }
}

/**
 * The dark toast at the bottom ("Bubble hidden for 15 minutes · Undo"). It rises 200 ms, stays 4 s
 * and sinks 200 ms; Undo runs its action and closes it.
 */
class BottomToast(private val context: Context, private val windows: OverlayWindows, private val font: Typeface) {
  private val handler = Handler(Looper.getMainLooper())
  private var window: FrameLayout? = null
  private val params = overlayParams().apply { gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL }
  private val leave = Runnable { hide() }
  private fun dp(value: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.resources.displayMetrics)

  /** Shows [text] with an optional Undo, its bottom edge at [bottom] (screen y). */
  fun show(text: CharSequence, undo: CharSequence?, bottom: Int, onUndo: (() -> Unit)?) {
    hide(false)
    val room = dp(12f).toInt()
    val holder = FrameLayout(context).apply { setPadding(room, room, room, room); clipToPadding = false }
    val pill = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
      BubbleColors.themed(this) { background = GradientDrawable().apply { setColor(BubbleColors.toast); cornerRadius = dp(20f) } }
      elevation = dp(6f)
      setPadding(dp(16f).toInt(), 0, dp(10f).toInt(), 0)
    }
    pill.addView(TextView(context).apply {
      this.text = text; typeface = font; setTextColor(Color.WHITE); setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      maxLines = 1; ellipsize = TextUtils.TruncateAt.END; gravity = Gravity.CENTER_VERTICAL
      maxWidth = dp(260f).toInt()
    }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.MATCH_PARENT))
    if (undo != null && onUndo != null) pill.addView(TextView(context).apply {
      this.text = undo; typeface = font; setTextColor(BubbleColors.toastAction); setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      gravity = Gravity.CENTER_VERTICAL; val pad = dp(8f).toInt(); setPadding(pad, 0, pad, 0)
      isClickable = true; setOnClickListener { hide(); onUndo() }
    }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.MATCH_PARENT).apply { marginStart = dp(4f).toInt() })
    else pill.setPadding(dp(16f).toInt(), 0, dp(16f).toInt(), 0)
    holder.addView(pill, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, dp(40f).toInt()))
    params.y = bottom - dp(40f).toInt() - room
    window = holder
    runCatching { windows.addView(holder, params) }.onFailure { window = null; return }
    pill.translationY = dp(16f); pill.alpha = 0f
    pill.animate().translationY(0f).alpha(1f).setDuration(200).setInterpolator(BubbleMotion.emphasizedDecelerate).start()
    pill.announceForAccessibility(listOfNotNull(text, undo).joinToString(" · "))
    handler.postDelayed(leave, BubbleMenuPolicy.TOAST_HOLD_MS)
  }

  fun hide(animate: Boolean = true) {
    handler.removeCallbacks(leave)
    val view = window ?: return
    window = null
    val pill = view.getChildAt(0)
    val remove = { runCatching { windows.removeView(view) }; Unit }
    if (!animate || pill == null || !view.isAttachedToWindow) remove()
    else pill.animate().translationY(dp(16f)).alpha(0f).setDuration(200).setInterpolator(BubbleMotion.emphasizedAccelerate).withEndAction(remove).start()
  }
}
