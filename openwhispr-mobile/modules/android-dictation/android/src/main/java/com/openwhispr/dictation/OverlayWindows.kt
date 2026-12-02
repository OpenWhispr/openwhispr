package com.openwhispr.dictation

import android.view.View
import android.view.WindowManager

/**
 * Every overlay window of the bubble (the bubble, its tabs, the hide target, the toast) is added
 * through this, so all of them can change layer together.
 *
 * They normally sit in the app overlay layer (TYPE_APPLICATION_OVERLAY), which the pulled-down
 * notification shade covers. While someone types in a reply box inside the shade, [moveTo] puts them
 * in the accessibility service's overlay layer, which Android draws above the shade, and puts them
 * back afterwards. A window can't change type in place, so a move removes and re-adds each window
 * in the order they were first added (the learned tab and hide target stay under the bubble). Views
 * keep their state across a move: only their windows are new. Main thread only.
 */
class OverlayWindows(private val app: WindowManager) {
  private val added = LinkedHashMap<View, WindowManager.LayoutParams>()
  private var manager: WindowManager = app
  var layer = OverlayLayer.APP; private set

  fun addView(view: View, params: WindowManager.LayoutParams) {
    stamp(params)
    manager.addView(view, params)
    added[view] = params
  }
  fun removeView(view: View) {
    added.remove(view)
    manager.removeView(view)
  }
  fun updateViewLayout(view: View, params: WindowManager.LayoutParams) = manager.updateViewLayout(view, params)

  /**
   * Moves every window to [next]; [accessibility] is the accessibility service's window manager, the
   * only one that can add an accessibility overlay. Without it the windows stay in the app layer.
   */
  fun moveTo(next: OverlayLayer, accessibility: WindowManager?) {
    if (next == layer) return
    val target = if (next == OverlayLayer.ABOVE_SHADE) accessibility ?: return else app
    val views = added.keys.toList()
    // Removed at once, not on the next frame, so the same views can be added again straight away.
    views.forEach { runCatching { manager.removeViewImmediate(it) } }
    if (attach(target, next, views) || next == OverlayLayer.APP) return
    // A window the accessibility layer refused (the service going away mid-move): all go back to the
    // app layer, so the bubble is never left half in one layer and half in the other.
    DebugLog.event('W', "bubble", "layer.failed", "to" to next)
    views.forEach { runCatching { target.removeViewImmediate(it) } }
    attach(app, OverlayLayer.APP, views)
  }

  /** Adds [views] to [target] in their original order; false if any was refused. */
  private fun attach(target: WindowManager, next: OverlayLayer, views: List<View>): Boolean {
    manager = target; layer = next
    var ok = true
    for (view in views) {
      val params = added[view] ?: continue
      stamp(params)
      if (runCatching { target.addView(view, params) }.isFailure) ok = false
    }
    DebugLog.event('I', "bubble", "layer", "to" to next, "windows" to views.size, "ok" to ok)
    return ok
  }

  private fun stamp(params: WindowManager.LayoutParams) {
    params.type = if (layer == OverlayLayer.ABOVE_SHADE) WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY
      else WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    // The accessibility service's window manager fills in its own token; the app layer needs none.
    params.token = null
  }
}
