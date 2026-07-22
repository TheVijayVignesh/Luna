/**
 * VrmaLoader — loads VRM Animation (.vrma) files into a
 * `THREE.AnimationClip` for a specific VRM.
 *
 * The pixiv/three-vrm-animation package exposes
 * `VRMAnimationLoaderPlugin`, which we register on a
 * `GLTFLoader` exactly the way `VRMLoaderPlugin` is
 * registered. After the file is parsed, the loader yields
 * an array of `VRMAnimation` objects on the glTF's
 * `userData.vrmAnimations`. We wrap that into an
 * `AnimationClip` via `createVRMAnimationClip(...)` so the
 * standard `THREE.AnimationMixer` can play it.
 *
 * VRMA is a standard glTF 2.0 file with a `vrm_animation`
 * extension. The same `GLTFLoader` handles both .vrm and
 * .vrma; we register both plugins side by side.
 *
 * Failure modes:
 *   - URL is null: returns null (slot is empty).
 *   - Network error or invalid glTF: returns null and logs.
 *   - VRMA is a 0.x animation but the loaded VRM is 1.0
 *     (or vice versa): returns null and logs. The pixiv
 *     library does the version check internally.
 */

import * as THREE from "three";
import { GLTFLoader } from "three-stdlib";
import { VRMLoaderPlugin, type VRM } from "@pixiv/three-vrm";
import {
  VRMAnimationLoaderPlugin,
  createVRMAnimationClip,
  type VRMAnimation,
} from "@pixiv/three-vrm-animation";

/** Resolved VRMA clip: ready to play on a mixer bound to vrm.scene. */
export interface ResolvedVrma {
  /** The .vrma file, parsed and bound to the VRM. */
  clip: THREE.AnimationClip;
  /** The original VRMAnimation, in case downstream code needs
   *  metadata (duration, expression/lookAt track names, …). */
  raw: VRMAnimation;
  /** Filename or URL we loaded from, for diagnostics. */
  source: string;
}

/** Build a GLTFLoader pre-configured for both VRM and VRMA
 *  loading. Re-used by both AvatarController and VrmaLoader. */
export function buildGltfLoader(): GLTFLoader {
  const loader = new GLTFLoader();
  loader.register(((parser: unknown) => new VRMLoaderPlugin(parser as never)) as never);
  loader.register(((parser: unknown) => new VRMAnimationLoaderPlugin(parser as never)) as never);
  return loader;
}

export class VrmaLoader {
  private readonly loader: GLTFLoader = buildGltfLoader();

  /**
   * Load a single VRMA file and bind it to a specific VRM.
   * Returns null when the file is unreachable, malformed, or
   * version-incompatible. Logs the reason.
   */
  async load(url: string, vrm: VRM): Promise<ResolvedVrma | null> {
    try {
      const gltf = await this.loader.loadAsync(url);
      const animations = (gltf as unknown as {
        userData: { vrmAnimations?: VRMAnimation[] };
      }).userData.vrmAnimations;
      if (!animations || animations.length === 0) {
        console.warn(`[vrma] ${url} yielded no vrmAnimations`);
        return null;
      }
      // Use the first animation. Multi-animation .vrma files
      // are rare and the slot system is single-clip per slot.
      const vrmAnimation = animations[0];
      const clip = createVRMAnimationClip(vrmAnimation, vrm);
      return { clip, raw: vrmAnimation, source: url };
    } catch (err) {
      console.warn(`[vrma] failed to load ${url}:`, err);
      return null;
    }
  }

  /** Dispose internal state. The shared GLTFLoader has no GPU
   *  resources of its own. */
  dispose(): void {
    // Nothing to free.
  }
}
