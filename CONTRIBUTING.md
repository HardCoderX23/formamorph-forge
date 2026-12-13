# Contributing to formamorph-worldbuilder

The `fmworld` CLI + skill for Formamorph world files. This repo is PUBLIC:
read the privacy rules before touching tracked files.

## Branch + commit style

- Work on a topic branch off `main`; one concern per commit.
- Imperative one-sentence subjects. Explicit pathspec on every commit -
  never `git add -A`. No trailers: no `Co-Authored-By`, no session links,
  no generated-with notices.
- CLI changes land with tests in the same commit: `node --test tests/`
  (or `npm test`) is the gate and stays green.

## Gates

Before any handoff or merge:

- `fmworld validate <world>.json` green for every world in play.
- `fmworld lint <world>.json --fail-on-warns` exits clean (zero warnings;
  `--strict` additionally fails on infos).
- `npm test` green (the suite covers workflow-builder shape, recipe pinning,
  sidecar/manifest behavior, lint rules, and the split/compile round trip).

## Privacy

- No OS-username paths, no LAN IPs, no personal names or contact addresses in
  tracked files; the public identity is the maintainer handle.
- Server endpoints and tokens live ONLY in untracked `.env` files (see
  `.env.example`); `fmworld config` prints what resolved and from where.
- No process notes, dated directives, or internal workflow references in
  tracked files: docs describe the tool and its contract, not their history.

## Authoring model (sources)

- World content is authored as YAML sources and compiled to the world JSON:
  `fmworld split` / `compile` / `sources-status`. The compiled JSON is the
  shipping artifact; the source tree is the authoring truth. The round trip
  is byte-identical and compile is fail-closed: invalid sources never write.
  Contract details: `reference/SOURCE-FORMAT.md`.
- Image entries may carry provenance extras (`tags`, `usage`); `sourceSha` is
  dropped from the json contract (card V ruling): the sidecar `sha256` is the
  generation-time record - historical, never refreshed, never a ship gate.
  split and compile preserve them.
- Media is referenced by path in sources and inlined at compile; sources
  never carry base64.