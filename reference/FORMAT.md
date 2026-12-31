# Formamorph World Format — v3.12.0 reference

Reverse-engineered from the commercial 3.11.0 build (`app.asar`) and cross-checked
against the bundled default worlds (veilwood, emberwatch, rampage, drone, valentines,
slime, sugarscape) plus the community fork's `docs/WorldFormat.md`. A world is a single
JSON object, imported from the main menu.

## Top-level keys

Required on import (the app refuses a world missing any of these six): `worldOverview` ·
`stats` · `locations` · `entities` · `traits` · `statUpdates`.

The full schema is 24 collections; the app silently drops anything else (typos vanish
on save): `version` · `worldOverview` · `stats` · `statGroups` · `locations` ·
`connections` · `entities` · `entityGroups` · `traits` · `traitGroups` · `statUpdates` ·
`dictionaries` · `placeholders` · `placeholderGroups` · `scripts` · `tools` · `items` ·
`itemGroups` · `slots` · `bodies` · `placements` · `currencies` · `effects` ·
`effectGroups` · `options` · (`id` optional), plus the optional `vrmStore` (the
world's avatar files keyed by id: `{name, file: MediaAsset, hash?}` - see the
`vrmPick` note under entities), plus the app's export meta keys
`formamorphKind` (`"world"`) · `format` · `appVersion`, which the app writes
on export (optional - not among the six required fields; tooling-authored
worlds may lack them). `fmworld validate` errors on a missing required field and warns on
unknown top-level fields (the meta keys above are known).

The `format` meta key is the world's numeric content format. `fmworld` gates it:
a format newer than the target app's readable ceiling (15, releases through
3.10.0) is newer content — a `lint` warning (upstream `assertReadable` /
`NewerContentError` parity); a malformed format (not an integer 1-15) is a
`validate` error. An absent `format` is left to the app's shape detection.

## worldOverview

`name` · `description` · `author` · `thumbnail` (data-URL or null) · `bgm` (null) ·
`systemPrompt` · `tags[]` · `readme` (markdown) · `introReadme` (markdown) ·
`openings[]` · `openingWeights{openingId: number}` · (`mapBackground` optional)

- `openings[]`: `{id, text, kind}` with `kind` ∈ `action` | `narration`. One is chosen
  at game start by weight. Keep weights so the intended default has the highest.
- `openingWeights` must cover every opening id exactly.

## stats (two tiers)

- **World stats** live in top-level `stats` (state of the world: exposure, progress,
  hidden arcs).
- **Persona stats** live on the `customPersona` entity's `stats` (the player's own
  condition and state: stamina, resolve, exposure…).

Both tiers are shown to the AI and (unless `hidden`) to the player.

Stat shape:

```json
{
  "id": "height", "name": "Height", "type": "number",
  "description": "...", "min": 0, "max": 200,
  "value": 178, "starting": 178, "regen": 0,
  "thresholdUnit": "percent", "hidden": false,
  "descriptors": [{ "id": "h-full", "threshold": 100, "description": "..." }]
}
```

Optional stat fields the bundled/community worlds also use: `groupId` (stat group,
see below), `order` (display sort), `noIncrease`/`noDecrease` (+`…Max` variants —
clamp gates), `morphBindings` (`[{name, by?}]` — drives an avatar body slider from
the stat's normalized value, linearly across its full range; `by` is the Change By
at max, default 1, negative allowed; several stats may bind one slider and their
changes add up), and `colorBindings` (same idea for the skin/eye/hair color
channels).

Slider names in `morphBindings` resolve across avatar generations via alias
groups: Waist = Abdomen = Belly, Thickness = Weight = Fat, Bust = Chest =
Breasts. `fmworld` shape-checks bindings always and, when the world carries a
parseable `vrmStore`, warns on WORLD-stat bindings that match no `Body` slider
(the editor shows "Not on this model"); entity stats may bind the player's
device avatars, which the file cannot see, so they are shape-checked only.
CLI: `add-stat --morph "Name[:by],..."`; `edit <stat> --set-json
morphBindings=[...]`.

### Descriptor semantics (the trap)

The runtime picks **the first descriptor in ascending threshold order whose `threshold`
is ≥ the stat's percent value**, where percent = `(value - min) / (max - min) * 100`
(the editor labels the unit "percentOfMax"; with `min: 0` the two formulas agree).

- Thresholds must be **ascending**; bands are `(prevThreshold, threshold]`.
- `thresholdUnit` is `"raw"` | `"percent"`. With `"percent"`, thresholds are 0-100.
  With `"raw"`, thresholds are raw stat values.
- **Gotcha:** for a stat whose range isn't 0-100 (e.g. Height in cm, min 0 / max 200),
  percent-of-range and percent-of-max differ unless `min: 0`. Prefer `min: 0` and
  percent thresholds = value / max * 100. With a negative floor, percent thresholds
  are measured from the floor: 0% is min, so a threshold of 0 is not "zero", and a
  negative threshold lands below min and can never fire.
- Keep the top threshold at 100 (or cover the whole range) or high values get no
  descriptor ("Unknown" in the UI).
- `value` should equal `starting` in the file; trait modifiers shift `value` at
  character creation.

`hidden: true` hides the stat from the player's readout but the AI still sees it and
its descriptors — use for narrator-only arcs (endgames, parallel transformations).

## statGroups & placeholderGroups (organization)

Both are flat id/name lists with optional `parentId` (tree) and `order` (display sort):

```json
{ "id": "sg-core", "name": "Core", "parentId": null, "order": 0 }
```

- Membership: a stat joins a stat group via `stat.groupId`; a placeholder joins a
  placeholder group via `placeholder.groupId`. Members are sorted by `order`.
- `parentId` nests groups (e.g. "Character" under "Blueprints"). `null` = top level.
- `system`: the only defined value is `"blueprints"`. It marks the group as the
  container for the app's blueprint feature (reusable stat/trait/placeholder
  templates the player can promote into their persona). Worlds that don't use
  blueprints simply omit `statGroups`/`placeholderGroups` entirely — both are
  optional.
- `fmworld lint` flags dangling `groupId`/`parentId` references and unknown
  `system` values; `fmworld validate` does not (group membership is editorial).
- `fmworld lint` also checks **stamp drift**: when a sibling `build.yaml`
  carries a `semver` but the json's `worldOverview.name` lacks that suffix,
  the json is un-stamped compile output (compiles bypass the stamp). The
  remedy is a sanctioned build that stamps the title - never hand-editing the
  name.

## traits & traitGroups (character creation)

Persona-level `traitGroups[]` + `traits[]` on the `customPersona` entity (the world-level
`traits`/`traitGroups` arrays also exist but bundled worlds put player picks on the
persona). Groups: `{id, name, parentId, order, playerDescription, aiDescription,
maxPicks, minPicks}`. Traits: `{id, name, groupId, order, isDefault, playerDescription,
aiDescription, modifiers[]}`.

Modifiers: `{id, kind: "stat", statId, facet, amount}` with `facet` ∈
`value` | `max` | `regen` (observed in bundled worlds; `starting`/`min` may exist but
are unverified). `facet: "value"` shifts the live/starting value at creation — this is
how "pick your starting height" works. A group with `minPicks: 1` should carry exactly
one `isDefault: true` trait.

## Trait gates

A trait (world-level or entity-level) can carry a `requires` gate:
`TraitRequirementRow[]`, each row `{all: TraitRequirement[]}` (AND); the trait is on
while any row holds, absent/empty = always on. Conditions: `trait` / `group` /
`playingAs` / `stat` (operator + value, `unit: raw|percent`) / `item` / `time`
(dayparts) / `weather` (kinds) / `opening` / `option`, each with optional `not`.
Traits also carry `mode: "alwaysOn" | "hidden"` (always-on; ignores `isDefault` /
`playerToggle`).

`fmworld` analyzes gates statically; findings carry the upstream Formamorph bench rule
id. Upstream errors are `validate` errors — `trait-group-min-unreachable` (reachable
traits below `minPicks`), `trait-group-defaults-below-min` (starting defaults below
`minPicks`), `trait-requirement-never-unlockable` (every requirement row dead or gated
on stuck traits). Upstream warnings are `lint` warnings — `trait-requirement-row-never-holds`
(contradictory conditions in one row), `trait-requirement-global-same-owner` (a
world-scope gate reading an entity-held target), `trait-gate-reads-own-stat` (a gate
reading a stat its own `regen` modifier moves), `trait-group-always-on-over-max`
(always-on traits above `maxPicks`), `trait-group-defaults-over-max` (default,
non-always-on traits above `maxPicks` - the group opens with more traits than it
allows).

Static approximations (documented): no `opensTogether` rival search, no
persona/settlement simulation, owner resolution by scope membership. The cycle /
unstable / unresolved remainder needs play-order semantics (follow-on unit).

## locations

`{id, name, playerDescription, aiDescription, aiSummary, images[], imageTags,
ambientSound, canvasPosition{x,y}, parentId?, isStarting?}`

- `images[]` is `[{data: "data:image/webp;base64,..."}]` — multiple entries are allowed
  (the app can cycle/randomize); one is normal.
- `parentId` nests a location under another (map tree). Exactly one location overall
  should have `isStarting: true`.
- `imageTags` is the prompt source for in-app image generation — keep it current; it
  doubles as documentation of the intended look.

## connections

`{id, a: locId, b: locId, aToB: {hint}, bToA: {hint}}` — travel edges with per-direction
flavor hints. Both ids must exist.

## entities

`{id, name, type, kind, playerDescription, aiDescription, aiSummary, images[],
imageTags, sound, model, aliases[], customPersona?, vrmPick?, stats?, traits?,
traitGroups?, routines?, locations?, onMap?, knownIn?, knownInPlaces?, quoteColor?, pronouns?}`

- `type` is a free-form label (`Person`, `Organization`, `AI`, `Creature`, …).
- `kind` ∈ `generic` | `unique`. The field may also be absent - the app leaves
  kind empty for the Persona-Only entity, the Custom Persona, and entities with
  no locations; `generic` is a distinct kind (runs every Start at once, with
  `routines` documented only alongside a kind), and a MISSING kind routes
  through the locations-array branch of the placement model, not the generic
  one. `customPersona: true` is the player
  marker - a flag, not a kind. `persona` is NOT a valid kind: an entity
  carrying `kind: "persona"` is an authoring anomaly to correct to `unique`,
  not a schema value.
- `customPersona: true` marks the player entity (exactly one). `vrmPick` binds
  the entity's 3D avatar: `{kind: "default"}` (the player's default avatar),
  `{kind: "world", id}` (an entry of the world's `vrmStore` - travels with the
  world), or `{kind: "library", id}` (the player's personal library avatar -
  device-local, does not travel). A `world` pick whose id has no store entry is
  a dangling pick: `fmworld validate` warns (the app simply shows no avatar);
  `library` ids cannot be validated from the file. CLI: `add-ent --vrm-pick
  default|world:<id>|library:<id>`; `edit <ent> --set-json vrmPick=...`.
- `aiDescription` may use the `{{char}}` macro (replaced by the entity's name).
- `aliases[]` help the AI match the entity when the player refers to it obliquely.
- `quoteColor` colors this entity's quotes in the narration. Values: `amber, green,
  violet, rose, ocean, gold, lime, indigo, red, coral, brown, olive, emerald, teal,
  sky, blue, plum, magenta, pink, slate` (the 20-swatch app palette); **Auto** means
  the field is omitted and the app assigns one deterministically by entity index.

## Alias and matching hygiene

`fmworld lint` analyzes entity-name/alias matching hygiene statically; findings
carry the upstream Formamorph bench rule id. Upstream warnings are lint warnings:
`alias-leading-article` (an alias starting with "the/an/a" — alias matching is
case-sensitive, so an articled alias misses sentence-initial forms),
`entity-match-collision` (two or more entities claiming the same match key — the
matcher cannot disambiguate), `entity-name-in-wildcard-pool` (an entity name that
is also a value of a wildcard placeholder with 2+ values — the name may resolve
via the wildcard instead). Upstream infos are lint infos (reported, not gated —
the accepted-infos ledger is a later unit): `alias-self-duplicate` (an alias the
entity's own name already matches — redundant), `alias-lowercase-no-twin` (an
all-lowercase multi-word alias with no capitalized twin — it misses sentence-initial
prose).

Match keys are lowercase, trimmed, and singularized (an approximation of the
engine's `pluralize.singular`), so "Guard" and "Guards" collide. Names/aliases are
analyzed as authored (no placeholder-chip resolution). The deeper entity-matching
scoring engine is out of scope — these are the authoring-hygiene rules.

## Image and media integrity

`fmworld lint` analyzes embedded image integrity statically; findings carry the
upstream Formamorph bench rule id. All three in-scope rules are upstream INFO
severity, so they are lint **infos** (reported, not gated; an accepted info is
recorded in `reference/accepted-infos.yaml` and then marked "(accepted)"):
`image-mislabeled` (the stored mime label disagrees with the bytes' magic
numbers), `world-oversized-images` (decoded bytes over the usage budget —
thumbnail 200 KB / entity 250 KB / background 900 KB, mirroring the engine's
`IMAGE_CAPS`), `image-not-webp` (a local PNG/GIF/BMP a lossless WebP conversion
would improve). Image sites scanned: `worldOverview.thumbnail`,
`entities[].images[].data`, `locations[].images[].data`, `items[].images[].data`.

Layered/mask image rules are out of scope (no layered/mask images are authored).
The engine's full `buildMediaIndex` usage resolution is approximated by site
(budget caps assigned by image location).

## Items and content links

`fmworld` validates item + content-link integrity statically; findings carry the
upstream Formamorph bench rule id. `item-becomes-missing-item` is an upstream
**error** (`validate`): an item with `uses` whose `whenEmpty` is
`{kind: "becomes", itemId}` naming an item the world does not have — the used-up
item would become a missing item. An item with no `uses` never reads its
`whenEmpty` (absent `uses` = unlimited). `link-connection-broken` is an upstream
**warning** (`lint`): a linked copy (entity or dictionary `link.connections`)
naming something that is neither a placeholder nor a location in this world — the
next update from its source would resolve that reference wrongly.

The engine's `allPlaceholders` also collects entity/item/dictionary-scoped
placeholders; the world-level `placeholders` collection is the primary known set.

## Media references

Images and thumbnails may be embedded `data:image/(webp|png|jpeg);base64,` URLs
(bundled worlds), `{"mediaId": "m-..."}` library references, or http(s) URLs
(downloaded community worlds). `fmworld validate` accepts all three shapes.

**`worldOverview.mediaList`** is the registry the app resolves a script's media
writes by NAME against (`persona.image = "Base Look"`). A world whose images ride
only on entity/location links carries no list, so named media writes fail at
runtime ("The world has no image named X"). Embed with a display name
(`embed --map "ent:id=file.webp#Base Look"`) then run `normalize-media <file>` to
derive the list from the world's named media. `fmworld validate` does not require
the list (shipped worlds predate it), but any world with a media-writing script
must carry one.

Bulk per-world re-embed (wiring owner-approved plates into a world that has a
source tree) is a fixed loop that per-world helper scripts in the work area
implement: verify each raw carries NO metadata -> copy it to
`<world>/src/images/<slot>.webp` -> repoint (or append) the node yaml
`images:` entry for that slot -> refresh `gallery.yaml` -> `compile` +
`validate` + `lint --fail-on-warns`. The compiled json is never hand-edited
for wiring; the skill primitives (split/compile/embed/validate) plus those
gates are the contract.

## gallery.yaml

The per-world image inventory: slot entries pointing at image files, with
display notes. It lives beside the world json and is refreshed by the wiring
loop above.

Line length: keep gallery.yaml lines ≤81 characters (repo prose convention).
Wrap long notes with YAML folded block scalars (`note: >-` plus indented
continuation lines ≤81 chars) — they parse back to the original single-line
value. Wrap comment headers at 81 chars.

## Placeholder chips

Prose (descriptions, hints, dictionary values, stat-update prompts, openings,
systemPrompt) references placeholders with chips of the form
`{{ph:<placeholderId>:<scope>:<valueId>}}` (`{{char}}`/`{{user}}` are name macros).
The referenced placeholder may live at world level, on an entity, on a dictionary, or
on an item — all four owners resolve. A chip whose id resolves nowhere is a `validate`
error (`chip-unknown-placeholder`).

## Placeholder pin integrity

Pins force a placeholder to a fixed value while their source is active. Surfaces:
`options[].onPins/offPins`, `traits[].placeholderPins` (world + entity traits),
`placeholders[].values[].pins` (plus location/stat-descriptor pins when present).
`fmworld` analyzes them statically; findings carry the upstream Formamorph bench rule
id. Upstream errors are `validate` errors, upstream warnings are `lint` warnings:

- `validate` (errors): `placeholder-pin-broken` (a pin's `placeholderId` resolves
  nowhere — pinning a value its list doesn't carry is a feature, not this),
  `chip-unknown-placeholder` (a prose chip's id resolves nowhere),
  `placeholder-pin-self` (a value pins its own placeholder),
  `placeholder-pin-cycle` (value pins form a resolution loop),
  `placeholder-reference-cycle` (placeholder values chip-reference each other in a
  loop, or a value references its own placeholder),
  `placeholder-dangling-reference` (a chip in a value names an unknown placeholder,
  or a chip's `valueId` segment drills into a value the target doesn't carry).
- `lint` (warnings): `placeholder-pin-unknown-value` (a pin names a value the target
  doesn't carry — with an inline value it "applies as written", without it's
  "ignored"), `placeholder-pin-entity-tie` (entity-attributed pins force different
  values on one placeholder — only one wins at runtime; static approximation, no
  play-order resolution).

The F1 `option-pin-inversion` class stays a lint warning (fmworld's own finding: the
referenced value's text wins over the inline fallback, so a "Disable X" gate's
valueId must point at the DISABLED variant).

## Stats: units and bounds

- `type: "percentage"` stats must carry `min: 0, max: 100` (app rule
  `stat-percentage-bounds`).
- With `thresholdUnit: "percent"`, thresholds are percentages **of the min-to-max
  span**, not of max and not raw values: a threshold sits at raw value
  `min + threshold / 100 * (max - min)`. With `min: 0` that equals percent-of-max
  (a `min: 0, max: 200` stat with a top threshold of 100 covers up to 200); with a
  negative floor it does not. Keep percent thresholds inside 0-100: one that maps
  outside the stat's min-max (a negative threshold, say) can never fire -
  `fmworld lint` and the app's bench rule `stat-descriptor-out-of-range` flag it.
  Compare starting values against the top threshold's raw value, never against the
  stored threshold.
- A trait's negative `value` delta is dead weight when the stat's start sits at or
  under the floor the trait itself sets: bounds derive before the value settles, and
  a trait's `min` contribution only counts upward. `fmworld lint` and the app's bench
  rule `stat-trait-delta-clamped` flag it (a warning): the start is the authored value
  clamped to the range, the floor is `min` plus the trait's own positive `min`
  contribution.
- `worldOverview.weather` may set `defaultWeather` and per-opening `weather`; allowed
  kinds: `clear, rain, snow, storm, blizzard, hail, fog, sandstorm, ashfall,
  fallingLeaves, brightSun`.
- **Placement is entity-side, not location-side.** For `kind: unique|generic`
  entities the app derives presence from `routines[]`: each routine is
  `{id, name, starts[]}`, each start is `{id, place, weight, schedule[]}` and each
  schedule row is `{id, action:{kind, place|places|stops}}` with `action.kind` one of
  `stay`, `wander`, `patrol`, `away`. `traversable[]` (location ids, unique entities
  only) adds pass-through presence. **The schedule lives on the start, not on the
  routine** — the app's bench reads `starts[].schedule` unguarded, so a start missing
  that array crashes the editor with `Cannot read properties of undefined
  (reading 'flatMap')` while opening the world. Two more unguarded reads crash the
  editor on multi-routine entities: `routine.name` (`.charAt(0)` in the presence
  reasons UI) and `start.weight` (routine weights are summed). Every routine needs a
  string `name` and every start a numeric `weight`. Entities of other kinds read the
  entity's `locations[]` array instead. `knownIn`/`knownInPlaces` only control what
  the AI receives while the entity is not present; they never place it.
- `locations[].entities` is **not** an app field — the app ignores it, so placement
  written there never reaches the game or the bench. `fmworld place` and
  `fmworld migrate-placement` write the fields the app actually reads.

## statUpdates

`{id, name, prompt, stats[name], messageHistory: []}` — rules the AI evaluates during
play to move stats. **Note:** none of the seven bundled 3.3.0 worlds use statUpdates;
stat discipline in practice lives in `systemPrompt`. Keep statUpdates as reinforcement
for stronger models, but never rely on them alone. `stats` entries are stat **names**
and must match a stat in either tier.

## dictionaries (lorebooks)

`{id, name, enabled, description, thumbnail, entries[]}`;
entry: `{id, enabled, name, key[string], value, constant, position}`.

- `key` is an **array** of trigger keywords (not a comma string).
- `constant: true` entries are always injected; `false` entries inject when a keyword
  matches — this is the reveal/lore-drip mechanic.
- Entry validity is a `validate` error (upstream error severity, U10 parity): an
  invalid `useRegex` keyword (`dictionary-regex-invalid`), `secondaryKeys` with no
  primary key (`dictionary-secondary-without-primary`), and an inert entry (empty
  `key`, not `constant` — `dictionary-entry-inert`). The CRUD post-condition
  refuses them, so plant such entries by direct write only to test the gate.
- `position` ∈ `before` | `after` (prompt placement).
- Use separate books for separate concerns (house rules / reveals / arcs / narrator
  reference). The narrator reference book ("Equipment & Practice" pattern) carries
  genre vocabulary and equipment detail the AI should use precisely.

### External dictionaries (shared books)

A world can import a shared book by file name instead of carrying a local copy.
In `dictionaries/index.yaml` (src), a declaration entry is `external:<name>`;
the book lives at the repo-level `dictionaries/<name>.yaml` and holds the
world-book shape above (`{id, name, enabled?, description?, entries[]}` - the
standalone `formamorphKind: "dictionary"` file form is a different artifact).

- `compile` resolves each declaration and inlines the book at its declared
  index position; the src-sync gate covers it like any other source. A
  declaration that resolves to no well-formed book fails the compile closed.
- The shared dictionaries directory is `--dicts <dir>` (the folder holding the
  `<name>.yaml` books), else the repo-level `dictionaries/`, found by walking
  up from the srcdir's parent for an ancestor carrying both `dictionaries/`
  and `worlds/` (the repo layout convention). `split` preserves the
  declaration by position and never copies the shared book into the world; a
  fresh split bootstraps every book local.
- `fmworld dict-check <book.yaml> [...]` gates the book shape standalone, so a
  broken shared book fails before any world compile touches it.
- `lint` resolves the declarations (src beside the json) and gates a keyword
  collision involving an imported book as a warning (`dict-key-collision`);
  local-vs-local cross-book overlap stays an info. A declaration with no
  resolvable root is a warning (`dict-external-unresolved`) - the collision
  gate stays blind until the root is found.

## Dictionary files (standalone reusable lorebooks)

A **dictionary file** is a reusable, world-independent book in the app's importable
form (`formamorphKind: "dictionary"`). The app imports it from the dictionary/library
UI; `fmworld dict-import-world` converts a world's embedded `dictionaries[]` into it.

```json
{
  "formamorphKind": "dictionary",
  "format": 1,
  "name": "Book Name",
  "author": "...", "description": "...", "tags": ["..."],
  "entries": [
    { "id": "e1", "name": "Alpha", "key": ["alpha", "alphabet"],
      "value": "...", "position": "after" }
  ]
}
```

- Entry core: `id`, `name`, `key[]`, `value`, `position` (`before`|`after`).
- Optional app-compat fields carried through: `constant`, `secondaryKeys[]`,
  `useRegex`, `caseSensitive`, `matchWholeWords`, `enabled`, and the NovelAI-lorebook
  compat fields `priority`, `scanDepth`, `extensions` (the app defaults these when
  absent — you may omit them).
- `fmworld` contract applies: `dict-add`/`dict-edit`/`dict-rm`/`dict-import-world`
  re-validate after the change and keep a rolling `<file>.bak`; `dict-validate` is the
  handoff gate; `dict-lint` mirrors the world dictionary rules (keyword-substring
  pairs, inert entries, invalid regexes, duplicate keywords across entries).
- `fmworld lint` (world level) runs dictionary keyword hygiene on top of that:
  a keyword repeated inside one book is a warning (entries compete for the
  trigger); a cross-book collision involving an imported external book is a
  warning (`dict-key-collision` - see "External dictionaries" above); plain
  cross-book repeats and same-book substring clusters are infos.
  Giving `fmworld lint` several world files adds shared-kb parity infos (a
  book id present in several worlds must keep the same keyword set - a
  missing keyword is sync drift).
- Dictionary files live with the world sources (`worlds/<world>/src/dictionaries`);
  the tooling stays content-free and public.

## Shared-book parity and src drift

- `fmworld kb-parity <world.json> [...]` reports shared-book keyword drift
  across worlds: drift = keywords of dictionary entries held by 2+ worlds;
  entries present in only some worlds are *borrowed* - reported for a manual
  decision, never auto-repaired. `--repair` syncs a lagging world through the
  source tree (`src/dictionaries/<book>.yaml`) and recompiles (validated,
  rolling `.bak`). Non-gating by default; `--strict` opts into exit 1.
- `fmworld srcdiff <world.json> [<srcdir>]` localizes src-vs-json divergence
  per collection, entry, field, and array order by recompiling the source
  tree in memory and comparing to the on-disk json; `sources-status` remains
  the binary gate. `--strict` opts into exit 1.

## placeholders

`{id, name, values[{id, text}]}` — randomized setup fragments (backstory options).
Complementary to trait groups: traits set mechanical starting position, placeholders
flavor the details. Optional fields: `groupId` (placeholder group), `roll` (reroll
allowed), `ownerId` (an owning entity — placeholders may also live directly on
entities or dictionaries as `placeholders[]`). Value text may itself contain chips;
`fmworld lint` scans those for unknown placeholder references too.

## options (world toggles & element gates)

`{id, name, type, default, shownToPlayer, midGame, playerDescription, onPins[], offPins[]}`
— player-facing boolean toggles. `onPins` inject placeholder text while the option is
ON; `offPins` while it is OFF. Each pin is
`{placeholderId, valueId, value}`.

**Resolution (decoded from the app's pin resolver):** the referenced `valueId`'s text
**WINS**; the inline `value` is only a fallback used when `valueId` is absent or
dangling. Consequences:

- A `valueId` must point at the variant whose text you actually want injected. For a
  "Disable X" gate, `onPins.valueId` must reference the **DISABLED** placeholder
  value; pointing it at an ENABLED variant makes the checkbox *enable* the content
  (the F1 pin-inversion class).
- An inline `value` that disagrees with the referenced value's text is dead code and
  misleading. `fmworld lint` flags both dangling option pins and this mismatch as
  `option-pin-inversion` (a warning; fails `lint --strict`).
- `options[].onPins`/`offPins` are NOT a usage channel (app parity: the bench counts
  chips + trait `placeholderPins` only): a placeholder pinned only by an option is
  reported "never used" (`placeholder-unused`, an info), with the option pin noted in
  the message.
- A placeholder with no chip but pinned by trait(s) is `placeholder-pinned-unused` (a
  warning): the trait wires a value in, but no text carries the chip, so the pinned
  value is never seen. Only the author knows where the chip belongs.

## Tools, scripts, items, effects, options

The five remaining schema surfaces are CRUD-complete (`fmworld add-tool` / `add-script` /
`add-item` / `add-effect` / `add-option`, plus `show` / `edit` / `rm` via their
selectors). Node shapes (the app's accepted forms):

- **Tool** (`tools[]`): `{id, name, description, params[], handler, emptyResult, offeredTo}`.
  `params[]`: `{name, type, description, required, options?}` (type `enum` carries
  `options`). `handler`: a script handler `{kind: "script", code, timing?, reply?,
  stack?}` (absent `timing` = `call`; timing `call`/`output`/`after`), or
  `{kind: "lookup", ...}` / `{kind: "template", body}`. The AI calls the tool by
  `name`; `description` is what it reads to decide when. `emptyResult` (string,
  required): sent to the AI when the handler yields nothing. `offeredTo` (array,
  required): the pipeline stages the tool is offered with (`thinking`, `director`,
  `character`, `storyboard`, `narration`, `choices`, `statUpdates`,
  `locationChange`, `narratedMove`, `entityLocation`, `summary`, `milestoneSelect`,
  `diary`, `discoverEntity`, `timePassed`, `openingTime`, `sceneTags`, `inventory`,
  `weather`; unknown stages are stripped by the app). The app drops a tool missing
  `emptyResult` or `offeredTo` on import — `fmworld validate` gates both. The tool `name`
  must match the app's endpoint name rule `^[A-Za-z0-9_-]{1,64}$` (letters, digits, `_`,
  `-`; no spaces) and be unique case-insensitively; a name outside the rule or a duplicate
  is dropped on import — `fmworld validate` gates both (`tool-bad-name`, `tool-name-repeated`).
- **Script** (`scripts[]`, world-level): `{id, name?, timing, code, order?}`. Timings:
  `start` / `before` / `output` / `after` / `switch`. Script code is scanned by
  `fmworld` (see Script code scanning).
- **Item** (`items[]`): `{id, name, playerDescription?, aiDescription?, aiSummary?,
  unidentifiedName?, unidentifiedDescription?, images?, imageTags?}`.
- **Effect** (`effects[]`): `{id, name, description, duration, modifiers[], stackMode?,
  maxCopies?, perSource?, hidden?}`. `duration`: `{kind: "instant"}` |
  `{kind: "permanent"}` | `{kind: "time", hours}`.
- **Option** (`options[]`): `{id, name, playerDescription?, shownToPlayer, midGame,
  type, ...}`. `type: "boolean"` → `{default, onPins?, offPins?}`; `type: "choice"` →
  `{values: WorldOptionValue[], default: valueId}`. `add-option` flag-builds boolean;
  choice/number use `--option-json`.

## media

Images: base64 data-URL strings (`data:image/webp;base64,...` preferred; png/jpeg also
accepted). Audio/VRM: `MediaAsset` `{data, type}`. Keep webp + q~80 to hold file size
(bundled worlds run 3-8 MB; a fully-imaged custom world lands ~3 MB).

## Script code scanning

Scripts (one `{id, name?, timing, code}` box per slot) live on world scripts, world
and entity stats, traits, items, effects, and world Tool handlers. `fmworld` scans
all of them statically; findings carry the upstream Formamorph bench rule id for
traceability.

- `validate` (errors): `script-unknown-stat` — stat/entity lookups (`stats.X`,
  `owner.stats.X`, `persona.stats.X`, `entities.E.stats.X`) and `.name` comparisons
  must resolve against the world's stats (code name = authored name with placeholder
  chips resolved to the placeholder's own name). A namespace-prefixed literal in a
  `.name` comparison (`roll:latest`, `aspect:`) is a memory record name, not a stat,
  and is exempt - record vocabulary is toolkit-defined, so the namespace convention
  is the marker; `script-unknown-body` — literal
  `.body = "Name"` assignments must match a world Body. Only literal names are
  scanned: computed keys and template-dynamic strings are out of reach.
- `lint` (warnings): `script-unknown-media` (media-name literals on media surfaces —
  `entityImage` & co., `media.image("Name")` — must match a NAMED media entry;
  runtime-auto-named media cannot be known statically), `script-two-writers` (two or
  more scripts writing the same stat field at one timing - ledger/audit counters,
  world stat ids prefixed `audit_`, are exempt: toolkit tools write them by design),
  `script-before-reads-delta`
  (`.delta` reads at timings where every delta is zero), `script-overrides-trait` (a
  stat script overwriting a trait value change without reading the stat).
- `fmworld script-check <file>` runs every script in a Node VM against a best-effort
  stub surface — a smoke level catching syntax errors, undefined globals, obvious
  runtime crashes and runaway loops; not the app's real runtime.

## Import behavior

Worlds are imported from the main menu (or the in-app world editor). Older versions are
migrated on import; unknown top-level keys are tolerated but don't rely on it. Validate
with `fmworld validate` before importing.

## systemPrompt design notes (model-agnostic)

- Numbered rules, short sentences; small local models follow structure, not subtlety.
- Gate everything mechanical concretely (caps, gates, "never move a stat without a
  fictional cause in the same response").
- Small stat increments (1-5/scene) unless a major scene event justifies more.
- Fixed formats for recurring voices (e.g. `[SYSTEM: ...]` for a system voice).
- Player agency: "never decide the player's actions; end every response at a point
  where the player can act, refuse, negotiate, or escalate."
- Content boundaries: read the player's creation picks and treat them as hard rules.
- Depth: match the player's lead on tone and depth; state it once, plainly.
## Embedded-readme standard (authoring)

Every shipped world's two user-facing readmes - `worldOverview.readme` and
`worldOverview.introReadme` - must:

1. **Both present.** No world ships without both readmes.
2. **Arcadia-style format.** `## SECTION` headers with `- ` bullets; fixed
   opening lines - `readme` opens "Please read this readme to familiarize
   yourself with how this world works.", `introReadme` opens "## READ ME"
   then "Take a moment to create your character.".
3. **REPOS section with public links.** Both readmes carry the public worlds
   repo link and the tooling repo link.
4. **Evangelism CTA** (fixed template): "Enjoying this world? Star or
   fork the repos, share it, or author your own with the public tooling."
   Substituting the world name ("Enjoying Softlock? ...") is allowed.

Plain-language clause: all user-facing strings -
readmes, lead-ins, option/trait/origin names and descriptors, persona
descriptions, element-gate labels - read the way people speak: no jargon or
system-speak, no unexplained stat-mechanic vocabulary, no model names, no
poetic constructions nobody speaks, plain size/quality words on descriptor
scales, variety across creation options, and authored prose scanned for LLM
tic words, punctuation, and behaviors (strip-ai-tells is the reference
pattern).

Enforcement note: the CHECK lives in the private fleet lint tooling
(warning-level now, escalating to a ship-gate error if debt ships), not in
this skill; this section is the authoring instruction.
