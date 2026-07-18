/**
 * EffectsController — state-driven visual effects that live
 * beneath the avatar. Currently just a soft glow disc, but
 * the class is the natural home for future effects (ground
 * particles, screen-space shimmer, ambient sparkles, …).
 *
 * The glow disc renders a soft additive ring whose colour
 * and intensity track the companion's current state. It
 * fades smoothly when the state changes so a sudden
 * listening→idle transition does not flash.
 *
 * The disc sits at y≈0 (just above the stand) and is
 * rendered before the avatar so additive blending works
 * even with depthWrite disabled.
 */

import * as THREE from "three";
import type { CompanionPackage, CompanionState } from "../types";

const GLOW_DISC_RADIUS = 0.65;
const GLOW_DISC_SEGMENTS = 64;
const STATE_FADE_TAU = 0.45;  // s — exponential smoothing for colour/intensity.

export class EffectsController {
  readonly root: THREE.Group;
  private readonly glowDisc: THREE.Mesh;
  private readonly glowMaterial: THREE.ShaderMaterial;
  private currentColor: THREE.Color;
  private currentIntensity = 0;
  private targetColor: THREE.Color;
  private targetIntensity = 0;
  /** Per-state target color/intensity tables. */
  private readonly stateTable: Record<CompanionState, { color: THREE.Color; intensity: number }>;

  constructor(comp: CompanionPackage) {
    this.root = new THREE.Group();
    this.root.name = "Effects";
    this.stateTable = this.buildStateTable(comp);
    this.currentColor = this.stateTable.idle.color.clone();
    this.targetColor = this.stateTable.idle.color.clone();
    this.targetIntensity = 0;

    this.glowMaterial = this.buildGlowMaterial();
    // The glow disc's radius follows the stand's scale so
    // a smaller stand (e.g. a collectible pedestal) gets a
    // proportionally smaller glow. The contact shadow on the
    // stand scales with the stand, so the glow should too.
    const glowRadius = GLOW_DISC_RADIUS * comp.stand.scale;
    const discGeom = new THREE.CircleGeometry(glowRadius, GLOW_DISC_SEGMENTS);
    discGeom.rotateX(-Math.PI / 2);
    // Sits 0.002 above the stand surface — above the contact
    // shadow (y=0.0005) so the glow blends with the dark disc
    // rather than z-fights it.
    this.glowDisc = new THREE.Mesh(discGeom, this.glowMaterial);
    this.glowDisc.position.y = 0.002;
    this.glowDisc.renderOrder = -1;
    this.root.add(this.glowDisc);
  }

  /** Switch the soft glow to a different state. */
  setState(state: CompanionState): void {
    const entry = this.stateTable[state];
    this.targetColor.copy(entry.color);
    this.targetIntensity = entry.intensity;
  }

  /** Per-frame tick. Fades the glow colour and intensity. */
  tick(dt: number, nowSec: number): void {
    const alpha = 1 - Math.exp(-dt / STATE_FADE_TAU);
    this.currentColor.lerp(this.targetColor, alpha);
    this.currentIntensity += (this.targetIntensity - this.currentIntensity) * alpha;
    this.glowMaterial.uniforms.uColor.value.copy(this.currentColor);
    this.glowMaterial.uniforms.uIntensity.value = this.currentIntensity;
    this.glowMaterial.uniforms.uTime.value = nowSec;
  }

  dispose(): void {
    this.glowDisc.geometry.dispose();
    this.glowMaterial.dispose();
  }

  // -- internals --------------------------------------------------------

  private buildStateTable(comp: CompanionPackage) {
    const out: Record<CompanionState, { color: THREE.Color; intensity: number }> = {
      idle:      { color: new THREE.Color(0x000000), intensity: 0 },
      listening: { color: new THREE.Color(0x000000), intensity: 0 },
      thinking:  { color: new THREE.Color(0x000000), intensity: 0 },
      speaking:  { color: new THREE.Color(0x000000), intensity: 0 },
      error:     { color: new THREE.Color(0x000000), intensity: 0 },
    };
    const map = comp.stateGlow;
    out.idle.color.set(map.idle.color);
    out.idle.intensity = map.idle.intensity;
    out.listening.color.set(map.listening.color);
    out.listening.intensity = map.listening.intensity;
    out.thinking.color.set(map.thinking.color);
    out.thinking.intensity = map.thinking.intensity;
    out.speaking.color.set(map.speaking.color);
    out.speaking.intensity = map.speaking.intensity;
    out.error.color.set(map.error.color);
    out.error.intensity = map.error.intensity;
    return out;
  }

  private buildGlowMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uColor:     { value: new THREE.Color(0x000000) },
        uIntensity: { value: 0 },
        uTime:      { value: 0 },
      },
      vertexShader: /* glsl */`
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        precision highp float;
        uniform vec3  uColor;
        uniform float uIntensity;
        uniform float uTime;
        varying vec2  vUv;

        // Soft radial gradient + inner ring + slow breathing pulse.
        // Additive blending so it never darkens the desktop.
        void main() {
          vec2 p = vUv - 0.5;
          float r = length(p) * 2.0;
          float falloff = smoothstep(1.0, 0.0, r);
          float ring = exp(-pow((r - 0.55) * 8.0, 2.0)) * 0.4;
          float pulse = 0.85 + 0.15 * sin(uTime * 1.6);
          float a = (falloff * 0.7 + ring) * pulse * uIntensity;
          if (a < 0.001) discard;
          gl_FragColor = vec4(uColor * a, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
  }
}
