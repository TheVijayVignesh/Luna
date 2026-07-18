# fantasy_mage companion

A complete desktop companion package. Everything the renderer needs
to display this companion is in this folder:

- `manifest.json` — describes the avatar, stand, voice, animations,
  state-glow, speech-bubble timing, and mouse-influence settings.
- `avatar.vrm` — VRM 1.0 (or VRM 0.x) model file. Swap this file
  to change the companion's appearance.
- `stand.glb` — *(optional)* glTF binary for a custom stand. If
  absent or failing to load, the renderer falls back to the
  procedural stand named in `stand.fallback` (e.g. `procedural_rune`,
  `procedural_pedestal`).
- `voice.json` — *(optional)* TTS voice preferences; the brain's
  TTS dispatcher reads this when synthesising speech.
- `animations/micro_behaviors.json` — *(optional)* per-companion
  micro-behavior overrides; the in-code library is the default.
- `portrait.png`, `thumbnail.png` — *(optional)* portrait images
  used by any future companion-switcher UI.

## Swap the avatar

Drop a new VRoid-compatible `.vrm` file into this folder, then edit
`manifest.json` and update `avatar.model` to point at it. Common
choices:

- `avatar.vrm` (default)
- `silk_mage.vrm`
- `library_keeper.vrm`

No code changes required.

## Install a new companion

1. Create a new folder under `assets/companions/`, e.g.
   `assets/companions/shrine_maiden/`.
2. Copy the structure of this folder into it. Change `id`,
   `displayName`, and the asset paths in `manifest.json`.
3. Edit `assets/manifest.json` and add the new id to `available`.
4. Set `activeCompanion` to the new id to switch.

The renderer only ever looks at the `activeCompanion` — it does
not enumerate or know about other companions at runtime. Future
companion-switcher UIs can read `assets/manifest.json` to populate
the picker.
