/**
 * ConfigurationManager — single source of truth for "which
 * companion is currently displayed, and what are its settings."
 *
 * The manager reads the global manifest at `assets/manifest.json`
 * (Vite-resolved to a URL at build time), then loads the active
 * companion's package from `assets/companions/<id>/manifest.json`.
 * Asset paths inside the package are resolved against the
 * companion folder using Vite's `import.meta.glob` so dropping
 * a new `.vrm` or `.glb` into a companion folder works without
 * any code change.
 *
 * The manager is constructed once at app start. Callers can:
 *
 *   const mgr = await ConfigurationManager.create();
 *   const pkg = mgr.getActiveCompanion();
 *   pkg.avatarModelUrl      // absolute URL, e.g. /assets/fantasy_mage/avatar.vrm
 *   pkg.standModelUrl       // absolute URL or null
 *   pkg.avatar.scale        // 1.0
 *   pkg.bubble.fadeInMs     // 180
 *
 * Switching companions is supported by `setActiveCompanion(id)`,
 * which returns a fresh package object. (Callers must re-wire
 * the controllers after a switch — see `SceneRoot` for the
 * swap path.)
 *
 * The manager has no opinions about rendering, animation, or
 * UI. It is a pure data layer.
 */

import type {
  CompanionPackage,
  GlobalManifest,
  CompanionAvatarConfig,
  CompanionStandConfig,
  CompanionVoiceConfig,
  CompanionAnimationConfig,
  CompanionMouseConfig,
  CompanionStateGlowConfig,
  CompanionBubbleConfig,
  CompanionScale,
  StandAnchor,
  CompanionAnimationSetConfig,
  CompanionAnimationSet,
  CompanionIdleLayerTunings,
  CompositionConfig,
  AnimationSlot,
  AnimationSlotName,
  IdleLayerTuning,
  CompanionState,
} from "./types";

/** Default values for any field a companion manifest may omit.
 *  Every field is required by the type system, so this object
 *  is the canonical "missing" record. */
const DEFAULTS = {
  avatar: {
    scale: 1.0,
    offsetY: 0.0,
    rotationY: 0.0,
    restPoseShoulderRotation: 0.0,
    expressionMap: {
      blink: "blink",
      mouth_aa: "aa",
      mouth_oh: "oh",
      mouth_ou: "ou",
      mouth_ee: "ee",
      mouth_ih: "ih",
      happy: "happy",
      sad: "sad",
      angry: "angry",
      relaxed: "relaxed",
      surprised: "surprised",
      neutral: "neutral",
    } as Record<string, string>,
    moodExpressions: {
      neutral: {},
      listening: { relaxed: 0.3 },
      thinking: { relaxed: 0.4 },
      happy: { happy: 1.0 },
      sad: { sad: 0.7 },
    } as Record<string, Record<string, number>>,
  },
  stand: {
    scale: 1.0,
    defaultGlowColor: "#7af6ff",
    offsetY: 0.0,
    anchor: "bottom" as const,
  },
  voice: {
    defaultVoice: "af_heart",
    defaultSpeed: 1.0,
    pitch: 0,
  },
  animations: {
    microBehaviorIntervalMs: { min: 20_000, max: 60_000 },
    idle: {
      breathPeriodSec: 3.5,
      blinkRatePerMin: 8,
      eyeDriftRangeX: 0.2,
      eyeDriftRangeY: 0.15,
      headSwayAmplitude: 0.04,
    },
  },
  animationSet: {
    baseSpeed: 1.0,
    overlaySpeed: 1.0,
    defaultCrossfadeSec: 0.4,
  } as CompanionAnimationSetConfig,
  idleTunings: {} as Partial<CompanionIdleLayerTunings>,
  composition: {
    compositionOffsetY: 0.32,
    standFrameCoverage: 0.95,
    standBelowCoverage: 1.0,
  } as CompositionConfig,
  mouse: {
    radiusPx: 220,
    deadZonePx: 6,
    headYawMax: 0.18,
    headPitchMax: 0.12,
    eyeYawMax: 0.18,
    eyePitchMax: 0.15,
    smoothingTauSec: 0.4,
  },
  stateGlow: {
    idle:      { color: "#000000", intensity: 0.0 },
    listening: { color: "#7af6ff", intensity: 0.55 },
    thinking:  { color: "#b088ff", intensity: 0.55 },
    speaking:  { color: "#000000", intensity: 0.0 },
    error:     { color: "#ff6b8a", intensity: 0.7 },
  },
  bubble: {
    fadeInMs: 180,
    fadeOutMs: 600,
    maxChars: 96,
    maxLifetimeMs: 30_000,
  },
} as const;

export class ConfigurationManager {
  private readonly companions: Map<string, CompanionPackage>;
  private activeId: string;

  private constructor(
    globalManifest: GlobalManifest,
    companions: Map<string, CompanionPackage>,
  ) {
    this.companions = companions;
    this.activeId = globalManifest.activeCompanion;
  }

  /**
   * Load the global manifest + the active companion's package.
   * Vite resolves the JSON imports statically; the URLs come
   * from `import.meta.glob` so any file dropped into the
   * companions folder is reachable.
   */
  static async create(): Promise<ConfigurationManager> {
    // Vite-resolved imports. The `?url` suffix returns the URL
    // string instead of the file contents.
    const globalUrl = (await import(
      /* @vite-ignore */ "../assets/manifest.json?url"
    )).default;

    const globalManifest = await loadJson<GlobalManifest>(globalUrl);
    if (!globalManifest) {
      throw new Error(
        `ConfigurationManager: failed to load global manifest at ${globalUrl}`,
      );
    }
    // Build the asset index once. import.meta.glob returns a
    // map of `path → url`; we index by both the absolute path
    // and the companion-relative path for fast lookup.
    const assetIndex = buildAssetIndex();
    const companions = new Map<string, CompanionPackage>();
    for (const id of globalManifest.available) {
      const pkg = await ConfigurationManager.loadCompanion(id, assetIndex);
      companions.set(id, pkg);
    }
    if (!companions.has(globalManifest.activeCompanion)) {
      throw new Error(
        `ConfigurationManager: activeCompanion "${globalManifest.activeCompanion}" not found in available list [${globalManifest.available.join(", ")}]`,
      );
    }
    return new ConfigurationManager(globalManifest, companions);
  }

  /** Returns the currently active companion package. */
  getActiveCompanion(): CompanionPackage {
    const pkg = this.companions.get(this.activeId);
    if (!pkg) {
      throw new Error(
        `ConfigurationManager: no companion with id "${this.activeId}"`,
      );
    }
    return pkg;
  }

  /** Lists all installed companion ids. Used by a future
   *  companion-switcher UI; the renderer itself only ever
   *  cares about the active companion. */
  listCompanions(): { id: string; displayName: string; version: string }[] {
    return Array.from(this.companions.values()).map((c) => ({
      id: c.id,
      displayName: c.displayName,
      version: c.version,
    }));
  }

  /**
   * Switch the active companion. Returns the new package so
   * the caller can re-wire the controllers. Throws if the id
   * is unknown.
   */
  setActiveCompanion(id: string): CompanionPackage {
    if (!this.companions.has(id)) {
      throw new Error(
        `ConfigurationManager: unknown companion "${id}". Available: ${this.listCompanions().map((c) => c.id).join(", ")}`,
      );
    }
    this.activeId = id;
    return this.getActiveCompanion();
  }

  // ---- internals -----------------------------------------------------

  private static async loadCompanion(
    id: string,
    assetIndex: AssetIndex,
  ): Promise<CompanionPackage> {
    const manifestUrl = assetIndex.companionManifest(id);
    if (!manifestUrl) {
      throw new Error(
        `ConfigurationManager: companion "${id}" has no manifest.json in assets/companions/${id}/`,
      );
    }
    const raw = await loadJson<RawCompanionManifest>(manifestUrl);
    if (!raw) {
      throw new Error(
        `ConfigurationManager: companion "${id}" manifest failed to parse`,
      );
    }
    // Resolve avatar + stand model URLs.
    const avatarModelUrl = resolveAsset(
      id,
      raw.avatar?.model ?? "avatar.vrm",
      assetIndex,
    );
    const standModelUrl = raw.stand?.model
      ? resolveAsset(id, raw.stand.model, assetIndex)
      : null;
    const portraitUrl = raw.portrait
      ? resolveAsset(id, raw.portrait, assetIndex)
      : null;
    const thumbnailUrl = raw.thumbnail
      ? resolveAsset(id, raw.thumbnail, assetIndex)
      : null;
    const avatar: CompanionAvatarConfig = {
      model: raw.avatar?.model ?? "avatar.vrm",
      scale: raw.avatar?.scale ?? DEFAULTS.avatar.scale,
      offsetY: raw.avatar?.offsetY ?? DEFAULTS.avatar.offsetY,
      rotationY: raw.avatar?.rotationY ?? DEFAULTS.avatar.rotationY,
      restPoseShoulderRotation: raw.avatar?.restPoseShoulderRotation
        ?? DEFAULTS.avatar.restPoseShoulderRotation,
      expressionMap: {
        ...DEFAULTS.avatar.expressionMap,
        ...(raw.avatar?.expressionMap ?? {}),
      },
      moodExpressions: {
        ...DEFAULTS.avatar.moodExpressions,
        ...(raw.avatar?.moodExpressions ?? {}),
      },
    };
    const stand: CompanionStandConfig = {
      model: raw.stand?.model,
      fallback: raw.stand?.fallback ?? "procedural_rune",
      scale: raw.stand?.scale ?? DEFAULTS.stand.scale,
      defaultGlowColor: raw.stand?.defaultGlowColor ?? DEFAULTS.stand.defaultGlowColor,
      offsetY: raw.stand?.offsetY ?? DEFAULTS.stand.offsetY,
      anchor: raw.stand?.anchor ?? DEFAULTS.stand.anchor,
    };
    const voice: CompanionVoiceConfig = {
      defaultVoice: raw.voice?.defaultVoice ?? DEFAULTS.voice.defaultVoice,
      defaultSpeed: raw.voice?.defaultSpeed ?? DEFAULTS.voice.defaultSpeed,
      pitch: raw.voice?.pitch ?? DEFAULTS.voice.pitch,
    };
    const animations: CompanionAnimationConfig = {
      microBehaviorIntervalMs: {
        ...DEFAULTS.animations.microBehaviorIntervalMs,
        ...(raw.animations?.microBehaviorIntervalMs ?? {}),
      },
      idle: {
        ...DEFAULTS.animations.idle,
        ...(raw.animations?.idle ?? {}),
      },
    };
    const animationSetConfig: CompanionAnimationSetConfig = {
      baseClip: raw.animationSet?.baseClip,
      blinkClip: raw.animationSet?.blinkClip,
      waveClip: raw.animationSet?.waveClip,
      thinkingClip: raw.animationSet?.thinkingClip,
      baseSpeed: raw.animationSet?.baseSpeed ?? DEFAULTS.animationSet.baseSpeed,
      overlaySpeed: raw.animationSet?.overlaySpeed ?? DEFAULTS.animationSet.overlaySpeed,
      defaultCrossfadeSec: raw.animationSet?.defaultCrossfadeSec ?? DEFAULTS.animationSet.defaultCrossfadeSec,
      idleLibrary: raw.animationSet?.idleLibrary,
    };
    const resolvedAnimationSet = resolveAnimationSet(id, animationSetConfig, assetIndex);
    const idleTunings = buildIdleTunings(raw.idleTunings);
    const composition: CompositionConfig = {
      compositionOffsetY: raw.composition?.compositionOffsetY
        ?? DEFAULTS.composition.compositionOffsetY,
      standFrameCoverage: raw.composition?.standFrameCoverage
        ?? DEFAULTS.composition.standFrameCoverage,
      standBelowCoverage: raw.composition?.standBelowCoverage
        ?? DEFAULTS.composition.standBelowCoverage,
    };
    const mouse: CompanionMouseConfig = {
      ...DEFAULTS.mouse,
      ...(raw.mouseInfluence ?? {}),
    };
    const stateGlow: CompanionStateGlowConfig = {
      ...DEFAULTS.stateGlow,
      ...(raw.stateGlow ?? {}),
    };
    const bubble: CompanionBubbleConfig = {
      ...DEFAULTS.bubble,
      ...(raw.bubble ?? {}),
    };
    return {
      id: raw.id ?? id,
      displayName: raw.displayName ?? id,
      version: raw.version ?? "0.0.0",
      description: raw.description,
      scale: raw.scale ?? "medium",
      avatarModelUrl,
      standModelUrl,
      portraitUrl,
      thumbnailUrl,
      avatar,
      stand,
      voice,
      animations,
      animationSet: animationSetConfig,
      resolvedAnimationSet,
      idleTunings,
      composition,
      mouse,
      stateGlow,
      bubble,
    };
  }
}

interface RawCompanionManifest {
  id?: string;
  displayName?: string;
  version?: string;
  description?: string;
  scale?: CompanionScale;
  avatar?: Partial<CompanionAvatarConfig> & { model?: string };
  stand?: Partial<CompanionStandConfig> & { model?: string; anchor?: StandAnchor };
  voice?: Partial<CompanionVoiceConfig>;
  animations?: Partial<CompanionAnimationConfig>;
  animationSet?: Partial<CompanionAnimationSetConfig>;
  idleTunings?: { [K in CompanionState]?: Partial<IdleLayerTuning> };
  composition?: Partial<CompositionConfig>;
  mouseInfluence?: Partial<CompanionMouseConfig>;
  stateGlow?: Partial<CompanionStateGlowConfig>;
  bubble?: Partial<CompanionBubbleConfig>;
  portrait?: string;
  thumbnail?: string;
}

/** Map the animation set config + asset index to a fully-
 *  resolved set: each slot either points to a resolved URL
 *  (when the file exists in the companion folder) or to
 *  null (procedural fallback). */
function resolveAnimationSet(
  id: string,
  config: CompanionAnimationSetConfig,
  index: AssetIndex,
): CompanionAnimationSet {
  const slots: Partial<Record<AnimationSlotName, AnimationSlot>> = {};
  const base = (filename: string | undefined, loop: boolean, weight: number, isBase: boolean): AnimationSlot => {
    if (!filename) {
      return {
        vrma: undefined,
        mixWeight: weight,
        loop,
        crossfadeSec: config.defaultCrossfadeSec,
        speed: isBase ? config.baseSpeed : config.overlaySpeed,
        resolvedUrl: null,
      };
    }
    const url = index.companionAsset(id, filename);
    if (!url) {
      console.info(`[config] companion ${id} declares ${filename} but the file is missing; using procedural fallback`);
    }
    return {
      vrma: filename,
      mixWeight: weight,
      loop,
      crossfadeSec: config.defaultCrossfadeSec,
      speed: isBase ? config.baseSpeed : config.overlaySpeed,
      resolvedUrl: url ?? null,
    };
  };
  slots.base        = base(config.baseClip, true, 1.0, true);
  slots.blink       = base(config.blinkClip, false, 0.0, false);
  slots.look        = base(undefined, false, 0.0, false);
  slots.head_tilt   = base(undefined, false, 0.0, false);
  slots.weight_shift = base(undefined, false, 0.0, false);
  slots.expression  = base(undefined, false, 0.0, false);
  slots.wave        = base(config.waveClip, false, 0.0, false);
  slots.thinking    = base(config.thinkingClip, false, 0.0, false);
  slots.custom      = base(undefined, false, 0.0, false);

  // Idle library: each clip in each state's pool becomes its
  // own `idle_<basename>` slot. The mixer can then crossfade
  // between them. Slots with no resolved file are skipped —
  // the state machine will just never pick them (their index
  // in the state's clips array becomes invalid, so we filter
  // missing clips out at load time).
  let hasIdle = false;
  if (config.idleLibrary) {
    for (const state of config.idleLibrary.states) {
      for (const filename of state.clips) {
        const slotName = `idle_${basenameNoExt(filename)}` as AnimationSlotName;
        const slot = base(filename, true, 0.0, true);
        // Idle slots default to weight 0; the state machine
        // fades them up to 1 when the state activates them.
        slot.mixWeight = 0.0;
        slot.speed = state.speed ?? config.baseSpeed;
        slot.crossfadeSec = Math.max(
          state.fadeInSec,
          state.fadeOutSec,
        );
        slots[slotName] = slot;
        if (slot.resolvedUrl) hasIdle = true;
      }
    }
  }

  return {
    slots,
    hasBaseClip: !!slots.base?.resolvedUrl || hasIdle,
    idleLibrary: config.idleLibrary ?? null,
  };
}

/** Strip the directory and extension from a path. */
function basenameNoExt(p: string): string {
  const slash = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  const base = slash >= 0 ? p.slice(slash + 1) : p;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/** Build the per-state idle tunings. The defaults live in
 *  `LayeredIdle`; here we only apply companion-specific
 *  overrides. */
function buildIdleTunings(
  overrides: { [K in CompanionState]?: Partial<IdleLayerTuning> } | undefined,
): CompanionIdleLayerTunings {
  // We rely on the LayeredIdle defaults; just pass the
  // overrides through. The LayeredIdle constructor merges.
  return (overrides ?? {}) as CompanionIdleLayerTunings;
}

/**
 * Asset index — built once from `import.meta.glob`. Holds the
 * URLs of every companion's manifest and every file in every
 * companion folder so we can resolve `avatar.vrm` against a
 * companion's folder by name without hardcoding paths.
 */
interface AssetIndex {
  /** companion id → URL of its manifest.json */
  companionManifest(id: string): string | undefined;
  /** companion id + filename → URL or undefined */
  companionAsset(id: string, filename: string): string | undefined;
}

function buildAssetIndex(): AssetIndex {
  // `eager: true` so we get the URL map immediately. The
  // `query: "?url"` form is the modern Vite syntax; the older
  // `as: "url"` is deprecated and produces a build error on
  // Vite 6.
  const all = import.meta.glob(
    "../assets/companions/**/*",
    { eager: true, query: "?url", import: "default" },
  ) as Record<string, string>;
  // Walk the keys to build a `companionId → assets` map.
  const byCompanion = new Map<string, Record<string, string>>();
  for (const [path, url] of Object.entries(all)) {
    // Strip the leading "../assets/companions/" prefix and split.
    const tail = path.replace(/^\.\.\/assets\/companions\//, "");
    const slash = tail.indexOf("/");
    if (slash < 0) continue;
    const id = tail.slice(0, slash);
    const rel = tail.slice(slash + 1);
    let bucket = byCompanion.get(id);
    if (!bucket) {
      bucket = {};
      byCompanion.set(id, bucket);
    }
    bucket[rel] = url;
  }
  return {
    companionManifest(id) {
      return byCompanion.get(id)?.["manifest.json"];
    },
    companionAsset(id, filename) {
      return byCompanion.get(id)?.[filename];
    },
  };
}

function resolveAsset(
  companionId: string,
  filename: string,
  index: AssetIndex,
): string {
  const url = index.companionAsset(companionId, filename);
  if (!url) {
    throw new Error(
      `ConfigurationManager: companion "${companionId}" is missing asset "${filename}". ` +
      `Drop the file into assets/companions/${companionId}/ and try again.`,
    );
  }
  return url;
}

async function loadJson<T>(url: string): Promise<T | null> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) {
      console.warn(`[config] fetch ${url} returned ${resp.status}`);
      return null;
    }
    return (await resp.json()) as T;
  } catch (err) {
    console.warn(`[config] failed to load ${url}:`, err);
    return null;
  }
}
