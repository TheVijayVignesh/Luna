/**
 * StandController — the surface the avatar stands on.
 *
 * Spec: the stand is a SEPARATE asset from the VRM. The scene
 * hierarchy is
 *
 *     Scene
 *     ├── Stand          ← this controller
 *     ├── Avatar
 *     └── Effects        ← state glow, etc.
 *
 * If `stand.glb` is present in the companion folder, load it
 * as a normal glTF. If the file is missing or fails to load,
 * fall back to a procedurally generated stand (rune circle,
 * stone pedestal, etc.) so the avatar always has something
 * to stand on out of the box.
 *
 * The state-coloured glow is *not* this controller's job —
 * EffectsController owns the glow disc. The stand mesh is
 * independent from the glow so the user can swap stand GLBs
 * without losing the state-driven effect.
 */

import * as THREE from "three";
import { GLTFLoader } from "three-stdlib";
import type { CompanionPackage, CompanionStandConfig } from "../types";

export class StandController {
  readonly root: THREE.Group;
  private readonly gltfRoot: THREE.Group;
  private readonly proceduralRoot: THREE.Group;
  private readonly contactShadow: THREE.Mesh;
  private readonly config: CompanionStandConfig;
  private readonly url: string | null;
  private hasGLTF = false;

  constructor(comp: CompanionPackage) {
    this.config = comp.stand;
    this.url = comp.standModelUrl;
    this.root = new THREE.Group();
    this.root.name = "Stand";

    this.gltfRoot = new THREE.Group();
    this.gltfRoot.name = "StandGLTF";
    this.gltfRoot.visible = false;
    this.root.add(this.gltfRoot);

    this.proceduralRoot = this.buildProcedural(this.config.fallback);
    this.proceduralRoot.name = "StandProcedural";
    this.root.add(this.proceduralRoot);

    // Soft contact shadow: a radial dark disc that sits just
    // above the stand's top surface. Anchored to the stand's
    // root at y≈0; works for the "top" anchor case (island)
    // out of the box and is harmless for "bottom" anchor
    // (the disc sits under the stand where the avatar
    // doesn't reach). Built in the constructor so the
    // disposer's traversal picks it up.
    this.contactShadow = this.buildContactShadow();
    this.root.add(this.contactShadow);

    this.root.scale.setScalar(this.config.scale);
  }

  /**
   * Try to load a stand GLB. Resolves to `true` if the file
   * was loaded and parented, `false` if it was missing or
   * failed to parse (the procedural fallback stays visible).
   */
  async load(): Promise<boolean> {
    if (!this.url) return false;
    try {
      const loader = new GLTFLoader();
      const gltf = await loader.loadAsync(this.url);
      // Clear any previous GLB children before re-parenting.
      while (this.gltfRoot.children.length > 0) {
        const child = this.gltfRoot.children[0];
        this.gltfRoot.remove(child);
        this.disposeObject(child);
      }
      this.gltfRoot.add(gltf.scene);
      this.gltfRoot.visible = true;
      this.proceduralRoot.visible = false;
      this.hasGLTF = true;
      // Recentre the stand. The companion's `anchor` field
      // decides which point of the bounding box lands at
      // world y=0:
      //   "bottom" (default) — the bottom of the stand is at
      //      y=0; avatar feet sit on the top of the stand.
      //   "top" — the top of the stand is at y=0; the avatar's
      //      feet land at the stand's top. Useful for
      //      "floating island" stands whose lower rocks
      //      should hang below the visible window.
      const box = new THREE.Box3().setFromObject(gltf.scene);
      const center = box.getCenter(new THREE.Vector3());
      gltf.scene.position.x -= center.x;
      gltf.scene.position.z -= center.z;
      if (this.config.anchor === "top") {
        gltf.scene.position.y -= box.max.y;
      } else {
        gltf.scene.position.y -= box.min.y;
      }
      // Companion-level Y offset (e.g. sink the stand further).
      gltf.scene.position.y += this.config.offsetY;
      return true;
    } catch (err) {
      console.warn("[stand] failed to load stand.glb; using procedural fallback", err);
      this.gltfRoot.visible = false;
      this.proceduralRoot.visible = true;
      this.hasGLTF = false;
      return false;
    }
  }

  /** Whether the GLB successfully loaded. */
  hasUserStand(): boolean {
    return this.hasGLTF;
  }

  /** Free GPU resources. */
  dispose(): void {
    this.disposeObject(this.gltfRoot);
    this.disposeObject(this.proceduralRoot);
    this.contactShadow.geometry.dispose();
    (this.contactShadow.material as THREE.Material).dispose();
  }

  /**
   * Build the soft contact shadow disc. A radial gradient
   * drawn on a circular plane: fully opaque dark in the
   * centre, fading to transparent at the edge. Renders with
   * normal alpha blending so it darkens the stand surface
   * beneath the avatar's feet.
   */
  private buildContactShadow(): THREE.Mesh {
    const radius = 0.35;
    const geom = new THREE.CircleGeometry(radius, 48);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      uniforms: {},
      vertexShader: /* glsl */`
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        void main() {
          // Centre is 0.5, 0.5 in UV; radial distance to edge.
          float r = length(vUv - 0.5) * 2.0;  // 0 at centre, 1 at edge
          // Gaussian-like falloff for a soft shadow.
          float a = exp(-pow(r * 2.4, 2.0)) * 0.55;
          if (a < 0.002) discard;
          gl_FragColor = vec4(0.0, 0.0, 0.0, a);
        }
      `,
      transparent: true,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geom, mat);
    // Sits 0.0005 above the stand's top surface (y=0 in
    // stand-local space when the stand is anchored to "top").
    // Below the state glow disc (y=0.002 in scene space).
    mesh.position.y = 0.0005;
    mesh.renderOrder = -2;  // before the glow disc
    return mesh;
  }

  // -- internals --------------------------------------------------------

  /**
   * Build a procedural stand from primitives. The exact shape
   * depends on the `fallback` key in the companion config:
   *
   *   "procedural_rune"     — magical rune circle
   *   "procedural_pedestal" — stone pedestal
   *   "procedural_crystal"  — floating crystal shard
   *
   * Unknown keys fall back to the rune circle. Companions that
   * ship a `stand.glb` skip this entirely.
   */
  private buildProcedural(fallback: string): THREE.Group {
    const group = new THREE.Group();
    switch (fallback) {
      case "procedural_pedestal":
        return this.buildPedestal(group);
      case "procedural_crystal":
        return this.buildCrystal(group);
      case "procedural_rune":
      default:
        return this.buildRuneCircle(group);
    }
  }

  private buildRuneCircle(group: THREE.Group): THREE.Group {
    // Outer stone ring.
    const outer = new THREE.Mesh(
      new THREE.CylinderGeometry(0.46, 0.52, 0.06, 48),
      new THREE.MeshStandardMaterial({
        color: 0x2a2f3a, roughness: 0.78, metalness: 0.12,
        emissive: 0x0c1018, emissiveIntensity: 0.3,
      }),
    );
    group.add(outer);

    // Mid ring.
    const mid = new THREE.Mesh(
      new THREE.CylinderGeometry(0.34, 0.36, 0.04, 48),
      new THREE.MeshStandardMaterial({
        color: 0x3a4252, roughness: 0.6, metalness: 0.2,
        emissive: 0x101824, emissiveIntensity: 0.4,
      }),
    );
    mid.position.y = 0.025;
    group.add(mid);

    // Inner disc.
    const inner = new THREE.Mesh(
      new THREE.CylinderGeometry(0.27, 0.30, 0.025, 48),
      new THREE.MeshStandardMaterial({
        color: 0x1a2030, roughness: 0.4, metalness: 0.3,
        emissive: 0x182838, emissiveIntensity: 0.6,
      }),
    );
    inner.position.y = 0.045;
    group.add(inner);

    // Six rune notches around the outer ring.
    const notchMat = new THREE.MeshBasicMaterial({ color: 0x7af6ff });
    for (let i = 0; i < 6; i += 1) {
      const ang = (i / 6) * Math.PI * 2;
      const notch = new THREE.Mesh(
        new THREE.BoxGeometry(0.05, 0.012, 0.012),
        notchMat,
      );
      notch.position.set(Math.cos(ang) * 0.43, 0.032, Math.sin(ang) * 0.43);
      notch.rotation.y = ang;
      group.add(notch);
    }
    return group;
  }

  private buildPedestal(group: THREE.Group): THREE.Group {
    // Wide stone base.
    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(0.55, 0.65, 0.08, 24),
      new THREE.MeshStandardMaterial({
        color: 0x3a3540, roughness: 0.85, metalness: 0.08,
      }),
    );
    base.position.y = 0.0;
    group.add(base);
    // Middle column.
    const column = new THREE.Mesh(
      new THREE.CylinderGeometry(0.30, 0.35, 0.35, 24),
      new THREE.MeshStandardMaterial({
        color: 0x4a4550, roughness: 0.75, metalness: 0.10,
        emissive: 0x0a0a18, emissiveIntensity: 0.2,
      }),
    );
    column.position.y = 0.215;
    group.add(column);
    // Top slab.
    const top = new THREE.Mesh(
      new THREE.CylinderGeometry(0.42, 0.40, 0.06, 24),
      new THREE.MeshStandardMaterial({
        color: 0x555060, roughness: 0.65, metalness: 0.15,
        emissive: 0x141428, emissiveIntensity: 0.4,
      }),
    );
    top.position.y = 0.42;
    group.add(top);
    return group;
  }

  private buildCrystal(group: THREE.Group): THREE.Group {
    // A floating crystal shard: an octahedron hovering above a
    // small stone disc. Aesthetic alternative to the rune circle.
    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(0.40, 0.46, 0.05, 24),
      new THREE.MeshStandardMaterial({
        color: 0x2a2530, roughness: 0.8, metalness: 0.1,
      }),
    );
    group.add(base);
    const crystal = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.18, 0),
      new THREE.MeshStandardMaterial({
        color: 0xa0d8ff, roughness: 0.1, metalness: 0.4,
        emissive: 0x6ab8ff, emissiveIntensity: 0.6,
        transparent: true, opacity: 0.9,
      }),
    );
    crystal.position.y = 0.4;
    group.add(crystal);
    return group;
  }

  private disposeObject(obj: THREE.Object3D): void {
    obj.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
  }
}
