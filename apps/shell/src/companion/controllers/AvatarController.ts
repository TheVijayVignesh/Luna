/**
 * AvatarController — owns the loaded avatar (a VRM, or a
 * procedural fallback head if the load failed).
 *
 * The controller is model-agnostic. It loads the VRM from the
 * URL supplied by the ConfigurationManager and asks the VRM's
 * humanoid + expression manager for standard names. Swapping
 * `avatar.vrm` inside a companion folder for any other
 * VRoid-compatible model requires no code change.
 *
 * Pose inputs are additive on top of the VRM's rest pose. The
 * AnimationController calls `applyPose(...)` once per frame with
 * the combined idle + micro-behavior + mouse-gaze offsets. Mouth
 * shape is driven independently via `setMouthFromViseme` /
 * `setAudioAmplitude`.
 *
 * Procedural fallback: if the VRM fails to load, the controller
 * stays with a tiny mesh head so the companion is still visible
 * (better than a blank panel).
 *
 * Phase 4 update — layered animation architecture:
 *   - `applyLayeredPose(...)` is the new primary entry point.
 *     It writes the procedural `LayeredPose` (a richer pose
 *     than the legacy `AvatarPose`) to the VRM bones.
 *   - The base skeletal bones (hips, spine, chest, head, arms)
 *     are also written by the VRMA `AnimationMixer` if a base
 *     clip is loaded. The two write the same bones, so when
 *     a base clip is active the layered pose *adds* on top of
 *     the mixer's pose (the mixer is called first inside the
 *     frame loop; we then add procedural offsets). The blink
 *     expression + eye bones are always driven procedurally
 *     because the base clip typically doesn't touch them.
 */

import * as THREE from "three";
import type { VRM } from "@pixiv/three-vrm";
import type {
  CompanionAvatarConfig,
  CompanionPackage,
  LayeredPose,
} from "../types";
import { buildGltfLoader } from "../animation/VrmaLoader";

const NEUTRAL_LAYERED: LayeredPose = {
  breathRatio: 1.0,
  spineRoll: 0,
  spineYaw: 0,
  hipRoll: 0,
  hipSway: 0,
  chestYaw: 0,
  chestPitch: 0,
  leftShoulderYaw: 0,
  rightShoulderYaw: 0,
  leftArmSway: 0,
  rightArmSway: 0,
  leftWristFlex: 0,
  rightWristFlex: 0,
  neckPitch: 0,
  neckYaw: 0,
  headPitch: 0,
  headYaw: 0,
  headRoll: 0,
  eyeX: 0,
  eyeY: 0,
  blink: 0,
  mouthOpen: 0,
  expressionHappy: 0,
  expressionRelaxed: 0,
  expressionSurprised: 0,
};

/** ARKit-style viseme index → the mouth expression on the VRM.
 *  0 = closed / no specific shape. The brain's TTS service maps Kokoro
 *  phonemes to these indices (1..5) per ~20 ms of audio. */
const VISEME_TO_MOUTH_KEY: string[] = [
  "", // 0 closed
  "mouth_aa", // 1 open (ɑ æ ʌ …)
  "mouth_oh", // 2 rounded (ɔ ɒ o …)
  "mouth_ou", // 3 narrow (u ʊ w …)
  "mouth_ee", // 4 spread (i e ɜ ə …)
  "mouth_ih", // 5 narrow (ɪ j f v s z …)
];

/** Map an ARKit viseme index to the VRM mouth expression key. Returns
 *  null for the closed viseme (0) and for out-of-range indices so
 *  callers fall back to amplitude. */
export function mouthKeyForViseme(viseme: number): string | null {
  const v = viseme | 0;
  if (v < 0 || v > 5) return null;
  return VISEME_TO_MOUTH_KEY[v] || null;
}

export class AvatarController {
  readonly root: THREE.Group;
  private vrm: VRM | null = null;
  private procedural: ProceduralHead | null = null;
  private config: CompanionAvatarConfig;
  private currentMood: string = "neutral";
  private mouthTarget = 0; // 0..1 target open amount
  private mouthValue = 0; // smoothed open amount
  private visemeTarget = 0; // ARKit viseme index 0..5
  private ampTarget = 0; // 0..1 audio RMS (fallback when no visemes)
  private ampValue = 0;
  /** Tracks which expression keys the current model actually
   *  exposes. Populated lazily on first `applyMoodExpression`
   *  call. Missing keys are silently skipped. */
  private expressionCache: Map<string, string> | null = null;
  /** Mood's per-expression base weights. Stored so the
   *  layered pose can add micro-expressions on top without
   *  overwriting the mood. */
  private moodExpressionWeights: Record<string, number> = {};
  /** Rest pose of each bone we apply procedural to. Captured
   *  at load time, after the T-pose shoulder correction, so
   *  we can reset the bones to rest each frame and apply
   *  procedural as an absolute offset (rest + offset) rather
   *  than adding to the previous frame's value.
   *
   *  The old code did `bone.rotation.x = (bone.rotation.x || 0) + offset`,
   *  which accumulated over frames and turned the avatar
   *  into a ragdoll (rotation drifted to 1-3 rad within a
   *  few seconds). This cache makes the per-frame output
   *  exactly `rest + offset`, so the procedural stays
   *  bounded by the offset amplitude.
   *
   *  IMPORTANT: when a base VRMA is loaded, the mixer
   *  OWNS the body bones. The procedural system must NOT
   *  write to them, because writing `rest + 0 = bind-T-pose`
   *  would clobber the VRMA's pose. See `bodyOwnedByMixer`. */
  private restPose: Map<
    string,
    { rx: number; ry: number; rz: number; sx: number; sy: number; sz: number }
  > = new Map();
  private url: string;
  /** When true, the AnimationMixer's base clip is driving the
   *  body bones (hips, spine, chest, neck, shoulders, arms,
   *  hands). The procedural system must leave them alone —
   *  writing `rest + 0 = bind-T-pose` would overwrite the
   *  authored standing pose. The procedural still owns the
   *  eyes and the expression manager. The head is the
   *  single exception: the procedural adds a tiny drift on
   *  top of whatever pose the mixer wrote. */
  private bodyOwnedByMixer: boolean = false;

  constructor(comp: CompanionPackage) {
    this.config = comp.avatar;
    this.url = comp.avatarModelUrl;
    this.root = new THREE.Group();
    this.root.name = "Avatar";
    // Show the procedural head until the VRM loads (and as the
    // permanent fallback if the load fails).
    this.procedural = new ProceduralHead();
    this.root.add(this.procedural.root);
  }

  /**
   * Load the avatar from the URL the ConfigurationManager gave
   * us. On success, the procedural head is detached. On failure,
   * the procedural head stays visible and the error is logged.
   */
  async load(): Promise<boolean> {
    console.info("[avatar] load() start, url:", this.url);
    try {
      const loader = buildGltfLoader();
      const gltf = await loader.loadAsync(this.url);
      const vrm = (gltf as unknown as { userData: { vrm?: VRM } }).userData
        ?.vrm;
      if (!vrm) {
        throw new Error("GLTFLoader did not yield a VRM from " + this.url);
      }
      if (this.procedural) {
        this.root.remove(this.procedural.root);
        this.procedural.dispose();
        this.procedural = null;
      }
      if (this.vrm) {
        this.root.remove(this.vrm.scene);
      }
      this.vrm = vrm;
      // Apply scale + offset + yaw from the companion config.
      vrm.scene.scale.setScalar(this.config.scale);
      vrm.scene.position.y = this.config.offsetY;
      vrm.scene.rotation.y = this.config.rotationY;
      this.root.add(vrm.scene);
      // Cache the bones' rest pose (= the VRM's T-pose / A-pose
      // bind pose at load time). The procedural layered system
      // uses this as the absolute reference for the small eye /
      // face / micro-expression offsets. The body's main bones
      // (hips, spine, shoulders, arms, hands) are owned by the
      // VRMA mixer; the procedural system never touches them.
      this.cacheRestPose(vrm);
      vrm.update(0);
      let meshCount = 0;
      vrm.scene.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) meshCount++;
      });
      console.info(
        "[avatar] VRM mesh count:",
        meshCount,
        "scene children:",
        vrm.scene.children.length,
      );
      const bbox = new THREE.Box3().setFromObject(vrm.scene);
      console.info(
        "[avatar] VRM scene bbox min:",
        bbox.min.toArray().map((v) => v.toFixed(2)),
        "max:",
        bbox.max.toArray().map((v) => v.toFixed(2)),
      );
      this.applyMoodExpression("neutral");
      // Apply the initial pose so the very first rendered frame
      // doesn't show the raw VRM rest state. Subsequent frames
      // are driven by the AnimationController.
      this.applyLayeredPose(NEUTRAL_LAYERED);
      console.info("[avatar] load() complete, success");
      return true;
    } catch (err) {
      console.warn(
        "[avatar] VRM load failed; staying on procedural fallback:",
        err,
      );
      return false;
    }
  }

  /** Whether a real VRM is currently displayed. */
  isVRMLoaded(): boolean {
    return this.vrm !== null;
  }

  /** Direct access to the loaded VRM (or null). The mixer
   *  needs this to bind the AnimationMixer to the VRM scene. */
  getVRM(): VRM | null {
    return this.vrm;
  }

  /** Set the avatar's mood; drives the expression manager. */
  setMood(mood: string): void {
    if (mood === this.currentMood) return;
    this.currentMood = mood;
    this.applyMoodExpression(mood);
  }

  /**
   * Tell the avatar whether the AnimationMixer's base clip
   * is driving the body bones. When true, the procedural
   * system skips the body bones and only writes the eyes /
   * face / a tiny head drift. When false (no base clip),
   * the procedural is the only source of body motion and
   * it writes `rest + offset` for every bone.
   *
   * The AnimationController calls this once per frame with
   * the current mixer state.
   */
  setBodyOwnedByMixer(owned: boolean): void {
    this.bodyOwnedByMixer = owned;
  }

  /** Viseme is 0..5 mapping to ARKit mouth shapes (Phase 5.5: driven by
   *  the brain's phoneme stream, not amplitude). Sets the mouth's target
   *  shape + open amount; the per-frame tick smooths toward it. */
  setMouthFromViseme(viseme: number): void {
    this.visemeTarget = Math.max(0, Math.min(5, viseme | 0));
    this.mouthTarget = this.visemeTarget === 0 ? 0 : 0.9;
  }

  /** Audio-amplitude mouth driver. */
  setAudioAmplitude(amp: number): void {
    this.ampTarget = Math.max(0, Math.min(1, amp));
  }

  /**
   * Apply a LayeredPose to the avatar as ABSOLUTE = rest + offset,
   * not as additive on top of the previous frame's value.
   *
   * Why absolute, not additive:
   *   The old code did `bone.rotation.x = (bone.rotation.x || 0) + offset`.
   *   Each frame, the bone's rotation was the previous frame's value
   *   plus a small procedural offset. With a sinusoidal offset, the
   *   sum of the past N offsets drifts to `~2 * amplitude / omega`
   *   (the integral of sin(omega*t) over time). For the head, neck,
   *   and arm bones that meant rotation values of 1-3 rad within a
   *   second of boot — the avatar literally spun.
   *
   *   The fix: snapshot each bone's rest pose at load time, then
   *   each frame set `bone.rotation = restRotation + offset`. The
   *   bone never accumulates because we always start from rest.
   *
   * Subtle: when a base VRMA clip is loaded, the AnimationMixer
   * also writes to the bones. The AnimationController calls
   * `resetProceduralBones()` BEFORE the mixer update, so the mixer
   * writes its pose on top of rest, and then the procedural adds
   * on top of that. (For VRM 0.x/1.0 the typical base clip drives
   * the body but not the eye bones; the procedural owns the eyes
   * and the blink expression unconditionally.)
   *
   * Layer order (back to front):
   *   1. Reset bones to rest (caller does this via resetProceduralBones).
   *   2. Mixer.update(dt) — writes base pose (if a base clip is loaded).
   *   3. Spine / chest / upperChest micro-rotation.
   *   4. Hips roll + sway.
   *   5. Breath — chest XZ scale (ribcage expansion).
   *   6. Shoulders, upper arms, hands.
   *   7. Neck.
   *   8. Head.
   *   9. Eyes — always procedural.
   *  10. Face — blink + micro-expressions.
   *
   * Missing bones are silently skipped.
   */
  applyLayeredPose(p: LayeredPose): void {
    const vrm = this.vrm;
    if (!vrm) {
      this.procedural?.applyLayeredPose(p);
      return;
    }
    const humanoid = vrm.humanoid;

    const setAbs = (
      bone: THREE.Object3D | null | undefined,
      ox: number,
      oy: number,
      oz: number,
    ): void => {
      if (!bone) return;
      const rest = this.restPose.get(bone.uuid);
      if (!rest) return;
      bone.rotation.x = rest.rx + ox;
      bone.rotation.y = rest.ry + oy;
      bone.rotation.z = rest.rz + oz;
    };

    // If the AnimationMixer's base clip is driving the body
    // bones, DO NOT touch them here. Writing `rest + 0 =
    // bind-T-pose` would clobber the VRMA's standing pose
    // every frame. The procedural system only contributes
    // eyes + face + micro-expressions when the mixer owns
    // the body. The head is the single exception — we
    // accumulate a tiny drift on top of whatever pose the
    // mixer wrote this frame.
    if (!this.bodyOwnedByMixer) {
      // 1. Spine / chest. Tiny absolute offset from rest.
      const upperChest = humanoid.getNormalizedBoneNode("upperChest");
      setAbs(upperChest, p.chestPitch, p.chestYaw, p.spineRoll * 0.6);
      const chest = humanoid.getNormalizedBoneNode("chest");
      if (chest && chest !== upperChest) {
        setAbs(chest, p.spineRoll * 0.4, p.spineYaw, 0);
      }
      const spine = humanoid.getNormalizedBoneNode("spine");
      setAbs(spine, 0, p.spineYaw * 0.5, 0);

      // 2. Hips — weight shift.
      setAbs(humanoid.getNormalizedBoneNode("hips"), 0, p.hipSway, p.hipRoll);

      // 3. Breath — chest XZ scale.  Apply to whichever chest
      //    bone we have.  Only the topmost (upperChest) so the
      //    expansion is at the ribcage, not the belly.
      const br = p.breathRatio;
      if (upperChest) {
        const rest = this.restPose.get(upperChest.uuid);
        upperChest.scale.set(
          (rest?.sx ?? 1) * br,
          rest?.sy ?? 1,
          (rest?.sz ?? 1) * br,
        );
      } else if (chest) {
        const rest = this.restPose.get(chest.uuid);
        chest.scale.set(
          (rest?.sx ?? 1) * br,
          rest?.sy ?? 1,
          (rest?.sz ?? 1) * br,
        );
      }

      // 4. Arms — relative to rest. With the new amplitude
      //    profile, the procedural offsets here are ~0
      //    (leftArmSway / rightArmSway / leftWristFlex /
      //    rightWristFlex). The body parts stay near rest.
      setAbs(
        humanoid.getNormalizedBoneNode("leftShoulder"),
        0,
        p.leftShoulderYaw,
        0,
      );
      setAbs(
        humanoid.getNormalizedBoneNode("rightShoulder"),
        0,
        p.rightShoulderYaw,
        0,
      );
      setAbs(
        humanoid.getNormalizedBoneNode("leftUpperArm"),
        0,
        0,
        p.leftArmSway,
      );
      setAbs(
        humanoid.getNormalizedBoneNode("rightUpperArm"),
        0,
        0,
        p.rightArmSway,
      );
      setAbs(humanoid.getNormalizedBoneNode("leftHand"), p.leftWristFlex, 0, 0);
      setAbs(
        humanoid.getNormalizedBoneNode("rightHand"),
        p.rightWristFlex,
        0,
        0,
      );

      // 5. Neck.
      setAbs(humanoid.getNormalizedBoneNode("neck"), p.neckPitch, p.neckYaw, 0);

      // 6. Head (no mixer → write absolute rest+offset).
      setAbs(
        humanoid.getNormalizedBoneNode("head"),
        p.headPitch,
        p.headYaw,
        p.headRoll,
      );
    } else {
      // Mixer owns the body. The procedural adds a TINY head
      // drift on top of whatever the mixer wrote this frame.
      // We accumulate: current head rotation + (drift delta).
      // The drift deltas are sub-0.005 rad so this can't
      // visibly fight the mixer.
      const head = humanoid.getNormalizedBoneNode("head");
      if (head) {
        head.rotation.x += p.headPitch;
        head.rotation.y += p.headYaw;
        head.rotation.z += p.headRoll;
      }
    }

    // 7. Eyes — always procedural (base clips don't write
    //    these). Absolute, so use the rest pose + offset.
    const leftEye = humanoid.getNormalizedBoneNode("leftEye");
    const rightEye = humanoid.getNormalizedBoneNode("rightEye");
    const eyeYaw = clamp(p.eyeX * 0.2, -0.3, 0.3);
    const eyePitch = clamp(-p.eyeY * 0.18, -0.25, 0.25);
    if (leftEye) leftEye.rotation.set(eyePitch, eyeYaw, 0);
    if (rightEye) rightEye.rotation.set(eyePitch, eyeYaw, 0);

    // 8. Face — blink + micro-expressions layered on top of mood.
    const em = vrm.expressionManager;
    if (em) {
      try {
        em.setValue(this.expr("blink"), clamp(p.blink, 0, 1));
      } catch {
        /* not present */
      }
      const merged: Record<string, number> = { ...this.moodExpressionWeights };
      if (p.expressionHappy)
        merged.happy = (merged.happy ?? 0) + p.expressionHappy;
      if (p.expressionRelaxed)
        merged.relaxed = (merged.relaxed ?? 0) + p.expressionRelaxed;
      if (p.expressionSurprised)
        merged.surprised = (merged.surprised ?? 0) + p.expressionSurprised;
      for (const [name, value] of Object.entries(merged)) {
        try {
          em.setValue(this.expr(name), clamp(value, 0, 1));
        } catch {
          /* not present */
        }
      }
    }
  }

  /**
   * Reset the bones we touch to their cached rest pose.
   * Called by the AnimationController once per frame BEFORE
   * the AnimationMixer update and BEFORE applyLayeredPose.
   *
   * This breaks the accumulation cycle: each frame starts
   * from rest, not from the previous frame's value.
   *
   * When the AnimationMixer's base clip is loaded, the body
   * bones are owned by the mixer — resetting them to the
   * VRM's bind T-pose would erase the VRMA's pose. The
   * procedural only resets the bones the mixer doesn't
   * touch (eyes + face bones).
   */
  resetProceduralBones(): void {
    const vrm = this.vrm;
    if (!vrm) return;
    const humanoid = vrm.humanoid;
    // When the mixer owns the body, only reset the eyes
    // (face expression weights are already overwritten by
    // applyLayeredPose every frame, so they don't need
    // an explicit reset). When no mixer, reset all the
    // bones the procedural might write.
    const boneNames = this.bodyOwnedByMixer
      ? (["leftEye", "rightEye"] as const)
      : ([
          "hips",
          "spine",
          "chest",
          "upperChest",
          "neck",
          "head",
          "leftEye",
          "rightEye",
          "leftShoulder",
          "rightShoulder",
          "leftUpperArm",
          "rightUpperArm",
          "leftHand",
          "rightHand",
        ] as const);
    for (const n of boneNames) {
      const b = humanoid.getNormalizedBoneNode(n);
      if (!b) continue;
      const rest = this.restPose.get(b.uuid);
      if (!rest) continue;
      b.rotation.x = rest.rx;
      b.rotation.y = rest.ry;
      b.rotation.z = rest.rz;
      b.scale.set(rest.sx, rest.sy, rest.sz);
    }
  }

  /**
   * Legacy adapter — translate the old `AvatarPose` to a
   * `LayeredPose`. Used by the deprecated IdleSystem path
   * and tests.  Production code uses applyLayeredPose().
   */
  applyPose(delta: import("../types").AvatarPose): void {
    const layered: LayeredPose = {
      breathRatio: delta.breathRatio,
      hipRoll: delta.hipRoll,
      hipSway: 0,
      chestYaw: delta.upperChestYaw,
      chestPitch: delta.upperChestPitch,
      leftShoulderYaw: 0,
      rightShoulderYaw: 0,
      leftArmSway: delta.armSway,
      rightArmSway: -delta.armSway,
      leftWristFlex: 0,
      rightWristFlex: 0,
      neckPitch: delta.neckPitch,
      neckYaw: 0,
      headPitch: delta.headPitch,
      headYaw: delta.headYaw,
      headRoll: delta.headRoll,
      eyeX: delta.eyeX,
      eyeY: delta.eyeY,
      blink: delta.blink,
      mouthOpen: 0,
      expressionHappy: 0,
      expressionRelaxed: 0,
      expressionSurprised: 0,
      spineRoll: 0,
      spineYaw: 0,
    };
    this.applyLayeredPose(layered);
  }

  /** Per-frame update. Smooths mouth + drives VRM.update. */
  tick(dt: number): void {
    this.mouthValue +=
      (this.mouthTarget - this.mouthValue) * Math.min(1, dt * 10);
    this.ampValue +=
      (this.ampTarget * 0.4 - this.ampValue) * Math.min(1, dt * 6);
    const combined = Math.max(this.mouthValue, this.ampValue);
    if (this.vrm) {
      this.vrm.update(dt);
      const em = this.vrm.expressionManager;
      if (em) {
        const v = clamp(combined, 0, 1);
        // Zero the mouth shapes first — VRM expressions are additive.
        for (const key of [
          "mouth_aa",
          "mouth_oh",
          "mouth_ou",
          "mouth_ee",
          "mouth_ih",
        ]) {
          try {
            em.setValue(this.expr(key), 0);
          } catch {
            /* not present */
          }
        }
        if (v > 0.01) {
          // Phase 5.5: apply the ACTIVE viseme's mouth shape. When no
          // viseme is set (amplitude fallback / stub TTS), open on `aa`.
          const key =
            this.visemeTarget > 0
              ? mouthKeyForViseme(this.visemeTarget)
              : "mouth_aa";
          if (key) {
            try {
              em.setValue(this.expr(key), v);
            } catch {
              /* not present */
            }
          }
        }
      }
    } else {
      this.procedural?.setMouthOpen(combined);
      this.procedural?.tick(dt);
    }
  }

  dispose(): void {
    if (this.vrm) {
      this.root.remove(this.vrm.scene);
      this.vrm = null;
    }
    if (this.procedural) {
      this.procedural.dispose();
      this.procedural = null;
    }
  }

  /**
   * Apply a comprehensive rest-pose correction that turns a
   * generic T-pose (or A-pose) bind pose into a believable
   * standing pose. Operates on the standard VRM humanoid
   * bone chain: shoulder → upperArm → lowerArm → hand, plus
   * a tiny head pitch and a slight hips tilt for balance.
   *
   * `shoulderAngle` is the magnitude of the Z-axis rotation
   * applied to the shoulders. For a typical T-pose bind the
   * sweet spot is ~1.3 rad (75° down from horizontal). For
   * an A-pose bind (~45° from horizontal) use ~0.8 rad.
   *
   * The upper arm gets a small inward roll so the elbows
   * sit slightly behind the body line (relaxed), and a
   * small forward pitch so the upper arm isn't perfectly
   * vertical. The lower arm gets a slight elbow bend so
   * the arms aren't ramrod straight.
   *
   * The head gets a small downward pitch (looking slightly
   * down, the way relaxed standing people do). The neck
   * gets a tiny counter-pitch to keep the head oriented
   * forward rather than tilted.
   *
   * The hips get a small forward roll so the weight sits
   * slightly forward of the ankles — a more natural
   * standing balance than perfectly upright.
   *
   * The user can set `avatar.restPoseShoulderRotation` to
   * 0 to disable the entire correction (for an avatar
   * that ships with a non-T-pose rest pose).
   */
  /**
   * Snapshot the rest pose (rotation + scale) of every bone
   * the procedural system might touch. Called once after
   * the VRM is loaded. The cached values are the absolute
   * ground truth — `applyLayeredPose` adds small offsets
   * on top of these, never on top of the previous frame's
   * value. The "rest" pose is the VRM's bind pose (T-pose
   * or A-pose at the time of load); the mixer then writes
   * the real standing pose on top of it each frame.
   */
  private cacheRestPose(vrm: VRM): void {
    const humanoid = vrm.humanoid;
    if (!humanoid) return;
    const boneNames = [
      "hips",
      "spine",
      "chest",
      "upperChest",
      "neck",
      "head",
      "leftEye",
      "rightEye",
      "leftShoulder",
      "rightShoulder",
      "leftUpperArm",
      "rightUpperArm",
      "leftHand",
      "rightHand",
    ] as const;
    this.restPose.clear();
    for (const n of boneNames) {
      const b = humanoid.getNormalizedBoneNode(n);
      if (!b) continue;
      this.restPose.set(b.uuid, {
        rx: b.rotation.x,
        ry: b.rotation.y,
        rz: b.rotation.z,
        sx: b.scale.x,
        sy: b.scale.y,
        sz: b.scale.z,
      });
    }
    console.info("[avatar] cached rest pose for", this.restPose.size, "bones");
  }

  // -- internals --------------------------------------------------------

  private expr(semanticKey: string): string {
    if (!this.expressionCache) {
      this.expressionCache = new Map();
      for (const [semantic, vrmName] of Object.entries(
        this.config.expressionMap,
      )) {
        this.expressionCache.set(semantic, vrmName);
      }
    }
    return this.expressionCache.get(semanticKey) ?? semanticKey;
  }

  private applyMoodExpression(mood: string): void {
    const em = this.vrm?.expressionManager;
    if (!em) return;
    for (const name of ["happy", "sad", "angry", "relaxed", "surprised"]) {
      try {
        em.setValue(this.expr(name), 0);
      } catch {
        /* not present */
      }
    }
    if (mood === "neutral") {
      try {
        em.setValue(this.expr("neutral"), 1.0);
      } catch {
        /* not present */
      }
      this.moodExpressionWeights = {};
      return;
    }
    const moodMap = this.config.moodExpressions;
    const blend = moodMap[mood as keyof typeof moodMap] ?? {};
    this.moodExpressionWeights = { ...blend };
    for (const [semantic, weight] of Object.entries(blend)) {
      try {
        em.setValue(this.expr(semantic), weight as number);
      } catch {
        /* not present */
      }
    }
  }
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/**
 * Procedural fallback head. Three.js primitives only — a sphere
 * head, a small ellipsoid mouth, and an eye mesh. Used while the
 * VRM is loading or if the load failed entirely.
 */
class ProceduralHead {
  readonly root: THREE.Group;
  private readonly head: THREE.Mesh;
  private readonly eyes: THREE.Mesh;
  private readonly mouth: THREE.Mesh;
  private mouthTargetY = 0.4;
  private mouthY = 0.4;
  private headPitch = 0;
  private headYaw = 0;
  private headRoll = 0;
  private eyeX = 0;
  private eyeY = 0;
  private breath = 1;
  private blinkValue = 0;

  constructor() {
    this.root = new THREE.Group();
    this.head = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 48, 48),
      new THREE.MeshStandardMaterial({
        color: 0x9fcfff,
        roughness: 0.6,
        metalness: 0,
      }),
    );
    this.root.add(this.head);
    this.eyes = new THREE.Mesh(
      new THREE.SphereGeometry(0.04, 16, 16),
      new THREE.MeshStandardMaterial({
        color: 0x101a26,
        emissive: 0x7af6ff,
        emissiveIntensity: 0.4,
      }),
    );
    this.eyes.position.set(0, 0.06, 0.3);
    this.root.add(this.eyes);
    this.mouth = new THREE.Mesh(
      new THREE.SphereGeometry(0.05, 24, 12),
      new THREE.MeshStandardMaterial({
        color: 0xff7eb6,
        emissive: 0xff7eb6,
        emissiveIntensity: 0.3,
      }),
    );
    this.mouth.scale.set(1, 0.4, 0.3);
    this.mouth.position.set(0, -0.1, 0.3);
    this.root.add(this.mouth);
  }

  setMouthOpen(open: number): void {
    this.mouthTargetY = Math.max(0.4, 0.4 + open * 0.6);
  }

  applyPose(delta: import("../types").AvatarPose): void {
    this.headPitch = delta.headPitch;
    this.headYaw = delta.headYaw;
    this.headRoll = delta.headRoll;
    this.eyeX = delta.eyeX;
    this.eyeY = delta.eyeY;
    this.blinkValue = clamp(delta.blink, 0, 1);
    this.breath = delta.breathRatio;
  }

  applyLayeredPose(p: LayeredPose): void {
    this.headPitch = p.headPitch;
    this.headYaw = p.headYaw;
    this.headRoll = p.headRoll;
    this.eyeX = p.eyeX;
    this.eyeY = p.eyeY;
    this.blinkValue = clamp(p.blink, 0, 1);
    this.breath = p.breathRatio;
  }

  applyBreath(scale: number): void {
    // Fallback for any legacy callers — applyBreath on the
    // procedural just sets the breath ratio directly.
    this.breath = scale;
  }

  tick(dt: number): void {
    this.mouthY += (this.mouthTargetY - this.mouthY) * Math.min(1, dt * 12);
    this.mouth.scale.set(1, this.mouthY, 1);
    this.head.rotation.x = this.headPitch;
    this.head.rotation.y = this.headYaw;
    this.head.rotation.z = this.headRoll;
    this.eyes.position.x = this.eyeX * 0.04;
    this.eyes.position.y = 0.06 + this.eyeY * 0.03;
    const eyeOpen = 1 - this.blinkValue;
    this.eyes.scale.set(1, Math.max(0.05, eyeOpen), 1);
    this.root.scale.setScalar(this.breath);
  }

  dispose(): void {
    this.head.geometry.dispose();
    (this.head.material as THREE.Material).dispose();
    this.eyes.geometry.dispose();
    (this.eyes.material as THREE.Material).dispose();
    this.mouth.geometry.dispose();
    (this.mouth.material as THREE.Material).dispose();
  }
}
