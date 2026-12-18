# formamorph-forge

[![CI](https://github.com/HardCoderX23/formamorph-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/HardCoderX23/formamorph-forge/actions/workflows/ci.yml)

An agent skill + CLI for building and tweaking **Formamorph** story worlds — the `.json`
world files imported into the Formamorph AI text-RPG engine (world format v3.12.0). The
CLI runs on a single dependency (`yaml`); an optional `sharp` adds image downscaling.

Worlds are dense, interlinked JSON: stats with threshold descriptors, character-creation
trait groups, nested locations with travel connections, entities, keyword-triggered
lorebooks, placeholders, weighted opening scenes, and base64-embedded images. Hand-editing
that file is a bug farm. This repo makes it mechanical instead:

- **`fmworld` CLI** — every mutation goes through commands that validate referential
  integrity after the change and keep a rolling `<file>.bak`.
- **Full CRUD** for every section: create, inspect, edit, and delete nodes with automatic
  reference cleanup (removing a stat purges trait modifiers and stat-update refs; removing
  a location purges connections and re-parents children; and so on).
- **ComfyUI image pipeline** — generate location backgrounds and character portraits from
  the world's own `imageTags` (txt2img) or reference images (img2img), compress, and embed
  as data-URLs.
- **Schema reference** — `reference/FORMAT.md` documents world format v3.12.0, including the
  reverse-engineered parts the public docs don't cover (descriptor percent semantics,
  `thresholdUnit` raw/percent, trait-modifier facets, lorebook key arrays, opening weights).

The CLI is the single mutation path: every command re-validates referential integrity
after the change and keeps a rolling `<file>.bak`, so a world file can never be left
half-broken by a tool run.

Gates: `fmworld validate <world>.json` must be green for every world before
handoff, and `fmworld lint <world>.json --fail-on-warns` must exit clean (zero
warnings; `--strict` also fails on infos). Tooling changes land with the test
suite: `npm test`.

## Install

**As a pi agent skill** (the skill directory *is* the repo root):

```bash
git clone https://github.com/HardCoderX23/formamorph-forge.git ~/.pi/agent/skills/formamorph-forge
```

**As a plain CLI** (Node >= 18; one runtime dependency, `yaml`, plus optional `sharp`
for image downscaling):

```bash
npm install            # installs yaml, and sharp unless it fails to build
node tools/fmworld.mjs --help
# or, for a global `fmworld`:
npm install -g .
```

## Quick start

```bash
fmworld scaffold myworld.json --name "My World"
fmworld add-stat myworld.json --where persona --id stamina --name Stamina \
    --min 0 --max 100 --starting 50 --desc "How much runway the player has left." \
    --descriptors "25:Running on empty;60:Steady;100:Fresh"
fmworld add-group myworld.json --id tg-origin --name Origin --max-picks 1
fmworld add-trait myworld.json --group tg-origin --id tr-blind --name "Blind Start" \
    --desc "The story picks your starting point."
fmworld set-group myworld.json tg-origin --min-picks 1
fmworld patch myworld.json overview systemPrompt --search "TBD" --replace "..." --dry
fmworld gen myworld.json --targets thumbnail,ent:protagonist --outdir ./imgs
fmworld embed myworld.json --from ./imgs --map "thumbnail=thumbnail.webp,ent:protagonist=protagonist.png"
fmworld validate myworld.json --verbose
```

## Commands

| Area | Commands |
| --- | --- |
| Read | `validate`, `summary` (YAML), `show <selector>`, `lint`, `refs`, `diff` |
| Create | `add-stat`, `add-group`, `add-trait`, `add-dict`, `add-entry`, `add-loc`, `add-ent`, `add-opening`, `add-update`, `add-connection`, `add-placeholder`, `add-phvalue`, `scaffold` |
| Update | `patch` (asserting search/replace, `--dry`), `edit <sel> --set/--set-json/--unset`, `set-group` |
| Delete | `rm <sel> [--cascade]` with reference cleanup |
| Placement | `place <sel> --at <locId> \| --remove` (stay-routines, the field the app reads), `migrate-placement` (move legacy `locations[].entities` intent into routines) |
| Images | `gen` (ComfyUI), `embed` (compress + data-URLs), `pick` (reorder displayed image), `optimize-images` (downscale over-budget/lossless images; autofires on `compile`) |
| Dictionary files | `dict-new`, `dict-validate`, `dict-lint`, `dict-add`, `dict-edit`, `dict-rm`, `dict-import-world` (standalone reusable lorebooks; same mutate→re-validate→`.bak` contract) |
| World sources | `split`, `compile`, `migrate`, `sources-status` (author as many YAML files, compile to one world JSON; byte-identical round-trip, fail-closed, media by path — see `reference/SOURCE-FORMAT.md`) |

Selectors address every node type: `overview stat: loc: ent: dict: entry: trait: group:
opening: update: conn: placeholder: phval:` plus the remaining schema collections
(`statgrp: entgrp: phgrp: script: tool: item: itemgrp: slot: body: placement:
currency: effect: effectgrp: option:`).

Standalone **dictionary files** (`formamorphKind: "dictionary"`) are reusable
world-independent lorebooks; see `reference/FORMAT.md` → “Dictionary files”.

Full usage: `fmworld --help`, `SKILL.md` (agent workflow), `reference/FORMAT.md` (schema).

## Image pipeline configuration

```bash
export FM_COMFY_URL=http://127.0.0.1:8188     # ComfyUI server (or --comfy per run)
export FM_CKPT=NoobAI-XL-v1.1.safetensors     # checkpoint (or --ckpt per run)
fmworld gen world.json --targets ent:hero --ref ent:hero=/path/ref.png --denoise 0.55
```

Precedence: CLI flags > environment variables > untracked `.env` files > defaults.
`.env` is read from the skill root and from the current working directory (CWD wins);
copy `.env.example` to `.env` to configure. `fmworld config` prints the resolved
settings and where each came from.

`gen` reads prompts from each node's `imageTags` unless `--prompt key=text` overrides;
`--ref` switches a target to img2img for character likeness from a reference image.
`embed` converts png/jpg to webp (via `cwebp`) and writes base64 data-URLs into the world;
`embed --append` pushes onto a node's `images` array (staged variants) instead of replacing.
`optimize-images` downscales embedded images over the engine's per-site budget (or stored
lossless) into lossy WebP within the cap — animated images are left alone — and autofires
on `compile` (`--no-image-opt` skips it; needs the optional `sharp` dependency).

## Development

```bash
npm install     # one-time: installs the yaml dependency (+ optional sharp)
npm test        # node --test tests/*.mjs
```

CI runs the suite on Node 20 / 22 / 24 via GitHub Actions (`.github/workflows/ci.yml`).

## Repository layout

```
SKILL.md               agent skill entry point (workflow + hard rules)
CONTRIBUTING.md        branch/commit style, gates, privacy, authoring model
reference/FORMAT.md    world format v3.12.0 reference, incl. reverse-engineered details
reference/SOURCE-FORMAT.md  YAML source-tree format (split/compile contract)
tools/fmworld.mjs      the CLI
tests/                 node:test suite + fixtures
.github/workflows/     CI
```

## License

MIT — see [LICENSE](LICENSE).

## Notes

- This tooling is format-neutral: it moves fields and validates structure. Story content,
  tone, and boundaries are entirely yours and your model's.
- `statUpdates` exist in the schema but no bundled official world uses them; keep stat
  discipline in `worldOverview.systemPrompt` and treat statUpdates as reinforcement.