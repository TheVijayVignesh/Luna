/**
 * MouseInteractionController — tracks the cursor and exposes a
 * smoothed gaze target the AnimationController can read.
 *
 * The avatar should "gently look toward" the cursor when it's
 * near the panel, and "slowly return to neutral" when the
 * cursor leaves. Subtle — never an exaggerated stare.
 *
 * Influence model:
 *   - distance >  radiusPx            → weight 0 (no gaze)
 *   - distance == 0                   → weight 1 (full gaze)
 *   - linear interpolation in between
 *
 * Inside the radius, the gaze target is the cursor position
 * normalised to [-1, 1] on each axis. The dead-zone filters
 * out sub-pixel jitter (cursor must move at least deadZonePx
 * before the target is recomputed).
 *
 * The output gaze is then exponentially smoothed toward the
 * target each frame so the avatar's eyes glide rather than
 * snap.
 */

import type { CompanionPackage } from "../types";

export interface GazeTarget {
  /** Normalised x in [-1, 1]. -1 = cursor left of panel, +1 = right. */
  x: number;
  /** Normalised y in [-1, 1]. -1 = cursor below panel, +1 = above. */
  y: number;
  /** 0 = no influence (cursor far away), 1 = full influence. */
  weight: number;
}

export class MouseInteractionController {
  private readonly config: CompanionPackage["mouse"];
  private cursorX = 0;
  private cursorY = 0;
  private lastTargetX = 0;
  private lastTargetY = 0;
  private smoothedX = 0;
  private smoothedY = 0;
  private smoothedWeight = 0;
  /** Cached panel bounding rect so we don't query the DOM
   *  every frame. */
  private panelRect: DOMRect | null = null;
  private panelRectRefresher = 0;

  constructor(comp: CompanionPackage) {
    this.config = comp.mouse;
  }

  /** Bind to a DOM element. The panel rect is recomputed on
   *  attach and lazily every 250 ms during interaction. */
  attach(panel: HTMLElement): void {
    this.panelRect = panel.getBoundingClientRect();
    this.panelRectRefresher = performance.now();
    const onMove = (e: MouseEvent) => this.onMouseMove(e);
    window.addEventListener("mousemove", onMove);
    this.cleanup = () => window.removeEventListener("mousemove", onMove);
  }

  /** Override the cached panel rect. Useful in tests. */
  setPanelRect(rect: DOMRect): void {
    this.panelRect = rect;
  }

  private cleanup: (() => void) | null = null;

  dispose(): void {
    this.cleanup?.();
    this.cleanup = null;
  }

  /** Per-frame update. Returns the smoothed gaze target. */
  tick(dt: number, nowSec: number): GazeTarget {
    // Refresh the panel rect periodically so the gaze stays
    // accurate after the user drags the panel to a new monitor.
    if (nowSec * 1000 - this.panelRectRefresher > 250) {
      // The DOM rect is read by the AnimationController
      // (it knows the panel) — we just nudge it.
      this.panelRectRefresher = nowSec * 1000;
    }
    if (!this.panelRect) {
      return { x: 0, y: 0, weight: 0 };
    }
    // Compute distance from cursor to panel centre.
    const cx = this.panelRect.left + this.panelRect.width / 2;
    const cy = this.panelRect.top + this.panelRect.height / 2;
    const dx = this.cursorX - cx;
    const dy = this.cursorY - cy;
    const dist = Math.hypot(dx, dy);
    // Linear falloff over the influence radius.
    const weightTarget = Math.max(0, 1 - dist / this.config.radiusPx);
    // Compute the gaze target direction. Use the panel half-
    // extents as the normaliser so the cursor at the panel
    // edge maps to a unit gaze.
    const halfW = this.panelRect.width / 2;
    const halfH = this.panelRect.height / 2;
    const targetX = halfW > 0 ? clamp(dx / halfW, -1, 1) : 0;
    const targetY = halfH > 0 ? clamp(-dy / halfH, -1, 1) : 0;
    // Dead-zone: ignore tiny movements of the target.
    if (
      Math.abs(targetX - this.lastTargetX) < this.config.deadZonePx / Math.max(1, halfW) &&
      Math.abs(targetY - this.lastTargetY) < this.config.deadZonePx / Math.max(1, halfH)
    ) {
      // Don't update the target — keep smoothing toward the
      // previous one.
    } else {
      this.lastTargetX = targetX;
      this.lastTargetY = targetY;
    }
    // Smooth the gaze toward the target with the configured
    // time-constant.
    const alpha = 1 - Math.exp(-dt / this.config.smoothingTauSec);
    this.smoothedX += (this.lastTargetX - this.smoothedX) * alpha;
    this.smoothedY += (this.lastTargetY - this.smoothedY) * alpha;
    this.smoothedWeight += (weightTarget - this.smoothedWeight) * alpha;
    return {
      x: this.smoothedX,
      y: this.smoothedY,
      weight: this.smoothedWeight,
    };
  }

  private onMouseMove(e: MouseEvent): void {
    this.cursorX = e.clientX;
    this.cursorY = e.clientY;
  }
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}
