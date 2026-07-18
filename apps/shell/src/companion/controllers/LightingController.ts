/**
 * LightingController — owns the scene's four-light setup.
 *
 *   - Hemisphere: soft sky/ground ambient fill. Slight
 *     blue→navy gradient matches the panel's cool palette.
 *   - Key: warm directional light from the upper-front-right.
 *     Softer intensity than a default three-point setup; the
 *     goal is "alive" not "lit by software".
 *   - Fill: cool directional light from the upper-left.
 *     Lifts the shadow side so the avatar doesn't go flat.
 *   - Rim: a back-light from behind the avatar. Picks out the
 *     hair and shoulders; subtle, never the main light.
 *   - Accent: a soft point light below the avatar that tints
 *     with the current state. Cyan for listening, purple for
 *     thinking, warm for speaking, red for error, off for idle.
 *     The accent intensity ramps smoothly so a sudden
 *     listening→idle switch does not pop the colour.
 *
 * The contact shadow is the StandController's job, not this
 * one — a radial dark disc on the stand surface. Real shadow
 * maps would be over-engineering for a single static scene.
 */

import * as THREE from "three";
import type { CompanionPackage, CompanionState } from "../types";

const ACCENT_TAU = 0.45;
const ACCENT_TARGET_INTENSITY = 0.85;
const ACCENT_DISTANCE = 0.9;

export class LightingController {
  readonly root: THREE.Group;
  private readonly accent: THREE.PointLight;
  private readonly accentTargetColor = new THREE.Color(0x000000);
  private readonly accentCurrentColor = new THREE.Color(0x000000);
  private accentTargetIntensity = 0;
  private accentCurrentIntensity = 0;

  constructor(_comp: CompanionPackage) {
    this.root = new THREE.Group();
    this.root.name = "Lights";

    // 1. Ambient hemisphere. Cool sky, warmer ground — gives
    //    a subtle vertical gradient on the avatar's skin/clothes.
    const hemi = new THREE.HemisphereLight(0xb8d4ff, 0x2a1e22, 0.55);
    this.root.add(hemi);

    // 2. Key light. Soft, warm, upper-front-right. The main
    //    light; everything else supports it.
    const key = new THREE.DirectionalLight(0xfff1d8, 0.95);
    key.position.set(1.2, 2.2, 1.6);
    this.root.add(key);

    // 3. Fill. Cool, weaker, upper-front-left. Lifts the
    //    shadow side so the avatar doesn't go flat.
    const fill = new THREE.DirectionalLight(0x9fc7ff, 0.4);
    fill.position.set(-1.4, 1.6, 0.8);
    this.root.add(fill);

    // 4. Rim. Behind the avatar, slightly above. Picks out
    //    the hair and shoulder edges. Cool to separate from
    //    the warm key.
    const rim = new THREE.DirectionalLight(0xc6e0ff, 0.55);
    rim.position.set(-0.2, 1.8, -1.8);
    this.root.add(rim);

    // 5. State-tinted accent below the avatar. Pulses with
    //    state via the per-state intensity table.
    this.accent = new THREE.PointLight(0x000000, 0, ACCENT_DISTANCE, 2.0);
    this.accent.position.set(0, 0.05, 0);
    this.root.add(this.accent);
  }

  setState(state: CompanionState): void {
    const map: Record<CompanionState, { color: THREE.ColorRepresentation; on: boolean }> = {
      idle:      { color: 0x000000, on: false },
      listening: { color: 0x7af6ff, on: true },
      thinking:  { color: 0xb088ff, on: true },
      speaking:  { color: 0xffb78a, on: true },
      error:     { color: 0xff6b8a, on: true },
    };
    const entry = map[state];
    this.accentTargetColor.set(entry.color);
    this.accentTargetIntensity = entry.on ? ACCENT_TARGET_INTENSITY : 0;
  }

  tick(dt: number): void {
    const alpha = 1 - Math.exp(-dt / ACCENT_TAU);
    this.accentCurrentColor.lerp(this.accentTargetColor, alpha);
    this.accentCurrentIntensity += (this.accentTargetIntensity - this.accentCurrentIntensity) * alpha;
    this.accent.color.copy(this.accentCurrentColor);
    this.accent.intensity = this.accentCurrentIntensity;
  }

  dispose(): void {
    // Lights have no GPU resources; nothing to dispose.
  }
}
