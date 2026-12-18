# World source format

World content can be authored as many small, diffable source files and compiled
into the single world JSON the app imports. This is the **authoring** layer; the
compiled `<world>.json` remains the artifact the app consumes (and the thing
`fmworld validate` gates).

Design: YAML sources, hybrid granularity with folder organization, media
referenced by path and inlined at compile, source tree shipped in the public
repo, compiled JSON stays the committed public artifact, drift-checked.

## No source drift

- `src/` is the SOLE authoring surface; the compiled `<world>.json` is an
  artifact. Never hand-edit the compiled json - regenerate it with `compile`.
- The displayed title (`worldOverview.name`) may carry a build stamp from a
  `build.yaml` beside the json (title template with `{semver}` substituted).
  A raw `compile` emits the clean base name; `compile --stamp-title <T>` sets
  the displayed title before the validate gate, reproducing the shipped
  artifact byte-for-byte. A raw compile beside a `build.yaml` prints a note
  naming the expected stamp, so the bypass is visible at compile time and not
  only at the later sync gate.
- The sync gate (`fmworld sources-status`, bundled in `fmworld check`)
  verifies the stamped title against `build.yaml` and every other field
  strictly against the sources; without a `build.yaml` it is a strict byte
  compare. Gate before any commit or handoff.

## The round-trip contract

`split` then `compile` reproduces the input world **byte-identically**. This is
the gate that makes sources a lossless representation:

```sh
fmworld migrate <world.json> <srcdir>   # split + verify byte-identical
fmworld compile <world.json> <srcdir>   # assemble sources -> world json
fmworld sources-status <world.json> <srcdir>   # drift check
```

Byte-identity is achieved by preserving **key order** everywhere (the manifest's
key order is the world's top-level key order; each node file preserves its own key
order; per-folder `index.yaml` preserves array order) and **exact media bytes**
(base64 decode→encode is lossless; webp inlines directly, png/jpg go through the
`embed` cwebp flow).

## Persona traitGroups string refs

Entity `traitGroups` may be authored two ways:

- **inlined objects** (softlock/road pattern): full group objects on the persona
  entity; world-level `traitGroups` stays empty.
- **string refs** (vmaids DRY pattern): the persona lists bare group ids; the
  definitions live in world-level `traitGroups` (`system/traitGroups.yaml`).

The app imports trait groups as objects — its import maps over entity
`traitGroups` and evaluates `'placeholderPins' in element`, which throws a
TypeError on a bare string and the world fails to load. So `compile` resolves
each string ref against world-level `traitGroups` and emits full group objects
(a ref matching no definition fails the compile); inlined objects pass through
untouched, keeping both patterns round-trip byte-identically.

`validate` rejects string entries in world json (the app-incompatible form can
never ship silently); `migrate` accepts string-ref json and keeps the refs in
src. After a string-ref world's json is recompiled, `split` of that json
produces inlined-object src — the refs are a src convention, not a requirement
to re-split.

Group pick bounds (`minPicks`/`maxPicks`) and the `isDefault` checks count
traits from BOTH placements - the persona's own traits and world-level
`traits` - so a world may keep its creation picks at the world level (the
vmaids shape) without tripping the bounds gate.

## Source tree layout

```
<srcdir>/
  world.yaml              # manifest: top-level key order + where each collection lives
  system/                 # world-level config + small collections (one file each)
    overview.yaml         # worldOverview (prose as block scalars, thumbnail as image ref)
    stats.yaml  statGroups.yaml  statUpdates.yaml  options.yaml  connections.yaml
    traits.yaml  traitGroups.yaml  entityGroups.yaml  placeholders.yaml  placeholderGroups.yaml
  locations/              # one file per node (folder collection)
    index.yaml            # ordered node ids (array order is preserved)
    <id>.yaml
  entities/
    index.yaml
    <id>.yaml
  dictionaries/
    index.yaml
    <id>.yaml
  images/                 # extracted media (referenced by path, never inlined in sources)
    thumbnail.webp
    <nodeId>-<i>.webp
```

Folder collections (`locations`, `entities`, `dictionaries`) are the content-heavy
ones edited per node, so they get one file per node under a folder. Everything else
lives as a single YAML file under `system/`. Image references are **relative to the
`<srcdir>` root** (e.g. `images/node-0.webp`), so the tree is self-contained.

A `dictionaries/index.yaml` entry may also be an **external declaration**,
`external:<name>`: `compile` resolves the shared book at `<dicts>/<name>.yaml`
(`<dicts>` = the `--dicts` directory, else the repo-level `dictionaries/`,
found by walking up from the srcdir's parent for an ancestor carrying both
`dictionaries/` and `worlds/`) and inlines it at the declared position. `split`
preserves the declaration by position and never copies the shared book into the
world; a fresh split bootstraps every book local.
An `external:<name>` declaration survives the round trip byte-identically. The
surface is documented in `reference/FORMAT.md`, "External dictionaries (shared
books)".

## world.yaml (the manifest)

Keys are written in the world's **top-level key order**; each value is either a
scalar (kept inline) or a source reference (a file path or a folder name):

```yaml
id: my-world
version: 3.3.0
worldOverview: system/overview.yaml
stats: system/stats.yaml
locations: locations          # folder collection
connections: system/connections.yaml
entities: entities
# ... scalars inline: formamorphKind, format, appVersion, etc.
```

`compile` walks the manifest in key order, so the recompiled JSON's top-level key
order matches the original exactly.

## Prose and media conventions

- **Multi-line prose** (systemPrompt, descriptions, dictionary values) is stored as
  YAML **block scalars** (`|-`), so it stays readable and editable. Single-line
  strings are quoted normally.
- **Images never appear as base64 in sources.** A node's `images:` list holds path
  strings (`images/<nodeId>-<i>.webp`); `worldOverview.thumbnail` holds a path
  (`images/thumbnail.webp`) or `null`. `compile` inlines each referenced file into
  the `data:image/webp;base64,...` URL the app expects.
- **Extra entry fields ride through.** An image entry may carry provenance fields
  beyond `data` (e.g. `tags`, `usage`). `split` keeps them as
  `{src: <path>, ...extras}` (no base64 in sources); `compile` re-inlines to
  `{data, ...extras}` in that key order, so `split -> compile` stays
  byte-identical and the fields survive the round trip.
- **Sidecar sha contract.** The sidecar `sha256` is
  the immutable GENERATION record: written once at generation, never refreshed,
  never a ship gate. The json `images[]` carries NO `sourceSha` (dropped).
  Mismatches between a sidecar sha and shipped bytes are expected (re-encode /
  reroll between generation and embed); stale or historical pins stay as
  history - there is no refresh pass and no mismatch gate.
- **Array order is preserved** by `index.yaml` in each folder collection (world
  arrays are narrative-ordered, not alphabetical).

## Commands

| Command | What it does |
| --- | --- |
| `fmworld split <world.json> <srcdir>` | Decompose a compiled world into the source tree. Idempotent. |
| `fmworld compile <world.json> <srcdir>` | Assemble sources → world JSON. Runs `validate` **fail-closed** (an invalid world is never written) and keeps a rolling `.bak`. `--stamp-title <T>` sets `worldOverview.name` before the gate (the stamped build path). `--dicts <DIR>` names the shared-dictionaries directory (the folder holding the `<name>.yaml` books; else resolved by walk-up). |
| `fmworld migrate <world.json> <srcdir>` | `split` + recompile + verify byte-identical. The one-shot migration for an existing world; leaves the world JSON untouched. |
| `fmworld sources-status <world.json> [<srcdir>]` | Sync gate: json == compile(src). With a `build.yaml` beside the json, `worldOverview.name` must equal the stamped title and every other field is strict; without one, strict byte compare (*up to date*, *recompile needed*, or *drift*). Exits non-zero when not up to date. |
| `fmworld check <world.json> [<srcdir>]` | Bundled gate: `validate` + `lint --fail-on-warns` + `sources-status`. RED if any stage fails. `--dicts <DIR>` forwards to the lint + sync stages. |
| `fmworld dict-check <book.yaml> [...]` | Shape gate for shared dictionary books (the world-book shape `compile` inlines), validated standalone so a broken shared book fails before any world compile. |

## Workflow

1. Author/edit the YAML sources (or `split` an existing world to bootstrap).
2. `fmworld compile <world.json> <srcdir>` — regenerates the compiled JSON
   (validated, `.bak` kept). The stamped build path passes the resolved title
   through `--stamp-title` when `build.yaml` carries a title template.
3. `fmworld check <world.json>` — the bundled gate (validate + lint +
   src-sync) before any commit or handoff; `fmworld sources-status` alone is
   the binary sync gate.

## Privacy

World sources carry the same content as the compiled world, so they ship in the
SAME public repo: `worlds/<world>/src/` +
`worlds/<world>/build.yaml` (the compiled JSON lives beside them). The private
provenance sidecars in the work area are the only part that stays private. The
tooling itself is content-free.
## Schema files

The standards above ship as machine-readable files in `schemas/`:

- `schemas/yamllint.yml` - style level (yamllint config: 2-space indent,
  indented sequences, no line-length ceiling for block-scalar prose, no
  document-start marker, duplicate keys an error). Reference points: the
  source-project config (block style only) and the maintainer's house configs.
- `schemas/source-tree.json` - tree-level contract as JSON Schema: manifest
  values are path strings or scalars, folder collections carry an index.yaml
  whose order IS the array order, sources never carry base64, image entries
  are path strings or `{src, ...extras}`.

`fmworld lint <world.json> --sources <srcdir>` enforces the tree-level rules
natively (zero deps, mirrors `schemas/source-tree.json`); CI runs yamllint with
`schemas/yamllint.yml` over the repo's YAML.
