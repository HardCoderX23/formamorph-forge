---
name: formamorph-forge
description: Build and tweak Formamorph (v3.12.0) story worlds — stats, traits, locations, entities, lorebooks, images. Use when creating, editing, or generating assets for a Formamorph world JSON.
---

# Formamorph Worlds

Use this skill to build and tweak Formamorph world files (the `.json` worlds imported
from the Formamorph main menu). The schema is documented in
`reference/FORMAT.md` — read it before hand-authoring anything the CLI doesn't cover.
All mechanical work goes through the CLI:

```
node ~/.pi/agent/skills/formamorph-forge/tools/fmworld.mjs <command> ...
```

(abbreviate as `fmworld` below; it is executable, so `.../tools/fmworld.mjs` works
directly too).

Change a world file only through the CLI; never hand-edit the JSON. Every mutating
command re-validates referential integrity after the change and keeps a rolling
`<file>.bak`. Run `fmworld validate <file>` after every change and before handing a
world to the user.

Direct-write exception: for atomic multi-entity fixes where the per-change
validate would roll back while sibling rows are still broken, a direct write
followed by an immediate `fmworld validate` is the sanctioned fallback.

## Hard rules (learned the hard way)

- **Descriptor thresholds are percents of the stat range, ascending**, and the runtime
  takes the first one whose threshold ≥ the value's percent (`(value-min)/(max-min)*100`).
  For non-0-100 stats (e.g. Height in cm) use `min: 0` so percent-of-max and
  percent-of-range agree, and keep the top threshold at 100. See FORMAT.md.
- **Trait modifiers** shift persona stats at character creation via
  `facet: "value"` (also `max`/`regen`). Only the persona's own stats can be targets.
- **Persona stats vs world stats**: the player's body/mind stats live on the
  `customPersona` entity; world-state stats (exposure, progress, hidden arcs) live
  top-level. `statUpdates` reference stats by **name** across both tiers.
- **Dictionary entry `key` is an array**, not a comma string. `constant: true` =
  always injected; `false` = keyword-triggered (the reveal mechanic).
- **Openings need weights**: every opening id must appear in `openingWeights`.
- **Exactly one** location with `isStarting`, exactly one `customPersona` entity.
- **Images are base64 data-URLs** (`data:image/webp;base64,...`). Keep webp q~80;
  a fully-imaged world should stay under ~5 MB. `imageTags` on every location/entity
  is the prompt source for generation — keep it current. `fmworld optimize-images <file>`
  downscales over-budget or lossless images to lossy WebP within the engine's caps
  (animated images are left alone); it autofires on `compile` (`--no-image-opt` skips).
- **`statUpdates` are advisory only**: none of the app's bundled 3.3.0 worlds use
  them. Stat discipline belongs in `worldOverview.systemPrompt`; use statUpdates as
  reinforcement, never as the only gate.
- **systemPrompt must be model-agnostic**: numbered rules, clear caps and gates,
  small stat increments, fixed formats for recurring voices. It is read by whatever
  model the user points the app at, including small local ones.

## Workflows

### Inspect

```
fmworld summary <file>                 # YAML overview: stats, groups, locs, ents, books
fmworld show <file> stat:height        # one node, media stripped
fmworld show <file> ent:guard
```
Selectors: `overview stat: loc: ent: dict: entry: trait: group: opening: update: conn: placeholder: phval:`

Before restructuring or deleting anything, run `fmworld refs <file> <selector>` for
inbound references and `fmworld lint <file>` for quality warnings (thin descriptors,
missing imageTags, isolated locations, thin lorebooks). Worlds with scripts: `lint`
also scans script code (unknown stat/body/media refs, two-writers, delta reads,
trait overrides) and `fmworld script-check <file>` smoke-runs every script in a VM.
Pins, chips, trait gates and entity aliases are analyzed too (broken pins, self-pins,
pin/reference cycles, dangling value drills, never-unlockable traits and group
min/defaults shortfalls are `validate` errors; unknown pin values, entity pin ties,
dead gate rows, global-scope crossings, own-regen reads, always-on overflow,
leading-article aliases, match collisions and wildcard-pool name clashes are `lint`
warnings; redundant aliases and lowercase aliases with no capitalized twin are `lint`
infos — see `reference/FORMAT.md`). Embedded image integrity is analyzed too
(mislabeled mime vs bytes, over-budget images and lossless-WebP-convertible
images are `lint` infos — see `reference/FORMAT.md`). Item and content-link
integrity is analyzed too (a used-up item that becomes a missing item is a
`validate` error; a link connection resolving to nothing is a `lint` warning —
see `reference/FORMAT.md`). The world `format` is gated (newer-than-readable
content is a `lint` warning; a malformed format is a `validate` error), and
dictionary entry validity (invalid regex, secondary-without-primary, inert) is a
`validate` error — see `reference/FORMAT.md`).
After editing a world someone else also touched, `fmworld diff <old> <new>` gives a
media-aware node-level change list.
Source-tree drift: `fmworld srcdiff <file>`; shared-book keyword drift across
worlds: `fmworld kb-parity <files...>` (both detailed in `reference/FORMAT.md`).

### Edit text safely

Never sed a world file. Use the asserting patch (fails if the search string is missing
or ambiguous):

```
fmworld patch <file> ent:guard aiDescription --search "..." --replace "..." [--dry]
fmworld patch <file> overview systemPrompt --search "..." --replace "..." --dry
```

### Add structure

```
fmworld add-stat <file> --where persona --id height --name Height --min 0 --max 200 \
    --starting 178 --desc "..." --descriptors "60:Small...;67.5:Petite...;100:Full..."
fmworld add-group <file> --id tg-frame --name Frame --desc "..." --max-picks 1
fmworld add-trait <file> --group tg-frame --id tr-tall --name "The Long One" \
    --desc "..." --mods "height:value:17" [--default]
fmworld set-group <file> tg-frame --min-picks 1   # tighten picks AFTER traits exist
fmworld add-loc <file> --id loc-bay --name "Rescaling Bay" --parent loc-hub --tags "..."
fmworld add-ent <file> --id guard --name "Gate Guard" --type Person --tags "..." \
    --player-desc "..." --ai-desc "{{char}} is ..."
fmworld add-dict <file> --id dict-beats --name "Optional Beats" --desc "..."
fmworld add-entry <file> --dict dict-beats --id ob-x --name "Beat" --keys task,streak,reward \
    --value "..." [--constant]
fmworld add-opening <file> --id op-x --kind narration --text "..." --weight 3
fmworld add-update <file> --id su-x --name "Rule" --prompt "..." --stats Stamina,Exposure
fmworld add-connection <file> --a loc-hub --b loc-downtown --hint-a "down the avenue" --hint-b "back up"
fmworld add-placeholder <file> --id ph-x --name "The Leverage"
fmworld add-phvalue <file> --ph ph-x --text "a recording she keeps"
fmworld add-tool <file> --name switch_look --desc "Purpose/Use when/Input/Output" \
    --code "persona.entityImage = args.look; return \"ok\";" \
    [--params-json JSON] [--handler-timing call|output|after] [--handler-json JSON]
fmworld add-script <file> --timing before --code "..." [--name N] [--id ID]
fmworld add-item <file> --name "Sword" --desc "..." [--ai-desc "..."]
fmworld add-effect <file> --name "Blessed" --desc "..." [--duration time:2]
fmworld add-option <file> --name "Hard Mode" --type boolean [--default true] [--option-json JSON]
fmworld scaffold <newfile> --name "New World" --author ""
```

### Update and delete (full CRUD)

```
fmworld edit <file> <selector> --set k=v [--set k2=v2 ...] [--set-json k=json] [--unset k ...]
fmworld rm <file> <selector> [--cascade]
```

`edit` works on any node (selectors below) — `--set` parses JSON values when possible
(`--set hidden=true`), `--set-json` always parses (`--set-json aliases='["a","b"]'`),
`--unset` deletes a key. `rm` deletes any node and cleans references: stats also purge
trait modifiers and statUpdates names; locations also purge connections and re-parent
children; openings also purge their weight; groups need `--cascade` to take their
traits. It refuses to remove the starting location or the customPersona entity.
Selectors for every node type: `overview stat: loc: ent: dict: entry: trait: group:
opening: update: conn: placeholder: phval:`. The tools/scripts/items/effects/options
surfaces are CRUD-complete too — `add-tool`/`add-script`/`add-item`/`add-effect`/
`add-option` create, and `show`/`edit`/`rm` work via `tool:`/`script:`/`item:`/`effect:`/
`option:` selectors (plus `itemgrp:`/`slot:`/`body:`/`placement:`/`currency:`/
`effectgrp:`/`statgrp:`/`entgrp:`/`phgrp:` for the remaining collections). Every
create/delete runs the post-condition validate (fail-closed), so a write that would
make the json invalid is rejected, not written-then-flagged.

### Images (ComfyUI)

Defaults: server `http://127.0.0.1:8188` (override with `FM_COMFY_URL` or `--comfy`),
checkpoint `NoobAI-XL-v1.1.safetensors` (override with `FM_CKPT` or `--ckpt`),
anime style suffix + quality negative baked in. Targets: `thumbnail`, `loc:<id>`,
`ent:<id>`; prompts come from `imageTags` unless `--prompt key=text` overrides.
`--ref key=/path.png` switches a target to img2img (character likeness from a
reference image; `--denoise` default 0.55).

```
fmworld gen <file> --targets thumbnail,loc:loc-hub,ent:guard --outdir local/scratch/imgs \
    [--ref ent:guard=/path/ref.png] [--denoise 0.5] [--seed 1000]
fmworld embed <file> --from local/scratch/imgs --map "thumbnail=thumbnail.webp,ent:guard=guard.webp"
fmworld validate <file>
```

`embed` converts png/jpg to webp (cwebp q80) and writes data-URLs into the world.
By default it replaces a node's `images` array; `--append` pushes onto it instead —
use append for staged variants; keep alternates in an on-disk gallery + manifest.
Review generated portraits before embedding.
Bulk per-world re-embed (owner-approved boards) runs a fixed strip-verify ->
copy-to-src -> repoint-yaml -> gallery-refresh -> compile+validate+lint loop
via a per-world helper script in the work area; never hand-edit the compiled
json for wiring (contract: `reference/FORMAT.md`, "Media references").

### World sources (author as many files, compile to one)

**No source drift: `src/` is the sole authoring surface; the world JSON is a
compiled artifact.** Never hand-edit the compiled json - recompile instead,
and gate with the sync check before any commit or handoff. Full contract:
`reference/SOURCE-FORMAT.md`.

For worlds edited across many sessions, author content as small diffable YAML
source files and compile them into the world JSON. `split`/`compile` round-trip
**byte-identically** (key order + exact media bytes), `compile` is fail-closed on
validation, and images are referenced by path (base64 stays out of the sources).

```
fmworld split <file> <srcdir>                   # bootstrap sources from an existing world
fmworld compile <file> <srcdir>                 # sources -> world json (validated, .bak)
fmworld compile <file> <srcdir> --stamp-title T # same, displayed title stamped (build path)
fmworld sources-status <file> [<srcdir>]        # sync gate: json == compile(src)
fmworld srcdiff <file> [<srcdir>]               # localize src-vs-json drift per node/field
fmworld check <file> [<srcdir>]                 # bundled gate: validate + lint + sync
```

The displayed title (`worldOverview.name`) may carry a build stamp: with a
`build.yaml` beside the json, `sources-status` verifies the name equals the
stamped title (template with `{semver}` substituted) and compares every other
field strictly. A raw compile emits the clean base name; pass the stamped
title to `compile --stamp-title` to reproduce the shipped artifact
byte-for-byte. Without a `build.yaml` the gate is a strict byte compare.
`sources-status` is the binary gate (exit 1 on any drift); `check` bundles it
with `validate` + `lint --fail-on-warns`; `srcdiff` localizes drift - which
collection, entry, field, or order - and stays exit 0 unless `--strict`.
Shared-book keyword drift ACROSS worlds is a different axis:
`fmworld kb-parity <world.json> [...]` reports it (borrowed single-world
entries listed separately, never auto-repaired) and `--repair` syncs the lagging
world through the source tree + compile (validated, .bak); non-gating unless
`--strict`.

The source tree ships in the PUBLIC world repo beside the compiled JSON
(`worlds/<world>/src/` + `worlds/<world>/build.yaml`); provenance sidecars
stay private in the work area. Full format: `reference/SOURCE-FORMAT.md`.

### Hand-off

After the last change: `fmworld validate <file> --verbose`, then
`fmworld lint <file> --fail-on-warns` (zero warnings) - or, for a world
authored from `src/`, the bundled `fmworld check <file>` (validate + lint +
src-sync); worlds carrying scripts also get `fmworld script-check <file>`
(VM smoke run). Then tell the user the
file path and that it imports from the Formamorph main menu. Note anything the user
may want to tune in-app (names, thumbnails, tone of the systemPrompt).

## Gotchas worth remembering

- The app's own bundled worlds (inside `app.asar`, `dist/assets/<world>-*.js` as
  template-literal JSON) are the best schema ground truth; `reference/FORMAT.md`
  records what they show.
- `thresholdUnit` is `raw` | `percent` (the editor's selector labels it
  "percentOfMax"). Prefer `percent` with `min: 0`.
- Hidden stats (`hidden: true`) are narrator-only: the AI sees them and their
  descriptors; the player's readout doesn't. Use for endgames and parallel arcs.
- Lorebooks are the reveal engine: keyword-triggered entries drip backstory across
  sessions; constant entries carry house rules and voice formats.
- Placeholders randomize backstory *details*; trait groups set *mechanical* starting
  position. Use both: a "Blind Start" trait + placeholders gives a replayable origin.
- Placement is entity-side: `unique`/`generic` entities are placed by `routines[]`
  (stay/wander/patrol), other kinds by the entity's `locations[]`. The app ignores
  `locations[].entities` entirely — use `fmworld place` / `fmworld migrate-placement`,
  and trust `fmworld lint`'s placement warnings over hand-written location lists.