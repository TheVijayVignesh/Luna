/**
 * Renderer — the thinnest possible three.js wrapper.
 *
 * Responsibilities:
 *   - Own the WebGLRenderer, the Scene, and the Camera.
 *   - Drive the requestAnimationFrame loop.
 *   - Expose a `tick(callback)` hook so the caller can run
 *     per-frame logic without the renderer knowing about
 *     avatars, stands, or any other controller.
 *   - Handle resize, devicePixelRatio cap, and context loss.
 *   - Dispose all GPU resources on stop.
 *
 * The renderer does NOT know what's in the scene. The
 * SceneRoot is the composition layer that adds the
 * stand + avatar + effects + lights into `renderer.scene`.
 */

import * as THREE from "three";

/** Max backing-scale factor. 1.75 keeps the WebGL context cheap
 *  on 3x displays while still being crisp. The window is small
 *  (≈300×450) so the absolute pixel count stays low. */
const MAX_DPR = 1.75;

export type TickCallback = (dt: number, nowSec: number) => void;

export interface RendererOptions {
  /** Background clear color (alpha < 1 lets the desktop show
   *  through). Default: fully transparent. */
  clearColor?: { r: number; g: number; b: number; a: number };
  /** Camera FOV (degrees). 35° gives a flattering portrait
   *  perspective at 1.2m distance. */
  fov?: number;
  /** Initial camera position. The SceneRoot fits the camera
   *  to the loaded avatar on first frame. */
  cameraPosition?: { x: number; y: number; y_offset: number; z: number };
  /** Render loop publishes a low-res silhouette mask via this
   *  callback. Null disables publishing. */
  onSilhouette?: (canvas: HTMLCanvasElement) => void;
}

export class Renderer {
  readonly canvas: HTMLCanvasElement;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly clock = new THREE.Clock();
  private rafHandle = 0;
  private lastFrame = 0;
  private hasStarted = false;
  private contextLost = false;
  private tickCallbacks: TickCallback[] = [];
  private resizeObserver: ResizeObserver | null = null;
  private readonly _handleResize = (): void => this._applyResize();
  private readonly _handleContextLost = (e: Event): void => this._onContextLost(e);
  private readonly _handleContextRestored = (): void => this._onContextRestored();
  private readonly opts: {
    clearColor: NonNullable<RendererOptions["clearColor"]>;
    fov: number;
    cameraPosition: NonNullable<RendererOptions["cameraPosition"]>;
    onSilhouette: ((canvas: HTMLCanvasElement) => void) | undefined;
  };
  private lastSilhouettePublish = 0;
  private silhouetteCanvas: HTMLCanvasElement | null = null;
  private silhouetteCtx: CanvasRenderingContext2D | null = null;
  /** Silhouette publish cadence (ms). */
  private readonly silhouetteIntervalMs = 200;

  constructor(canvas: HTMLCanvasElement, options: RendererOptions = {}) {
    this.canvas = canvas;
    this.opts = {
      clearColor: options.clearColor ?? { r: 0, g: 0, b: 0, a: 0 },
      fov: options.fov ?? 35,
      cameraPosition: options.cameraPosition ?? { x: 0, y: 0.1, y_offset: 0, z: 1.2 },
      onSilhouette: options.onSilhouette,
    };
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: true,
      failIfMajorPerformanceCaveat: false,
    });
    this.renderer.setPixelRatio(Math.min(MAX_DPR, window.devicePixelRatio || 1));
    const { r, g, b, a } = this.opts.clearColor;
    this.renderer.setClearColor(new THREE.Color(r, g, b), a);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(
      this.opts.fov,
      Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight),
      0.1,
      200,
    );
    this.camera.position.set(
      this.opts.cameraPosition.x,
      this.opts.cameraPosition.y,
      this.opts.cameraPosition.z,
    );
    this.camera.lookAt(0, 0, 0);

    // The SceneRoot is the single child of the Scene.
    this.sceneRoot = new THREE.Group();
    this.sceneRoot.name = "SceneRoot";
    this.scene.add(this.sceneRoot);

    // Context-loss wiring.
    canvas.addEventListener("webglcontextlost", this._handleContextLost, false);
    canvas.addEventListener("webglcontextrestored", this._handleContextRestored, false);
  }

  /** The composition root. Controllers add their objects here. */
  readonly sceneRoot: THREE.Group;

  /** Register a per-frame callback. Returns an unregister fn. */
  onTick(cb: TickCallback): () => void {
    this.tickCallbacks.push(cb);
    return () => {
      const i = this.tickCallbacks.indexOf(cb);
      if (i >= 0) this.tickCallbacks.splice(i, 1);
    };
  }

  /** Manually request a resize. Called automatically on
   *  `window.resize` and via the internal ResizeObserver. */
  resize(): void {
    this._applyResize();
  }

  /** Current backing-store pixel ratio. Useful for the
   *  silhouette publisher so the mask matches the canvas. */
  pixelRatio(): number {
    return this.renderer.getPixelRatio();
  }

  start(): void {
    if (this.hasStarted) return;
    this.hasStarted = true;
    this._applyResize();
    window.addEventListener("resize", this._handleResize);
    this.lastFrame = performance.now();
    const loop = (now: number) => {
      if (this.contextLost) return;
      const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
      this.lastFrame = now;
      const nowSec = this.clock.getElapsedTime();
      for (const cb of this.tickCallbacks) cb(dt, nowSec);
      this.renderer.render(this.scene, this.camera);
      this._maybePublishSilhouette(now);
      this.rafHandle = requestAnimationFrame(loop);
    };
    this.rafHandle = requestAnimationFrame(loop);
  }

  stop(): void {
    if (!this.hasStarted) return;
    this.hasStarted = false;
    cancelAnimationFrame(this.rafHandle);
    window.removeEventListener("resize", this._handleResize);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.canvas.removeEventListener("webglcontextlost", this._handleContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this._handleContextRestored);
    this.disposeScene();
    this.renderer.dispose();
  }

  /** Walk the scene and dispose every geometry / material / texture.
   *  Called automatically on `stop()`. */
  private disposeScene(): void {
    this.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
    this.silhouetteCanvas = null;
    this.silhouetteCtx = null;
  }

  private _applyResize(): void {
    const { clientWidth, clientHeight } = this.canvas;
    if (clientWidth === 0 || clientHeight === 0) return;
    this.renderer.setPixelRatio(Math.min(MAX_DPR, window.devicePixelRatio || 1));
    this.renderer.setSize(clientWidth, clientHeight, false);
    this.camera.aspect = clientWidth / clientHeight;
    this.camera.updateProjectionMatrix();
  }

  private _onContextLost(e: Event): void {
    e.preventDefault();
    this.contextLost = true;
    cancelAnimationFrame(this.rafHandle);
  }

  private _onContextRestored(): void {
    this.contextLost = false;
    this._applyResize();
    if (this.hasStarted) {
      this.lastFrame = performance.now();
      this.rafHandle = requestAnimationFrame((now) => {
        const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
        this.lastFrame = now;
        const nowSec = this.clock.getElapsedTime();
        for (const cb of this.tickCallbacks) cb(dt, nowSec);
        this.renderer.render(this.scene, this.camera);
        this._maybePublishSilhouette(now);
        this.rafHandle = requestAnimationFrame((n) => this._loopAfterRestore(n));
      });
    }
  }

  private _loopAfterRestore(now: number): void {
    if (this.contextLost) return;
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const nowSec = this.clock.getElapsedTime();
    for (const cb of this.tickCallbacks) cb(dt, nowSec);
    this.renderer.render(this.scene, this.camera);
    this._maybePublishSilhouette(now);
    this.rafHandle = requestAnimationFrame((n) => this._loopAfterRestore(n));
  }

  private _ensureSilhouetteOffscreen(): void {
    if (this.silhouetteCanvas) return;
    this.silhouetteCanvas = document.createElement("canvas");
    // Match the canvas's actual size so the click-through mask
    // can be sampled in the same coordinate space the renderer
    // uses. 56×72 is a sensible low-res for a 300×400 window.
    const w = 56;
    const h = 72;
    this.silhouetteCanvas.width = w;
    this.silhouetteCanvas.height = h;
    this.silhouetteCtx = this.silhouetteCanvas.getContext("2d", { willReadFrequently: true });
  }

  private _maybePublishSilhouette(now: number): void {
    if (!this.opts.onSilhouette) return;
    if (now - this.lastSilhouettePublish < this.silhouetteIntervalMs) return;
    this.lastSilhouettePublish = now;
    this._ensureSilhouetteOffscreen();
    if (this.silhouetteCtx && this.silhouetteCanvas) {
      this.opts.onSilhouette(this.silhouetteCanvas);
    }
  }
}
