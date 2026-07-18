/**
 * SceneRoot — the composition root for the companion scene.
 *
 * Owns every controller and the wiring between them. The
 * Renderer only ever knows about this class — controllers
 * are private implementation details.
 *
 * On construction, the SceneRoot:
 *   1. Constructs the controllers from the companion config.
 *   2. Adds their `.root` THREE.Group children to the
 *      renderer's SceneRoot in the spec'd order:
 *        Lights → Stand → Avatar → Effects
 *   3. Loads the avatar + stand assets asynchronously.
 *
 * The class is the only place that swaps the active
 * companion. `setActiveCompanion(...)` tears down the old
 * controllers, constructs new ones, and re-attaches them.
 *
 * The class is also the only place that exposes a single
 * `tick(dt, now)` so the Renderer can drive everything from
 * one callback.
 */

import * as THREE from "three";
import type { ConfigurationManager } from "./ConfigurationManager";
import type {
  CompanionPackage,
  CompanionScale,
  CompanionState,
} from "./types";
import { SCALE_DISTANCE_MULTIPLIER } from "./types";
import type { Renderer } from "./Renderer";
import { AvatarController } from "./controllers/AvatarController";
import { StandController } from "./controllers/StandController";
import { EffectsController } from "./controllers/EffectsController";
import { LightingController } from "./controllers/LightingController";
import { MouseInteractionController } from "./controllers/MouseInteractionController";
import { AnimationController } from "./controllers/AnimationController";
import { SpeechBubbleController } from "./controllers/SpeechBubbleController";

export class SceneRoot {
  private readonly renderer: Renderer;
  private readonly config: ConfigurationManager;
  private readonly speechBubble: SpeechBubbleController;
  private panel: HTMLElement | null = null;
  private avatar: AvatarController | null = null;
  private stand: StandController | null = null;
  private effects: EffectsController | null = null;
  private lighting: LightingController | null = null;
  private mouse: MouseInteractionController | null = null;
  private animation: AnimationController | null = null;
  private offTick: (() => void) | null = null;
  private mountPromise: Promise<void> | null = null;

  constructor(opts: {
    renderer: Renderer;
    config: ConfigurationManager;
    speechBubble: SpeechBubbleController;
    panel?: HTMLElement;
  }) {
    this.renderer = opts.renderer;
    this.config = opts.config;
    this.speechBubble = opts.speechBubble;
    this.panel = opts.panel ?? null;
  }

  /** Set the panel element for mouse-gaze calculations. */
  setPanel(panel: HTMLElement): void {
    this.panel = panel;
    this.mouse?.setPanelRect(panel.getBoundingClientRect());
  }

  /** Construct + load the active companion. Idempotent. */
  async mount(): Promise<void> {
    if (this.mountPromise) return this.mountPromise;
    this.mountPromise = this.doMount();
    return this.mountPromise;
  }

  private async doMount(): Promise<void> {
    const comp = this.config.getActiveCompanion();
    this.attachCompanion(comp);
    // Asset loads are independent; race them.
    await Promise.all([
      this.avatar?.load() ?? Promise.resolve(false),
      this.stand?.load() ?? Promise.resolve(false),
    ]);
    // The animation mixer needs the loaded VRM. Run the
    // init in parallel with the camera fit so the first
    // frames already play a base clip if one is available.
    this.animation?.init();
    // Apply the composition offset BEFORE fitting the camera
    // so the camera reads the offset world positions of the
    // avatar + stand.
    this.applyCompositionOffset(comp.composition.compositionOffsetY);
    this.fitCamera(SCALE_DISTANCE_MULTIPLIER[comp.scale]);
    // Enter the idle state explicitly so the breathing,
    // blinking, head sway, and micro-behaviours begin on
    // the very first frame — no delay between "VRM loaded"
    // and "alive".
    this.setState("idle");
  }

  /** Switch the active companion at runtime. Tears down the
   *  old controllers and constructs new ones from the new
   *  config. The Renderer does not need to be re-created. */
  async setActiveCompanion(id: string): Promise<void> {
    const comp = this.config.setActiveCompanion(id);
    this.detachCompanion();
    this.attachCompanion(comp);
    await Promise.all([
      this.avatar?.load() ?? Promise.resolve(false),
      this.stand?.load() ?? Promise.resolve(false),
    ]);
    this.animation?.init();
    this.applyCompositionOffset(comp.composition.compositionOffsetY);
    this.fitCamera(SCALE_DISTANCE_MULTIPLIER[comp.scale]);
    this.setState("idle");
  }

  /** Public state setter — wired to TTS / IPC events. */
  setState(state: CompanionState): void {
    this.animation?.setState(state);
  }

  /** Hint the next idle state — used by the conversation
   *  manager to bias the idle library toward listening /
   *  thinking / talking clips. The hint is one-shot; the
   *  state machine picks the actual clip from the pool. */
  hintIdleState(name: string): void {
    this.animation?.hintIdleState(name);
  }

  /** Set the logical size preset. Re-fits the camera so the
   *  avatar appears at the requested physical size. */
  setScale(scale: CompanionScale): void {
    this.fitCamera(SCALE_DISTANCE_MULTIPLIER[scale]);
  }

  /** Public TTS hooks — wired to TtsStart / TtsEnd events. */
  onTtsStart(text: string): void {
    this.speechBubble.show(text);
  }
  onTtsEnd(): void {
    this.speechBubble.hide();
  }

  /** Public viseme hook — called per TtsAudio frame. */
  onTtsViseme(viseme: number): void {
    this.avatar?.setMouthFromViseme(viseme);
  }
  onTtsAmplitude(amp: number): void {
    this.avatar?.setAudioAmplitude(amp);
  }

  /** Direct access to the speech bubble controller for the
   *  React <SpeechBubble /> component to subscribe to. */
  getSpeechBubbleController(): SpeechBubbleController {
    return this.speechBubble;
  }

  dispose(): void {
    this.offTick?.();
    this.offTick = null;
    this.detachCompanion();
  }

  // -- internals --------------------------------------------------------

  private attachCompanion(comp: CompanionPackage): void {
    this.avatar = new AvatarController(comp);
    this.stand = new StandController(comp);
    this.effects = new EffectsController(comp);
    this.lighting = new LightingController(comp);
    this.mouse = new MouseInteractionController(comp);
    if (this.panel) {
      this.mouse.setPanelRect(this.panel.getBoundingClientRect());
      this.mouse.attach(this.panel);
    }
    this.animation = new AnimationController({
      companion: comp,
      avatar: this.avatar,
      effects: this.effects,
      lighting: this.lighting,
      mouse: this.mouse,
    });

    // Spec'd scene order: Lights → Stand → Avatar → Effects.
    // The renderer's `sceneRoot` is the parent; we clear it
    // first so a re-attach is clean.
    const root = this.renderer.sceneRoot;
    while (root.children.length > 0) {
      const child = root.children[0];
      root.remove(child);
    }
    root.add(this.lighting.root);
    root.add(this.stand.root);
    root.add(this.avatar.root);
    root.add(this.effects.root);

    this.offTick = this.renderer.onTick((dt, nowSec) => {
      this.animation?.tick(dt, nowSec);
    });
  }

  private detachCompanion(): void {
    const root = this.renderer.sceneRoot;
    while (root.children.length > 0) {
      const child = root.children[0];
      root.remove(child);
    }
    this.offTick?.();
    this.offTick = null;
    this.animation?.dispose();
    this.avatar?.dispose();
    this.stand?.dispose();
    this.effects?.dispose();
    this.lighting?.dispose();
    this.mouse?.dispose();
    this.animation = null;
    this.avatar = null;
    this.stand = null;
    this.effects = null;
    this.lighting = null;
    this.mouse = null;
  }

  /** After the avatar is loaded, fit the camera so the avatar
   *  is the visual subject — fully visible, slightly above the
   *  geometric centre, with the stand as a backdrop.
   *
   *  Composition: portrait framing. The avatar's head sits a
   *  touch above the vertical centre, the stand hangs naturally
   *  below, the camera looks down at a small angle so the
   *  character feels "presented" rather than surveyed.
   *
   *  We compute the fit from the avatar's bounding box (not
   *  the whole scene root) so a huge stand GLB cannot push the
   *  camera so far back that the avatar becomes a pixel speck.
   *  The stand is part of the composition but the avatar is
   *  the subject.
   *
   *  `distanceMultiplier` adjusts the camera distance to
   *  support the logical size presets (tiny / small / medium /
   *  large). 1.0 = medium.
   *
   *  Phase 4 update — full island visible. The stand portion
   *  of the frame is now configurable via
   *  `comp.composition.standFrameCoverage` (default 0.95 of
   *  the stand depth) and `standBelowCoverage` (how much of
   *  the stand is *below* the avatar, default 1.0). This lets
   *  the full floating-island silhouette fit inside the
   *  transparent window. The avatar's head stays well clear
   *  of the top edge because the camera target sits a bit
   *  above the avatar's geometric centre and the entire
   *  composition is translated up by `compositionOffsetY`.
   */
  private fitCamera(distanceMultiplier: number = 1.0): void {
    const avatar = this.avatar;
    if (!avatar) return;
    const comp = this.config.getActiveCompanion();
    const composition = comp.composition;
    // Refresh the scene-root world matrix so the offset (if
    // any) is reflected in the bounding box. setFromObject
    // does not refresh parents on its own.
    this.renderer.sceneRoot.updateMatrixWorld(true);
    // Subject of the frame: the avatar's own sub-tree.
    const subjectBox = new THREE.Box3().setFromObject(avatar.root);
    if (subjectBox.isEmpty()) return;
    const subjectSize = subjectBox.getSize(new THREE.Vector3());
    const subjectCenter = subjectBox.getCenter(new THREE.Vector3());

    // The stand may extend below the avatar (floating-island
    // GLBs often hang rocks several units down). Pull the
    // frame down a bit so the stand gets visual real estate
    // without making the avatar tiny.
    const standBox = new THREE.Box3().setFromObject(this.stand?.root ?? avatar.root);
    const standSize = standBox.getSize(new THREE.Vector3());
    const standCenter = standBox.getCenter(new THREE.Vector3());

    // Frame vertically: the stand's full depth + avatar
    // height + headroom. The cap is removed so a tall
    // floating-island GLB can render in full — the
    // manifest's standFrameCoverage and standBelowCoverage
    // control the proportions.
    const standHeight = standSize.y * composition.standFrameCoverage;
    // Amount of stand that sits ABOVE the avatar's feet:
    // small (the avatar stands on top of the stand). Amount
    // that sits BELOW: the rest. standBelowCoverage scales
    // the below portion (1.0 = full below; 0.5 = half).
    const standAboveFeet = Math.min(0.06, standHeight * 0.1);
    const standBelowFeet = standHeight * composition.standBelowCoverage;
    // Total stand depth that must be in the frame.
    const headroom = 0.20;
    const frameHeight = subjectSize.y + headroom + standAboveFeet + standBelowFeet;
    // Frame horizontally: avatar width with a small breathing
    // room so the silhouette doesn't touch the panel edges.
    const frameWidth = subjectSize.x + 0.30;

    const aspect = this.renderer.camera.aspect;
    // Convert "what we want to see" to the camera distance so
    // the frame fits inside the viewport. We pick whichever
    // axis is tighter (the aspect-corrected one) so the panel
    // aspect ratio never clips a dimension.
    const halfHFov = THREE.MathUtils.degToRad(this.renderer.camera.fov) / 2;
    const halfVFov = Math.atan(Math.tan(halfHFov) * aspect);
    const distForHeight = (frameHeight / 2) / Math.tan(halfHFov);
    const distForWidth = (frameWidth / 2) / Math.tan(halfVFov);
    const dist = Math.max(distForHeight, distForWidth) * distanceMultiplier;

    // Camera target: the midpoint of the avatar's geometric
    // centre and the stand's bottom edge. This puts the
    // visual centre of (avatar + stand) at the screen
    // centre, so the full composition (avatar at the top,
    // stand at the bottom) fits in the frame. Without
    // this, the lookAt stays at the avatar's centre and
    // the stand's lower portion is clipped off the bottom
    // of the panel.
    const standBottomY = standBox.min.y;
    const targetY = (subjectCenter.y + standBottomY) / 2;
    const targetZ = standCenter.z;

    // Camera position: in front of the subject, with a small
    // downward look. Pixar concept art: a 6-10° downward tilt
    // on a near-eye-level camera.
    this.renderer.camera.position.set(
      subjectCenter.x,
      targetY + 0.05,
      subjectCenter.z + dist,
    );
    this.renderer.camera.lookAt(subjectCenter.x, targetY, targetZ);

    // [DIAG] Camera fit diagnostic
    console.info(
      "[camera] fit: subjectSize=" + subjectSize.toArray().map((v) => v.toFixed(2)).join(",") +
      " standSize=" + standSize.toArray().map((v) => v.toFixed(2)).join(",") +
      " frameH=" + frameHeight.toFixed(2) + " frameW=" + frameWidth.toFixed(2) +
      " dist=" + dist.toFixed(2) + " pos=[" +
      this.renderer.camera.position.toArray().map((v) => v.toFixed(2)).join(",") + "]"
    );
  }

  /** Apply a vertical offset to the entire scene root. Used
   *  to push the composition upward so the floating island's
   *  underside fits inside the transparent window without
   *  clipping the avatar's head.
   *
   *  The offset is a world-space Y translation. Lights are
   *  parented to the scene root, so they move with it.
   *
   *  We update the world matrix immediately so a subsequent
   *  `setFromObject(avatar.root)` picks up the offset — three.js
   *  `Box3.setFromObject` doesn't refresh parents. */
  private applyCompositionOffset(offsetY: number): void {
    if (offsetY === 0) return;
    this.renderer.sceneRoot.position.y = offsetY;
    this.renderer.sceneRoot.updateMatrixWorld(true);
  }
}
