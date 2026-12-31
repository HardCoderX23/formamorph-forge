#!/usr/bin/env node
// fmworld — CLI for building and tweaking Formamorph (v3.12.0) world files.
// The world JSON is the compiled artifact; the YAML sources under
// worlds/<world>/src/ are the authoring truth. Every mutating command
// validates referential integrity after the change and keeps a rolling
// <file>.bak.
// See ../reference/FORMAT.md for the schema and ../SKILL.md for usage.

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import YAML from "yaml";

// ---------- helpers ----------

const die = (msg) => { console.error("error: " + msg); process.exit(1); };

// Flags that never take a value: without this set they would swallow a
// following positional (kb-parity --repair <files> hit exactly that).
const BOOL_FLAGS = new Set(["repair", "strict", "verbose", "fail-on-warns", "no-backup", "per-book",
  "append", "recursive", "keep-legacy", "use-regex", "case-sensitive"]);

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        (flags[key] ||= []).push(argv[++i]);
      } else flags[key] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}
const f1 = (flags, k) => (flags[k] === true ? true : Array.isArray(flags[k]) ? flags[k][0] : undefined);

// The app's placement model (mirror of the app bundle's WL/GL): for entities whose
// kind is "unique"/"generic", presence comes from `routines` (starts, schedule rows,
// traversable); other kinds read the entity-side `locations` array. `knownInPlaces`
// always counts as presence. locations[].entities is NOT an app field - the app
// ignores it, so placement written there never reaches the game or the bench.
function entityPresence(w, e) {
  const locIds = new Set((w.locations || []).map((l) => l.id));
  if (e.kind !== "unique" && e.kind !== "generic") {
    const bl = e.locations ?? [];
    return { places: bl.filter((id) => locIds.has(id)), presence: bl };
  }
  const places = new Set();
  const presence = new Set();
  const rowPlaces = (a) => a.kind === "away" ? []
    : a.kind === "stay" ? [a.place]
    : a.kind === "wander" ? (a.places ?? []).map((x) => x.place)
    : (a.stops ?? []).map((x) => x.place);
  for (const r of e.routines ?? []) {
    for (const s of r.starts ?? []) {
      for (const p of s.place === "@playerStart" ? [...locIds] : [s.place]) {
        presence.add(p);
        if (locIds.has(p)) places.add(p);
      }
      // the app reads the schedule from the START (starts[].schedule); tolerate a
      // routine-level schedule for worlds written by older tooling
      for (const row of [...(s.schedule ?? []), ...(r.schedule ?? [])]) {
        for (const p of rowPlaces(row.action ?? {})) {
          presence.add(p);
          if (locIds.has(p)) places.add(p);
        }
      }
    }
    if (e.kind === "unique") for (const t of r.traversable ?? []) if (typeof t === "string") presence.add(t);
  }
  for (const p of e.knownInPlaces ?? []) presence.add(p);
  return { places: [...places], presence: [...presence] };
}
const placeRoutineId = (locId) => `rt-place-${locId}`;
// The app's canonical world schema: 24 top-level collections (its editor store and
// serializer) plus the optional vrmStore (avatar files keyed by id); anything else
// in the file is a typo the app silently drops.
const WORLD_COLLECTIONS = [
  "worldOverview", "stats", "statGroups", "locations", "connections", "entities",
  "entityGroups", "traits", "traitGroups", "statUpdates", "dictionaries",
  "placeholders", "placeholderGroups", "scripts", "tools", "items", "itemGroups",
  "slots", "bodies", "placements", "currencies", "effects", "effectGroups", "options",
  "vrmStore",
];
const WORLD_META_KEYS = ["id", "version", "formamorphKind", "format", "appVersion"];
// App weather kinds (game.weather.kinds in the bundle i18n).
const WEATHER_KINDS = ["clear", "rain", "snow", "storm", "blizzard", "hail", "fog", "sandstorm", "ashfall", "fallingLeaves", "brightSun"];
// Placeholder chips embedded in prose: {{ph:<placeholderId>:<scope>:<valueId>}}.
const CHIP_RE = /\{\{ph:([^:}]+)(?::[^}]*)?\}\}/g;

// Avatar morph aliases: the app resolves slider names bidirectionally across
// avatar generations (upstream src/lib/bodyMorphs.ts MORPH_ALIAS_GROUPS).
const MORPH_ALIAS_GROUPS = [
  ["waist", "abdomen", "belly"],
  ["thickness", "weight", "fat"],
  ["bust", "chest", "breasts"],
];
const morphAliasCanon = (() => {
  const m = new Map();
  for (const g of MORPH_ALIAS_GROUPS) for (const n of g) m.set(n, g[0]);
  return m;
})();
const morphCanon = (name) => morphAliasCanon.get(String(name).toLowerCase()) || String(name).toLowerCase();

// Body-slider (shape key) names from a VRM/GLB payload. The app's morph catalog
// reads shape keys on the object named "Body"; three-vrm exports carry the names
// in mesh extras (targetNames). Returns a Set of names, or null when the payload
// is not a parseable GLB with a Body node - callers then skip name checks rather
// than false-positive.
function vrmBodySliderNames(data) {
  if (typeof data !== "string" || !data) return null;
  const b64 = data.startsWith("data:") ? data.slice(data.indexOf(";base64,") + 8) : data;
  let buf;
  try { buf = Buffer.from(b64, "base64"); } catch { return null; }
  if (buf.length < 20 || buf.toString("latin1", 0, 4) !== "glTF") return null;
  const jsonLen = buf.readUInt32LE(12);
  if (buf.toString("latin1", 16, 20) !== "JSON" || 20 + jsonLen > buf.length) return null;
  let j;
  try { j = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen)); } catch { return null; }
  const bodyMeshes = (j.nodes || []).filter((n) => n && n.name === "Body" && typeof n.mesh === "number").map((n) => n.mesh);
  if (!bodyMeshes.length) return null;
  const names = new Set();
  for (const mi of bodyMeshes) {
    for (const tn of j.meshes?.[mi]?.extras?.targetNames || []) {
      if (typeof tn === "string" && tn) names.add(tn);
    }
  }
  return names;
}
// App swatch palette for entity.quoteColor (editor dropdown; "Auto" = field omitted).
// Source: eBt in app.asar 3.11.0 (20 swatches); re-derive if the app is upgraded.
const QUOTE_COLORS = ["amber", "green", "violet", "rose", "ocean", "gold", "lime", "indigo", "red", "coral", "brown", "olive", "emerald", "teal", "sky", "blue", "plum", "magenta", "pink", "slate"];
function ensureStayRoutine(e, locId, locName) {
  (e.routines ||= []);
  let r = e.routines.find((x) => x.id === placeRoutineId(locId));
  if (!r) {
    // the app reads routine.name unguarded (charAt) whenever an entity carries more
    // than one routine, so name must always be a string
    r = { id: placeRoutineId(locId), name: locName ? `At ${locName}` : placeRoutineId(locId), starts: [] };
    e.routines.push(r);
  }
  if (typeof r.name !== "string") r.name = "";
  r.starts ||= [];
  let s = r.starts.find((x) => x.place === locId);
  if (!s) {
    s = { id: `st-${e.id}-${locId}`, place: locId, weight: 1, schedule: [] };
    r.starts.push(s);
  }
  if (typeof s.weight !== "number") s.weight = 1;
  s.schedule ||= [];
  if (!s.schedule.some((row) => row.action?.kind === "stay" && row.action.place === locId)) {
    // `time` is mandatory: the app's routine-time code reads row.time unguarded
    // (`time === "allDay" ? -1 : time.start`), so a row without it crashes the game
    // ("Cannot read properties of undefined (reading 'start')"). A placement stay
    // holds all day, matching the app's own stay factory (time:"allDay").
    s.schedule.push({ id: `row-${e.id}-${locId}`, time: "allDay", action: { kind: "stay", place: locId } });
  }
}

function loadWorld(path) {
  if (!existsSync(path)) die("no such file: " + path);
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { die("invalid JSON in " + path + ": " + e.message); }
}

function saveWorld(path, w, { backup = true } = {}) {
  if (backup && existsSync(path)) copyFileSync(path, path + ".bak");
  writeFileSync(path, JSON.stringify(w, null, 2) + "\n");
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const uuid = () => crypto.randomUUID();

// two-tier persona model (decoded from the app bundle): `customPersona: true` marks the
// default "you" entity; `persona: true` marks playable persona OPTIONS the player picks
// from at world entry (the app builds the picker list from entities with .persona).
// Worlds may carry either; multi-persona worlds typically ship options only.
const personaDefault = (w) => (w.entities || []).find((e) => e.customPersona);
const personaFirst = (w) => personaDefault(w) || (w.entities || []).find((e) => e.persona === true);

function personaOf(w) {
  const p = personaFirst(w);
  if (!p) die("world has no persona entity (customPersona or persona:true)");
  return p;
}

function allStats(w) {
  const p = personaFirst(w);
  return [...(w.stats || []), ...(p?.stats || [])];
}

// media-stripped deep copy for display
function stripMedia(o, kb = (s) => `<media ~${Math.round(s.length / 1024)} KB>`) {
  if (typeof o === "string") return o.startsWith("data:") ? kb(o) : o;
  if (Array.isArray(o)) return o.map((v) => stripMedia(v, kb));
  if (o && typeof o === "object") {
    const out = {};
    for (const [k, v] of Object.entries(o)) out[k] = stripMedia(v, kb);
    return out;
  }
  return o;
}

// ---------- selector grammar ----------
// stat:<id> loc:<id> ent:<id> dict:<id> entry:<id> trait:<id> group:<id> opening:<id> update:<id> overview
function resolve(w, sel) {
  const [kind, id] = sel.split(":");
  const p = personaFirst(w);
  switch (kind) {
    case "overview": return w.worldOverview;
    case "stat": {
      const inP = (p?.stats || []).find((s) => s.id === id);
      return inP || (w.stats || []).find((s) => s.id === id) || die(`no stat ${id}`);
    }
    case "loc": return (w.locations || []).find((l) => l.id === id) || die(`no location ${id}`);
    case "ent": return (w.entities || []).find((e) => e.id === id) || die(`no entity ${id}`);
    case "dict": return (w.dictionaries || []).find((d) => d.id === id) || die(`no dictionary ${id}`);
    case "entry": {
      for (const d of w.dictionaries || []) {
        const e = (d.entries || []).find((e) => e.id === id);
        if (e) return e;
      }
      die(`no dict entry ${id}`);
    }
    case "trait": return (p?.traits || []).find((t) => t.id === id) || die(`no trait ${id}`);
    case "group": return (p?.traitGroups || []).find((g) => g.id === id) || die(`no trait group ${id}`);
    case "opening": return (w.worldOverview?.openings || []).find((o) => o.id === id) || die(`no opening ${id}`);
    case "update": return (w.statUpdates || []).find((s) => s.id === id) || die(`no statUpdate ${id}`);
    case "conn": return (w.connections || []).find((c) => c.id === id) || die(`no connection ${id}`);
    case "placeholder": return (w.placeholders || []).find((p) => p.id === id) || die(`no placeholder ${id}`);
    case "phval": {
      for (const p of w.placeholders || []) {
        const v = (p.values || []).find((v) => v.id === id);
        if (v) return v;
      }
      die(`no placeholder value ${id}`);
    }
    default: {
      // every remaining schema collection is addressable by a short selector kind:
      // statgrp, entgrp, phgrp, script, tool, item, itemgrp, slot, body,
      // placement, currency, effect, effectgrp, option
      const key = {
        statgrp: "statGroups", entgrp: "entityGroups", phgrp: "placeholderGroups",
        script: "scripts", tool: "tools", item: "items", itemgrp: "itemGroups",
        slot: "slots", body: "bodies", placement: "placements", currency: "currencies",
        effect: "effects", effectgrp: "effectGroups", option: "options",
      }[kind];
      if (!key) die(`unknown selector kind: ${kind}`);
      return (w[key] || []).find((x) => x.id === id) || die(`no ${key} ${id}`);
    }
  }
}

// ---------- script code scanner ----------
// Static scan of script code across every home that can hold scripts: world
// scripts, world + entity stats, traits, items, effects, tool handlers. Findings
// carry the upstream Formamorph bench rule id for traceability. Upstream errors
// (script-unknown-stat, script-unknown-body) are validate errors; upstream
// warnings (script-unknown-media, script-two-writers, script-before-reads-delta,
// script-overrides-trait) are lint warnings. `fmworld script-check` runs the
// code in a Node VM as a separate level. Only literal names count: computed
// keys, template-dynamic strings and regex literals containing quotes are out
// of reach by design (the scan blanks comments + string bodies first).

const SCANNED_STAT_FIELDS = ["value", "min", "max", "regen", "hidden"];
const MEDIA_FIELDS = ["entityImage", "entitySound", "locationImage", "locationAmbience", "image", "sound", "ambientSound", "thumbnail", "backdrop", "bgm"];

// Blank comments and string bodies in one pass, so a quote inside a comment
// never hides code and a code-looking string never invents one. Member bracket
// keys and template ${} code are kept (they are code, not text).
function blankCode(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      while (i < n && code[i] !== "\n") { out += " "; i += 1; }
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      out += "  "; i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) { out += code[i] === "\n" ? "\n" : " "; i += 1; }
      if (i < n) { out += "  "; i += 2; }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      const isKey = /[\w$\]]\s*(?:\?\.\s*)?\[\s*$/.test(code.slice(Math.max(0, i - 40), i)) && /^\s*\]/.test(code.slice(i + 1, i + 20));
      out += quote; i += 1;
      if (isKey) {
        // member bracket key: keep the literal (its segments are scanned)
        while (i < n) {
          if (code[i] === "\\") { out += code[i] + (code[i + 1] ?? ""); i += 2; continue; }
          if (code[i] === quote) { out += quote; i += 1; break; }
          out += code[i] === "\n" ? "\n" : code[i]; i += 1;
        }
        continue;
      }
      // ordinary string: blank the body, keep template ${} code
      while (i < n) {
        if (code[i] === "\\") { out += "  "; i += 2; continue; }
        if (code[i] === quote) { out += quote; i += 1; break; }
        if (quote === "`" && code[i] === "$" && code[i + 1] === "{") {
          out += "${"; i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            if (code[i] === "{") depth += 1;
            else if (code[i] === "}") depth -= 1;
            if (depth > 0) out += code[i];
            i += 1;
          }
          out += "}";
          continue;
        }
        out += code[i] === "\n" ? "\n" : " "; i += 1;
      }
      continue;
    }
    out += c; i += 1;
  }
  return out;
}

const MEMBER_SEG = String.raw`(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*\])`;
const LOOKUP_SEG = String.raw`(?:\s*\??\.\s*[A-Za-z_$][\w$]*|\s*(?:\?\.\s*)?\[\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*\])`;
const ASSIGN_OP = String.raw`(?:\*\*|>>>|<<|>>|&&|\|\||\?\?|[-+*/%&|^])?=(?!=)`;
const WRITE_RE = new RegExp(String.raw`(^|[^\w$.])\b(self|stats|owner|persona|entities)((?:${MEMBER_SEG})+)(?:\s*(${ASSIGN_OP})|\s*(\+\+|--))`, "g");
const LOOKUP_RE = new RegExp(String.raw`(?<![\w$.])(stats|owner|persona|entities)((?:${LOOKUP_SEG})+)(\s*\()?`, "g");

function chainSegments(chain) {
  const out = [];
  const re = /\.\s*([A-Za-z_$][\w$]*)|\[\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*\]/g;
  for (const m of chain.matchAll(re)) {
    const key = m[1] ?? m[2] ?? m[3] ?? "";
    out.push(m[1] !== undefined ? key : key.replace(/\\(.)/g, "$1"));
  }
  return out;
}

function writeOf(root, segments) {
  const field = segments[segments.length - 1];
  if (!SCANNED_STAT_FIELDS.includes(field)) return null;
  if (root === "self") return segments.length === 1 ? { root, stat: null, field } : null;
  if (root === "stats") return segments.length === 2 ? { root, stat: segments[0], field } : null;
  if (root === "entities") return segments.length === 4 && segments[1] === "stats" ? { root, entity: segments[0], stat: segments[2], field } : null;
  return segments.length === 3 && segments[0] === "stats" ? { root, stat: segments[1], field } : null; // owner/persona
}

function scanStatWrites(code) {
  const writes = [];
  for (const m of code.matchAll(WRITE_RE)) {
    const [, , root, chain, op, postfix] = m;
    if (!op && !postfix) continue; // a bare read is not a write
    const segments = chainSegments(chain);
    const wr = writeOf(root, segments);
    if (wr) writes.push(wr);
  }
  return writes;
}

function lookupOf(root, segments, call) {
  if (root === "stats") {
    if (!segments.length || (call && segments.length === 1)) return null; // stats.find(...) names no stat
    return { root, stat: segments[0] };
  }
  if (root === "entities") {
    return segments.length >= 3 && segments[1] === "stats" ? { root, entity: segments[0], stat: segments[2] } : null;
  }
  return segments.length >= 2 && segments[0] === "stats" ? { root, stat: segments[1] } : null; // owner/persona
}

function scanStatLookups(code) {
  const lookups = [];
  for (const m of code.matchAll(LOOKUP_RE)) {
    const [, root, chain, call] = m;
    const segments = chainSegments(chain);
    const lookup = lookupOf(root, segments, call !== undefined);
    if (lookup) lookups.push(lookup);
  }
  return lookups;
}

// `.name` comparisons in either direction name a stat by literal; template
// literals with ${} are dynamic and skipped. Run on RAW code (the literals are
// strings the blanked pass would erase); a commented-out comparison can match
// (accepted heuristic).
const NAME_THEN_LITERAL = /[\w$]+(?:\??\.[\w$]+)*\??\.name\s*[!=]==?\s*(["'`])((?:\\.|(?!\1)[^\\\n\r])*)\1/g;
const LITERAL_THEN_NAME = /(["'`])((?:\\.|(?!\1)[^\\\n\r])*)\1\s*[!=]==?\s*[\w$]+(?:\??\.[\w$]+)*\??\.name/g;
function comparedStatNames(code) {
  return [NAME_THEN_LITERAL, LITERAL_THEN_NAME]
    .flatMap((re) => [...code.matchAll(re)].map((m) => m[2]))
    .filter((s) => s && !s.includes("${"))
    .map((s) => s.replace(/\\(.)/g, "$1"));
}

// Memory record names ride a namespace-prefix convention (roll:, aspect:, clock:,
// conflict:, contest:, challenge:, carry:, ...): handler code compares them through
// the same .name idiom as stat lookups. A namespace-prefixed literal is a record
// name, not a stat name (stat names are plain words), so the unknown-stat check
// excludes them. The record vocabulary is world/toolkit-defined (not app-global),
// so the convention - not a hardcoded list - is the marker; runtime behavior is
// unaffected (record-reading handlers pass behavior probes).
const RECORD_NAME_RE = /^[\w.-]+:/;

// Literal Body names assigned to a `.body` (persona/owner/entities.X); computed
// names skipped. Raw code (the literals are strings).
const BODY_WRITE_RE = /(?:\b(?:persona|owner)|\bentities(?:\.[\w$]+|\[\s*(?:"[^"]*"|'[^']*')\s*\]))\??\.body\s*=(?!=)\s*(["'`])((?:\\.|(?!\1)[^\\\n\r])*)\1/g;
function assignedBodyNames(code) {
  return [...code.matchAll(BODY_WRITE_RE)]
    .map((m) => m[2])
    .filter((s) => !s.includes("${"))
    .map((s) => s.replace(/\\(.)/g, "$1"));
}

// Media-name string literals: assignments to a media field on a media owner
// (entities.X/persona/owner/locations.X/location/world/items.X) and
// media.image("name")/media.sound("name") calls. Raw code (the literals are
// strings). Statically the known set is the world's NAMED media (image entries
// with a name, named sounds, bgm); runtime-auto-named media cannot be known.
const MEDIA_ENT = String.raw`(?:entities|locations|items)(?:\.[\w$]+|\[\s*(?:"[^"]*"|'[^']*')\s*\])|persona|owner|location|world`;
const MEDIA_FIELD_ASSIGN_RE = new RegExp(String.raw`\b(?:${MEDIA_ENT})\??\.(?:${MEDIA_FIELDS.join("|")})\s*=(?!=)\s*(["'])((?:\\.|(?!\1)[^\\\n\r])*)\1`, "g");
const MEDIA_CALL_RE = /\bmedia\s*\.\s*(?:image|sound)\s*\(\s*(["'])((?:\\.|(?!\1)[^\\\n\r])*)\1\s*\)/g;
function mediaNameLiterals(code) {
  const out = [];
  for (const re of [MEDIA_FIELD_ASSIGN_RE, MEDIA_CALL_RE]) {
    for (const m of code.matchAll(re)) {
      const s = m[2];
      if (s && !s.includes("${")) out.push(s.replace(/\\(.)/g, "$1"));
    }
  }
  return [...new Set(out)];
}

// A read of a stat's `delta` (member read or bracket key; a bare `delta`
// identifier is the author's own variable and does not count). Run on blanked
// code.
const DELTA_READ_RE = /\??\.\s*delta\b|\[\s*(["'`])delta\1\s*\]/;

// The code name a stat/trait is reached by in scripts: the authored name, with
// placeholder chips resolved to the placeholder's own name (a chip no
// placeholder answers reads as nothing), spacing settled.
function statCodeName(name, placeholders) {
  if (!name) return "";
  if (!name.includes("{{")) return name;
  const byId = new Map(placeholders.map((p) => [p.id, p.name]));
  return name.replace(/\{\{ph:([^:}]+)(?::[^}]*)?\}\}/g, (_, id) => byId.get(id) ?? "")
    .replace(/\s+/g, " ").trim();
}

function knownStats(w) {
  const placeholders = [
    ...(w.placeholders || []),
    ...(w.entities || []).flatMap((e) => e.placeholders || []),
    ...(w.dictionaries || []).flatMap((d) => (d.entries || []).flatMap((e) => e.placeholders || [])),
  ];
  const world = new Map();
  for (const s of w.stats || []) world.set(statCodeName(s.name, placeholders), s);
  const byEntity = new Map();
  for (const e of w.entities || []) {
    const m = new Map();
    for (const s of e.stats || []) m.set(statCodeName(s.name, placeholders), s);
    byEntity.set(e.id, m);
  }
  const playable = new Set();
  let personaEntityId = null;
  for (const e of w.entities || []) {
    if (e.customPersona) personaEntityId = e.id;
    if (e.customPersona || e.persona === true) {
      for (const s of e.stats || []) playable.add(statCodeName(s.name, placeholders));
    }
  }
  return { world, byEntity, playable, personaEntityId };
}

function knownMediaNames(w) {
  const names = new Set();
  const addMedia = (m) => { if (m && typeof m === "object" && typeof m.name === "string" && m.name.trim()) names.add(m.name); };
  for (const e of w.entities || []) {
    for (const im of e.images || []) if (im && typeof im === "object" && typeof im.name === "string") names.add(im.name);
    addMedia(e.sound);
  }
  for (const l of w.locations || []) {
    for (const im of l.images || []) if (im && typeof im === "object" && typeof im.name === "string") names.add(im.name);
    addMedia(l.ambientSound);
  }
  addMedia((w.worldOverview || {}).bgm);
  return names;
}

// Every script in the world, with its home label and home object for routing.
function scriptInventory(w) {
  const out = [];
  const add = (home, homeLabel, timing, code, ref = null) => {
    if (typeof code === "string" && code.trim() !== "") out.push({ home, homeLabel, timing, code, ref });
  };
  for (const s of w.scripts || []) add("world", "world script", s.timing, s.code, s);
  for (const st of w.stats || []) {
    for (const s of st.scripts || []) add("stat", `stat "${st.name}"`, s.timing, s.code, st);
  }
  for (const e of w.entities || []) {
    for (const st of e.stats || []) {
      for (const s of st.scripts || []) add("stat", `stat "${st.name}" of entity "${e.name}"`, s.timing, s.code, st);
    }
  }
  for (const t of w.traits || []) for (const s of t.scripts || []) add("trait", `trait "${t.name}"`, s.timing, s.code, t);
  for (const it of w.items || []) for (const s of it.scripts || []) add("item", `item "${it.name}"`, s.timing, s.code, it);
  for (const ef of w.effects || []) for (const s of ef.scripts || []) add("effect", `effect "${ef.name}"`, s.timing, s.code, ef);
  for (const t of w.tools || []) {
    const h = t.handler || {};
    if (h.kind === "script") add("tool", `tool "${t.name}"`, h.timing, h.code, t);
  }
  return out;
}

// Route a scanned write to a stable target identity (or null when it resolves
// to no known stat - unknown-stat already reports that).
function routeWrite(sc, wr, known) {
  if (wr.root === "self") return sc.home === "stat" && sc.ref?.id ? `w:${sc.ref.id}` : null;
  if (wr.root === "stats") {
    const s = known.world.get(wr.stat);
    return s?.id ? `w:${s.id}` : null;
  }
  if (wr.root === "entities") {
    const e = (known.entityByName || new Map()).get(wr.entity);
    if (!e) return null;
    const s = known.byEntity.get(e.id)?.get(wr.stat);
    return s?.id ? `e:${e.id}:${s.id}` : null;
  }
  if (wr.root === "persona") {
    const s = known.personaEntityId ? known.byEntity.get(known.personaEntityId)?.get(wr.stat) : null;
    return s?.id ? `e:${known.personaEntityId}:${s.id}` : null;
  }
  // owner: the script's home owner entity, when it has one
  const ownerId = sc.ownerId ?? null;
  if (ownerId) {
    const s = known.byEntity.get(ownerId)?.get(wr.stat);
    return s?.id ? `e:${ownerId}:${s.id}` : null;
  }
  return null;
}

// Whether a stat's own script box reads the stat itself (a self-field read,
// or a lookup of the stat's own code name) - a box that reads itself may be
// recomputing from the current value instead of erasing a trait change.
function codeReadsStatSelf(code, statName) {
  const blanked = blankCode(code);
  let occurrences = 0;
  for (const _ of blanked.matchAll(/\bself\s*\??\.\s*(?:value|min|max|regen|hidden)\b/g)) occurrences += 1;
  const selfWrites = scanStatWrites(blanked).filter((wr) => wr.root === "self").length;
  if (occurrences - selfWrites > 0) return true;
  for (const { stat } of scanStatLookups(blanked)) {
    if (stat === statName) return true;
  }
  return false;
}

// The static rule pass: {errs, warns} with upstream bench rule ids in messages.
function scriptStaticScan(w) {
  const errs = [], warns = [];
  const scripts = scriptInventory(w);
  if (!scripts.length) return { errs, warns };
  const known = knownStats(w);
  known.entityByName = new Map((w.entities || []).map((e) => [e.name, e]));
  // owner entity per stat-script home (entity stats), for owner-route + routing
  // (stored on the inventory entry, never on the world object)
  const ownerOfStat = new Map();
  for (const e of w.entities || []) for (const st of e.stats || []) ownerOfStat.set(st.id, e.id);
  for (const sc of scripts) {
    if (sc.home === "stat") sc.ownerId = ownerOfStat.get(sc.ref.id) ?? null;
  }
  const entityNames = known.entityByName;
  const bodyNames = new Set((w.bodies || []).map((b) => b.name));
  const mediaNames = knownMediaNames(w);
  for (const sc of scripts) {
    const ref = `${sc.homeLabel} (${sc.timing})`;
    const blanked = blankCode(sc.code);
    const ownerStats = sc.home === "stat" && sc.ownerId ? known.byEntity.get(sc.ownerId) : null;
    const ownerKnows = (name) => (ownerStats ? ownerStats.has(name) : false);
    for (const { root, entity, stat } of scanStatLookups(blanked)) {
      if (root === "stats") {
        if (!known.world.has(stat)) errs.push(`script-unknown-stat: ${ref}: unknown stat "${stat}" (stats lookup)`);
      } else if (root === "entities") {
        if (!entityNames.has(entity)) errs.push(`script-unknown-stat: ${ref}: unknown entity "${entity}" (entities lookup)`);
        else if (!known.byEntity.get(entityNames.get(entity).id)?.has(stat)) errs.push(`script-unknown-stat: ${ref}: unknown stat "${stat}" on entity "${entity}"`);
      } else if (root === "persona") {
        if (!known.playable.has(stat)) errs.push(`script-unknown-stat: ${ref}: no playable persona has stat "${stat}" (persona lookup)`);
      } else if (root === "owner") {
        if (!ownerKnows(stat)) errs.push(`script-unknown-stat: ${ref}: owner does not have stat "${stat}" (owner lookup)`);
      }
    }
    for (const name of comparedStatNames(sc.code)) {
      // Namespaced literals are memory record names, not stats (see RECORD_NAME_RE).
      if (RECORD_NAME_RE.test(name)) continue;
      if (!known.world.has(name) && !ownerKnows(name)) errs.push(`script-unknown-stat: ${ref}: unknown stat name "${name}" (.name comparison)`);
    }
    for (const name of assignedBodyNames(sc.code)) {
      if (!bodyNames.has(name)) errs.push(`script-unknown-body: ${ref}: assigns unknown Body "${name}" to .body`);
    }
    for (const name of mediaNameLiterals(sc.code)) {
      if (!mediaNames.has(name)) warns.push(`script-unknown-media: ${ref}: unknown media name "${name}"`);
    }
    if (sc.timing === "before" && DELTA_READ_RE.test(blanked)) {
      warns.push(`script-before-reads-delta: ${ref}: reads .delta at a timing where every delta is zero (runs before the AI and before Regen)`);
    }
  }
  // two-writers: two or more scripts writing the same stat field at one timing.
  // Ledger/audit counters (world stat ids prefixed audit_) are intentionally
  // written by multiple toolkit tools (spend/gain/compel/contest accumulate the
  // same ledger), so the check exempts them; the prefix is the toolkit's
  // ledger-counter convention, not a hardcoded list (mirrors the namespace-prefix
  // record-name exemption above).
  const LEDGER_COUNTER_RE = /^w:audit_/;
  const groups = new Map();
  for (const sc of scripts) {
    for (const wr of scanStatWrites(blankCode(sc.code))) {
      const target = routeWrite(sc, wr, known);
      if (!target) continue;
      const key = JSON.stringify([sc.timing, target, wr.field]);
      const g = groups.get(key) ?? { timing: sc.timing, target, field: wr.field, writers: new Set() };
      g.writers.add(sc.homeLabel);
      groups.set(key, g);
    }
  }
  for (const g of groups.values()) {
    if (g.writers.size >= 2 && !LEDGER_COUNTER_RE.test(g.target)) {
      warns.push(`script-two-writers: ${[...g.writers].join("; ")} write stat field "${g.field}" at timing "${g.timing}" (${g.target}) - the later write wins`);
    }
  }
  // overrides-trait: a trait value change on a stat whose scripts overwrite it
  // without reading the stat (the delta is erased)
  const statsById = new Map((w.stats || []).map((s) => [s.id, s]));
  const seen = new Set();
  for (const t of w.traits || []) {
    for (const m of t.modifiers || []) {
      const isStat = m.kind === "stat" || (m.kind === undefined && m.statId !== undefined);
      if (!isStat || m.facet !== "value" || !m.statId || !m.amount) continue;
      const stat = statsById.get(m.statId);
      if (!stat) continue; // unknown statId: the trait-modifier check already reports it
      const key = `${stat.id}:${t.id}`;
      if (seen.has(key)) continue;
      const guilty = scripts.filter((sc) => sc.home === "stat" && sc.ref?.id === stat.id
        && scanStatWrites(blankCode(sc.code)).length > 0
        && !codeReadsStatSelf(sc.code, stat.name));
      if (guilty.length) {
        seen.add(key);
        const boxes = guilty.map((sc) => `${sc.homeLabel} (${sc.timing})`).join("; ");
        warns.push(`script-overrides-trait: stat "${stat.name}": a script overwrites the value change of trait "${t.name}" (${m.amount > 0 ? "+" : ""}${m.amount}) without reading the stat - the trait delta is lost; ${boxes}`);
      }
    }
  }
  return { errs, warns };
}

// Best-effort sandbox surface for `fmworld script-check`: stub globals built
// from the world's own content. This is a smoke harness (syntax errors,
// undefined references, obvious runtime crashes, runaway loops) - not the app's
// real runtime; the stubs are minimal and documented as such.
function scriptSandbox(sc, w) {
  const known = knownStats(w);
  const statStub = (s) => ({
    id: s?.id, name: s?.name, value: s?.value ?? 0, min: s?.min ?? 0, max: s?.max ?? 0,
    starting: s?.starting ?? 0, regen: s?.regen ?? 0, hidden: !!s?.hidden, delta: 0,
    descriptors: s?.descriptors || [],
  });
  const entityStub = (e) => {
    if (!e) return null;
    const es = {};
    for (const [codeName, s] of known.byEntity.get(e.id) || []) es[codeName] = statStub(s);
    const ph = {};
    for (const p of e.placeholders || []) ph[p.name] = { id: p.id, name: p.name, value: "", pin: () => {} };
    return { id: e.id, name: e.name, type: e.type, kind: e.kind, stats: es, placeholders: ph, move: () => {} };
  };
  const entities = {};
  for (const e of w.entities || []) entities[e.name] = entityStub(e);
  const personaEnt = (w.entities || []).find((e) => e.customPersona) || (w.entities || []).find((e) => e.persona === true) || null;
  const stats = {};
  for (const [codeName, s] of known.world) stats[codeName] = statStub(s);
  const placeholders = {};
  for (const p of w.placeholders || []) placeholders[p.name] = { id: p.id, name: p.name, value: "", pin: () => {}, children: [] };
  const traits = {};
  for (const t of w.traits || []) traits[t.name] = { id: t.id, name: t.name, groupId: t.groupId, enabled: false };
  const locations = {};
  for (const l of w.locations || []) locations[l.name] = { id: l.id, name: l.name, move: () => {} };
  const starting = (w.locations || []).find((l) => l.isStarting) || (w.locations || [])[0] || null;
  const dictionaries = {};
  for (const d of w.dictionaries || []) dictionaries[d.name] = { id: d.id, name: d.name, entries: [] };
  const items = {};
  for (const it of w.items || []) items[it.name] = { id: it.id, name: it.name, give: () => {}, instances: [] };
  const currencies = {};
  for (const c of w.currencies || []) currencies[c.name] = { id: c.id, name: c.name, balance: 0 };
  let self = null;
  let owner = null;
  if (sc.home === "stat") {
    self = statStub(sc.ref);
    owner = sc.ownerId ? entityStub((w.entities || []).find((e) => e.id === sc.ownerId)) : null;
  } else if (sc.home === "trait" && sc.ref) {
    self = { id: sc.ref.id, name: sc.ref.name, groupId: sc.ref.groupId, enabled: false };
  } else if (sc.home === "item" && sc.ref) {
    self = { id: sc.ref.id, name: sc.ref.name };
  } else if (sc.home === "effect" && sc.ref) {
    self = { id: sc.ref.id, name: sc.ref.name, tags: sc.ref.tags || [], hoursLeft: 0 };
  }
  // tool args: enum params get their first option so the code path proceeds
  const args = {};
  if (sc.home === "tool" && sc.ref) {
    for (const p of sc.ref.params || []) args[p.name] = p.type === "enum" ? (p.options || [])[0] ?? null : null;
  }
  return {
    self, owner, stats, entities, persona: entityStub(personaEnt),
    memories: { pin: () => {}, append: () => {}, entries: [] },
    notes: "", placeholders, traits,
    location: starting ? locations[starting.name] : null, locations,
    dictionaries, items, currencies,
    clock: { day: 1, daypart: "morning", hour: 8, minute: 0, deltaHours: 0, elapsedHours: 0, previous: { day: 1, daypart: "morning", hour: 8, minute: 0 }, advance: () => {} },
    turn: { action: "", number: 1, narration: "", choices: [] },
    opening: null,
    discover: () => {},
    player: { tell: () => {}, toast: () => {}, show: () => {}, confirm: () => null, ask: () => null, input: () => null },
    args,
    math: Math, json: JSON, number: Number, string: String, boolean: Boolean, array: Array, object: Object, date: Date,
    parseInt, parseFloat, isNaN, isFinite, nan: NaN, infinity: Infinity,
  };
}

function runScriptInVm(sc, w) {
  const sandbox = scriptSandbox(sc, w);
  try {
    runInNewContext(`(function () {\n${sc.code}\n})()`, sandbox, { timeout: 2000, filename: `${sc.homeLabel} (${sc.timing})` });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

// ---------- placeholder pin integrity ----------
// Static pin analysis across every pin surface: options[].onPins/offPins,
// traits[].placeholderPins (world + entity traits), placeholders[].values[].pins,
// plus defensive walks of location and stat-descriptor pins. Findings carry the
// upstream Formamorph bench rule id. Upstream errors are validate errors
// (placeholder-pin-broken, chip-unknown-placeholder, placeholder-pin-self,
// placeholder-pin-cycle, placeholder-reference-cycle,
// placeholder-dangling-reference); upstream warnings are lint warnings
// (placeholder-pin-unknown-value, placeholder-pin-entity-tie).
// Chip format: {{ph:<id>:<scope>:<valueId>}} - the valueId segment drills into
// the placeholder's values (the app resolves the referenced value's text; the
// inline pin value is only a dead fallback).

const CHIP_FULL_RE = /\{\{ph:([^:}]+)(?::([^:}]*))?(?::([^:}]*))?\}\}/g;

function chipTokensOf(text) {
  const out = [];
  if (!text) return out;
  for (const m of text.matchAll(CHIP_FULL_RE)) {
    out.push({ id: m[1], scope: m[2] ?? "", valueId: m[3] ?? "" });
  }
  return out;
}

// Placeholders may be world-level, entity-owned, dictionary- or item-owned.
function allPlaceholdersOf(w) {
  return [
    ...(w.placeholders || []),
    ...(w.entities || []).flatMap((e) => e.placeholders || []),
    ...(w.dictionaries || []).flatMap((d) => d.placeholders || []),
    ...(w.items || []).flatMap((it) => it.placeholders || []),
  ];
}

// Every text a chip can sit in, split so the unknown-chip check can exclude
// placeholder values (upstream reports those under placeholder-dangling-
// reference, not chip-unknown-placeholder).
function chipTextsOf(w) {
  const prose = [
    w.worldOverview?.systemPrompt, w.worldOverview?.description, w.worldOverview?.readme, w.worldOverview?.introReadme,
    ...(w.worldOverview?.openings || []).map((o) => o.text),
    ...(w.locations || []).flatMap((l) => [l.playerDescription, l.aiDescription, l.aiSummary]),
    ...(w.entities || []).flatMap((e) => [e.playerDescription, e.aiDescription, e.aiSummary]),
    ...(w.connections || []).flatMap((c) => [c.aToB?.hint, c.bToA?.hint]),
    ...(w.dictionaries || []).flatMap((d) => (d.entries || []).flatMap((en) => [en.value, en.name])),
    ...(w.statUpdates || []).map((s) => s.prompt),
  ];
  const values = (w.placeholders || []).flatMap((ph) => (ph.values || []).map((v) => v.text));
  return { prose: prose.filter(Boolean), values: values.filter(Boolean) };
}

// Every pin in the world with its source label + entity attribution (entity
// traits carry their entity; entity-owned stat bands carry their owner).
function pinRowsOf(w) {
  const rows = [];
  const add = (kind, label, ownerId, phId, valueId, value) => {
    if (phId) rows.push({ kind, label, ownerId: ownerId ?? null, phId, valueId: valueId ?? null, value: value ?? null });
  };
  for (const o of w.options || []) {
    for (const [state, pins] of [["onPins", o.onPins], ["offPins", o.offPins]]) {
      for (const pin of pins || []) add("option", `option ${o.id} ${state}`, null, pin.placeholderId, pin.valueId, pin.value);
    }
  }
  for (const t of w.traits || []) {
    for (const pin of t.placeholderPins || []) add("trait", `trait "${t.name}"`, null, pin.placeholderId, pin.valueId, pin.value);
  }
  for (const e of w.entities || []) {
    for (const t of e.traits || []) {
      for (const pin of t.placeholderPins || []) add("trait", `trait "${t.name}" of entity "${e.name}"`, e.id, pin.placeholderId, pin.valueId, pin.value);
    }
  }
  for (const ph of allPlaceholdersOf(w)) {
    for (const v of ph.values || []) {
      for (const pin of v.pins || []) add("value", `value "${v.id}" of placeholder "${ph.name}"`, ph.id, pin.placeholderId, pin.valueId, pin.value);
    }
  }
  for (const l of w.locations || []) {
    for (const pin of l.pins || []) add("location", `location "${l.name}"`, null, pin.placeholderId, pin.valueId, pin.value);
  }
  for (const s of w.stats || []) {
    for (const d of s.descriptors || []) {
      for (const pin of d.pins || []) add("descriptor", `band "${d.id}" of stat "${s.name}"`, d.ownerEntityId ?? null, pin.placeholderId, pin.valueId, pin.value);
    }
  }
  return rows;
}

// DFS ring detection over an explicit edge function; returns the rings (node
// id arrays), each tangle reported once.
function findRings(nodes, edgesOf) {
  const edges = new Map(nodes.map((n) => [n.id, edgesOf(n)]));
  const rings = new Map();
  const settled = new Set();
  const stack = [];
  const onStack = new Set();
  const walk = (id) => {
    if (onStack.has(id)) {
      const ring = stack.slice(stack.indexOf(id));
      rings.set([...ring].sort().join(" "), ring);
      return;
    }
    if (settled.has(id) || !edges.has(id)) return;
    stack.push(id);
    onStack.add(id);
    for (const next of edges.get(id) || []) walk(next);
    stack.pop();
    onStack.delete(id);
    settled.add(id);
  };
  for (const n of nodes) walk(n.id);
  return [...rings.values()];
}

function pinStaticScan(w) {
  const errs = [], warns = [];
  const allPh = allPlaceholdersOf(w);
  const phIds = new Set(allPh.map((ph) => ph.id));
  const byId = new Map(allPh.map((ph) => [ph.id, ph]));
  const entName = new Map((w.entities || []).map((e) => [e.id, e.name]));
  const rows = pinRowsOf(w);
  // placeholder-pin-broken (upstream E): the pinned placeholder must exist.
  // Pinning a value its list doesn't carry is a feature (pin-unknown-value).
  for (const row of rows) {
    if (!phIds.has(row.phId)) errs.push(`placeholder-pin-broken: ${row.label}: pins placeholder "${row.phId}", which does not exist`);
  }
  // chip-unknown-placeholder (upstream E; promoted from lint warning in U2)
  const chipTextArr = chipTextsOf(w);
  const chipMisses = new Set();
  for (const text of chipTextArr.prose) {
    for (const m of text.matchAll(CHIP_FULL_RE)) if (!phIds.has(m[1])) chipMisses.add(m[1]);
  }
  if (chipMisses.size) {
    errs.push(`chip-unknown-placeholder: prose references {{ph:...}} chips for ${chipMisses.size} unknown placeholder(s): ${[...chipMisses].slice(0, 5).join(", ")}`);
  }
  // placeholder-pin-self (upstream E): a value pinning its own placeholder.
  for (const row of rows) {
    if (row.kind === "value" && row.ownerId === row.phId) {
      errs.push(`placeholder-pin-self: ${row.label}: pins its own placeholder "${row.phId}" (ignored at runtime)`);
    }
  }
  // placeholder-pin-cycle (upstream E): rings in the value-pin graph. Trait/
  // location/band pins fix values in place (they can end a loop, never start
  // one), so only value pins form edges; direct self-pins are excluded (the
  // self rule reports those).
  const pinners = allPh.filter((ph) => (ph.values || []).some((v) => (v.pins || []).length));
  const pinnerIds = new Set(pinners.map((ph) => ph.id));
  for (const ring of findRings(pinners, (ph) => [...new Set(
    (ph.values || []).flatMap((v) => (v.pins || []).map((pin) => pin.placeholderId))
      .filter((to) => pinnerIds.has(to) && to !== ph.id),
  )])) {
    const names = ring.map((id) => `"${byId.get(id)?.name || id}"`).join(" -> ");
    errs.push(`placeholder-pin-cycle: value pins form a cycle (${names}); resolution may not settle`);
  }
  // placeholder-reference-cycle (upstream E): rings of chips inside value
  // texts. Our valueId chip segment names a value (not a placeholder), so only
  // chip ids form edges.
  for (const ring of findRings(allPh, (ph) => [...new Set(
    (ph.values || []).flatMap((v) => chipTokensOf(v.text).map((t) => t.id)).filter((id) => phIds.has(id)),
  )])) {
    const names = ring.map((id) => `"${byId.get(id)?.name || id}"`).join(" -> ");
    errs.push(ring.length === 1
      ? `placeholder-reference-cycle: placeholder "${ring[0]}" is referenced from one of its own values`
      : `placeholder-reference-cycle: placeholder values reference each other in a cycle (${names})`);
  }
  // placeholder-dangling-reference (upstream E): chips in values naming an
  // unknown placeholder, and chips (anywhere) drilling into a value the target
  // placeholder doesn't carry.
  const drills = (tok) => tok.valueId && phIds.has(tok.id)
    && !((byId.get(tok.id).values || []).some((vv) => vv.id === tok.valueId));
  for (const ph of allPh) {
    for (const v of ph.values || []) {
      for (const tok of chipTokensOf(v.text)) {
        if (!phIds.has(tok.id)) {
          errs.push(`placeholder-dangling-reference: value "${v.id}" of placeholder "${ph.name}": chip references unknown placeholder "${tok.id}"`);
        }
      }
    }
  }
  for (const text of [...chipTextArr.prose, ...chipTextArr.values]) {
    for (const tok of chipTokensOf(text)) {
      if (drills(tok)) {
        errs.push(`placeholder-dangling-reference: chip {{ph:${tok.id}:${tok.scope}:${tok.valueId}}} drills into value "${tok.valueId}", which placeholder "${tok.id}" does not carry`);
      }
    }
  }
  // placeholder-pin-unknown-value (upstream W): a pin naming a value the target
  // doesn't carry. With an inline value the pin "applies as written"; without,
  // it is "ignored".
  for (const row of rows) {
    if (!row.valueId || !phIds.has(row.phId)) continue;
    const ph = byId.get(row.phId);
    if ((ph.values || []).some((v) => v.id === row.valueId)) continue;
    warns.push(`placeholder-pin-unknown-value: ${row.label}: pins value "${row.valueId}", which placeholder "${row.phId}" does not carry - ${row.value ? "the pin applies as written (inline value)" : "the pin is ignored"}`);
  }
  // placeholder-pin-entity-tie (upstream W): entity-attributed pins (entity
  // traits, entity-owned bands) forcing different values on one placeholder -
  // only one wins at runtime. Static approximation: no neverTogether/winner
  // resolution (play-order semantics); the tie itself is the finding.
  const byTarget = new Map();
  for (const row of rows) {
    if (!row.ownerId || row.kind === "value" || !phIds.has(row.phId)) continue;
    if (!byTarget.has(row.phId)) byTarget.set(row.phId, []);
    byTarget.get(row.phId).push(row);
  }
  for (const [phId, group] of byTarget) {
    const owners = new Set(group.map((r) => r.ownerId));
    if (owners.size < 2) continue;
    const texts = new Set(group.map((r) => r.value ?? `(value ${r.valueId})`));
    if (texts.size < 2) continue;
    const ownerNames = [...owners].map((id) => entName.get(id) || id).join(", ");
    warns.push(`placeholder-pin-entity-tie: entities ${ownerNames} pin different values for placeholder "${phId}" (${group.map((r) => r.label).join("; ")}) - only one wins at runtime`);
  }
  return { errs, warns };
}

// ---------- trait gate analysis (static subset) ----------
// Static analysis of trait gates (`requires` rows on world + entity traits).
// Findings carry the upstream Formamorph bench rule id. Upstream errors are
// validate errors (trait-group-min-unreachable, trait-group-defaults-below-min,
// trait-requirement-never-unlockable); upstream warnings are lint warnings
// (trait-requirement-row-never-holds, trait-requirement-global-same-owner,
// trait-gate-reads-own-stat, trait-group-always-on-over-max).
// STATIC APPROXIMATIONS (documented): no opensTogether rival search, no
// persona/settlement simulation, owner resolution by scope membership (a stat
// condition matches a stat by id or name). The cycle/unstable/unresolved
// remainder needs play-order semantics and is a follow-on unit.

// Every trait carrying a `requires` gate, with its owning entity (null = world).
function gatedTraits(w) {
  const out = [];
  for (const t of w.traits || []) out.push({ trait: t, ownerId: null });
  for (const e of w.entities || []) {
    for (const t of e.traits || []) out.push({ trait: t, ownerId: e.id });
  }
  return out.filter((g) => (g.trait.requires || []).length > 0);
}

// All trait groups (world + every entity scope), deduped by id.
function allTraitGroups(w) {
  const seen = new Map();
  const add = (g) => { if (g && g.id && !seen.has(g.id)) seen.set(g.id, g); };
  for (const g of w.traitGroups || []) add(g);
  for (const e of w.entities || []) for (const g of e.traitGroups || []) add(g);
  return [...seen.values()];
}

// Traits placed in a group, placement-agnostic (world + all entity traits).
function traitsInGroup(w, gid) {
  return [...(w.traits || []), ...(w.entities || []).flatMap((e) => e.traits || [])]
    .filter((t) => t && t.groupId === gid);
}

// Two conditions of one row clash when they cannot hold together (static core of
// the engine's clash analysis). Stat conditions clash with nothing; time/weather
// clash on disjoint dayparts/kinds; same-option pins with different values
// clash; a plain condition and its negation clash on kind+id identity (or a
// plain trait against a negated group that contains it).
function condClashes(w, a, b) {
  if (a.kind === "time" && b.kind === "time") {
    return !(a.dayparts || []).some((d) => (b.dayparts || []).includes(d));
  }
  if (a.kind === "weather" && b.kind === "weather") {
    return !(a.kinds || []).some((k) => (b.kinds || []).includes(k));
  }
  if (a.kind === "option" && b.kind === "option") {
    return a.id === b.id && (a.valueId ?? null) !== (b.valueId ?? null);
  }
  for (const [plain, neg] of [[a, b], [b, a]]) {
    if (plain.not || !neg.not) continue; // need a plain condition and its negation
    if (plain.kind === "stat" || neg.kind === "stat") continue;
    if (["time", "weather", "opening", "item"].includes(plain.kind) || ["time", "weather", "opening", "item"].includes(neg.kind)) continue;
    if (plain.kind === "playingAs" || neg.kind === "playingAs") {
      if (plain.kind === neg.kind && plain.id === neg.id) return true;
      continue;
    }
    if (plain.kind === neg.kind && plain.id === neg.id) return true;
    if (plain.kind === "trait" && neg.kind === "group"
      && traitsInGroup(w, neg.id).some((t) => t.id === plain.id)) return true;
  }
  return false;
}

// Indices of a trait's `requires` rows that can never hold.
function deadRowIndices(w, rows) {
  const dead = new Set();
  rows.forEach((row, i) => {
    const all = row.all || [];
    for (let x = 0; x < all.length; x++) {
      for (let y = x + 1; y < all.length; y++) {
        if (condClashes(w, all[x], all[y])) { dead.add(i); break; }
      }
    }
  });
  return dead;
}

// Stuck (never-unlockable) trait ids as a fixpoint: a gated trait is stuck when
// every one of its rows can never hold - the row itself clashes, or every row
// leans on a stuck trait reference.
function neverUnlockableIds(w, gated) {
  const stuck = new Set();
  const rowNeverHolds = (row) => {
    if (deadRowIndices(w, [row]).size) return true;
    const refs = (row.all || []).filter((c) => c.kind === "trait");
    if (!refs.length) return false;
    return refs.every((c) => stuck.has(c.id));
  };
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 50) {
    changed = false;
    for (const g of gated) {
      if (stuck.has(g.trait.id)) continue;
      const rows = g.trait.requires || [];
      if (rows.length && rows.every(rowNeverHolds)) {
        stuck.add(g.trait.id);
        changed = true;
      }
    }
  }
  return stuck;
}

function traitGateScan(w) {
  const errs = [], warns = [];
  const gated = gatedTraits(w);
  const stuck = neverUnlockableIds(w, gated);
  // trait-requirement-row-never-holds (upstream W)
  for (const g of gated) {
    for (const i of deadRowIndices(w, g.trait.requires || [])) {
      warns.push(`trait-requirement-row-never-holds: trait "${g.trait.name}": requirement row ${i} can never hold (contradictory conditions)`);
    }
  }
  // trait-requirement-never-unlockable (upstream E)
  for (const g of gated) {
    if (stuck.has(g.trait.id)) {
      errs.push(`trait-requirement-never-unlockable: trait "${g.trait.name}": every requirement row is dead or gated on stuck traits - it can never unlock`);
    }
  }
  // group rules (placement-agnostic counting, as the vmaids placement requires)
  for (const grp of allTraitGroups(w)) {
    const inGroup = traitsInGroup(w, grp.id);
    const min = grp.minPicks ?? 0;
    const max = grp.maxPicks ?? null;
    const reachable = inGroup.filter((t) => !stuck.has(t.id));
    if (min > 0 && reachable.length < min) {
      errs.push(`trait-group-min-unreachable: trait group "${grp.id}": ${reachable.length} reachable trait(s) < minPicks ${min}`);
    }
    const defaults = inGroup.filter((t) => t.isDefault).length;
    if (min > 0 && defaults < min) {
      errs.push(`trait-group-defaults-below-min: trait group "${grp.id}": ${defaults} starting default(s) < minPicks ${min}`);
    }
    if (max !== null) {
      const alwaysOn = inGroup.filter((t) => (t.mode === "alwaysOn" || t.mode === "hidden") && !stuck.has(t.id));
      if (alwaysOn.length > max) {
        warns.push(`trait-group-always-on-over-max: trait group "${grp.id}": ${alwaysOn.length} always-on trait(s) over maxPicks ${max}`);
      }
      // app rule trait-group-defaults-over-max (bench warning): the group's default,
      // pickable traits (isDefault, not always-on) open together at creation; more of
      // them than maxPicks allows is a group that cannot hold its own defaults.
      const toggleDefaults = inGroup.filter((t) => t.isDefault && t.mode !== "alwaysOn" && t.mode !== "hidden").length;
      if (toggleDefaults > max) {
        warns.push(`trait-group-defaults-over-max: trait group "${grp.id}": ${toggleDefaults} default trait(s) over maxPicks ${max} - the group opens with more traits than maxPicks allows`);
      }
    }
  }
  // trait-requirement-global-same-owner (upstream W): a world-scope gate reading
  // a target only an entity holds. Stat conditions match by id or name.
  const worldStatIds = new Set((w.stats || []).flatMap((s) => [s.id, s.name]));
  const worldTraitIds = new Set((w.traits || []).map((t) => t.id));
  const worldGroupIds = new Set((w.traitGroups || []).map((g) => g.id));
  const entityStatIds = new Set((w.entities || []).flatMap((e) => (e.stats || []).flatMap((s) => [s.id, s.name])));
  const entityTraitIds = new Set((w.entities || []).flatMap((e) => (e.traits || []).map((t) => t.id)));
  const entityGroupIds = new Set((w.entities || []).flatMap((e) => (e.traitGroups || []).map((g) => g.id)));
  for (const t of w.traits || []) {
    for (const row of t.requires || []) {
      for (const c of row.all || []) {
        if (c.not) continue;
        let target = null;
        if (c.kind === "stat" && !c.owner) {
          if (!worldStatIds.has(c.id) && entityStatIds.has(c.id)) target = c.id;
        } else if (c.kind === "trait") {
          if (!worldTraitIds.has(c.id) && entityTraitIds.has(c.id)) target = c.id;
        } else if (c.kind === "group") {
          if (!worldGroupIds.has(c.id) && entityGroupIds.has(c.id)) target = c.id;
        } else {
          continue; // playingAs/time/weather/opening/item/option do not cross scope
        }
        if (target) {
          warns.push(`trait-requirement-global-same-owner: trait "${t.name}": requirement reads entity-held target "${target}" from a global gate`);
        }
      }
    }
  }
  // trait-gate-reads-own-stat (upstream W): a gate reading a stat the trait's own
  // regen modifier moves (the trait can switch itself off).
  for (const g of gated) {
    const regenStats = new Set((g.trait.modifiers || [])
      .filter((m) => (m.kind === "stat" || m.kind === undefined) && m.facet === "regen" && m.statId)
      .map((m) => m.statId));
    if (!regenStats.size) continue;
    for (const row of g.trait.requires || []) {
      for (const c of row.all || []) {
        if (c.kind === "stat" && regenStats.has(c.id)) {
          warns.push(`trait-gate-reads-own-stat: trait "${g.trait.name}": gate reads stat "${c.id}" that its own regen modifier moves`);
          break;
        }
      }
    }
  }
  return { errs, warns };
}

// ---------- alias / matching hygiene (static subset) ----------
// Static analysis of entity-name/alias matching hygiene. Findings carry the
// upstream Formamorph bench rule id. Upstream warnings are lint warnings
// (alias-leading-article, entity-match-collision, entity-name-in-wildcard-pool);
// upstream infos are lint infos (alias-lowercase-no-twin, alias-self-duplicate)
// - reported, not gated (the accepted-infos ledger is the U8 unit).
// STATIC APPROXIMATIONS (documented): matchKey singularizes with a conservative
// rule (approximation of the engine's pluralize.singular - irregular plurals and
// invariant nouns ending in s are edge cases); entity names/aliases are analyzed
// as authored (no placeholder-chip resolution). The deeper matching engine
// (entityMatch scoring) is out of scope - these are the authoring-hygiene rules.

const LEADING_ARTICLE = /^(?:the|an|a)\s+\S/i;

// Conservative English singularization of the last word (approximation of
// pluralize.singular): handles -ies, -es after ch/sh/s/x/z, and a plain trailing
// -s; leaves ss/us/is endings and short words alone.
function singularizeLastWord(text) {
  return text.replace(/([A-Za-z]+)\s*$/, (word) => {
    if (word.length <= 3) return word;
    if (/ies$/.test(word)) return word.slice(0, -3) + "y";
    if (/(ss|us|is)$/.test(word)) return word;
    if (/(ches|shes|ses|xes|zes)$/.test(word)) return word.slice(0, -2);
    if (/s$/.test(word)) return word.slice(0, -1);
    return word;
  });
}

// The matcher's comparison key: lowercase, trimmed, singularized (mirrors the
// engine's matchKey = pluralize.singular(text.trim().toLowerCase())).
function matchKey(text) {
  return singularizeLastWord(String(text ?? "").trim().toLowerCase());
}

// Whether an entity's own name already matches everywhere `alias` does, so the
// alias buys nothing. A single-word name matches capitalized only while aliases
// match case-sensitively, so a lowercase alias of a one-word name is the
// author's cover for lowercase prose (the name does NOT cover it); a multi-word
// name matches case-insensitively and covers every casing of itself.
function nameCoversAlias(name, alias) {
  const trimmed = String(name ?? "").trim();
  if (!trimmed || matchKey(alias) !== matchKey(trimmed)) return false;
  return /\s/.test(trimmed) || /[A-Z]/.test(String(alias ?? "").trim().charAt(0));
}

function aliasScan(w) {
  const warns = [], infos = [];
  const entities = w.entities || [];
  const writtenForms = (e) => [e.name, ...(e.aliases || [])].map((t) => String(t ?? "").trim()).filter(Boolean);
  const aliasesOf = (e) => (e.aliases || []).map((t) => String(t ?? "").trim()).filter(Boolean);

  for (const e of entities) {
    const name = String(e.name ?? "").trim();
    const aliases = aliasesOf(e);
    // fmworld-own (not an upstream rule): an alias repeated within the entity.
    const seenExact = new Set(), seenLower = new Set();
    for (const a of aliases) {
      if (seenExact.has(a)) infos.push(`duplicate alias on "${e.name}": "${a}" is listed more than once`);
      else if (seenLower.has(a.toLowerCase())) infos.push(`duplicate alias on "${e.name}": "${a}" differs from an earlier alias only in case`);
      seenExact.add(a); seenLower.add(a.toLowerCase());
    }
    for (const alias of aliases) {
      // alias-leading-article (upstream W): alias matching is case-sensitive, so
      // an articled alias misses sentence-initial forms; the article is the defect.
      if (LEADING_ARTICLE.test(alias)) {
        warns.push(`alias-leading-article: entity "${e.name}": alias "${alias}" starts with a leading article - strip it (alias matching is case-sensitive)`);
        continue; // the article rule is the sharper diagnosis; the other two skip articled aliases
      }
      // alias-self-duplicate (upstream I): the entity's own name already matches it.
      if (nameCoversAlias(name, alias)) {
        infos.push(`alias-self-duplicate: entity "${e.name}": alias "${alias}" is already matched by the entity's own name - redundant`);
        continue;
      }
      // alias-lowercase-no-twin (upstream I): an all-lowercase multi-word alias with
      // no capitalized twin misses sentence-initial prose.
      if (/\s/.test(alias) && /[a-z]/.test(alias) && alias === alias.toLowerCase()
        && !aliases.some((t) => t !== alias && t.toLowerCase() === alias.toLowerCase())) {
        infos.push(`alias-lowercase-no-twin: entity "${e.name}": lowercase alias "${alias}" has no capitalized twin - consider adding "${alias.charAt(0).toUpperCase() + alias.slice(1)}"`);
      }
    }
  }

  // entity-match-collision (upstream W): two or more entities claim the same key.
  const claims = new Map();
  for (const e of entities) {
    const seen = new Set();
    for (const form of writtenForms(e)) {
      const key = matchKey(form);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!claims.has(key)) claims.set(key, []);
      claims.get(key).push(e.name);
    }
  }
  for (const [key, names] of claims) {
    if (names.length > 1) {
      warns.push(`entity-match-collision: match key "${key}" is claimed by ${names.length} entities (${names.join(", ")}) - the matcher cannot disambiguate`);
    }
  }

  // entity-name-in-wildcard-pool (upstream W): an entity name that is also a value
  // of a wildcard placeholder (2+ values) may resolve via the wildcard instead.
  for (const e of entities) {
    const nameKey = matchKey(e.name);
    if (!nameKey) continue;
    for (const ph of w.placeholders || []) {
      const vals = ph.values || [];
      if (vals.length < 2) continue;
      if (vals.some((v) => matchKey(v.text) === nameKey)) {
        warns.push(`entity-name-in-wildcard-pool: entity "${e.name}" name matches a value of wildcard placeholder "${ph.name}" - the name may resolve via the wildcard instead of the entity`);
      }
    }
  }

  return { warns, infos };
}

// ---------- accepted-infos ledger (U8) ----------
// The ledger records infos the owner ruled ACCEPT (fix/accept ruling); lint
// marks a rule-carrying info whose rule-id is accepted "(accepted)" so it is
// not re-litigated. Match key = the info's rule-id prefix (the token before
// the first ":"). Ledger path: FM_ACCEPTED_INFOS env override, else the skill
// repo's reference/accepted-infos.yaml. Rulings route via Handler/Envoy.
function acceptedInfoKeys() {
  try {
    const p = process.env.FM_ACCEPTED_INFOS
      || join(dirname(fileURLToPath(import.meta.url)), "..", "reference", "accepted-infos.yaml");
    if (!existsSync(p)) return new Set();
    const d = YAML.parse(readFileSync(p, "utf8")) || {};
    return new Set((d.accepted || []).map((a) => a && a.rule).filter(Boolean));
  } catch {
    return new Set();
  }
}

// ---------- image / media integrity (static subset) ----------
// Static analysis of embedded image integrity. Findings carry the upstream
// Formamorph bench rule id. All three in-scope rules are upstream INFO severity
// -> lint infos (reported, not gated; accepted ones record in the
// reference/accepted-infos ledger). Layered/mask rules are OUT per the scope
// call (we author no layered/mask images). Image sites: worldOverview.thumbnail,
// entities[].images[].data, locations[].images[].data, items[].images[].data.
// Budget caps mirror the engine's IMAGE_CAPS by usage site; the full
// buildMediaIndex usage resolution is approximated by site (documented).

const IMAGE_MAGIC = [
  ["image/png", [0x89, 0x50, 0x4e, 0x47]],
  ["image/jpeg", [0xff, 0xd8, 0xff]],
  ["image/gif", [0x47, 0x49, 0x46, 0x38]],
  ["image/bmp", [0x42, 0x4d]],
];
// Usage-driven byte budgets (the engine's IMAGE_CAPS, maxBytes).
const IMAGE_CAPS = { thumbnail: 204800, entity: 256000, background: 921600 };

function dataUrlMime(url) {
  const m = /^data:([^;,]+)/.exec(url);
  return m ? m[1] : "";
}

function dataUrlB64(url) {
  const comma = url.indexOf(",");
  return comma === -1 ? "" : url.slice(comma + 1);
}

// The format a base64 data URL's bytes actually are, from their magic numbers
// (approximation of the engine's sniffDataUrlMime: first 12 bytes).
function sniffImageMime(url) {
  const b64 = dataUrlB64(url);
  if (!b64) return "";
  let head;
  try { head = Buffer.from(b64.slice(0, 16), "base64"); } catch { return ""; }
  if (head.length < 12) return "";
  if (head.slice(0, 4).toString("latin1") === "RIFF" && head.slice(8, 12).toString("latin1") === "WEBP") return "image/webp";
  for (const [mime, sig] of IMAGE_MAGIC) {
    if (sig.every((b, i) => head[i] === b)) return mime;
  }
  return "";
}

function dataUrlBytes(url) {
  const b64 = dataUrlB64(url);
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function imageFormatLabel(mime) {
  return String(mime).replace(/^image\/(x-ms-)?/, "").toUpperCase();
}

// Lossless WebP genuinely improves these formats.
function improvedByLosslessWebp(mime) {
  return mime === "image/png" || mime === "image/gif" || mime === "image/bmp" || mime === "image/x-ms-bmp";
}

function mediaScan(w) {
  const infos = [];
  const slots = []; // { where, cap, url }
  const push = (where, cap, u) => { if (typeof u === "string" && u.startsWith("data:image")) slots.push({ where, cap, url: u }); };
  push("worldOverview.thumbnail", IMAGE_CAPS.thumbnail, w.worldOverview && w.worldOverview.thumbnail);
  for (const e of w.entities || []) {
    for (const im of e.images || []) push(`entity ${e.id}`, IMAGE_CAPS.entity, im && typeof im === "object" ? im.data : im);
  }
  for (const l of w.locations || []) {
    for (const im of l.images || []) push(`location ${l.id}`, IMAGE_CAPS.background, im && typeof im === "object" ? im.data : im);
  }
  for (const it of w.items || []) {
    for (const im of it.images || []) push(`item ${it.id}`, IMAGE_CAPS.entity, im && typeof im === "object" ? im.data : im);
  }
  for (const { where, cap, url } of slots) {
    const labeled = dataUrlMime(url);
    const real = sniffImageMime(url);
    // image-mislabeled (upstream I): the stored label disagrees with the bytes.
    if (real && real !== labeled) {
      infos.push(`image-mislabeled: ${where}: labeled ${imageFormatLabel(labeled)} but the bytes are ${imageFormatLabel(real)}`);
    }
    // world-oversized-images (upstream I): decoded bytes over the usage budget.
    const bytes = dataUrlBytes(url);
    if (bytes > cap) {
      infos.push(`world-oversized-images: ${where}: ${bytes} bytes over the ${cap}-byte budget`);
    }
    // image-not-webp (upstream I): a local image a lossless WebP conversion improves.
    const realMime = real || labeled;
    if (!/^https?:/i.test(url) && improvedByLosslessWebp(realMime)) {
      infos.push(`image-not-webp: ${where}: ${imageFormatLabel(realMime)} image - a lossless WebP conversion would improve it`);
    }
  }
  return { infos };
}

// ---------- image downscaling (app Downscale parity) ----------
// The app's Downscale turns every image over its budget, or stored lossless
// (PNG, BMP, lossless WebP), into a smaller lossy WebP within the cap; animated
// images are never touched; a result that is not smaller keeps the source. The
// budgets mirror the engine's IMAGE_CAPS (long edge + encoded bytes per usage
// site). Codec: sharp (WebP/JPEG/PNG/BMP decode, WebP encode) - an optional
// dependency; when it is not installed the pass is skipped with a warning and
// the compile still succeeds. Deterministic per sharp version (same input ->
// same bytes), so the src-sync gate stays meaningful.

const OPTIM_QUALITY = 82; // engine imageEncode QUALITY 0.82
const OPTIM_CAPS = {
  thumbnail: { maxDim: 1024, maxBytes: 204800 },
  entity: { maxDim: 1280, maxBytes: 256000 },
  background: { maxDim: 1920, maxBytes: 921600 },
  map: { maxDim: 2560, maxBytes: 1572864 },
};

// WebP layout: RIFF....WEBP + FourCC at offset 12. "VP8 " simple lossy, "VP8L"
// lossless, "VP8X" extended - the animation flag is byte 20 bit 1 (the engine's
// isAnimatedWebpUrl check). "" for a non-WebP or unreadable header.
function webpKind(buf) {
  if (buf.length < 16) return "";
  if (buf.slice(0, 4).toString("latin1") !== "RIFF" || buf.slice(8, 12).toString("latin1") !== "WEBP") return "";
  const fourcc = buf.slice(12, 16).toString("latin1");
  if (fourcc === "VP8X") return buf.length > 20 && (buf[20] & 0x02) !== 0 ? "animated" : "extended";
  if (fourcc === "VP8L") return "lossless";
  if (fourcc === "VP8 ") return "lossy";
  return "other";
}

let sharpModule; // undefined = not tried yet; null = unavailable
async function loadSharp() {
  if (sharpModule === undefined) {
    try { sharpModule = (await import("sharp")).default; } catch { sharpModule = null; }
  }
  return sharpModule;
}

// Downscale one data-URL image to its cap. Returns { url, changed, note }.
async function downscaleImage(url, cap, sharp) {
  const bytes = Buffer.from(dataUrlB64(url), "base64");
  const mime = sniffImageMime(url);
  if (mime === "image/gif") return { url, changed: false, note: "GIF skipped (re-encoding would drop animation)" };
  const kind = mime === "image/webp" ? webpKind(bytes) : "";
  if (kind === "animated") return { url, changed: false, note: "animated WebP skipped" };
  const curBytes = dataUrlBytes(url);
  const lossless = mime === "image/png" || mime === "image/bmp" || mime === "image/x-ms-bmp"
    || kind === "lossless" || kind === "extended";
  let meta;
  try { meta = await sharp(bytes).metadata(); } catch { return { url, changed: false, note: "unreadable image (kept)" }; }
  const overDim = Math.max(meta.width || 0, meta.height || 0) > cap.maxDim;
  const overBytes = curBytes > cap.maxBytes;
  if (!overDim && !overBytes && !lossless) return { url, changed: false, note: "within budget" };
  let outBuf;
  try {
    let pipeline = sharp(bytes);
    if (overDim) pipeline = pipeline.resize({ width: cap.maxDim, height: cap.maxDim, fit: "inside", withoutEnlargement: true });
    outBuf = await pipeline.webp({ quality: OPTIM_QUALITY }).toBuffer();
  } catch { return { url, changed: false, note: "re-encode failed (kept)" }; }
  // Engine rule: keep the source unless the result is smaller.
  if (outBuf.length >= curBytes) return { url, changed: false, note: `kept source (${curBytes}B, re-encode not smaller)` };
  const note = `${curBytes}B -> ${outBuf.length}B` + (overDim ? `, resized to <=${cap.maxDim}px` : lossless ? ", lossless -> lossy WebP" : "");
  return { url: `data:image/webp;base64,${outBuf.toString("base64")}`, changed: true, note };
}

// The world's embedded image slots as writable {where, cap, read, write}.
function imageSlots(w) {
  const slots = [];
  const add = (where, cap, read, write) => {
    const u = read();
    if (typeof u === "string" && u.startsWith("data:image")) slots.push({ where, cap, read, write });
  };
  const wo = w.worldOverview;
  if (wo && typeof wo === "object") {
    add("worldOverview.thumbnail", OPTIM_CAPS.thumbnail, () => wo.thumbnail, (u) => { wo.thumbnail = u; });
    add("worldOverview.mapBackground", OPTIM_CAPS.map, () => wo.mapBackground, (u) => { wo.mapBackground = u; });
  }
  const groups = [["entity", OPTIM_CAPS.entity, w.entities], ["location", OPTIM_CAPS.background, w.locations], ["item", OPTIM_CAPS.entity, w.items]];
  for (const [label, cap, parents] of groups) {
    (parents || []).forEach((parent) => {
      const imgs = parent.images;
      if (!Array.isArray(imgs)) return;
      imgs.forEach((im, ii) => {
        add(`${label} ${parent.id} image ${ii}`, cap,
          () => { const cur = imgs[ii]; return cur && typeof cur === "object" ? cur.data : cur; },
          (u) => { const cur = imgs[ii]; if (cur && typeof cur === "object") cur.data = u; else imgs[ii] = u; });
      });
    });
  }
  return slots;
}

// Downscale every over-budget or lossless image in the world to its cap, in
// place. Returns a summary for the caller to report.
async function downscaleWorldImages(w, sharp) {
  const summary = { changed: 0, skipped: 0, bytesBefore: 0, bytesAfter: 0, notes: [] };
  for (const s of imageSlots(w)) {
    const url = s.read();
    const res = await downscaleImage(url, s.cap, sharp);
    summary.bytesBefore += dataUrlBytes(url);
    summary.bytesAfter += dataUrlBytes(res.url);
    if (res.changed) { s.write(res.url); summary.changed++; summary.notes.push(`${s.where}: ${res.note}`); }
    else if (/skip/i.test(res.note)) summary.skipped++;
  }
  return summary;
}

// ---------- items / link validation (static subset) ----------
// Static analysis of item + content-link integrity. Findings carry the
// upstream Formamorph bench rule id. item-becomes-missing-item is an upstream
// ERROR -> validate error; link-connection-broken is an upstream WARNING ->
// lint warning (both hard-fix per the directive).
// allPlaceholders approximation: the engine's allPlaceholders also collects
// entity/item/dictionary-scoped placeholders; the world-level placeholders
// collection is the primary known set here.

function itemsScan(w) {
  const errs = [], warns = [];
  // item-becomes-missing-item (upstream E): an item with Uses whose When Empty
  // "becomes" an item the world does not have. An item with no Uses never reads
  // its When Empty (absent uses = unlimited).
  const itemIds = new Set((w.items || []).map((i) => i && i.id));
  for (const i of w.items || []) {
    if (!i) continue;
    if (i.uses !== undefined && i.whenEmpty && i.whenEmpty.kind === "becomes" && !itemIds.has(i.whenEmpty.itemId)) {
      errs.push(`item-becomes-missing-item: item "${i.name}" (${i.id}): when empty it becomes item "${i.whenEmpty.itemId}", which the world does not have`);
    }
  }
  // link-connection-broken (upstream W): a linked copy (entity or dictionary)
  // whose stored connection names something this world has since deleted - each
  // connection must resolve to a placeholder or a location here.
  const known = new Set([
    ...(w.placeholders || []).map((p) => p && p.id),
    ...(w.locations || []).map((l) => l && l.id),
  ]);
  const copies = [
    ...(w.entities || []).map((e) => ({ link: e && e.link, label: `entity ${e.id}` })),
    ...(w.dictionaries || []).map((b) => ({ link: b && b.link, label: `dictionary ${b.id}` })),
  ];
  for (const { link, label } of copies) {
    const bad = Object.values((link && link.connections) || {}).filter((id) => !known.has(id));
    if (bad.length) {
      warns.push(`link-connection-broken: ${label}: link connection(s) ${bad.join(", ")} resolve to neither a placeholder nor a location in this world`);
    }
  }
  return { errs, warns };
}

// ---------- load format gate (U9) ----------
// The world's `format` (numeric content format) must be a known world format; a
// format newer than the target app's readable ceiling is newer content (needs
// a Formamorph update) - warn (upstream assertReadable/NewerContentError
// parity). Known world formats 1-15 (releases 2.17.0-3.10.0); readable ceiling
// 15. An absent format is left to the app's shape detection (not flagged).
const WORLD_FORMAT_MAX = 15;
function formatGate(w) {
  const errs = [], warns = [];
  const fmt = w.format;
  if (fmt === undefined || fmt === null) return { errs, warns };
  if (typeof fmt !== "number" || !Number.isInteger(fmt) || fmt < 1) {
    errs.push(`format gate: world format ${JSON.stringify(fmt)} is not a known world format (expected an integer 1-${WORLD_FORMAT_MAX})`);
  } else if (fmt > WORLD_FORMAT_MAX) {
    warns.push(`format gate: world format ${fmt} is newer than the target app reads (readable ceiling ${WORLD_FORMAT_MAX}) - newer content, requires a Formamorph update`);
  }
  return { errs, warns };
}

// ---------- tool import-shape gate ----------
// The app's world-tool import validator silently drops any tool whose shape
// fails: a non-string emptyResult ("it has no empty result"), a non-array
// offeredTo ("its prompt list is unreadable"), an unreadable handler (kind not
// script|lookup|template, or a script handler without string code), or an
// unknown handler timing. emptyResult is the text sent to the AI when the
// handler yields nothing; offeredTo is the list of pipeline stages the tool is
// offered with - the app strips entries outside the known stage list silently,
// so those warn. Mirror the gate so fmworld catches a dropped tool before
// handoff.
const TOOL_TIMINGS = ["call", "output", "after"];
const TOOL_HANDLER_KINDS = ["script", "lookup", "template"];
const TOOL_OFFERED_STAGES = [
  "thinking", "director", "character", "storyboard", "narration", "choices",
  "statUpdates", "locationChange", "narratedMove", "entityLocation", "summary",
  "milestoneSelect", "diary", "discoverEntity", "timePassed", "openingTime",
  "sceneTags", "inventory", "weather",
];
// The app's endpoint-enforced function-name rule (TOOL_NAME_PATTERN): letters,
// digits, _ and -, 1-64 chars. A name outside it is dropped on import.
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
// The app's parseParam / parseHandler / parseTool field rules (toolValidation.ts).
const TOOL_PARAM_TYPES = ["string", "number", "boolean", "enum"];
const TOOL_LOOKUP_SOURCES = ["entities", "locations", "dictionary"];
const TOOL_RETURNS = ["full", "summary"];
function toolScan(w) {
  const errs = [], warns = [];
  const seenNames = new Set();
  for (const t of w.tools || []) {
    if (!t || typeof t !== "object") { errs.push("tool-bad-field: a tools[] entry is not an object"); continue; }
    const label = `tool "${t.name || t.id || "?"}"`;
    if (typeof t.id !== "string" || !t.id) errs.push(`tool-bad-field: ${label}: id must be a non-empty string (the app drops the tool without it)`);
    if (typeof t.name !== "string" || !t.name) errs.push(`tool-bad-field: ${label}: name must be a non-empty string (the app drops the tool without it)`);
    else if (!TOOL_NAME_RE.test(t.name)) errs.push(`tool-bad-name: ${label}: name must be 1-64 chars of letters, digits, _ and - (the app drops the tool otherwise: "its name uses characters other than letters, digits, _ and -, or is over 64 characters")`);
    else {
      const key = t.name.toLowerCase();
      if (seenNames.has(key)) errs.push(`tool-name-repeated: ${label}: another World Tool already uses this name (case-insensitive); the app drops the duplicate`);
      else seenNames.add(key);
    }
    if (typeof t.description !== "string") errs.push(`tool-bad-field: ${label}: description must be a string (the app drops the tool without it)`);
    if (!Array.isArray(t.params)) errs.push(`tool-bad-field: ${label}: params must be an array (the app drops the tool without it)`);
    else {
      const seenParams = new Set();
      for (const p of t.params) {
        if (!p || typeof p !== "object") { errs.push(`tool-bad-param: ${label}: a param must be an object (the app drops the tool: "param unreadable")`); continue; }
        const pl = `param "${p.name ?? "?"}"`;
        if (typeof p.name !== "string" || !p.name) errs.push(`tool-bad-param: ${label}: ${pl}: name must be a non-empty string (the app drops the tool)`);
        if (typeof p.type !== "string" || !TOOL_PARAM_TYPES.includes(p.type)) errs.push(`tool-bad-param: ${label}: ${pl}: type must be one of ${TOOL_PARAM_TYPES.join("|")} (the app drops the tool)`);
        if (typeof p.description !== "string") errs.push(`tool-bad-param: ${label}: ${pl}: description must be a string (the app drops the tool)`);
        if (typeof p.required !== "boolean") errs.push(`tool-bad-param: ${label}: ${pl}: required must be a boolean (the app drops the tool)`);
        if (!Array.isArray(p.options) || !p.options.every((o) => typeof o === "string")) errs.push(`tool-bad-param: ${label}: ${pl}: options must be an array of strings (the app drops the tool)`);
        if (typeof p.name === "string") {
          if (seenParams.has(p.name)) errs.push(`tool-param-twice: ${label}: ${pl}: duplicate param name (the app drops the tool)`);
          else seenParams.add(p.name);
        }
      }
    }
    if (t.callLimit !== undefined && !(typeof t.callLimit === "number" && Number.isInteger(t.callLimit) && t.callLimit >= 1)) errs.push(`tool-bad-call-limit: ${label}: callLimit, when present, must be a whole number >= 1 (the app drops the tool)`);
    if (typeof t.emptyResult !== "string") errs.push(`tool-missing-empty-result: ${label}: emptyResult must be a string - the text sent to the AI when the handler yields nothing; the app drops the tool without it ("it has no empty result")`);
    if (!Array.isArray(t.offeredTo)) errs.push(`tool-missing-offered-to: ${label}: offeredTo must be an array of pipeline stages the tool is offered with; the app drops the tool without it ("its prompt list is unreadable")`);
    else for (const s of t.offeredTo) {
      if (typeof s !== "string" || !TOOL_OFFERED_STAGES.includes(s)) warns.push(`tool-offered-to-unknown-stage: ${label}: "${s}" is not a known pipeline stage - the app strips it silently`);
    }
    const h = t.handler;
    if (!h || typeof h !== "object") errs.push(`tool-bad-handler: ${label}: handler must be an object with kind script|lookup|template (the app drops the tool)`);
    else if (!TOOL_HANDLER_KINDS.includes(h.kind)) errs.push(`tool-bad-handler: ${label}: handler kind "${h.kind}" is not script|lookup|template (the app drops the tool)`);
    else if (h.kind === "script") {
      if (typeof h.code !== "string") errs.push(`tool-bad-handler: ${label}: a script handler needs a string code (the app drops the tool)`);
      if (h.reply !== undefined && typeof h.reply !== "string") errs.push(`tool-bad-handler: ${label}: a script handler reply must be a string (the app drops the tool)`);
      if (h.stack !== undefined && typeof h.stack !== "boolean") errs.push(`tool-bad-handler: ${label}: a script handler stack must be a boolean (the app drops the tool)`);
    } else if (h.kind === "template") {
      if (typeof h.body !== "string") errs.push(`tool-bad-handler: ${label}: a template handler needs a string body (the app drops the tool)`);
    } else if (h.kind === "lookup") {
      if (!TOOL_LOOKUP_SOURCES.includes(h.source)) errs.push(`tool-bad-handler: ${label}: a lookup handler source must be one of ${TOOL_LOOKUP_SOURCES.join("|")} (memories is catalog-only; the app drops the tool)`);
      if (typeof h.param !== "string") errs.push(`tool-bad-handler: ${label}: a lookup handler needs a string param (the app drops the tool)`);
      if (!TOOL_RETURNS.includes(h.returns)) errs.push(`tool-bad-handler: ${label}: a lookup handler returns must be full|summary (the app drops the tool)`);
    }
    if (h && typeof h === "object" && h.timing !== undefined && !TOOL_TIMINGS.includes(h.timing)) errs.push(`tool-bad-timing: ${label}: handler timing "${h.timing}" is not call|output|after (the app drops the tool)`);
  }
  return { errs, warns };
}

// ---------- validation ----------

function validate(w, { verbose = false } = {}) {
  const errs = [], warns = [];
  const ids = [];
  const collect = (arr, label) => (arr || []).forEach((x) => {
    if (!x.id) errs.push(`missing id: ${label}`); else ids.push(x.id);
  });
  collect(w.stats, "stat"); collect(w.locations, "location"); collect(w.connections, "connection");
  collect(w.entities, "entity"); collect(w.traits, "trait"); collect(w.traitGroups, "traitGroup");
  collect(w.statUpdates, "statUpdate"); collect(w.dictionaries, "dictionary");
  collect((w.dictionaries || []).flatMap((d) => d.entries || []), "dictEntry");
  collect(w.placeholders, "placeholder");
  collect((w.placeholders || []).flatMap((p) => p.values || []), "placeholderValue");
  collect(w.worldOverview?.openings || [], "opening");
  collect(w.tools, "tool");
  const dupes = ids.filter((v, i) => ids.indexOf(v) !== i);
  if (dupes.length) errs.push("duplicate ids: " + [...new Set(dupes)].join(", "));

  if (!w.version) warns.push("no version field (treated as legacy on import)");
  if (!w.worldOverview?.name) errs.push("worldOverview.name missing");

  // top-level schema completeness: the app requires six collections on import and
  // silently drops anything outside the 24 known collections (typos vanish on save)
  for (const k of ["worldOverview", "stats", "locations", "entities", "traits", "statUpdates"]) {
    if (w[k] === undefined) errs.push(`required top-level field missing: ${k} (the app refuses to import a world without it)`);
  }
  const known = new Set([...WORLD_COLLECTIONS, ...WORLD_META_KEYS]);
  const unknownKeys = Object.keys(w).filter((k) => !known.has(k));
  if (unknownKeys.length) warns.push(`unknown top-level field(s): ${unknownKeys.join(", ")} (not part of the world schema; the app ignores or drops them)`);

  // app-compat: the app's import maps over entity traitGroups and evaluates
  // `'placeholderPins' in element`; a bare-string entry throws a TypeError and
  // the world fails to import (app 3.11.1). Persona traitGroups must carry
  // full group objects - compile resolves src string refs against world
  // traitGroups, so recompile rather than hand-fixing the json.
  for (const e of w.entities || []) {
    (e.traitGroups || []).forEach((g, i) => {
      if (!g || typeof g !== "object") {
        const shape = typeof g === "string" ? `the bare string "${g}"` : g === null ? "null" : `a ${typeof g}`;
        errs.push(`entity ${e.id || "?"}: traitGroups[${i}] is ${shape} - the app expects a trait-group object and crashes on this shape; recompile from sources (compile resolves string refs) or inline the group objects`);
      }
    });
  }

  // app-compat (3.11.1): the app's trait engine calls `trait.modifiers.filter`
  // unguarded on every trait row it applies; a row without a modifiers array
  // throws a TypeError and the world fails to open in the editor. compile
  // normalizes trait rows, so recompile from sources rather than hand-fixing.
  const traitRows = traitRowsOf(w);
  for (const t of traitRows) {
    if (!t || typeof t !== "object") continue;
    if (!Array.isArray(t.modifiers)) {
      errs.push(`trait ${t.id || "?"}: missing a modifiers array - the app's trait engine crashes on this shape; recompile from sources (compile normalizes trait rows)`);
    }
  }
  const deadMods = traitRows.filter((t) => t && typeof t === "object" && t.mods !== undefined);
  if (deadMods.length) {
    warns.push(`${deadMods.length} trait row(s) carry a non-schema 'mods' key - the app reads 'modifiers' only, so those rows never apply (dead data; e.g. ${deadMods[0].id || "?"} - move them into modifiers or drop the key)`);
  }

  // trait-group pick bounds (app bench: trait-group-min-above-max is an error)
  for (const g of (w.entities || []).flatMap((e) => e.traitGroups || [])) {
    if (!g || typeof g !== "object") continue;
    if (g.maxPicks !== undefined && (g.minPicks ?? 0) > g.maxPicks) {
      errs.push(`trait group ${g.id}: minPicks ${g.minPicks} above maxPicks ${g.maxPicks}`);
    }
  }

  // avatar surface: vrmStore shape, entity vrmPick resolution, stat morph
  // bindings. The app resolves world picks against the world's vrmStore (an
  // unresolvable pick simply shows no avatar) and the editor reports "Not on
  // this model" for a binding whose slider the model lacks.
  const vrmStore = w.vrmStore;
  if (vrmStore !== undefined) {
    if (vrmStore === null || typeof vrmStore !== "object" || Array.isArray(vrmStore)) {
      errs.push("vrmStore must be an object keyed by id");
    } else {
      for (const [sid, entry] of Object.entries(vrmStore)) {
        if (!entry || typeof entry !== "object") { errs.push(`vrmStore ${sid}: entry must be an object`); continue; }
        if (typeof entry.name !== "string" || !entry.name) errs.push(`vrmStore ${sid}: name must be a non-empty string`);
        const f = entry.file;
        if (!f || typeof f !== "object" || typeof f.data !== "string" || typeof f.type !== "string") {
          errs.push(`vrmStore ${sid}: file must be a MediaAsset {data: string, type: string}`);
        }
      }
    }
  }
  for (const e of w.entities || []) {
    const p = e.vrmPick;
    if (p === undefined) continue;
    if (!p || typeof p !== "object" || Array.isArray(p)) { errs.push(`entity ${e.id}: vrmPick must be an object`); continue; }
    if (p.kind === "default") continue;
    if (p.kind === "world" || p.kind === "library") {
      if (typeof p.id !== "string" || !p.id) { errs.push(`entity ${e.id}: vrmPick ${p.kind} requires a non-empty id`); continue; }
      if (p.kind === "world") {
        const has = vrmStore && typeof vrmStore === "object" && !Array.isArray(vrmStore) && vrmStore[p.id];
        if (!has) {
          const why = vrmStore === undefined ? "the world has no vrmStore" : `vrmStore has no entry "${p.id}"`;
          warns.push(`entity ${e.id}: vrmPick world:${p.id} is dangling (${why}) - the app shows no avatar for it; use kind "default" or add the store entry`);
        }
      }
      continue;
    }
    errs.push(`entity ${e.id}: vrmPick kind "${p.kind}" is not one of default, world, library`);
  }
  for (const s of allStats(w)) {
    const mb = s.morphBindings;
    if (mb === undefined) continue;
    if (!Array.isArray(mb)) { errs.push(`stat ${s.id}: morphBindings must be an array`); continue; }
    for (const [i, b] of mb.entries()) {
      if (!b || typeof b !== "object" || Array.isArray(b)) { errs.push(`stat ${s.id}: morphBindings[${i}] must be an object`); continue; }
      if (typeof b.name !== "string" || !b.name) errs.push(`stat ${s.id}: morphBindings[${i}].name must be a non-empty string (the slider name)`);
      if (b.by !== undefined && (typeof b.by !== "number" || !Number.isFinite(b.by))) errs.push(`stat ${s.id}: morphBindings[${i}].by must be a finite number (Change By; default 1)`);
    }
  }
  // Binding-name check against the world's own store models: only world stats
  // resolve against world avatars (entity stats may bind the player's device
  // avatars, which the file cannot see), so persona stats are shape-checked
  // only. Alias groups resolve bidirectionally (Waist=Abdomen=Belly and kin).
  const storeSliderCanon = new Map();
  let storeParsed = false;
  if (vrmStore && typeof vrmStore === "object" && !Array.isArray(vrmStore)) {
    for (const [sid, entry] of Object.entries(vrmStore)) {
      const names = entry && entry.file ? vrmBodySliderNames(entry.file.data) : null;
      if (!names) continue;
      storeParsed = true;
      for (const n of names) storeSliderCanon.set(morphCanon(n), `${sid}:${n}`);
    }
  }
  if (storeParsed) {
    for (const s of w.stats || []) {
      for (const b of s.morphBindings || []) {
        if (!b || typeof b.name !== "string" || !b.name) continue;
        if (!storeSliderCanon.has(morphCanon(b.name))) {
          warns.push(`stat ${s.id}: morph binding "${b.name}" matches no Body slider in vrmStore - the editor shows "Not on this model"; check the slider name (alias groups resolve: Waist/Abdomen/Belly, Thickness/Weight/Fat, Bust/Chest/Breasts)`);
        }
      }
    }
  }

  // routine shape: the app's bench reads starts[].schedule unguarded, so a start
  // without a schedule array crashes the editor while opening the world; the
  // presence UI reads routine.name unguarded (charAt) for multi-routine entities
  for (const e of w.entities || []) {
    for (const r of e.routines || []) {
      if (!r.id) errs.push(`entity ${e.id || "?"}: routine without id`);
      if (typeof r.name !== "string") errs.push(`entity ${e.id || "?"} routine ${r.id || "?"}: name must be a string (the editor crashes on undefined names for multi-routine entities)`);
      for (const s of r.starts || []) {
        if (!s.id) errs.push(`entity ${e.id || "?"} routine ${r.id}: start without id`);
        if (typeof s.weight !== "number") errs.push(`entity ${e.id || "?"} routine ${r.id} start ${s.id || "?"}: weight must be a number (routine weights are summed)`);
        if (!Array.isArray(s.schedule)) errs.push(`entity ${e.id || "?"} routine ${r.id} start ${s.id || "?"}: schedule must be an array (the app crashes the editor without it)`);
        // schedule-row time contract (app 3.11.1 locationContext crash class): the
        // routine-time code reads each row's `time` UNGUARDED (`e.time === "allDay"
        // ? -1 : e.time.start`, plus nu/iu/ou/ru iterating `n.time.start/end`), so a
        // row missing `time` crashes the game - "Cannot read properties of undefined
        // (reading 'start')" - and a range missing `end` spins the slot loop forever.
        // Well-formed worlds carry time:"allDay" or {start:number,end:number}.
        for (const [i, row] of (s.schedule || []).entries()) {
          const rid = (row && row.id) || `#${i}`;
          const t = row && row.time;
          if (t === undefined || t === null) {
            errs.push(`entity ${e.id || "?"} routine ${r.id} start ${s.id}: schedule row ${rid} is missing \`time\` - the app reads time.start unguarded and crashes ("Cannot read properties of undefined (reading 'start')"); use "allDay" or {start,end}`);
          } else if (t !== "allDay" && !(typeof t === "object" && typeof t.start === "number" && typeof t.end === "number")) {
            errs.push(`entity ${e.id || "?"} routine ${r.id} start ${s.id}: schedule row ${rid} has a malformed \`time\` (must be "allDay" or {start:number,end:number})`);
          }
        }
      }
    }
  }

  const locIds = new Set((w.locations || []).map((l) => l.id));
  const entIds = new Set((w.entities || []).map((e) => e.id));
  for (const l of w.locations || []) {
    for (const id of l.entities || []) if (!entIds.has(id)) errs.push(`location ${l.id}: entities list references unknown entity ${id}`);
  }
  for (const c of w.connections || []) {
    if (!locIds.has(c.a)) errs.push(`connection ${c.id}: a=${c.a} is not a location`);
    if (!locIds.has(c.b)) errs.push(`connection ${c.id}: b=${c.b} is not a location`);
  }
  for (const l of w.locations || []) if (l.parentId && !locIds.has(l.parentId)) errs.push(`location ${l.id}: bad parentId ${l.parentId}`);
  const starts = (w.locations || []).filter((l) => l.isStarting);
  if (starts.length === 0) errs.push("no starting location (exactly one location should carry isStarting)");
  else if (starts.length > 1) warns.push(`${starts.length} starting locations (the app picks one at random — legal, but check intent)`);

  const personas = (w.entities || []).filter((e) => e.customPersona);
  const options = (w.entities || []).filter((e) => e.persona === true && !e.customPersona);
  // bundled worlds carry exactly one default persona; multi-persona community worlds
  // ship persona:true options instead (the player picks one at world entry); zero of
  // either is a warning, multiple defaults an error
  if (personas.length === 0 && options.length === 0) warns.push("no persona entity and no persona:true options (the player persona drives trait groups and stats)");
  else if (personas.length > 1) errs.push(`customPersona count = ${personas.length} (want exactly 1)`);
  // a world with persona:true options but no default is legitimate (the player picks
  // one at entry); lint reports it as info
  const p = personas[0];
  if (p) {
    // the app's trait-stat-no-target rule resolves a modifier statId against the
    // owner's stats OR the global stats, so both tiers are valid targets
    const statIds = new Set([...(p.stats || []).map((s) => s.id), ...(w.stats || []).map((s) => s.id)]);
    const tgIds = new Set((p.traitGroups || []).filter((g) => g && typeof g === "object").map((g) => g.id));
    for (const t of p.traits || []) {
      if (!tgIds.has(t.groupId)) errs.push(`trait ${t.id}: groupId ${t.groupId} not in persona traitGroups`);
      for (const m of t.modifiers || []) {
        // modifiers are kinded: "stat" (statId/facet/amount) or e.g. "body" (pick);
        // only stat modifiers carry a facet
        const isStat = m.kind === "stat" || (m.kind === undefined && m.statId !== undefined);
        if (isStat) {
          if (m.statId && !statIds.has(m.statId)) errs.push(`trait ${t.id}: modifier statId ${m.statId} resolves to no stat (persona or global)`);
          if (!["value", "max", "regen", "starting", "min"].includes(m.facet)) errs.push(`trait ${t.id}: unknown modifier facet ${m.facet}`);
        }
      }
    }
    // Group availability (min / defaults / reachability) is checked by the trait
    // gate analysis (traitGateScan) across every scope, not just the persona's.
  }

  const statNames = new Set(allStats(w).map((s) => s.name));
  for (const su of w.statUpdates || []) for (const n of su.stats || []) if (!statNames.has(n)) errs.push(`statUpdate ${su.id}: unknown stat name "${n}"`);
  const locIdSet = new Set((w.locations || []).map((l) => l.id));
  for (const e of w.entities || []) for (const id of e.locations || []) if (!locIdSet.has(id)) errs.push(`entity ${e.id}: locations ${id} not found`);

  for (const s of allStats(w)) {
    if (s.starting < s.min || s.starting > s.max) errs.push(`stat ${s.id}: starting ${s.starting} outside [${s.min}, ${s.max}]`);
    if (s.value < s.min || s.value > s.max) errs.push(`stat ${s.id}: value ${s.value} outside [${s.min}, ${s.max}]`);
    const th = (s.descriptors || []).map((d) => d.threshold);
    if (th.some((v, i) => i > 0 && v <= th[i - 1])) errs.push(`stat ${s.id}: descriptor thresholds not ascending`);
    if (s.value !== s.starting) warns.push(`stat ${s.id}: value != starting`);
    if (s.thresholdUnit && !["raw", "percent"].includes(s.thresholdUnit)) errs.push(`stat ${s.id}: thresholdUnit must be raw|percent`);
    // coverage: every value in [min,max] should map to a band (first threshold >= percent)
    if (th.length) {
      const top = Math.max(...th);
      if (top < 100 && s.thresholdUnit !== "raw") warns.push(`stat ${s.id}: top threshold ${top} < 100 (values above it get no descriptor)`);
    }
  }

  const opIds = new Set((w.worldOverview?.openings || []).map((o) => o.id));
  const ow = w.worldOverview?.openingWeights || {};
  for (const k of Object.keys(ow)) if (!opIds.has(k)) errs.push(`openingWeights: unknown opening ${k}`);
  for (const o of w.worldOverview?.openings || []) {
    if (!(o.id in ow)) warns.push(`opening ${o.id}: missing weight (the app falls back to a default pick)`);
    if (o.kind && !["action", "narration"].includes(o.kind)) errs.push(`opening ${o.id}: kind must be action|narration`);
  }

  // media references: embedded data URLs (bundled worlds), library mediaId objects and
  // http(s) URLs (downloaded community worlds) are all legal; anything else is junk
  const mediaOk = (ref) => {
    if (typeof ref === "string") return /^(data:image\/(webp|png|jpeg);base64,|https?:\/\/)/.test(ref);
    if (ref && typeof ref === "object") return typeof ref.mediaId === "string" || mediaOk(ref.data);
    return false;
  };
  if (w.worldOverview?.thumbnail != null && !mediaOk(w.worldOverview.thumbnail)) errs.push("worldOverview.thumbnail is not a data:image URL, http(s) URL or mediaId reference");
  for (const l of w.locations || []) for (const im of l.images || []) if (!mediaOk(im)) errs.push(`location ${l.id}: image is not a data:image URL, http(s) URL or mediaId reference`);
  for (const e of w.entities || []) for (const im of e.images || []) if (!mediaOk(im)) errs.push(`entity ${e.id}: image is not a data:image URL, http(s) URL or mediaId reference`);

  for (const d of w.dictionaries || []) for (const e of d.entries || []) {
    if (e.key !== undefined && !Array.isArray(e.key)) errs.push(`dict entry ${e.id}: key must be an array of strings`);
    // app rule dictionary-entry-inert: inert means neither key array has entries
    if (!e.constant && !(e.key || []).some(Boolean) && !(e.secondaryKeys || []).some(Boolean)) errs.push(`dictionary-entry-inert: dict entry ${e.id} is inert: no keys, no secondary keys and not constant, so it can never fire`);
    if (e.position && !["before", "after"].includes(e.position)) errs.push(`dict entry ${e.id}: position must be before|after`);
  }

  if (verbose) {
    console.log(`stats: ${(w.stats || []).length} world + ${(p?.stats || []).length} persona`);
    console.log(`locations: ${(w.locations || []).length} | entities: ${(w.entities || []).length} | connections: ${(w.connections || []).length}`);
    console.log(`dictionaries: ${(w.dictionaries || []).length} (${(w.dictionaries || []).map((d) => (d.entries || []).length).join("+")} entries)`);
    console.log(`placeholders: ${(w.placeholders || []).length} | openings: ${(w.worldOverview?.openings || []).length} | statUpdates: ${(w.statUpdates || []).length}`);
    const nImg = (w.locations || []).filter((l) => l.images?.length).length + (w.entities || []).filter((e) => e.images?.length).length + (w.worldOverview?.thumbnail ? 1 : 0);
    console.log(`embedded media: ${nImg}`);
  }
  // script code scanner (upstream bench parity): unknown stat/body references
  // are app-fatal-class referential errors, so they gate here (and every
  // mutating command's post-condition runs through this same validate).
  errs.push(...scriptStaticScan(w).errs);
  // placeholder pin integrity (upstream bench parity): broken pins, unknown
  // chips, self-pins, pin/reference cycles and dangling value drills gate here.
  errs.push(...pinStaticScan(w).errs);
  // trait gate analysis (upstream bench parity): never-unlockable traits and
  // group min/defaults shortfalls gate here.
  errs.push(...traitGateScan(w).errs);
  // items / link validation (upstream bench parity): a used-up item that becomes
  // a missing item gates here.
  errs.push(...itemsScan(w).errs);
  // load format gate (U9): an unknown/malformed world format gates here.
  errs.push(...formatGate(w).errs);
  // tool import-shape gate: the app silently drops tools its import validator
  // rejects (missing emptyResult/offeredTo, unreadable handler, bad timing).
  const ts = toolScan(w);
  errs.push(...ts.errs);
  warns.push(...ts.warns);
  // dictionary entry validity (U10: upstream treats these as errors)
  for (const d of w.dictionaries || []) {
    for (const en of d.entries || []) {
      if (!en) continue;
      if (en.useRegex) {
        for (const k of en.key || []) {
          if (typeof k !== "string" || !k.trim()) continue;
          try { new RegExp(String(k), en.caseSensitive ? "" : "i"); }
          catch { errs.push(`dictionary-regex-invalid: dictionary ${d.id} entry ${en.id}: keyword "${k}" is not a valid regex`); }
        }
      }
      if (!en.constant && !(en.key || []).some(Boolean) && (en.secondaryKeys || []).some(Boolean)) {
        errs.push(`dictionary-secondary-without-primary: dictionary ${d.id} entry ${en.id} (${en.name}) has secondaryKeys but no primary key - it can never fire`);
      }
    }
  }
  return { errs, warns };
}

// ---------- YAML summary ----------

const yq = (v) => (typeof v === "string" ? JSON.stringify(v) : v === null || v === undefined ? "null" : String(v));
function yaml(obj, indent = 0) {
  const pad = "  ".repeat(indent);
  let out = "";
  if (Array.isArray(obj)) {
    for (const v of obj) {
      if (v && typeof v === "object") { out += pad + "-\n" + yaml(v, indent + 1); }
      else out += pad + "- " + yq(v) + "\n";
    }
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === "object") out += `${pad}${k}:\n` + yaml(v, indent + 1);
    else out += `${pad}${k}: ${yq(v)}\n`;
  }
  return out;
}

function summary(w) {
  const p = personaFirst(w);
  const s = {
    world: w.worldOverview?.name,
    version: w.version,
    author: w.worldOverview?.author || null,
    tags: w.worldOverview?.tags || [],
    stats: {
      world: (w.stats || []).map((x) => `${x.name} [${x.min}-${x.max}] start=${x.starting}${x.hidden ? " (hidden)" : ""} (${(x.descriptors || []).length} descriptors)`),
      persona: (p?.stats || []).map((x) => `${x.name} [${x.min}-${x.max}] start=${x.starting}${x.hidden ? " (hidden)" : ""} (${(x.descriptors || []).length} descriptors)`),
    },
    creation: (p?.traitGroups || []).map((g) => `${g.name} (${(p.traits || []).filter((t) => t.groupId === g.id).map((t) => t.name).join(" / ")})`),
    locations: (w.locations || []).map((l) => `${l.name}${l.parentId ? " (under " + (w.locations.find((x) => x.id === l.parentId)?.name || l.parentId) + ")" : ""}${l.isStarting ? " [start]" : ""}${l.images?.length ? " [img]" : ""}`),
    entities: (w.entities || []).map((e) => `${e.name}${e.customPersona ? " [player]" : e.persona === true ? " [persona option]" : ""}${e.images?.length ? " [img]" : ""}`),
    dictionaries: (w.dictionaries || []).map((d) => `${d.name}: ${(d.entries || []).filter((e) => e.constant).length} constant + ${(d.entries || []).filter((e) => !e.constant).length} keyed`),
    placeholders: (w.placeholders || []).map((x) => `${x.name} (${(x.values || []).length})`),
    openings: (w.worldOverview?.openings || []).map((o) => `${o.id} [${o.kind}] w=${w.worldOverview.openingWeights?.[o.id]}`),
    statUpdates: (w.statUpdates || []).map((x) => x.id),
    media: {
      thumbnail: !!w.worldOverview?.thumbnail,
      locations: (w.locations || []).filter((l) => l.images?.length).length,
      entities: (w.entities || []).filter((e) => e.images?.length).length,
    },
  };
  process.stdout.write(yaml(s));
}

// ---------- .env loading ----------
// Untracked .env files may live in the skill root and/or the current working
// directory. Precedence: CLI flags > real environment variables > .env (CWD wins
// over skill root) > built-in defaults. See .env.example.

function parseEnv(text) {
  const out = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    let k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if (k.startsWith("export ")) k = k.slice(7).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[k] = v;
  }
  return out;
}

const SKILL_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOTENV_FILES = [join(SKILL_ROOT, ".env"), join(process.cwd(), ".env")];
const DOTENV = {};
const DOTENV_LOADED = [];
for (const f of DOTENV_FILES) {
  if (existsSync(f)) {
    Object.assign(DOTENV, parseEnv(readFileSync(f, "utf8")));
    DOTENV_LOADED.push(f);
  }
}

// ---------- ComfyUI image pipeline ----------

const DEF = {
  comfy: process.env.FM_COMFY_URL || "http://127.0.0.1:8188",
  ckpt: process.env.FM_CKPT || "NoobAI-XL-v1.1.safetensors",
  steps: 30, cfg: 5, sampler: "dpmpp_2m",
  neg: "text, watermark, logo, signature, blurry, bad anatomy, extra fingers, deformed, lowres, 3d render, photorealistic, photo",
  style: ", anime style, cel shading, detailed face, cinematic lighting, high detail",
};

function txt2img(prompt, width, height, seed, d) {
  return {
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: d.ckpt } },
    "5": { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: prompt, clip: ["4", 1] } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: d.neg, clip: ["4", 1] } },
    "3": { class_type: "KSampler", inputs: { seed, steps: d.steps, cfg: d.cfg, sampler_name: d.sampler, scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: "fmworld", images: ["8", 0] } },
  };
}
function img2img(prompt, imgName, seed, d, denoise) {
  return {
    "10": { class_type: "LoadImage", inputs: { image: imgName } },
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: d.ckpt } },
    "8e": { class_type: "VAEEncode", inputs: { pixels: ["10", 0], vae: ["4", 2] } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: prompt, clip: ["4", 1] } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: d.neg, clip: ["4", 1] } },
    "3": { class_type: "KSampler", inputs: { seed, steps: d.steps, cfg: d.cfg, sampler_name: d.sampler, scheduler: "normal", denoise, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["8e", 0] } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: "fmworld", images: ["8", 0] } },
  };
}

async function genImages(w, flags) {
  const d = {
    ...DEF,
    comfy: f1(flags, "comfy") || process.env.FM_COMFY_URL || DOTENV.FM_COMFY_URL || DEF.comfy,
    ckpt: f1(flags, "ckpt") || process.env.FM_CKPT || DOTENV.FM_CKPT || DEF.ckpt,
  };
  const steps = Number(f1(flags, "steps") || d.steps), cfg = Number(f1(flags, "cfg") || d.cfg);
  const sampler = f1(flags, "sampler") || d.sampler;
  d.steps = steps; d.cfg = cfg; d.sampler = sampler;
  d.neg = f1(flags, "neg") || d.neg; d.style = f1(flags, "style") ?? d.style;
  const outdir = f1(flags, "outdir") || "fm-imgs";
  mkdirSync(outdir, { recursive: true });
  const seedBase = Number(f1(flags, "seed") || 1000);
  const denoise = Number(f1(flags, "denoise") || 0.55);
  const prompts = {}; (flags.prompt || []).forEach((s) => { const [k, ...r] = s.split("="); prompts[k] = r.join("="); });
  const refs = {}; (flags.ref || []).forEach((s) => { const [k, p] = s.split("="); refs[k] = p; });

  const targets = (f1(flags, "targets") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!targets.length) die("--targets required, e.g. thumbnail,loc:loc-hub,ent:guard");

  const jobs = [];
  targets.forEach((key, i) => {
    // Size follows the target kind, never the prompt override: portraits for
    // entities, landscapes for locations, square for the thumbnail.
    let size;
    if (key === "thumbnail") size = [1024, 1024];
    else if (key.startsWith("ent:")) size = [832, 1216];
    else if (key.startsWith("loc:")) size = [1216, 832];
    else die("unknown target key: " + key);
    let prompt = prompts[key];
    if (!prompt) {
      if (key === "thumbnail") prompt = (w.worldOverview?.description || "").split(". ")[0] + ". world key art";
      else prompt = (resolve(w, key).imageTags || resolve(w, key).name);
    }
    prompt += d.style;
    const ref = refs[key];
    jobs.push({ key, graph: ref ? img2img(prompt, ref, seedBase + i, d, denoise) : txt2img(prompt, size[0], size[1], seedBase + i, d), ref });
  });

  // upload refs
  for (const j of jobs) {
    if (!j.ref) continue;
    const buf = readFileSync(j.ref);
    const fd = new FormData();
    fd.append("image", new Blob([buf]), basename(j.ref));
    fd.append("type", "input"); fd.append("overwrite", "true");
    const r = await fetch(d.comfy + "/upload/image", { method: "POST", body: fd });
    if (!r.ok) die("upload failed for " + j.ref + ": " + (await r.text()));
    const jj = await r.json();
    j.graph["10"].inputs.image = jj.name;
  }

  const ids = {};
  for (const j of jobs) {
    const r = await fetch(d.comfy + "/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: j.graph, client_id: "fmworld" }) });
    const jj = await r.json();
    if (!r.ok || (jj.node_errors && Object.keys(jj.node_errors).length)) { console.error("queue fail", j.key, JSON.stringify(jj).slice(0, 300)); continue; }
    ids[j.key] = jj.prompt_id;
    console.log("queued", j.key, jj.prompt_id);
  }
  const deadline = Date.now() + 14 * 60 * 1000;
  const done = {};
  while (Object.keys(done).length < jobs.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 6000));
    for (const [key, pid] of Object.entries(ids)) {
      if (done[key]) continue;
      const h = await (await fetch(d.comfy + "/history/" + pid)).json();
      const e = h[pid];
      if (!e) continue;
      if (e.status?.status_str === "success") {
        const img = e.outputs?.["9"]?.images?.[0];
        if (!img) continue;
        const vr = await fetch(`${d.comfy}/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder || "")}&type=output`);
        const file = join(outdir, key.replace(/:/g, "_") + ".png");
        writeFileSync(file, Buffer.from(await vr.arrayBuffer()));
        done[key] = file;
        console.log("saved", key, "->", file);
      } else if (e.status?.status_str === "error") { done[key] = null; console.error("ERROR", key); }
    }
  }
  const missing = jobs.map((j) => j.key).filter((k) => !done[k]);
  console.log(missing.length ? "incomplete: " + missing.join(",") : "all generated");
}

function embedImages(w, flags) {
  const from = f1(flags, "from") || die("--from required");
  const map = {}; (f1(flags, "map") || "").split(",").filter(Boolean).forEach((s) => { const [k, v] = s.split("="); map[k] = v; });
  if (!Object.keys(map).length) die("--map required, e.g. thumbnail=thumbnail.webp,ent:guard=guard.webp");
  const quality = f1(flags, "quality") || "80";
  let n = 0;
  for (const [key, raw] of Object.entries(map)) {
    // value may carry a display name: FILE#Name (scripts resolve media by name)
    const hash = raw.indexOf("#");
    const file = hash < 0 ? raw : raw.slice(0, hash);
    const name = hash < 0 ? undefined : raw.slice(hash + 1);
    let src = join(from, file);
    if (!existsSync(src)) die("no such file: " + src);
    let data;
    if (src.endsWith(".png") || src.endsWith(".jpg") || src.endsWith(".jpeg")) {
      const webp = src.replace(/\.(png|jpe?g)$/i, ".webp");
      execFileSync("cwebp", ["-q", String(quality), "-quiet", src, "-o", webp]);
      src = webp;
    }
    if (!src.endsWith(".webp")) die("embed expects .webp or convertible png/jpg: " + src);
    const url = "data:image/webp;base64," + readFileSync(src).toString("base64");
    if (key === "thumbnail") {
      if (!w.worldOverview) die("world has no worldOverview - fix it before embedding");
      w.worldOverview.thumbnail = url;
    }
    else if (key.startsWith("loc:")) { const l = resolve(w, key); const im = { data: url, ...(name ? { name } : {}) }; if (flags.append) (l.images ||= []).push(im); else l.images = [im]; }
    else if (key.startsWith("ent:")) { const e = resolve(w, key); const im = { data: url, ...(name ? { name } : {}) }; if (flags.append) (e.images ||= []).push(im); else e.images = [im]; }
    else die("unknown embed key: " + key);
    n++;
  }
  console.log("embedded", n, "images");
}

// ---------- media-list normalization ----------
// The app resolves a script's media writes by NAME against worldOverview.mediaList
// (sandboxMediaOf builds the script registry from that list). A world whose images
// ride only on entity/location links carries no list, so every named media write
// fails at runtime ("The world has no image named X"). normalizeMedia maps each
// NAMED image to a stable media id, adds the registry entry, and rewrites the link
// to carry that mediaId so the link points at its entry. Existing entries are left
// untouched; the id is derived from the name, so re-runs map consistently.
const mediaIdForName = (name) =>
  `m-${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "media"}`;
function normalizeMedia(w) {
  const list = (w.worldOverview ||= {}).mediaList || (w.worldOverview.mediaList = {});
  const nodes = [];
  const push = (im, kind) => { if (im && typeof im === "object" && typeof im.name === "string" && im.name.trim()) nodes.push({ im, kind }); };
  for (const e of w.entities || []) for (const im of e.images || []) push(im, "image");
  for (const l of w.locations || []) for (const im of l.images || []) push(im, "image");
  for (const im of (w.worldOverview.openings || []).flatMap((o) => o.images || [])) push(im, "image");
  let added = 0, relinked = 0;
  for (const { im, kind } of nodes) {
    const name = im.name.trim();
    const id = mediaIdForName(name);
    if (!list[id]) {
      list[id] = typeof im.data === "string" ? { id, name, kind, data: im.data } : { id, name, kind };
      added++;
    }
    if (im.mediaId !== id) { im.mediaId = id; relinked++; }
  }
  return { added, relinked };
}

// ---------- standalone dictionary files ----------
// A Dictionary file is a reusable, world-independent lorebook asset in the
// app's importable form (formamorphKind: "dictionary"). Structure reference:
// the app's dictionary-file import (PRt) + a canonical exported book. Entries
// carry the core trigger/payload fields (id, name, key[], value, position);
// the app's NovelAI-lorebook compat fields (scanDepth, priority, extensions)
// are OPTIONAL - the app applies its own defaults when they are absent.

const DICT_KIND = "dictionary";
const DICT_FORMAT = 1;

function loadDict(path) {
  if (!existsSync(path)) die("no such file: " + path);
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { die("invalid JSON in " + path + ": " + e.message); }
}

function saveDict(path, d, { backup = true } = {}) {
  if (backup && existsSync(path)) copyFileSync(path, path + ".bak");
  writeFileSync(path, JSON.stringify(d, null, 2) + "\n");
}

function validateDict(d) {
  const errs = [], warns = [];
  if (!d || typeof d !== "object" || Array.isArray(d)) {
    errs.push("dictionary file must be a JSON object");
    return { errs, warns };
  }
  if (d.formamorphKind !== DICT_KIND) {
    errs.push(`formamorphKind must be "${DICT_KIND}" (got ${JSON.stringify(d.formamorphKind)}) - the app's dictionary import rejects other kinds`);
  }
  if (d.format === undefined) warns.push("format field missing (recommended: 1)");
  if (typeof d.name !== "string" || !d.name.trim()) errs.push("name must be a non-empty string");
  if (!Array.isArray(d.entries)) { errs.push("entries must be an array"); return { errs, warns }; }

  const seenIds = new Set();
  const seenKeys = new Map(); // lowercased keyword -> entry label
  d.entries.forEach((e, i) => {
    const at = `entry[${i}]${e && e.id ? " " + e.id : ""}`;
    if (!e || typeof e !== "object") { errs.push(`${at}: not an object`); return; }
    if (e.id !== undefined) {
      if (typeof e.id !== "string" || !e.id.trim()) errs.push(`${at}: id must be a non-empty string`);
      else if (seenIds.has(e.id)) errs.push(`${at}: duplicate entry id "${e.id}"`);
      else seenIds.add(e.id);
    }
    if (typeof e.name !== "string" || !e.name.trim()) warns.push(`${at}: name missing/empty (display-only, but set it)`);
    if (!Array.isArray(e.key)) errs.push(`${at}: key must be an array of strings`);
    else {
      const keys = e.key.filter((k) => typeof k === "string" && k.trim());
      if (keys.length !== e.key.length) errs.push(`${at}: every key must be a non-empty string`);
      if (keys.length === 0 && !e.constant) errs.push(`dictionary-entry-inert: ${at}: inert - empty key array and not constant, can never fire`);
      if (e.useRegex) {
        for (const k of keys) {
          try { new RegExp(String(k), e.caseSensitive ? "" : "i"); }
          catch { errs.push(`dictionary-regex-invalid: ${at}: keyword "${k}" is not a valid regex`); }
        }
      }
      for (const k of keys) {
        const lk = k.toLowerCase();
        if (seenKeys.has(lk)) warns.push(`${at}: keyword "${k}" is also used by ${seenKeys.get(lk)} (both fire on the same word)`);
        else seenKeys.set(lk, e.id || at);
      }
    }
    if (typeof e.value !== "string" || !e.value.trim()) warns.push(`${at}: value empty - nothing gets injected`);
    if (e.position !== undefined && !["before", "after"].includes(e.position)) errs.push(`${at}: position must be before|after`);
    if (e.secondaryKeys !== undefined && !Array.isArray(e.secondaryKeys)) errs.push(`${at}: secondaryKeys must be an array`);
  });
  return { errs, warns };
}

// world-embedded dictionary entry -> standalone dictionary entry. Keeps the
// trigger/payload core, maps the formamorph-native flags the standalone format
// also understands, and drops nothing the app would need.
function dictEntryFromWorld(e) {
  const out = { id: e.id, name: e.name, key: [...(e.key || [])], value: e.value, position: e.position || "after" };
  if (e.constant) out.constant = true;
  if (Array.isArray(e.secondaryKeys) && e.secondaryKeys.length) out.secondaryKeys = [...e.secondaryKeys];
  if (e.useRegex) out.useRegex = true;
  if (e.caseSensitive) out.caseSensitive = true;
  if (e.matchWholeWords) out.matchWholeWords = true;
  if (e.enabled === false) out.enabled = false;
  return out;
}

// ---------- main ----------

const [cmd, ...rest] = process.argv.slice(2);
const { pos, flags } = parseArgs(rest);
const file = pos[0];

const MUTATING = new Set(["patch", "add-stat", "add-group", "add-trait", "add-entry", "add-dict", "add-loc", "add-ent", "add-opening", "add-update", "embed", "compile", "migrate"]);

// Parse a JSON-valued flag with a clean failure (the CRUD commands' escape
// hatch for complex nested fields, e.g. --params-json / --handler-json).
function jsonFlag(name) {
  const raw = f1(flags, name);
  if (raw === undefined || raw === null) return undefined;
  try { return JSON.parse(raw); } catch (e) { die(`--${name} is not valid JSON: ${e.message}`); }
}

function mutate(fn) {
  const w = loadWorld(file);
  fn(w);
  const { errs } = validate(w);
  if (errs.length) { console.error("post-change validation failed:\n" + errs.join("\n")); process.exit(1); }
  saveWorld(file, w, { backup: !flags["no-backup"] });
  console.log("ok: " + basename(file) + " updated (backup at " + basename(file) + ".bak)");
}

// same contract for standalone dictionary files: mutate -> re-validate -> rolling .bak
function mutateDict(fn) {
  const d = loadDict(file);
  fn(d);
  const { errs } = validateDict(d);
  if (errs.length) { console.error("post-change validation failed:\n" + errs.join("\n")); process.exit(1); }
  saveDict(file, d, { backup: !flags["no-backup"] });
  console.log("ok: " + basename(file) + " updated (backup at " + basename(file) + ".bak)");
}

// ---------- src-vs-json divergence (diff) ----------
// The src/json drift class: json hand-edited without recompiling, or src
// edited without recompiling. compileWorld is pure (no writes), so diff can
// recompile in memory and compare against the on-disk json.
function diffTrees(a, b, prefix = "", out = []) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    const av = a ? a[k] : undefined;
    const bv = b ? b[k] : undefined;
    const at = `${prefix}${k}`;
    if (av === undefined) { out.push(`diff: ${at}: only in world json`); continue; }
    if (bv === undefined) { out.push(`diff: ${at}: only in src`); continue; }
    if (Array.isArray(av) && Array.isArray(bv)) {
      diffArrays(av, bv, at, out);
    } else if (JSON.stringify(av) !== JSON.stringify(bv)) {
      out.push(`diff: ${at}: differs`);
    }
  }
  return out;
}

function diffArrays(av, bv, at, out) {
  // node collections carry ids: match by id, then compare fields; order is
  // part of the contract (index.yaml / array order), so report order drift
  const idOf = (x) => (x && typeof x === "object" && x.id) ? x.id : null;
  const aIds = av.map(idOf);
  const bIds = bv.map(idOf);
  if (aIds.some((x) => x === null) || bIds.some((x) => x === null)) {
    if (JSON.stringify(av) !== JSON.stringify(bv)) out.push(`diff: ${at}: differs`);
    return;
  }
  if (JSON.stringify(aIds) !== JSON.stringify(bIds)) out.push(`diff: ${at}: order differs`);
  const bMap = new Map(bv.map((x) => [x.id, x]));
  const aMap = new Map(av.map((x) => [x.id, x]));
  for (const [id, node] of aMap) {
    if (!bMap.has(id)) { out.push(`diff: ${at}/${id}: only in src`); continue; }
    const fields = new Set([...Object.keys(node), ...Object.keys(bMap.get(id))]);
    for (const f of fields) {
      const x = node[f], y = bMap.get(id)[f];
      if (JSON.stringify(x) !== JSON.stringify(y)) {
        const fmt = (v) => {
          const s = JSON.stringify(v);
          return s.length > 60 ? s.slice(0, 57) + "..." : s;
        };
        out.push(`diff: ${at}/${id}: field ${f} differs (src ${fmt(x)} | json ${fmt(y)})`);
      }
    }
  }
  for (const id of bMap.keys()) {
    if (!aMap.has(id)) out.push(`diff: ${at}/${id}: only in world json`);
  }
}

// flat build.yaml reader (build.yaml is flat top-level "key: value" only)
function flatBuildYaml(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf(":");
    if (i < 0) continue;
    let v = t.slice(i + 1).trim();
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1);
    else if (v === "true") v = true;
    else if (v === "false") v = false;
    out[t.slice(0, i).trim()] = v;
  }
  return out;
}

// build.yaml stamp expectation for the sync gate. The displayed title
// (worldOverview.name) is stamped by the build from the build.yaml title
// template ({semver} substituted); a raw compile emits the clean base name.
// Returns:
//   null                        - no stamp config (no build.yaml beside the
//                                 json, or no title/semver keys): strict compare
//   { expected: <stamped name> } - the shipped name must equal this exactly
//   { malformed: <reason> }      - build.yaml present but unusable; gate fails
//                                  loudly instead of guessing
function stampExpectation(worldJsonPath) {
  const by = join(dirname(worldJsonPath), "build.yaml");
  if (!existsSync(by)) return null;
  const cfg = flatBuildYaml(readFileSync(by, "utf8"));
  if (cfg.title === undefined && cfg.semver === undefined) return null;
  if (typeof cfg.title !== "string" || !cfg.title.includes("{semver}")) {
    return { malformed: `build.yaml title template missing or without {semver} (found ${JSON.stringify(cfg.title ?? null)})` };
  }
  if (!/^\d+\.\d+\.\d+$/.test(String(cfg.semver ?? ""))) {
    return { malformed: `build.yaml semver is not X.Y.Z (found ${JSON.stringify(cfg.semver ?? null)})` };
  }
  return { expected: cfg.title.replaceAll("{semver}", String(cfg.semver)) };
}

// ---------- dictionary keyword hygiene (lint) ----------
// The lint-invisible class caught by manual review: a dictionary entry's `key`
// list is keyword matching surface, so a keyword repeated inside one book
// makes two entries compete for the same trigger (WARN), a keyword repeated
// across books or a keyword that is a substring of another is visible noise
// (INFO), and a shared book (same id in several worlds, e.g. the synced
// dict-kb) whose keyword sets drift across worlds loses parity (INFO, only
// checked when lint is given several world files).
function dictKeyHygiene(worlds, warns, infos) {
  const cap = (list, n) => (list.length > n ? list.slice(0, n).join(", ") + ` ...+${list.length - n}` : list.join(", "));
  worlds.forEach(({ name, w, extBooks }) => {
    const byKey = new Map(); // keyword -> [{book, ent}]
    for (const b of w.dictionaries || []) {
      for (const e of b.entries || []) {
        for (const k of e.key || []) {
          if (!byKey.has(k)) byKey.set(k, []);
          byKey.get(k).push({ book: b.id, ent: e.id });
        }
      }
    }
    // exact duplicates: same book = competing entries (warn);
    // across books = multi-book vocabulary overlap (info)
    for (const [k, hits] of byKey) {
      if (hits.length < 2) continue;
      const books = new Set(hits.map((h) => h.book));
      const where = hits.map((h) => `${h.book}/${h.ent}`).join(" + ");
      if (books.size === 1) {
        warns.push(`${name}: dict keyword "${k}" repeated inside book ${hits[0].book} (${where}) - entries compete for the trigger`);
      } else {
        // A collision involving an imported (external) book gates: the shared
        // book's vocabulary competes with the world's own entries. Local-vs-local
        // cross-book overlap stays info (vocabulary reuse, not a ship blocker).
        const extHit = extBooks && hits.find((h) => extBooks.has(h.book));
        if (extHit) {
          warns.push(`${name}: dict-key-collision: keyword "${k}" is claimed by ${where} - external book ${extBooks.get(extHit.book)} competes with the world's entries; rename or deconflict one side (the app fires one trigger per key)`);
        } else {
          infos.push(`${name}: dict keyword "${k}" appears in ${books.size} books (${where})`);
        }
      }
    }
    // substring clusters inside one book (matchWholeWords usually tames
    // these; visible so authors can rename or accept deliberately)
    const perBook = new Map();
    for (const [k, hits] of byKey) {
      const book = hits[0].book;
      if (!perBook.has(book)) perBook.set(book, []);
      perBook.get(book).push(k);
    }
    for (const [book, keys] of perBook) {
      const pairs = [];
      for (const a of keys) {
        for (const b of keys) {
          if (a !== b && a.length >= 5 && b.toLowerCase().includes(a.toLowerCase())) {
            pairs.push(`${a}~${b}`);
          }
        }
      }
      if (pairs.length) {
        infos.push(`${name}: book ${book} keyword substring cluster (${cap(pairs, 8)}) - rename or accept`);
      }
    }
  });
  // shared-book parity: same book id in several worlds must keep the same
  // keyword set, else a sync drift silently drops triggers per world
  if (worlds.length > 1) {
    for (const d of parityDrift(worlds)) {
      for (const wd of d.worlds) {
        if (wd.missing.length) {
          infos.push(`shared book ${d.book}: ${wd.name} missing ${wd.missing.length} keyword(s) vs union (${cap(wd.missing, 8)}) - sync drift`);
        }
      }
      for (const en of d.borrowed) {
        infos.push(`shared book ${d.book}: entry ${en.id} present in ${en.owners.join(", ")} only - borrowed, not drift`);
      }
    }
  }
}

// Shared-book keyword parity: for every book id present in several worlds,
// the keyword union and each world's missing list; entry-level detail feeds
// `fmworld kb-parity --repair`. Borrowed entries (present in some worlds
// only) are reported, never auto-repaired.
function parityDrift(worlds) {
  const books = new Map(); // book id -> Map(world file -> {name, entries: Map(entryId -> Set)})
  for (const { name, w, file } of worlds) {
    for (const b of w.dictionaries || []) {
      if (!books.has(b.id)) books.set(b.id, new Map());
      const per = new Map();
      for (const e of b.entries || []) per.set(e.id, new Set(e.key || []));
      books.get(b.id).set(file, { name, file, entries: per });
    }
  }
  const out = [];
  for (const [book, per] of books) {
    if (per.size < 2) continue;
    // keyed by PATH: two worlds may share a basename (tests do)
    const holders = new Map(); // entryId -> Map(file -> {name, keys})
    for (const { name, file, entries } of per.values()) {
      for (const [id, keys] of entries) {
        if (!holders.has(id)) holders.set(id, new Map());
        holders.get(id).set(file, { name, keys });
      }
    }
    // shared vocabulary = keywords of entries held by 2+ worlds; a borrowed
    // entry (one world only) is per-world content, not drift
    const shared = new Set();
    for (const h of holders.values()) {
      if (h.size < 2) continue;
      for (const { keys } of h.values()) for (const k of keys) shared.add(k);
    }
    const worldList = [];
    for (const { name, entries } of per.values()) {
      const keys = new Set([...entries.values()].flatMap((s) => [...s]));
      worldList.push({ name, keys, missing: [...shared].filter((k) => !keys.has(k)) });
    }
    const entries = [];
    const borrowed = [];
    for (const [id, h] of holders) {
      if (h.size >= 2) {
        entries.push({ id, union: new Set([...h.values()].flatMap((v) => [...v.keys])), holders: h });
      } else {
        borrowed.push({ id, owners: [...h.values()].map((v) => v.name) });
      }
    }
    out.push({ book, worlds: worldList, entries, borrowed });
  }
  return out;
}

// Repair shared-book drift through the sanctioned writer: edit the SOURCE
// yaml of the book in the lagging world, then recompile (validated, .bak).
function repairParity(worlds, drift) {
  for (const d of drift) {
    for (const en of d.entries) {
      if (en.holders.size < 2) continue; // borrowed entry: manual decision
      for (const [file, { name, keys }] of en.holders) {
        const missing = [...en.union].filter((k) => !keys.has(k));
        if (!missing.length) continue;
        const target = worlds.find((x) => x.file === file);
        const srcdir = join(dirname(target.file), "src");
        // split convention: folder collection <coll>/<node id>.yaml
        const bookPath = join(srcdir, "dictionaries", `${d.book}.yaml`);
        if (!existsSync(bookPath)) {
          console.error(`repair: ${name}: no source file for book ${d.book} - skipped`);
          continue;
        }
        const book = yamlRead(bookPath);
        const entry = (book.entries || []).find((e) => e.id === en.id);
        if (!entry) {
          console.error(`repair: ${name}: entry ${en.id} missing in source - skipped`);
          continue;
        }
        entry.key = [...(entry.key || []), ...missing];
        writeFileSync(bookPath, yamlDump(book));
        const world = compileWorld(srcdir, resolveDictsRoot(srcdir, f1(flags, "dicts")));
        const { errs } = validate(world);
        if (errs.length) {
          console.error(`repair: ${name}: recompiled world failed validation - NOT written:\n${errs.join("\n")}`);
          continue;
        }
        saveWorld(target.file, world, { backup: true });
        console.log(`repair: ${name}: ${d.book}/${en.id} += ${missing.length} keyword(s); recompiled + validated`);
      }
    }
  }
}

// ---------- world sources (split / compile) ----------
// Source-tree standards (schemas/source-tree.json + schemas/yamllint.yml in
// this repo): manifest values are path strings, folder collections carry an
// index.yaml whose order IS the array order, and sources never carry base64.
// `fmworld lint --sources <srcdir>` enforces them natively (zero deps).
function sourceTreeIssues(sdir) {
  const issues = [];
  const manPath = join(sdir, "world.yaml");
  if (!existsSync(manPath)) return [`source-tree: ${sdir} has no world.yaml - not a source tree`];
  const man = yamlRead(manPath);
  if (!man || typeof man !== "object" || Array.isArray(man)) {
    issues.push("source-tree: world.yaml must be a mapping");
    return issues;
  }
  for (const [key, ref] of Object.entries(man)) {
    if (typeof ref !== "string") {
      issues.push(`source-tree: world.yaml key "${key}" is not a path string - manifest values are paths or scalars`);
    }
  }
  for (const coll of FOLDER_COLLECTIONS) {
    const ref = man[coll];
    if (typeof ref !== "string") continue;
    const abs = join(sdir, ref);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    const idx = join(abs, "index.yaml");
    if (!existsSync(idx)) {
      issues.push(`source-tree: ${ref}/index.yaml missing - folder array order is the standard`);
      continue;
    }
    const ids = yamlRead(idx);
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) {
      issues.push(`source-tree: ${ref}/index.yaml must be a list of ids - array order is the standard`);
    }
  }
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
  for (const f of walk(sdir)) {
    if (!/\.ya?ml$/.test(f)) continue;
    if (/data:image\/[a-z]+;base64,/i.test(readFileSync(f, "utf8"))) {
      issues.push(`source-tree: ${f.slice(sdir.length + 1)} carries base64 - media is referenced by path in sources`);
    }
  }
  return issues;
}

// World content is authored as small YAML source files under
// worlds/<world>/src/ (public worlds repo) and compiled into the single world
// JSON the app imports; provenance sidecars stay private to the work area.
// Round-trip gate:
// split -> compile reproduces the input world BYTE-IDENTICALLY. Media is
// reference-by-path in the sources (base64 stays OUT of diffable files) and
// inlined at compile via the embed flow. Key order is preserved everywhere
// (manifest order = top-level order; per-folder index.yaml = array order) so the
// recompiled JSON matches byte-for-byte. See reference/SOURCE-FORMAT.md.

const YAML_OPTS = { lineWidth: 0 }; // no folding: block scalars must stay byte-exact
// collections authored as one YAML file each under system/
const SYSTEM_SINGLE = ["stats", "statGroups", "statUpdates", "options", "connections",
  "traits", "traitGroups", "entityGroups", "placeholders", "placeholderGroups"];
// collections authored as one file per node under <coll>/ + an index.yaml order
const FOLDER_COLLECTIONS = ["locations", "entities", "dictionaries"];

const yamlDump = (o) => YAML.stringify(o, YAML_OPTS);
const yamlRead = (p) => YAML.parse(readFileSync(p, "utf8"));
const isImageRef = (s) => typeof s === "string" && /\.(webp|png|jpe?g)$/i.test(s);
const isDataImage = (s) => typeof s === "string" && s.startsWith("data:image/");

// inline an image file to a data URL (embed flow: webp direct, png/jpg via cwebp)
function inlineImageFile(abs) {
  let src = abs;
  if (/\.(png|jpe?g)$/i.test(src)) {
    const webp = src.replace(/\.(png|jpe?g)$/i, ".webp");
    execFileSync("cwebp", ["-q", "80", "-quiet", src, "-o", webp]);
    src = webp;
  }
  if (!/\.webp$/i.test(src)) die("source image must be .webp or convertible png/jpg: " + src);
  return "data:image/webp;base64," + readFileSync(src).toString("base64");
}

// extract a data URL to an image file under <srcdir>/images; return the src-root-relative path
function extractImageDataUrl(dataUrl, srcdir, name) {
  const m = /^data:image\/(webp|png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) die(`image "${name}" is not a data:image URL`);
  const ext = m[1] === "jpeg" ? "jpg" : m[1];
  const rel = `images/${name}.${ext}`;
  mkdirSync(join(srcdir, "images"), { recursive: true });
  writeFileSync(join(srcdir, rel), Buffer.from(m[2], "base64"));
  return rel;
}

// resolve a source image entry (path string | {src,...} | {data}) to the compiled form
function inlineImageRef(img, srcdir) {
  if (typeof img === "string") return { data: inlineImageFile(join(srcdir, img)) };
  if (img && typeof img === "object" && typeof img.src === "string") {
    const { src, ...rest } = img;
    // data first, then provenance extras in source order: compiled-json key
    // order is {data, ...extras}, so split->compile stays byte-identical
    return { data: inlineImageFile(join(srcdir, src)), ...rest };
  }
  return img;
}

// ---------- external dictionaries (shared books) ----------
// A world's dictionaries index may declare shared books by file name:
// "external:<name>" resolves to <dictsRoot>/dictionaries/<name>.yaml, a book
// in the world-book shape ({id, name, enabled?, description?, entries}). The
// book inlines into the compiled world at its declared index position; the
// src-sync gate covers it like any other source. The shared dictionaries
// directory is the --dicts value (the folder holding the <name>.yaml books),
// else the repo-level dictionaries/ found by walking up from srcdir's parent
// for an ancestor carrying both dictionaries/ and worlds/ (the repo layout
// convention: worlds/<world>/src plus dictionaries/<name>.yaml at the root).

function bookShapeIssues(book, label) {
  const issues = [];
  if (!book || typeof book !== "object" || Array.isArray(book)) {
    issues.push(`${label}: must be a mapping`);
    return issues;
  }
  if (typeof book.id !== "string" || !book.id) issues.push(`${label}: carries no id`);
  if (!Array.isArray(book.entries)) {
    issues.push(`${label}: carries no entries array`);
    return issues;
  }
  book.entries.forEach((e, i) => {
    if (!e || typeof e !== "object") { issues.push(`${label}: entries[${i}] is not a mapping`); return; }
    if (typeof e.id !== "string" || !e.id) issues.push(`${label}: entries[${i}] carries no id`);
    if (e.key !== undefined && (!Array.isArray(e.key) || e.key.some((k) => typeof k !== "string"))) {
      issues.push(`${label}: entry ${typeof e.id === "string" ? e.id : i} key must be an array of strings`);
    }
  });
  return issues;
}

function readExternalBook(dictsDir, name, ctx) {
  const abs = join(dictsDir, `${name}.yaml`);
  if (!existsSync(abs)) die(`${ctx}: external dictionary "${name}" not found at ${abs}`);
  const book = yamlRead(abs);
  const issues = bookShapeIssues(book, `${ctx}: external dictionary "${name}"`);
  if (issues.length) die(issues.join("; "));
  return book;
}

// The external:<name> declarations of one world's dictionaries index, or null
// when the world has no index or declares none.
function externalDeclMap(srcdir) {
  const idx = join(srcdir, "dictionaries", "index.yaml");
  if (!existsSync(idx)) return null;
  const ids = yamlRead(idx);
  if (!Array.isArray(ids)) return null;
  const decls = ids
    .filter((x) => typeof x === "string" && x.startsWith("external:"))
    .map((x) => x.slice("external:".length));
  return decls.length ? decls : null;
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

function resolveDictsRoot(srcdir, explicit) {
  if (typeof explicit === "string") return pathResolve(explicit);
  let dir = dirname(pathResolve(srcdir));
  for (;;) {
    if (isDir(join(dir, "dictionaries")) && isDir(join(dir, "worlds"))) return join(dir, "dictionaries");
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function splitWorld(w, srcdir) {
  mkdirSync(srcdir, { recursive: true });
  mkdirSync(join(srcdir, "system"), { recursive: true });
  // 1. manifest: top-level key order preserved; values = scalar or source ref
  const manifest = {};
  for (const key of Object.keys(w)) {
    if (key === "worldOverview") manifest[key] = "system/overview.yaml";
    else if (FOLDER_COLLECTIONS.includes(key)) manifest[key] = key;
    else if (SYSTEM_SINGLE.includes(key)) manifest[key] = `system/${key}.yaml`;
    else manifest[key] = w[key]; // scalars: id, version, formamorphKind, format, appVersion, ...
  }
  writeFileSync(join(srcdir, "world.yaml"), yamlDump(manifest));
  // 2. system single-file collections
  for (const key of SYSTEM_SINGLE) {
    if (w[key] !== undefined) writeFileSync(join(srcdir, "system", key + ".yaml"), yamlDump(w[key]));
  }
  // 3. worldOverview: prose stays as YAML block scalars; thumbnail -> image ref
  if (w.worldOverview && typeof w.worldOverview === "object") {
    const ov = structuredClone(w.worldOverview);
    if (isDataImage(ov.thumbnail)) ov.thumbnail = extractImageDataUrl(ov.thumbnail, srcdir, "thumbnail");
    writeFileSync(join(srcdir, "system/overview.yaml"), yamlDump(ov));
  }
  // 4. folder collections: per-node files + index.yaml preserving array order
  for (const coll of FOLDER_COLLECTIONS) {
    const arr = w[coll];
    if (!Array.isArray(arr)) continue;
    mkdirSync(join(srcdir, coll), { recursive: true });
    // Dictionaries: an existing index may declare shared books as
    // "external:<name>". The declaration survives a re-split by position
    // (index order IS array order), and no copy of the shared book is ever
    // written into the world (no per-world copies); a stale local file from
    // before the declaration is removed. A fresh split bootstraps every book
    // as a local file - externality is a src-side authoring declaration.
    const prev = coll === "dictionaries" && existsSync(join(srcdir, coll, "index.yaml"))
      ? yamlRead(join(srcdir, coll, "index.yaml")) : null;
    const markers = arr.map((n, i) => (Array.isArray(prev) && typeof prev[i] === "string" && prev[i].startsWith("external:") ? prev[i] : null));
    writeFileSync(join(srcdir, coll, "index.yaml"), yamlDump(arr.map((n, i) => markers[i] || n.id)));
    arr.forEach((node, i) => {
      if (markers[i]) {
        const stale = join(srcdir, coll, `${node.id}.yaml`);
        if (existsSync(stale)) unlinkSync(stale);
        return;
      }
      const nc = structuredClone(node);
      if (Array.isArray(nc.images)) {
        // extra entry fields (tags/usage + future provenance) ride
        // through split as {src, ...extras}; bare entries stay bare paths
        nc.images = nc.images.map((img, j) => {
          if (img && typeof img === "object" && isDataImage(img.data)) {
            const rel = extractImageDataUrl(img.data, srcdir, `${node.id}-${j}`);
            const { data, ...extras } = img;
            return Object.keys(extras).length ? { src: rel, ...extras } : rel;
          }
          if (isDataImage(img)) {
            // raw-string data URLs are a corrupt compiled form; normalize to a
            // path ref so sources never carry inline data URLs
            console.error(`split: ${node.id} images[${j}] is a raw data-URL; normalized to path ref`);
            return extractImageDataUrl(img, srcdir, `${node.id}-${j}`);
          }
          return img;
        });
      }
      writeFileSync(join(srcdir, coll, `${node.id}.yaml`), yamlDump(nc));
    });
  }
}

// Persona traitGroups DRY convention (vmaids pattern): entity traitGroups may
// carry bare string ids that reference world-level traitGroups definitions.
// The app's import maps over entity traitGroups and evaluates
// `'placeholderPins' in element`, which throws a TypeError on a bare string
// ("Cannot use 'in' operator to search for 'placeholderPins' in tg-vessel",
// app 3.11.1) and the world fails to import. Compile resolves string refs
// against world.traitGroups and emits full group objects; worlds that inline
// the objects in src (softlock/road pattern) pass through untouched.
function resolveTraitGroupRefs(world) {
  const defs = new Map((world.traitGroups || []).map((g) => [g.id, g]));
  for (const e of world.entities || []) {
    if (!Array.isArray(e.traitGroups)) continue;
    e.traitGroups = e.traitGroups.map((g) => {
      if (typeof g !== "string") return g;
      const def = defs.get(g);
      if (!def) die(`entity ${e.id}: traitGroups reference "${g}" matches no world-level traitGroup`);
      return structuredClone(def);
    });
  }
  return world;
}

// Every trait row in a world: top-level definitions, embedded entity rows, and
// the defensive group/item sites. The app's schema requires each row to carry a
// modifiers array; the app's trait engine reads it without a guard.
function traitRowsOf(w) {
  return [
    ...(w.traits || []),
    ...(w.entities || []).flatMap((e) => e.traits || []),
    ...(w.entityGroups || []).flatMap((g) => g.traits || []),
    ...(w.items || []).flatMap((it) => it.traits || []),
  ];
}

// App-compat (3.11.1): guarantee every trait row carries a modifiers array. Src
// rows sometimes carry a non-schema `mods` key instead (the app reads
// `modifiers` only); the row is normalized to an empty array (empty = no
// effects) so the compiled world stays schema-valid. The dead `mods` data is
// left untouched - lint surfaces it.
function normalizeTraitModifiers(world) {
  for (const t of traitRowsOf(world)) {
    if (t && typeof t === "object" && !Array.isArray(t.modifiers)) t.modifiers = [];
  }
  return world;
}

// Semantic-ish compare for dotted "x.y.z" meta fields: true when a < b.
function versionLessThan(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0;
  }
  return false;
}

function compileWorld(srcdir, dictsRoot) {
  const manifestPath = join(srcdir, "world.yaml");
  if (!existsSync(manifestPath)) die(`no world.yaml under ${srcdir} (run split first?)`);
  const manifest = yamlRead(manifestPath);
  if (!manifest || typeof manifest !== "object") die("world.yaml must be a mapping");
  const world = {};
  for (const [key, ref] of Object.entries(manifest)) { // order preserved
    if (typeof ref !== "string") { world[key] = ref; continue; } // scalar
    const abs = join(srcdir, ref);
    if (ref.endsWith(".yaml") && existsSync(abs) && statSync(abs).isFile()) {
      const node = yamlRead(abs);
      if (key === "worldOverview" && node && typeof node === "object" && isImageRef(node.thumbnail)) {
        node.thumbnail = inlineImageFile(join(srcdir, node.thumbnail));
      }
      world[key] = node;
    } else if (existsSync(abs) && statSync(abs).isDirectory()) {
      const ids = yamlRead(join(abs, "index.yaml")) || [];
      world[key] = ids.map((id) => {
        if (key === "dictionaries" && typeof id === "string" && id.startsWith("external:")) {
          if (!dictsRoot) {
            die(`dictionary index declares ${id} but no shared dictionaries directory resolved - pass --dicts <dir> (the folder holding the <name>.yaml books) or run inside the repo (a worlds/ sibling of dictionaries/)`);
          }
          return readExternalBook(dictsRoot, id.slice("external:".length), "compile");
        }
        const node = yamlRead(join(abs, `${id}.yaml`));
        if (node && Array.isArray(node.images)) node.images = node.images.map((img) => inlineImageRef(img, srcdir));
        return node;
      });
    } else {
      world[key] = ref; // scalar string
    }
  }
  normalizeTraitModifiers(world);
  return resolveTraitGroupRefs(world);
}

function serializeWorld(w) { return JSON.stringify(w, null, 2) + "\n"; }

// newest mtime under a directory (recursive)
function newestMtime(dir) {
  let max = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) max = Math.max(max, newestMtime(p));
    else max = Math.max(max, statSync(p).mtimeMs);
  }
  return max;
}

switch (cmd) {
  case "avatar-check": {
    const vrmFile = pos[1];
    if (!vrmFile) die("usage: fmworld avatar-check <world.json> <avatar.vrm>");
    const w = loadWorld(file);
    let names = null;
    try { names = vrmBodySliderNames(readFileSync(vrmFile).toString("base64")); } catch { names = null; }
    if (!names) {
      console.log("warn: unparseable GLB or no Body node in " + vrmFile + " - name check skipped");
      break;
    }
    const canon = new Set([...names].map(morphCanon));
    const errs = [];
    let n = 0;
    for (const s of allStats(w)) {
      for (const b of s.morphBindings || []) {
        if (!b || typeof b.name !== "string" || !b.name) continue;
        n++;
        if (!canon.has(morphCanon(b.name))) {
          errs.push(`stat ${s.id}: morph binding "${b.name}" matches no Body slider in ${basename(vrmFile)} - the editor shows "Not on this model"; sliders: ${[...names].join(", ")}`);
        }
      }
    }
    if (errs.length) { console.error("ERRORS:\n" + errs.join("\n")); process.exit(1); }
    console.log(`ok: ${n} morph binding names resolve against ${basename(vrmFile)} (${names.size} Body sliders)`);
    break;
  }
  case "validate": {
    const w = loadWorld(file);
    const { errs, warns } = validate(w, { verbose: flags.verbose === true });
    warns.forEach((x) => console.log("warn: " + x));
    if (errs.length) { console.error("ERRORS:\n" + errs.join("\n")); process.exit(1); }
    console.log("valid: " + file);
    break;
  }
  case "summary": summary(loadWorld(file)); break;
  case "show": {
    if (!pos[1]) die("usage: fmworld show <file> <selector>");
    console.log(JSON.stringify(stripMedia(resolve(loadWorld(file), pos[1])), null, 2));
    break;
  }
  case "patch": {
    if (pos.length < 3) die("usage: fmworld patch <file> <selector> <field> --search S --replace R [--dry]");
    const [sel, field] = pos.slice(1);
    const search = f1(flags, "search") ?? die("--search required");
    const repl = f1(flags, "replace") ?? die("--replace required");
    const applyPatch = (w) => {
      const node = resolve(w, sel);
      const cur = node[field];
      if (typeof cur !== "string") die(`field ${field} on ${sel} is not a string`);
      const i = cur.indexOf(search);
      if (i === -1) die("search string not found in " + sel + "." + field);
      if (cur.indexOf(search, i + 1) !== -1) die("search string not unique in " + sel + "." + field);
      return { node, next: cur.slice(0, i) + repl + cur.slice(i + search.length) };
    };
    if (flags.dry) { console.log(JSON.stringify(applyPatch(loadWorld(file)).next)); break; }
    mutate((w) => { const r = applyPatch(w); r.node[field] = r.next; });
    break;
  }
  case "add-stat": {
    mutate((w) => {
      const where = f1(flags, "where") || "persona";
      const target = where === "persona" ? personaOf(w) : w;
      (target.stats ||= []);
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      if ((target.stats || []).some((s) => s.id === id)) die("stat id exists: " + id);
      const st = {
        id, name: f1(flags, "name"), type: "number",
        description: f1(flags, "desc") || "",
        min: Number(f1(flags, "min") ?? 0), max: Number(f1(flags, "max") ?? 100),
        value: Number(f1(flags, "starting") ?? 0), starting: Number(f1(flags, "starting") ?? 0),
        regen: Number(f1(flags, "regen") ?? 0), thresholdUnit: f1(flags, "unit") || "percent",
        descriptors: (f1(flags, "descriptors") || "").split(";").filter(Boolean).map((pair, i) => {
          const [t, ...txt] = pair.split(":");
          return { id: id + "-d" + i, threshold: Number(t), description: txt.join(":") };
        }),
      };
      const morphSpec = f1(flags, "morph");
      if (morphSpec) {
        st.morphBindings = morphSpec.split(",").map((part, i) => {
          const ci = part.indexOf(":");
          const name = (ci === -1 ? part : part.slice(0, ci)).trim();
          const by = ci === -1 ? undefined : part.slice(ci + 1).trim();
          if (!name) die(`--morph entry ${i + 1} has no slider name`);
          const b = { name };
          if (by !== undefined && by !== "") {
            const n = Number(by);
            if (!Number.isFinite(n)) die(`--morph entry ${i + 1}: by "${by}" is not a number`);
            b.by = n;
          }
          return b;
        });
      }
      if (f1(flags, "hidden")) st.hidden = true;
      if (st.value !== st.starting) st.value = st.starting;
      target.stats.push(st);
    });
    break;
  }
  case "add-group": {
    mutate((w) => {
      const p = personaOf(w);
      (p.traitGroups ||= []);
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      p.traitGroups.push({
        id, name: f1(flags, "name"), parentId: null, order: Number(f1(flags, "order") ?? p.traitGroups.length),
        playerDescription: f1(flags, "desc") || "", aiDescription: f1(flags, "ai-desc") || "",
        maxPicks: Number(f1(flags, "max-picks") ?? 1), minPicks: Number(f1(flags, "min-picks") ?? 0),
      });
    });
    break;
  }
  case "set-group": {
    if (!pos[1]) die("usage: fmworld set-group <file> <groupId> [--min-picks N] [--max-picks N] [--desc D] [--ai-desc D]");
    mutate((w) => {
      const g = resolve(w, "group:" + pos[1]);
      if (flags["min-picks"]) g.minPicks = Number(f1(flags, "min-picks"));
      if (flags["max-picks"]) g.maxPicks = Number(f1(flags, "max-picks"));
      if (flags.desc) g.playerDescription = f1(flags, "desc");
      if (flags["ai-desc"]) g.aiDescription = f1(flags, "ai-desc");
    });
    break;
  }
  case "add-trait": {
    mutate((w) => {
      const p = personaOf(w);
      const gid = f1(flags, "group") || die("--group required");
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      const t = {
        id, name: f1(flags, "name"), groupId: gid, order: Number(f1(flags, "order") ?? (p.traits || []).length),
        playerDescription: f1(flags, "desc") || "", aiDescription: f1(flags, "ai-desc") || "", modifiers: [],
      };
      if (f1(flags, "default")) t.isDefault = true;
      (f1(flags, "mods") || "").split(",").filter(Boolean).forEach((m, i) => {
        const [statId, facet, amount] = m.split(":");
        t.modifiers.push({ id: `${id}-${i}`, kind: "stat", statId, facet, amount: Number(amount) });
      });
      (p.traits ||= []).push(t);
    });
    break;
  }
  case "add-dict": {
    mutate((w) => {
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      (w.dictionaries ||= []).push({ id, name: f1(flags, "name"), enabled: true, description: f1(flags, "desc") || "", thumbnail: null, entries: [] });
    });
    break;
  }
  case "add-entry": {
    mutate((w) => {
      const book = resolve(w, "dict:" + (f1(flags, "dict") || die("--dict required")));
      (book.entries ||= []);
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      book.entries.push({
        id, enabled: true, name: f1(flags, "name"),
        key: (f1(flags, "keys") || "").split(",").map((s) => s.trim()).filter(Boolean),
        value: f1(flags, "value") || die("--value required"),
        constant: f1(flags, "constant") === true || flags.constant === true,
        position: f1(flags, "position") || "before",
      });
      const sk = (f1(flags, "secondary-keys") || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (sk.length) book.entries[book.entries.length - 1].secondaryKeys = sk;
    });
    break;
  }
  case "add-loc": {
    mutate((w) => {
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      const l = {
        id, name: f1(flags, "name"),
        playerDescription: f1(flags, "player-desc") || "", aiDescription: f1(flags, "ai-desc") || "", aiSummary: f1(flags, "ai-summary") || "",
        images: [], imageTags: f1(flags, "tags") || "", ambientSound: null,
        canvasPosition: { x: Number(f1(flags, "x") ?? 0), y: Number(f1(flags, "y") ?? 0) },
      };
      const parent = f1(flags, "parent");
      if (parent) l.parentId = parent;
      if (f1(flags, "start")) l.isStarting = true;
      (w.locations ||= []).push(l);
    });
    break;
  }
  case "add-ent": {
    mutate((w) => {
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      const e = {
        id, name: f1(flags, "name"), type: f1(flags, "type") || "Person", kind: "unique",
        playerDescription: f1(flags, "player-desc") || "", aiDescription: f1(flags, "ai-desc") || "", aiSummary: f1(flags, "ai-summary") || "",
        imageTags: f1(flags, "tags") || "", sound: null, model: null,
      };
      if (f1(flags, "aliases")) e.aliases = f1(flags, "aliases").split(",").map((s) => s.trim());
      const qColor = f1(flags, "quote-color");
      if (qColor && qColor !== "auto") e.quoteColor = qColor;
      const vp = f1(flags, "vrm-pick");
      if (vp) {
        if (vp === "default") e.vrmPick = { kind: "default" };
        else if (vp.startsWith("world:")) {
          const vid = vp.slice("world:".length);
          if (!vid) die("--vrm-pick world: requires an id");
          e.vrmPick = { kind: "world", id: vid };
        } else if (vp.startsWith("library:")) {
          const vid = vp.slice("library:".length);
          if (!vid) die("--vrm-pick library: requires an id");
          e.vrmPick = { kind: "library", id: vid };
        } else {
          die('--vrm-pick must be "default", "world:<id>", or "library:<id>"');
        }
      }
      if (f1(flags, "persona")) { e.customPersona = true; e.stats ||= []; e.traitGroups ||= []; e.traits ||= []; }
      const at = f1(flags, "at");
      if (at) { const loc = resolve(w, "loc:" + at); ensureStayRoutine(e, loc.id, loc.name); }
      (w.entities ||= []).push(e);
    });
    break;
  }
  case "add-opening": {
    mutate((w) => {
      const id = f1(flags, "id") || slug(f1(flags, "text") || die("--text required")).slice(0, 40);
      if (!w.worldOverview) die("world has no worldOverview - fix it before adding openings");
      (w.worldOverview.openings ||= []).push({ id, kind: f1(flags, "kind") || "narration", text: f1(flags, "text") || die("--text required") });
      (w.worldOverview.openingWeights ||= {})[id] = Number(f1(flags, "weight") ?? 1);
    });
    break;
  }
  case "add-update": {
    mutate((w) => {
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      (w.statUpdates ||= []).push({ id, name: f1(flags, "name"), prompt: f1(flags, "prompt") || die("--prompt required"), stats: (f1(flags, "stats") || "").split(",").map((s) => s.trim()).filter(Boolean), messageHistory: [] });
    });
    break;
  }
  case "scaffold": {
    const out = file || die("usage: fmworld scaffold <outfile> --name NAME");
    if (existsSync(out)) die("refusing to overwrite: " + out);
    const name = f1(flags, "name") || die("--name required");
    const w = {
      id: slug(name), version: "3.12.0", appVersion: "3.12.0",
      worldOverview: {
        name, description: f1(flags, "desc") || "", author: f1(flags, "author") || "",
        thumbnail: null, bgm: null, systemPrompt: "You are the narrator and game engine of this world. Narrate in second person, present tense. Keep player agency sacred.",
        tags: [], readme: "", introReadme: "", openings: [], openingWeights: {},
      },
      stats: [],
      locations: [{ id: "loc-start", name: "Starting Location", playerDescription: "", aiDescription: "", aiSummary: "", images: [], imageTags: "", ambientSound: null, canvasPosition: { x: 0, y: 0 }, isStarting: true }],
      connections: [],
      entities: [{ id: "pc-player", name: "Player", type: "Person", kind: "unique", customPersona: true, playerDescription: "", aiDescription: "{{char}} is the player character.", aiSummary: "The player.", imageTags: "", sound: null, model: null, stats: [], traitGroups: [], traits: [] }],
      traits: [], traitGroups: [], statUpdates: [], dictionaries: [], placeholders: [],
    };
    const { errs } = validate(w);
    if (errs.length) die("scaffold failed validation: " + errs.join("; "));
    writeFileSync(out, JSON.stringify(w, null, 2) + "\n");
    console.log("scaffolded " + out);
    break;
  }
  case "edit": {
    if (!pos[1]) die("usage: fmworld edit <file> <selector> [--set k=v ...] [--set-json k=json] [--unset k ...]");
    mutate((w) => {
      const node = resolve(w, pos[1]);
      for (const kv of flags.set || []) {
        const [k, ...r] = kv.split("=");
        let val; try { val = JSON.parse(r.join("=")); } catch { val = r.join("="); }
        node[k] = val;
      }
      for (const kv of flags["set-json"] || []) {
        const [k, ...r] = kv.split("=");
        node[k] = JSON.parse(r.join("="));
      }
      for (const k of flags.unset || []) delete node[k];
    });
    break;
  }
  case "rm": {
    if (!pos[1]) die("usage: fmworld rm <file> <selector> [--cascade]");
    const cascade = flags.cascade === true;
    mutate((w) => {
      const [kind, id] = pos[1].split(":");
      if (kind === "stat") {
        const name = allStats(w).find((s) => s.id === id)?.name;
        const p = personaOf(w);
        for (const arr of [w.stats, p.stats]) {
          const i = (arr || []).findIndex((s) => s.id === id);
          if (i >= 0) { arr.splice(i, 1); break; }
        }
        for (const t of p.traits || []) t.modifiers = (t.modifiers || []).filter((m) => m.statId !== id);
        for (const su of w.statUpdates || []) if (name) su.stats = (su.stats || []).filter((n) => n !== name);
      } else if (kind === "loc") {
        const l = resolve(w, pos[1]);
        if (l.isStarting) die("location is the starting point — give another location isStarting first");
        w.locations = w.locations.filter((x) => x.id !== id);
        w.connections = (w.connections || []).filter((c) => c.a !== id && c.b !== id);
        for (const ch of w.locations) if (ch.parentId === id) { if (l.parentId) ch.parentId = l.parentId; else delete ch.parentId; }
      } else if (kind === "ent") {
        const e = resolve(w, pos[1]);
        if (e.customPersona) die("cannot remove the customPersona entity");
        w.entities = w.entities.filter((x) => x.id !== id);
        for (const l of w.locations || []) if (Array.isArray(l.entities)) l.entities = l.entities.filter((x) => x !== id);
      } else if (kind === "trait") {
        const p = personaOf(w); p.traits = (p.traits || []).filter((t) => t.id !== id);
      } else if (kind === "group") {
        const p = personaOf(w);
        const n = (p.traits || []).filter((t) => t.groupId === id).length;
        if (n && !cascade) die(`group ${id} has ${n} traits — re-run with --cascade to remove them too`);
        if (cascade) p.traits = (p.traits || []).filter((t) => t.groupId !== id);
        p.traitGroups = (p.traitGroups || []).filter((g) => g.id !== id);
      } else if (kind === "dict") {
        w.dictionaries = (w.dictionaries || []).filter((d) => d.id !== id);
      } else if (kind === "entry") {
        for (const d of w.dictionaries || []) d.entries = (d.entries || []).filter((e) => e.id !== id);
      } else if (kind === "opening") {
        w.worldOverview.openings = (w.worldOverview?.openings || []).filter((o) => o.id !== id);
        delete (w.worldOverview?.openingWeights || {})[id];
      } else if (kind === "update") {
        w.statUpdates = (w.statUpdates || []).filter((s) => s.id !== id);
      } else if (kind === "placeholder") {
        w.placeholders = (w.placeholders || []).filter((p) => p.id !== id);
      } else if (kind === "phval") {
        for (const p of w.placeholders || []) p.values = (p.values || []).filter((v) => v.id !== id);
      } else if (kind === "conn") {
        w.connections = (w.connections || []).filter((c) => c.id !== id);
      } else if (kind === "tool") {
        w.tools = (w.tools || []).filter((x) => x.id !== id);
      } else if (kind === "script") {
        w.scripts = (w.scripts || []).filter((x) => x.id !== id);
      } else if (kind === "item") {
        w.items = (w.items || []).filter((x) => x.id !== id);
      } else if (kind === "effect") {
        w.effects = (w.effects || []).filter((x) => x.id !== id);
      } else if (kind === "option") {
        w.options = (w.options || []).filter((x) => x.id !== id);
      } else die("cannot rm selector kind: " + kind);
    });
    break;
  }
  case "add-connection": {
    mutate((w) => {
      const a = f1(flags, "a") || die("--a required");
      const b = f1(flags, "b") || die("--b required");
      const id = f1(flags, "id") || `conn-${slug(a)}-${slug(b)}`;
      (w.connections ||= []).push({
        id, a, b,
        aToB: { hint: f1(flags, "hint-a") || "" }, bToA: { hint: f1(flags, "hint-b") || "" },
      });
    });
    break;
  }
  case "add-placeholder": {
    mutate((w) => {
      const id = f1(flags, "id") || slug(f1(flags, "name") || die("--name required"));
      (w.placeholders ||= []).push({ id, name: f1(flags, "name"), values: [] });
    });
    break;
  }
  case "add-phvalue": {
    mutate((w) => {
      const ph = resolve(w, "placeholder:" + (f1(flags, "ph") || die("--ph required")));
      (ph.values ||= []).push({ id: f1(flags, "id") || uuid(), text: f1(flags, "text") || die("--text required") });
    });
    break;
  }
  // --- CRUD for the tools/scripts/items/effects/options surfaces (U7) ---
  // Read (show) and update (edit) already work via the selector map; these add
  // create. Every write goes through mutate() (post-condition validate,
  // fail-closed), so a node that would make the json invalid is rejected.
  case "add-tool": {
    mutate((w) => {
      const name = f1(flags, "name") || die("--name required");
      const id = f1(flags, "id") || slug(name);
      if ((w.tools || []).some((t) => t.id === id)) die("tool id exists: " + id);
      let handler;
      if (jsonFlag("handler-json")) {
        handler = jsonFlag("handler-json");
      } else {
        const code = f1(flags, "code") || die("--code or --handler-json required");
        handler = { kind: "script", timing: f1(flags, "handler-timing") || "call", code };
        const reply = f1(flags, "handler-reply");
        if (reply) handler.reply = reply;
      }
      (w.tools ||= []).push({
        id, name,
        description: f1(flags, "desc") || "",
        params: jsonFlag("params-json") || [],
        handler,
        emptyResult: f1(flags, "empty-result") || "",
        offeredTo: (f1(flags, "offered-to") || "narration").split(",").map((s) => s.trim()).filter(Boolean),
      });
    });
    break;
  }
  case "add-script": {
    mutate((w) => {
      const timing = f1(flags, "timing") || die("--timing required");
      const code = f1(flags, "code") || die("--code required");
      const name = f1(flags, "name");
      const id = f1(flags, "id") || slug(name || "script") || `script-${(w.scripts || []).length}`;
      if ((w.scripts || []).some((s) => s.id === id)) die("script id exists: " + id);
      const sc = { id, timing, code };
      if (name) sc.name = name;
      const order = f1(flags, "order");
      if (order !== undefined && order !== null) sc.order = Number(order);
      (w.scripts ||= []).push(sc);
    });
    break;
  }
  case "add-item": {
    mutate((w) => {
      const name = f1(flags, "name") || die("--name required");
      const id = f1(flags, "id") || slug(name);
      if ((w.items || []).some((x) => x.id === id)) die("item id exists: " + id);
      const it = { id, name };
      const desc = f1(flags, "desc"); if (desc !== undefined && desc !== null) it.playerDescription = desc;
      const aid = f1(flags, "ai-desc"); if (aid !== undefined && aid !== null) it.aiDescription = aid;
      const asum = f1(flags, "ai-summary"); if (asum !== undefined && asum !== null) it.aiSummary = asum;
      (w.items ||= []).push(it);
    });
    break;
  }
  case "add-effect": {
    mutate((w) => {
      const name = f1(flags, "name") || die("--name required");
      const id = f1(flags, "id") || slug(name);
      if ((w.effects || []).some((x) => x.id === id)) die("effect id exists: " + id);
      const dur = f1(flags, "duration") || "instant";
      let duration;
      if (dur === "permanent") duration = { kind: "permanent" };
      else if (dur.startsWith("time:")) duration = { kind: "time", hours: Number(dur.slice(5)) };
      else duration = { kind: "instant" };
      (w.effects ||= []).push({
        id, name,
        description: f1(flags, "desc") || "",
        duration,
        modifiers: jsonFlag("modifiers-json") || [],
      });
    });
    break;
  }
  case "add-option": {
    mutate((w) => {
      const name = f1(flags, "name") || die("--name required");
      const id = f1(flags, "id") || slug(name);
      if ((w.options || []).some((x) => x.id === id)) die("option id exists: " + id);
      let opt;
      if (jsonFlag("option-json")) {
        opt = jsonFlag("option-json");
        if (!opt.id) opt.id = id;
      } else {
        const type = f1(flags, "type") || "boolean";
        if (type !== "boolean") die("only --type boolean is flag-buildable; use --option-json for choice/number options");
        opt = {
          id, name,
          type: "boolean",
          default: f1(flags, "default") === "true",
          shownToPlayer: true,
          midGame: flags["mid-game"] === true,
        };
        const desc = f1(flags, "desc"); if (desc !== undefined && desc !== null) opt.playerDescription = desc;
      }
      (w.options ||= []).push(opt);
    });
    break;
  }
  case "config": {
    const source = (envName, flagName) =>
      flags[flagName] ? "flag" : process.env[envName] ? "environment" : DOTENV[envName] ? ".env" : "default";
    const rows = [
      ["comfy", f1(flags, "comfy") || process.env.FM_COMFY_URL || DOTENV.FM_COMFY_URL || DEF.comfy, source("FM_COMFY_URL", "comfy")],
      ["ckpt", f1(flags, "ckpt") || process.env.FM_CKPT || DOTENV.FM_CKPT || DEF.ckpt, source("FM_CKPT", "ckpt")],
      ["steps", String(DEF.steps), "default"],
      ["cfg", String(DEF.cfg), "default"],
      ["sampler", DEF.sampler, "default"],
    ];
    for (const [k, v, s] of rows) console.log(`${k.padEnd(8)} ${v}  (${s})`);
    console.log("dotenv   " + (DOTENV_LOADED.length ? DOTENV_LOADED.join(", ") : "none loaded"));
    break;
  }
  case "place": {
    if (pos.length < 2) die("usage: fmworld place <file> <ent:selector> --at <locId> | --remove");
    const at = f1(flags, "at");
    const remove = flags.remove === true;
    if (!remove && !at) die("--at <locId> or --remove required");
    mutate((w) => {
      const e = resolve(w, pos[1]);
      if (remove) {
        e.routines = (e.routines || []).filter((r) => !String(r.id).startsWith("rt-place-"));
        return;
      }
      ensureStayRoutine(e, resolve(w, "loc:" + at).id, resolve(w, "loc:" + at).name);
    });
    break;
  }
  case "migrate-placement": {
    mutate((w) => {
      let moved = 0;
      for (const l of w.locations || []) {
        for (const id of l.entities || []) {
          const e = (w.entities || []).find((x) => x.id === id);
          if (!e) continue;
          ensureStayRoutine(e, l.id, l.name);
          moved++;
        }
        if (!flags["keep-legacy"]) delete l.entities;
      }
      console.log(`migrated ${moved} placement(s) into entity routines` + (flags["keep-legacy"] ? "; kept locations[].entities" : "; removed locations[].entities"));
    });
    break;
  }
  case "pick": {
    if (pos.length < 3) die("usage: fmworld pick <file> <selector> <index>");
    const idx = Number(pos[2]);
    mutate((w) => {
      const node = resolve(w, pos[1]);
      const imgs = node.images || [];
      if (!Number.isInteger(idx) || idx < 0 || idx >= imgs.length) die(`index ${pos[2]} out of range (0..${imgs.length - 1})`);
      const [sel] = imgs.splice(idx, 1);
      node.images = [sel, ...imgs];
    });
    break;
  }
  case "lint": {
    const warns = [], infos = [];
    const dictsFlag = typeof f1(flags, "dicts") === "string" ? f1(flags, "dicts") : undefined;
    // External dictionaries: a world's src index may declare shared books
    // (external:<name>). Lint resolves them so a cross-book key collision
    // involving an imported book gates as a warning (dict-key-collision);
    // worlds without declarations keep the pre-external classification.
    const worlds = [file, ...pos.slice(1)].map((f) => {
      const srcdir = join(dirname(f), "src");
      const decls = existsSync(srcdir) ? externalDeclMap(srcdir) : null;
      let extBooks = null;
      if (decls) {
        const root = resolveDictsRoot(srcdir, dictsFlag);
        extBooks = new Map();
        if (!root) {
          warns.push(`${basename(f)}: dict-external-unresolved: src declares ${decls.length} external dictionary(ies) but no dicts root (a dictionaries/ + worlds/ ancestor) resolved - pass --dicts <dir> and the collision gate stays blind until then`);
        } else {
          for (const name of decls) extBooks.set(readExternalBook(root, name, `lint: ${basename(f)}`).id, name);
        }
      }
      return { name: basename(f), file: f, w: loadWorld(f), extBooks };
    });
    const w = worlds[0].w;
    // Authoring target: every world targets Formamorph 3.12.0 (owner decision). A world
    // stamped with an older app still loads - this is visibility for the worlds lane, not
    // an app gate; recompile against 3.12 sources to clear it.
    if (typeof w.appVersion === "string" && versionLessThan(w.appVersion, "3.12.0")) {
      warns.push(`appVersion ${w.appVersion} is below the 3.12.0 authoring target - the app still loads it, but recompile against 3.12 sources to author current`);
    }
    dictKeyHygiene(worlds, warns, infos);
    // stamp drift: build.yaml carries a semver but the shipped displayed name
    // lacks the suffix (compile-from-src waves bypass the stamp; the policy in
    // build-semver.md owns the remedy: the owner-sanctioned build stamps).
    {
      const byPath = join(dirname(file), "build.yaml");
      if (existsSync(byPath)) {
        const m = /(^|\n)\s*semver:\s*["']?(\d+\.\d+\.\d+)["']?/.exec(readFileSync(byPath, "utf8"));
        const name = ((w.worldOverview && w.worldOverview.name) || "").trim();
        if (m && !name.endsWith(m[2])) {
          warns.push(`stamp drift: build.yaml semver ${m[2]} but worldOverview.name lacks the ${m[2]} suffix - the json is un-stamped compile output; run the owner-sanctioned build (just release ${basename(dirname(file))}) to stamp`);
        }
      }
    }
    const p = personaFirst(w);
    const personaOpts = (w.entities || []).filter((e) => e.persona === true && !e.customPersona);
    if (!personaDefault(w) && personaOpts.length) infos.push(`no default customPersona; ${personaOpts.length} playable persona option(s) - the player picks one at world entry`);
    // stats
    for (const s of allStats(w)) if (!(s.descriptors || []).length) warns.push(`stat ${s.id} has no descriptors`);
    for (const s of allStats(w)) {
      const th = (s.descriptors || []).map((d) => d.threshold);
      if (!th.length) continue;
      const top = Math.max(...th);
      const ceiling = s.thresholdUnit === "raw" ? s.max : 100;
      if (top < ceiling) warns.push(`stat ${s.id}: descriptor coverage gap above ${top} (top of range is ${ceiling})`);
    }
    // group references: statGroups/placeholderGroups are {id, name, system?, parentId?, order?}
    // trees; stats link via stat.groupId, placeholders via placeholder.groupId
    const sgIds = new Set((w.statGroups || []).map((g) => g.id));
    const pgIds = new Set((w.placeholderGroups || []).map((g) => g.id));
    for (const s of w.stats || []) {
      if (s.groupId !== undefined && s.groupId !== null && !sgIds.has(s.groupId)) warns.push(`stat ${s.id}: groupId ${s.groupId} matches no statGroup`);
    }
    for (const g of w.statGroups || []) {
      if (g.parentId != null && !sgIds.has(g.parentId)) warns.push(`statGroup ${g.id}: parentId ${g.parentId} matches no statGroup`);
      if (g.system != null && g.system !== "blueprints") warns.push(`statGroup ${g.id}: unknown system value "${g.system}" (only "blueprints" is defined)`);
    }
    for (const ph of w.placeholders || []) {
      if (ph.groupId != null && !pgIds.has(ph.groupId)) warns.push(`placeholder ${ph.id}: groupId ${ph.groupId} matches no placeholderGroup`);
    }
    for (const g of w.placeholderGroups || []) {
      if (g.parentId != null && !pgIds.has(g.parentId)) warns.push(`placeholderGroup ${g.id}: parentId ${g.parentId} matches no placeholderGroup`);
      if (g.system != null && g.system !== "blueprints") warns.push(`placeholderGroup ${g.id}: unknown system value "${g.system}" (only "blueprints" is defined)`);
    }
    // stats: duplicate descriptor thresholds, thresholds outside the stat's range,
    // uncovered starting values, percentage bounds. Threshold geometry mirrors the app
    // (formamorph-source src/lib/statDescriptorGeometry.ts thresholdValue): a "percent"
    // threshold is a share of the min->max span, so it sits at raw value
    // min + threshold/100 * (max - min); percent-of-max and percent-of-span agree only
    // when min is 0. The app's stat-percentage-bounds rule keys on type "percentage"
    // (not thresholdUnit) and expects min 0 / max 100 there.
    const round2 = (n) => Math.round(n * 100) / 100;
    const thresholdRaw = (s, t) => {
      if (String(s.type || "").toLowerCase() === "percentage" || s.thresholdUnit === "percent") {
        const min = s.min ?? 0;
        return min + (t / 100) * ((s.max ?? 100) - min);
      }
      return t;
    };
    for (const s of allStats(w)) {
      const seenTh = new Set();
      for (const d of s.descriptors || []) {
        if (seenTh.has(d.threshold)) warns.push(`stat ${s.id}: duplicate descriptor threshold ${d.threshold} ("${d.description}")`);
        seenTh.add(d.threshold);
        // app rule stat-descriptor-out-of-range (bench warning): a threshold whose raw
        // value falls outside the stat's own min-max can never apply - the app tells
        // the author the neighbouring band covers the rest of the range.
        const raw = thresholdRaw(s, d.threshold);
        const min = s.min ?? 0, max = s.max ?? 100;
        if (raw < min || raw > max) {
          warns.push(`stat ${s.id}: descriptor "${d.description}" threshold ${d.threshold} lands at raw ${round2(raw)}, outside the stat's range ${min}..${max} - the band never applies (app rule stat-descriptor-out-of-range)`);
        }
      }
      const th = (s.descriptors || []).map((d) => d.threshold);
      if (th.length) {
        const top = Math.max(...th);
        const effTop = thresholdRaw(s, top);
        if (s.starting > effTop) warns.push(`stat ${s.id}: starting value ${s.starting} sits above the top descriptor (effective ${round2(effTop)}) - the start has no descriptor`);
      }
      if (String(s.type || "").toLowerCase() === "percentage" && (s.min !== 0 || s.max !== 100)) warns.push(`stat ${s.id}: type percentage but min/max are ${s.min}/${s.max} (the app expects 0/100)`);
    }
    // app rule stat-trait-delta-clamped (bench warning): a trait's negative value
    // delta is dead weight when the stat's start sits at or under the floor the
    // trait itself sets - bounds derive before the value settles, and a trait's min
    // contribution only counts upward (app traitRuntime deriveEffectiveStats). The
    // app iterates world stats x player-reaching traits (world traits + persona
    // entity traits); fmworld spans both stat tiers like its other stat rules.
    // Start mirrors the app's statStartValue (statDescriptorGeometry.ts): the
    // authored start clamped to the range - the app reads `value`, and fmworld
    // worlds carry `value` and `starting` in lockstep, so `starting` is the
    // fallback for valueless rows.
    const clampPool = [
      ...(w.traits || []),
      ...(w.entities || []).filter((e) => e.persona || e.customPersona).flatMap((e) => e.traits || []),
    ];
    for (const s of allStats(w)) {
      const sMin = s.min ?? 0, sMax = s.max ?? 100;
      const start = Math.min(Math.max(s.value ?? s.starting ?? sMin, sMin), sMax);
      for (const t of clampPool) {
        let delta = 0, minFloor = 0;
        for (const m of t.modifiers || []) {
          const isStat = m.kind === "stat" || (m.kind === undefined && m.statId !== undefined);
          if (!isStat || m.statId !== s.id) continue;
          if (m.facet === "value") delta += m.amount ?? 0;
          else if (m.facet === "min") minFloor += m.amount ?? 0;
        }
        if (delta >= 0) continue;
        const floor = sMin + Math.max(0, minFloor);
        if (start <= floor) {
          warns.push(`stat-trait-delta-clamped: stat "${s.id}" (${s.name}): trait "${t.id}" (${t.name}) asks ${delta} but the stat starts at ${start}, at or under the trait's floor ${floor} - the clamp cancels the penalty`);
        }
      }
    }
    // trait groups (availability spans persona + world-level traits - the
    // validate rule counts both placements)
    for (const g of (p?.traitGroups || [])) {
      if (!g || typeof g !== "object") continue;
      const traits = [...(p?.traits || []), ...(w.traits || [])].filter((t) => t && t.groupId === g.id);
      if (g.maxPicks !== undefined && traits.filter((t) => t.isDefault).length > g.maxPicks) warns.push(`group ${g.id}: ${traits.filter((t) => t.isDefault).length} defaults over maxPicks ${g.maxPicks}`);
    }
    // entities: placement (app model: routines / entity.locations), aliases, summaries
    const presenceByLoc = new Set();
    for (const e of w.entities || []) {
      if (!e.imageTags) warns.push(`entity ${e.id} has no imageTags`);
      if (e.quoteColor && !QUOTE_COLORS.includes(e.quoteColor)) warns.push(`entity ${e.id}: quoteColor "${e.quoteColor}" is not an app swatch (${QUOTE_COLORS.join(", ")}); Auto = omit the field`);
      if (!e.customPersona && !e.aiSummary) infos.push(`entity ${e.id} has no aiSummary`);
      // app rule entity-missing-player-description (severity info): the
      // player-facing description is empty. Broader than the app's predicate
      // (which also requires a non-empty aiDescription); flagging all empties
      // is the authoring-lint intent (broader than the app's own panel).
      if (!(e.playerDescription || "").trim()) infos.push(`entity ${e.id} (${e.name}) has no playerDescription - the player-facing description is empty (app rule entity-missing-player-description)`);
      if (!e.customPersona) {
        const { places, presence } = entityPresence(w, e);
        for (const p of places) presenceByLoc.add(p);
        if (!places.length && !presence.length) warns.push(`entity ${e.id} (${e.name}) is placed in no location - it can never appear; use "fmworld place"`);
      }
      if (!e.customPersona && (e.aiDescription || "").length > 400 && !e.aiSummary) infos.push(`entity ${e.id} has a long aiDescription and no aiSummary`);
    }
    // Alias / matching hygiene (U4: upstream bench parity)
    {
      const alias = aliasScan(w);
      warns.push(...alias.warns);
      infos.push(...alias.infos);
    }
    // Image / media integrity (U5: upstream bench parity)
    infos.push(...mediaScan(w).infos);
    // Items / link validation (U6: upstream bench parity)
    warns.push(...itemsScan(w).warns);
    // load format gate (U9: upstream bench parity)
    warns.push(...formatGate(w).warns);
    // tool import-shape gate: unknown offeredTo stages are stripped by the app
    warns.push(...toolScan(w).warns);
    // locations
    for (const l of w.locations || []) {
      if (!l.imageTags) warns.push(`location ${l.id} has no imageTags`);
      // App rule location-no-entities ships at info severity; this lint raises it to
      // a warning on purpose - an empty location is a ship blocker here, not a note.
      if (!presenceByLoc.has(l.id)) warns.push(`location ${l.id} (${l.name}) contains no entities - place an entity here (fmworld place) or the location ships empty (app rule location-no-entities)`);
      const touched = (w.connections || []).some((c) => c.a === l.id || c.b === l.id);
      const kids = (w.locations || []).some((x) => x.parentId === l.id);
      if (!touched && !kids && !l.isStarting) warns.push(`location ${l.id} has no connections and no children`);
    }
    const legacy = (w.locations || []).filter((l) => (l.entities || []).length);
    if (legacy.length) infos.push(`locations[].entities present on ${legacy.length} location(s) but the app ignores that field (placement lives on entity.routines / entity.locations); run "fmworld migrate-placement"`);
    for (const c of w.connections || []) if (!(c.aToB?.hint || c.bToA?.hint)) warns.push(`connection ${c.id} has empty hints`);
    // statUpdates: the app resolver reads top-level stats only
    const topNames = new Set((w.stats || []).map((s) => s.name));
    const allNames = new Set(allStats(w).map((s) => s.name));
    for (const su of w.statUpdates || []) {
      if (!(su.stats || []).length) warns.push(`statUpdate ${su.id} touches no stats`);
      for (const n of su.stats || []) {
        if (!allNames.has(n)) warns.push(`statUpdate ${su.id} targets unknown stat "${n}" (no stat with that name exists)`);
        else if (!topNames.has(n)) warns.push(`statUpdate ${su.id} targets persona stat "${n}" - the app's stat-update resolver reads top-level stats only; drive it from systemPrompt or promote the stat`);
      }
    }
    // dictionary keyword substrings (app rule dictionary-keyword-substring)
    const entries = (w.dictionaries || []).flatMap((d) => (d.entries || []).map((e) => ({ ...e, book: d.id })));
    const norm = (e, k) => (e.caseSensitive ? String(k).trim() : String(k).trim().toLowerCase());
    const pairs = [];
    for (const a of entries) {
      if (a.useRegex || a.matchWholeWords) continue;
      for (const ka of a.key || []) {
        const oa = norm(a, ka);
        for (const b2 of entries) {
          if (b2 === a || b2.useRegex) continue;
          for (const kb of b2.key || []) {
            const ob = norm(b2, kb);
            if (ob.length > oa.length && ob.includes(oa)) pairs.push([a.id, b2.id, ka, kb]);
          }
        }
      }
    }
    if (pairs.length) warns.push(`dictionary-keyword-substring: ${pairs.length} keyword(s) are substrings of another entry's keyword (one match activates both): ` + pairs.slice(0, 8).map(([a, b2, ka, kb]) => `${a}:${ka} ~ ${b2}:${kb}`).join(", ") + (pairs.length > 8 ? ` (+${pairs.length - 8} more)` : ""));
    // dictionary: invalid regexes, disabled books, secondary keys without primary
    for (const d of w.dictionaries || []) {
      if (d.enabled === false) infos.push(`dictionary ${d.id} (${d.name}) is disabled - none of its entries fire`);
      // dictionary entry validity (regex-invalid, secondary-without-primary) is a
      // validate error (U10: upstream error severity) - checked in validate().
    }
    // placeholders / openings / systemPrompt
    for (const ph of w.placeholders || []) if ((ph.values || []).length < 3) warns.push(`placeholder ${ph.id} has <3 values`);
    for (const o of w.worldOverview.openings || []) if (w.worldOverview.openingWeights?.[o.id] === 0) warns.push(`opening ${o.id} has weight 0`);
    if ((w.worldOverview.systemPrompt || "").length < 400) warns.push("systemPrompt under 400 chars");
    if (!(w.worldOverview.readme || "").trim() && !(w.worldOverview.introReadme || "").trim()) infos.push("world has no readme/introReadme - players get no onboarding text");
    // weather: only the app's known kinds are allowed
    const wx = w.worldOverview.weather;
    if (wx && typeof wx === "object") {
      const bad = [wx.defaultWeather, ...(w.worldOverview?.openings || []).map((o) => o.weather)].filter((x) => x && !WEATHER_KINDS.includes(x));
      if (bad.length) warns.push(`weather: unknown kind(s) ${[...new Set(bad)].join(", ")} (allowed: ${WEATHER_KINDS.join(", ")})`);
    }
    // Placeholder chips + pins (U2): unknown chips and broken pins are validate
    // errors now (pinStaticScan). Lint keeps two things from this family: the
    // F1 pin-inversion class (option pins resolving a dead-fallback inline
    // value) and the usage-channel bookkeeping for placeholder-unused below.
    // The app resolves a pin as `(valueId ? values.find(id).text : undefined) ??
    // pin.value` - the referenced valueId's text WINS, the inline value is only
    // a dead fallback - so an inline value that disagrees with the referenced
    // value is the F1 pin-inversion class (e.g. a "Disable X" gate whose onPins
    // valueId points at the ENABLED variant). Options are NOT a usage channel
    // (app parity: the World Doctor detector counts only chips + trait
    // placeholderPins).
    const allPh = allPlaceholdersOf(w);
    for (const o of w.options || []) {
      for (const [state, pins] of [["onPins", o.onPins], ["offPins", o.offPins]]) {
        for (const pin of pins || []) {
          const ph = allPh.find((p) => p.id === pin.placeholderId);
          if (!ph || pin.valueId === undefined || pin.valueId === null) continue;
          const val = (ph.values || []).find((v) => v.id === pin.valueId);
          if (!val) continue; // unknown valueId: placeholder-pin-unknown-value covers it
          if (typeof pin.value === "string" && pin.value !== val.text) {
            warns.push(`option-pin-inversion: option ${o.id} ${state} -> ${ph.id}/${pin.valueId}: the app resolves the valueId's text (the inline value is only a dead fallback), but this pin's inline value disagrees with the referenced value - the option injects the valueId text, not the inline value. For a "Disable X" gate the valueId must point at the DISABLED variant.`);
          }
        }
      }
    }
    const chipTextArr = chipTextsOf(w);
    const chipTexts = [...chipTextArr.prose, ...chipTextArr.values].join("\n");
    // placeholders defined but never referenced by a chip or a trait pin (app rule
    // placeholder-unused). Channels mirrored from the app detector (u5/L8): chips
    // in prose + trait placeholderPins (world traits + entity traits). options.onPins
    // is deliberately NOT a channel - the app flags option-only-pinned placeholders.
    const chipHits = new Set([...chipTexts.matchAll(CHIP_RE)].map((m) => m[1]));
    // Option-pinned placeholders get an explanatory message: the app's bench ignores
    // options.onPins/offPins as usage, so they are flagged even though the runtime
    // resolves the pin (addresses F13's misleading-message concern without diverging
    // from the app's detector). Used for the message only - NOT as a usage channel.
    const optPinned = new Set();
    for (const o of w.options || []) {
      for (const pin of [...(o.onPins || []), ...(o.offPins || [])]) optPinned.add(pin.placeholderId);
    }
    for (const ph of w.placeholders || []) {
      const pinners = [...(w.traits || []), ...(w.entities || []).flatMap((e) => e.traits || [])]
        .filter((t) => (t.placeholderPins || []).some((pin) => pin.placeholderId === ph.id));
      if (chipHits.has(ph.id)) continue;
      if (pinners.length === 0) {
        const why = optPinned.has(ph.id)
          ? "no {{ph:...}} chip references it and no trait pins it; it is pinned only via options.onPins/offPins, which the app's bench does not count as usage"
          : "no {{ph:...}} chip references it and nothing pins it";
        infos.push(`placeholder ${ph.id} (${ph.name}) is defined but never used (${why})`);
      } else {
        // app rule placeholder-pinned-unused (bench warning): the forgot-to-place
        // case - a trait wires a value in, but no text carries the chip, so the
        // pinned value is never seen. No fix: only the author knows where the chip
        // belongs.
        const names = pinners.map((t) => `"${t.name}" (${t.id})`).join(", ");
        warns.push(`placeholder-pinned-unused: placeholder ${ph.id} (${ph.name}) is pinned by trait(s) ${names} but no {{ph:...}} chip carries it - the pinned value is never seen`);
      }
    }
    // Pin integrity warnings (U2: upstream bench parity)
    warns.push(...pinStaticScan(w).warns);
    // Trait gate warnings (U3: upstream bench parity)
    warns.push(...traitGateScan(w).warns);
    const tagSeen = new Map();
    for (const n of [...(w.locations || []), ...(w.entities || [])]) {
      if (!n.imageTags) continue;
      if (tagSeen.has(n.imageTags)) warns.push(`duplicate imageTags on ${n.id} and ${tagSeen.get(n.imageTags)}`);
      else tagSeen.set(n.imageTags, n.id);
    }
    // trait group refs resolve: world-level traits against world traitGroups;
    // entity-scoped traits against world traitGroups plus the entity's own
    // groups (persona-local dangling is validate's job, entity-scoped groups
    // are the documented authoring shape for bundled worlds)
    const wgIds = new Set((w.traitGroups || []).map((g) => g.id));
    for (const t of w.traits || []) {
      if (t.groupId && !wgIds.has(t.groupId)) {
        warns.push(`trait ${t.id}: groupId ${t.groupId} not in world traitGroups`);
      }
    }
    for (const e of w.entities || []) {
      const local = new Set((e.traitGroups || []).map((g) => g.id));
      for (const t of e.traits || []) {
        if (t.groupId && !wgIds.has(t.groupId) && !local.has(t.groupId)) {
          warns.push(`entity ${e.id}: trait ${t.id} groupId ${t.groupId} not in world or entity traitGroups`);
        }
      }
    }
    if (flags.sources) {
      const sdir = typeof flags.sources === "string" ? flags.sources : flags.sources[0];
      for (const m of sourceTreeIssues(sdir)) warns.push(m);
    }
    // script code scanner (upstream bench parity): the upstream-warning rules
    warns.push(...scriptStaticScan(w).warns);
    // Mark accepted infos (U8 ledger): a rule-carrying info whose rule-id is in
    // the accepted-infos ledger is marked "(accepted)" - ruled on, not re-litigated.
    const acceptedKeys = acceptedInfoKeys();
    if (acceptedKeys.size) {
      for (let i = 0; i < infos.length; i++) {
        const m = /^([a-z][a-z0-9-]*):/.exec(infos[i]);
        if (m && acceptedKeys.has(m[1])) infos[i] += " (accepted)";
      }
    }
    console.log(warns.length ? warns.map((x) => "warn: " + x).join("\n") : "lint: no warnings");
    for (const x of infos) console.log("info: " + x);
    if (flags.strict && (warns.length || infos.length)) process.exit(1);
    // CI / handoff gate: fail on warnings only; infos stay for triage in reports
    if (flags["fail-on-warns"] && warns.length) process.exit(1);
    break;
  }
  case "refs": {
    if (!pos[1]) die("usage: fmworld refs <file> <selector>");
    const w = loadWorld(file);
    const [kind, id] = pos[1].split(":");
    const p = personaFirst(w);
    const out = [];
    if (kind === "stat") {
      const s = allStats(w).find((x) => x.id === id);
      if (!s) die(`no stat ${id}`);
      for (const t of p?.traits || []) for (const m of t.modifiers || []) if (m.statId === id) out.push(`trait ${t.id} modifier (${m.facet} ${m.amount})`);
      for (const su of w.statUpdates || []) if ((su.stats || []).includes(s.name)) out.push(`statUpdate ${su.id}`);
    } else if (kind === "loc") {
      for (const c of w.connections || []) if (c.a === id || c.b === id) out.push(`connection ${c.id} (to ${c.a === id ? c.b : c.a})`);
      for (const l of w.locations || []) if (l.parentId === id) out.push(`child location ${l.id}`);
    } else if (kind === "ent") {
      for (const l of w.locations || []) if (Array.isArray(l.entities) && l.entities.includes(id)) out.push(`location ${l.id} entity list`);
    } else if (kind === "trait") {
      const t = (p?.traits || []).find((x) => x.id === id);
      if (!t) die(`no trait ${id}`);
      out.push(`group ${t.groupId}`);
    } else if (kind === "group") {
      out.push(`${(p?.traits || []).filter((t) => t.groupId === id).length} traits`);
    } else if (kind === "dict") {
      const d = (w.dictionaries || []).find((x) => x.id === id);
      if (!d) die(`no dictionary ${id}`);
      out.push(`${(d.entries || []).length} entries`);
    } else if (kind === "entry") {
      const d = (w.dictionaries || []).find((dd) => (dd.entries || []).some((e) => e.id === id));
      if (!d) die(`no dict entry ${id}`);
      out.push(`book ${d.id}`);
    } else if (kind === "opening") out.push(`weight ${w.worldOverview.openingWeights?.[id]}`);
    else if (kind === "update") {
      const su = (w.statUpdates || []).find((x) => x.id === id);
      if (!su) die(`no statUpdate ${id}`);
      out.push(`stats: ${(su.stats || []).join(", ") || "(none)"}`);
    } else if (kind === "placeholder") {
      const ph = (w.placeholders || []).find((x) => x.id === id);
      if (!ph) die(`no placeholder ${id}`);
      out.push(`${(ph.values || []).length} values`);
    } else if (kind === "phval") {
      const ph = (w.placeholders || []).find((x) => (x.values || []).some((v) => v.id === id));
      if (!ph) die(`no placeholder value ${id}`);
      out.push(`placeholder ${ph.id}`);
    } else die(`unknown selector kind: ${kind}`);
    console.log(out.length ? out.join("\n") : "(no inbound references)");
    break;
  }
  case "diff": {
    if (!pos[1]) die("usage: fmworld diff <fileA> <fileB>");
    const A = loadWorld(pos[0]), B = loadWorld(pos[1]);
    const lines = [];
    const mediaKB = (v) => (typeof v === "string" && v.startsWith("data:") ? Math.round(v.length / 1024) + "KB" : "none");
    const cmpFields = (a, b, label) => {
      for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
        const x = a?.[k], y = b?.[k];
        if (JSON.stringify(x) === JSON.stringify(y)) continue;
        const mx = typeof x === "string" && x.startsWith("data:"), my = typeof y === "string" && y.startsWith("data:");
        lines.push(mx || my ? `${label}: ${k} media ${mediaKB(x)} -> ${mediaKB(y)}` : `${label}: ${k} changed`);
      }
    };
    const persona = personaFirst;
    const sections = [
      ["stat", (w) => [...(w.stats || []), ...(persona(w)?.stats || [])]],
      ["location", (w) => w.locations || []],
      ["connection", (w) => w.connections || []],
      ["entity", (w) => w.entities || []],
      ["trait", (w) => persona(w)?.traits || []],
      ["group", (w) => persona(w)?.traitGroups || []],
      ["dictEntry", (w) => (w.dictionaries || []).flatMap((d) => (d.entries || []).map((e) => ({ ...e, book: d.id })))],
      ["placeholderValue", (w) => (w.placeholders || []).flatMap((p2) => (p2.values || []).map((v) => ({ ...v, ph: p2.id })))],
      ["opening", (w) => w.worldOverview.openings || []],
      ["statUpdate", (w) => w.statUpdates || []],
      ["dict", (w) => w.dictionaries || []],
      ["placeholder", (w) => w.placeholders || []],
    ];
    for (const [name, get] of sections) {
      const ma = new Map(get(A).map((x) => [x.id, x])), mb = new Map(get(B).map((x) => [x.id, x]));
      for (const id of mb.keys()) if (!ma.has(id)) lines.push(`+ ${name} ${id}`);
      for (const id of ma.keys()) if (!mb.has(id)) lines.push(`- ${name} ${id}`);
      for (const [id, x] of ma) if (mb.has(id)) cmpFields(x, mb.get(id), `~ ${name} ${id}`);
    }
    cmpFields(A.worldOverview, B.worldOverview, "~ worldOverview");
    console.log(lines.length ? lines.join("\n") : "no differences");
    break;
  }
  case "gen": genImages(loadWorld(file), flags); break;
  case "embed": mutate((w) => embedImages(w, flags)); break;
  case "normalize-media": {
    const w = loadWorld(file);
    const { added, relinked } = normalizeMedia(w);
    const { errs } = validate(w);
    if (errs.length) { console.error("ERRORS:\n" + errs.join("\n")); process.exit(1); }
    saveWorld(file, w);
    console.log(`normalize-media: ${added} media entr${added === 1 ? "y" : "ies"} added, ${relinked} link(s) mapped to mediaId`);
    break;
  }

  // ---- standalone dictionary files ----
  case "dict-new": {
    if (existsSync(file)) die(`refusing to overwrite existing file: ${file}`);
    const d = {
      formamorphKind: DICT_KIND,
      format: DICT_FORMAT,
      name: f1(flags, "name") || die("--name required"),
      author: f1(flags, "author") || "",
      description: f1(flags, "desc") || "",
      tags: (f1(flags, "tags") || "").split(",").map((s) => s.trim()).filter(Boolean),
      entries: [],
    };
    saveDict(file, d, { backup: false });
    console.log(`ok: ${basename(file)} created (${DICT_KIND} dictionary)`);
    break;
  }
  case "dict-validate": {
    const d = loadDict(file);
    const { errs, warns } = validateDict(d);
    warns.forEach((x) => console.log("warn: " + x));
    if (errs.length) { console.error("ERRORS:\n" + errs.join("\n")); process.exit(1); }
    console.log(`valid: ${file} (${(d.entries || []).length} entries)`);
    break;
  }
  case "dict-lint": {
    const d = loadDict(file);
    const { errs, warns } = validateDict(d);
    const infos = [];
    // keyword-substring pairs (app rule dictionary-keyword-substring): one match activates both
    const entries = d.entries || [];
    const pairs = [];
    for (const a of entries) {
      if (a.useRegex || a.matchWholeWords) continue;
      for (const ka of a.key || []) {
        if (typeof ka !== "string" || ka.length < 3) continue;
        for (const b of entries) {
          if (b === a || b.useRegex || b.matchWholeWords) continue;
          for (const kb of b.key || []) {
            if (typeof kb !== "string" || kb === ka) continue;
            if (ka.toLowerCase().includes(kb.toLowerCase()) || kb.toLowerCase().includes(ka.toLowerCase())) {
              pairs.push(`${a.id || "?"}:${ka} ~ ${b.id || "?"}:${kb}`);
            }
          }
        }
      }
    }
    if (pairs.length) warns.push(`dictionary-keyword-substring: ${pairs.length} keyword pair(s) overlap as substrings: ` + pairs.slice(0, 8).join(", ") + (pairs.length > 8 ? ` (+${pairs.length - 8} more)` : ""));
    warns.forEach((x) => console.log("warn: " + x));
    for (const x of infos) console.log("info: " + x);
    if (errs.length) { console.error("ERRORS:\n" + errs.join("\n")); process.exit(1); }
    if (flags.strict && warns.length) process.exit(1);
    if (!warns.length) console.log("lint: no warnings");
    break;
  }
  case "dict-add": {
    const id = f1(flags, "id") || slug(f1(flags, "name") || die("--id or --name required"));
    const name = f1(flags, "name") || die("--name required");
    const keys = (f1(flags, "keys") || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!keys.length && !flags.constant) die("--keys required (unless --constant)");
    const value = f1(flags, "value") ?? die("--value required");
    mutateDict((d) => {
      (d.entries ||= []);
      if (d.entries.some((e) => e.id === id)) die(`entry ${id} already exists`);
      const e = { id, name, key: keys, value, position: f1(flags, "position") || "after" };
      if (flags.constant) e.constant = true;
      const sk = (f1(flags, "secondary-keys") || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (sk.length) e.secondaryKeys = sk;
      if (flags["use-regex"]) { e.useRegex = true; if (flags["case-sensitive"]) e.caseSensitive = true; }
      if (flags["match-whole-words"]) e.matchWholeWords = true;
      const pri = f1(flags, "priority"); if (pri !== undefined) e.priority = Number(pri);
      const sd = f1(flags, "scan-depth"); if (sd !== undefined) e.scanDepth = Number(sd);
      d.entries.push(e);
    });
    break;
  }
  case "dict-edit": {
    if (!pos[1]) die("usage: fmworld dict-edit <file> <entry-id> [--set k=v ...] [--unset k ...]");
    mutateDict((d) => {
      const e = (d.entries || []).find((x) => x.id === pos[1]) || die(`no entry ${pos[1]}`);
      for (const kv of flags.set || []) {
        const [k, ...r] = kv.split("=");
        let val; try { val = JSON.parse(r.join("=")); } catch { val = r.join("="); }
        e[k] = val;
      }
      for (const k of flags.unset || []) delete e[k];
    });
    break;
  }
  case "dict-rm": {
    if (!pos[1]) die("usage: fmworld dict-rm <file> <entry-id>");
    mutateDict((d) => {
      const i = (d.entries || []).findIndex((x) => x.id === pos[1]);
      if (i < 0) die(`no entry ${pos[1]}`);
      d.entries.splice(i, 1);
    });
    break;
  }
  case "dict-import-world": {
    // pull a world's dictionaries[] entries into a standalone dictionary file
    const wpath = f1(flags, "from-world") || die("--from-world <world.json> required");
    const w = loadWorld(wpath);
    if (!(w.dictionaries || []).length) die(`world ${wpath} has no dictionaries`);
    mutateDict((d) => {
      (d.entries ||= []);
      const have = new Set(d.entries.map((e) => e.id));
      let added = 0, skipped = 0;
      for (const book of w.dictionaries) {
        for (const e of book.entries || []) {
          if (have.has(e.id)) { skipped++; continue; }
          d.entries.push(dictEntryFromWorld(e));
          have.add(e.id);
          added++;
        }
      }
      console.log(`imported ${added} entries from ${basename(wpath)} (${skipped} duplicate ids skipped)`);
    });
    break;
  }

  // ---- world sources (split / compile / migrate / sources-status) ----
  case "dict-check": {
    // Shape gate for shared dictionary books (dictionaries/<name>.yaml): the
    // world-book shape compile inlines, validated standalone so a broken
    // shared book fails before any world compile touches it.
    if (!pos.length) die("usage: fmworld dict-check <book.yaml> [...]");
    let bad = 0;
    for (const f of pos) {
      const book = yamlRead(f);
      const issues = bookShapeIssues(book, basename(f));
      if (issues.length) {
        bad++;
        console.error(`invalid: ${issues.join("; ")}`);
      } else {
        console.log(`ok: ${f} (${book.entries.length} entries)`);
      }
    }
    if (bad) process.exit(1);
    break;
  }
  case "kb-parity": {
    if (pos.length < 2) die("usage: fmworld kb-parity [--repair] [--strict] <world.json> [<world.json> ...]");
    const worlds = pos.map((f) => ({ name: basename(f), file: f, w: loadWorld(f) }));
    const drift = parityDrift(worlds);
    let driftCount = 0;
    for (const d of drift) {
      for (const wd of d.worlds) {
        if (!wd.missing.length) continue;
        driftCount++;
        console.log(`drift: ${d.book}: ${wd.name} missing ${wd.missing.length} keyword(s) vs union (${wd.missing.slice(0, 8).join(", ")}${wd.missing.length > 8 ? " ..." : ""})`);
      }
      for (const en of d.borrowed) {
        console.log(`borrowed: ${d.book}/${en.id} present in ${en.owners.join(", ")} only - manual decision, not auto-repaired`);
      }
    }
    if (!driftCount) console.log("kb-parity: no shared-book drift");
    if (flags.repair) repairParity(worlds, drift);
    // non-gating by default: drift reports without failing; --strict opts in
    if (flags.strict && driftCount) process.exit(1);
    break;
  }

  case "split": {
    if (!pos[1]) die("usage: fmworld split <world.json> <srcdir>");
    const w = loadWorld(file);
    splitWorld(w, pos[1]);
    const nFiles = readdirSync(pos[1], { recursive: true }).filter((f) => !statSync(join(pos[1], f)).isDirectory()).length;
    console.log(`ok: split ${basename(file)} into ${pos[1]} (${nFiles} source files)`);
    break;
  }
  case "optimize-images": {
    if (!file) die("usage: fmworld optimize-images <world.json>");
    const ow = loadWorld(file);
    const sharp = await loadSharp();
    if (!sharp) die("optimize-images needs sharp - run npm install in the skill directory");
    const sum = await downscaleWorldImages(ow, sharp);
    const { errs } = validate(ow);
    if (errs.length) { console.error("post-change validation failed:\n" + errs.join("\n")); process.exit(1); }
    saveWorld(file, ow, { backup: !flags["no-backup"] });
    sum.notes.forEach((n) => console.log("  " + n));
    console.log(sum.changed
      ? `ok: downscaled ${sum.changed} image(s) (${sum.bytesBefore} -> ${sum.bytesAfter} bytes)` + (sum.skipped ? `, ${sum.skipped} skipped` : "")
      : `ok: every image already within budget` + (sum.skipped ? ` (${sum.skipped} animated skipped)` : ""));
    break;
  }
  case "compile": {
    if (!pos[1]) die("usage: fmworld compile <world.json> <srcdir> [--stamp-title TITLE] [--dicts DIR]");
    const world = compileWorld(pos[1], resolveDictsRoot(pos[1], f1(flags, "dicts")));
    // --stamp-title sets the displayed title BEFORE the validate/write gate,
    // so a stamped compile is fail-closed like any other and its output is
    // byte-for-byte the shipped artifact (the build passes the resolved
    // build.yaml title template through here).
    const stampTitle = f1(flags, "stamp-title");
    if (stampTitle && stampTitle !== true) {
      if (!world.worldOverview || typeof world.worldOverview !== "object") {
        die("compile --stamp-title: sources carry no worldOverview to stamp");
      }
      world.worldOverview.name = stampTitle;
    }
    // Image downscaling autofires (owner decision): a compiled world ships its
    // images within the engine's budgets. --no-image-opt opts out; without sharp
    // installed the pass is skipped with a warning (the compile still succeeds).
    if (flags["no-image-opt"] !== true) {
      const sharp = await loadSharp();
      if (sharp) {
        const sum = await downscaleWorldImages(world, sharp);
        if (sum.changed) console.log(`image-opt: downscaled ${sum.changed} image(s) (${sum.bytesBefore} -> ${sum.bytesAfter} bytes)` + (sum.skipped ? `, ${sum.skipped} skipped` : ""));
        else if (sum.skipped) console.log(`image-opt: ${sum.skipped} animated image(s) skipped`);
      } else {
        console.warn("image-opt: sharp not installed - image downscaling skipped (run npm install in the skill directory)");
      }
    }
    const { errs } = validate(world);
    if (errs.length) {
      console.error("compiled world failed validation - NOT written:\n" + errs.join("\n"));
      process.exit(1);
    }
    saveWorld(file, world, { backup: !flags["no-backup"] });
    console.log(`ok: compiled ${pos[1]} -> ${basename(file)} (validated, backup at ${basename(file)}.bak)`);
    // Stamp visibility: the build pipeline stamps worldOverview.name from the
    // build.yaml beside the json; a raw compile emits the clean base name. Make
    // the step visible at the bypass moment instead of only at the later sync
    // gate (sources-status flags the unstamped name as a stamp mismatch).
    const stamp = stampExpectation(file);
    if (stamp && !stampTitle) {
      if (stamp.malformed) {
        console.log(`note: build.yaml beside ${basename(file)} is malformed: ${stamp.malformed} - the sync gate fails until it is fixed`);
      } else {
        console.log(`note: build.yaml beside ${basename(file)} stamps the displayed title ("${stamp.expected}"); this raw compile emitted the clean base name - pass --stamp-title ${JSON.stringify(stamp.expected)} or run the build pipeline to keep the shipped title stamped`);
      }
    }
    break;
  }
  case "migrate": {
    if (!pos[1]) die("usage: fmworld migrate <world.json> <srcdir>");
    const orig = readFileSync(file, "utf8");
    splitWorld(JSON.parse(orig), pos[1]);
    const rebuilt = compileWorld(pos[1], resolveDictsRoot(pos[1], f1(flags, "dicts")));
    const reser = serializeWorld(rebuilt);
    // compile resolves persona traitGroups string refs into objects (app-compat),
    // so a string-ref original round-trips in its resolved canonical form too
    const origCanonical = serializeWorld(resolveTraitGroupRefs(JSON.parse(orig)));
    if (reser !== orig && reser !== origCanonical) {
      console.error("ROUND-TRIP FAILED: recompilation is not byte-identical to the original - sources NOT trusted.\n" +
        "Inspect the diff; do not commit until split/compile reproduce the input exactly.");
      process.exit(1);
    }
    const { errs } = validate(rebuilt);
    if (errs.length) { console.error("rebuilt world failed validation:\n" + errs.join("\n")); process.exit(1); }
    console.log(`ok: migrated ${basename(file)} -> ${pos[1]} (round-trip byte-identical, validated)`);
    break;
  }
  case "stats": {
    if (!pos.length) die("usage: fmworld stats <world.json> [...] [--yaml] [--kb-book ID]");
    const kb = f1(flags, "kb-book");
    const cols = ["world", "stats", "persona stats", "locations", "connections",
      "entities", "traits", "books", "dict entries"];
    if (kb) cols.push(`${kb} entries`);
    const rows = pos.map((f) => {
      const w = loadWorld(f);
      const p = personaFirst(w);
      const row = {
        world: w.id || basename(f),
        stats: (w.stats || []).length,
        "persona stats": (p?.stats || []).length,
        locations: (w.locations || []).length,
        connections: (w.connections || []).length,
        entities: (w.entities || []).length,
        traits: (w.traits || []).length,
        books: (w.dictionaries || []).length,
        "dict entries": (w.dictionaries || []).reduce((n, b) => n + (b.entries || []).length, 0),
      };
      if (kb) {
        const book = (w.dictionaries || []).find((b) => b.id === kb);
        row[`${kb} entries`] = book ? (book.entries || []).length : 0;
      }
      return row;
    });
    if (flags.yaml) {
      console.log(YAML.stringify(rows, { lineWidth: 0 }));
    } else {
      console.log(`| ${cols.join(" | ")} |`);
      console.log(`| ${cols.map(() => "---").join(" | ")} |`);
      for (const r of rows) console.log(`| ${cols.map((c) => r[c]).join(" | ")} |`);
    }
    // --per-book: one row per dictionary book (mechanics-prose counts)
    if (flags["per-book"]) {
      const bookRows = pos.flatMap((f) => {
        const w = loadWorld(f);
        return (w.dictionaries || []).map((b) => ({
          world: w.id || basename(f), book: b.id, entries: (b.entries || []).length,
        }));
      });
      if (flags.yaml) {
        console.log(YAML.stringify(bookRows, { lineWidth: 0 }));
      } else {
        console.log("| world | book | entries |");
        console.log("| --- | --- | --- |");
        for (const r of bookRows) console.log(`| ${r.world} | ${r.book} | ${r.entries} |`);
      }
    }
    break;
  }

  case "doctor": {
    // Toolchain health check: skill present, worlds validate, build.yaml
    // semvers well-formed, opt-in manifest files parse. GREEN/RED summary;
    // exit 1 on any RED so it can gate.
    const root = f1(flags, "root") || process.cwd();
    const fails = [];
    const ok = (m) => console.log(`green: ${m}`);
    const bad = (m) => { fails.push(m); console.log(`RED: ${m}`); };
    const self = fileURLToPath(import.meta.url);
    if (existsSync(self)) ok(`skill present: ${basename(self)}`);
    else bad("skill file missing");
    // --worlds overrides the default <root>/worlds layout (the worlds repo
    // checkout puts world dirs at its own root)
    const wp = f1(flags, "worlds");
    const wroot = wp ? (isAbsolute(wp) ? wp : join(root, wp)) : join(root, "worlds");
    const worldFiles = existsSync(wroot)
      ? readdirSync(wroot, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => join(wroot, d.name, `${d.name}.json`))
          .filter((f) => existsSync(f))
      : [];
    if (!existsSync(wroot)) bad(`no worlds dir at ${wroot}`);
    else if (!worldFiles.length) bad("no world jsons under worlds/<name>/<name>.json");
    for (const f of worldFiles) {
      // pre-parse: loadWorld dies (process.exit) on broken input, which would
      // escape the catch and swallow the RED summary
      let disk;
      try {
        disk = JSON.parse(readFileSync(f, "utf8"));
      } catch (e) {
        bad(`${basename(f)}: unparseable json`);
        continue;
      }
      try {
        const { errs } = validate(disk);
        if (errs.length) bad(`${basename(f)}: ${errs.length} validate error(s)`);
        else ok(`${basename(f)}: validate`);
      } catch (e) {
        bad(`${basename(f)}: ${String(e.message || e).slice(0, 80)}`);
      }
      const by = join(dirname(f), "build.yaml");
      if (!existsSync(by)) { console.log(`skip: ${basename(f)}: no build.yaml`); continue; }
      const cfg = flatBuildYaml(readFileSync(by, "utf8"));
      const semverOk = /^\d+\.\d+\.\d+$/.test(String(cfg.semver ?? ""));
      const alphaOk = cfg.alpha === true || cfg.alpha === false;
      const titleOk = typeof cfg.title === "string" && cfg.title.includes("{semver}");
      if (semverOk && alphaOk && titleOk) ok(`${basename(f)}: build.yaml semver`);
      else bad(`${basename(f)}: build.yaml malformed${semverOk ? "" : " (semver)"}${alphaOk ? "" : " (alpha)"}${titleOk ? "" : " (title template)"}`);
    }
    if (flags.manifests) {
      const pats = (Array.isArray(flags.manifests) ? flags.manifests : [flags.manifests])
        .flatMap((s) => s.split(",")).filter(Boolean);
      for (const p of pats) {
        const abs = isAbsolute(p) ? p : join(root, p);
        const files = existsSync(abs) && statSync(abs).isDirectory()
          ? readdirSync(abs).filter((n) => n.includes("manifest") && /\.ya?ml$/.test(n)).map((n) => join(abs, n))
          : [abs];
        for (const mf of files) {
          if (!existsSync(mf)) { bad(`manifest missing: ${p}`); continue; }
          try {
            YAML.parse(readFileSync(mf, "utf8"));
            ok(`manifest parses: ${basename(mf)}`);
          } catch (e) {
            bad(`manifest unparseable: ${basename(mf)}: ${String(e.message || e).slice(0, 60)}`);
          }
        }
      }
    }
    console.log(fails.length ? `doctor: RED (${fails.length} failure(s))` : "doctor: GREEN");
    if (fails.length) process.exit(1);
    break;
  }

  case "srcdiff": {
    if (!file) die("usage: fmworld srcdiff <world.json> [<srcdir>]");
    const srcdir = pos[1] || join(dirname(file), "src");
    if (!existsSync(srcdir)) die(`no source tree at ${srcdir} (run split first?)`);
    const compiled = compileWorld(srcdir, resolveDictsRoot(srcdir, f1(flags, "dicts")));
    const onDisk = loadWorld(file);
    const lines = [];
    // build.yaml stamp: worldOverview.name is verified against the stamped
    // title separately, then exempted from the tree diff (the template owns
    // the shipped displayed title; every other field stays strict).
    const stamp = stampExpectation(file);
    if (stamp?.malformed) {
      console.error(`warn: ${stamp.malformed} - comparing strictly (no stamp exemption)`);
    } else if (stamp) {
      const name = onDisk.worldOverview?.name;
      if (name !== stamp.expected) {
        lines.push(`diff: worldOverview.name: json ${JSON.stringify(name)} != build.yaml stamp ${JSON.stringify(stamp.expected)}`);
      }
      if (compiled.worldOverview && typeof compiled.worldOverview === "object") {
        compiled.worldOverview.name = name;
      }
    }
    lines.push(...diffTrees(compiled, onDisk));
    if (!lines.length) console.log("diff: src and world json are in sync");
    else {
      console.log(lines.join("\n"));
      console.log(`diff: ${lines.length} divergence line(s) - src is authoring truth; recompile or fix the json`);
    }
    if (flags.strict && lines.length) process.exit(1);
    break;
  }

  case "sources-status": {
    if (!file) die("usage: fmworld sources-status <world.json> [<srcdir>]");
    const srcdir = pos[1] || join(dirname(file), "src");
    if (!existsSync(srcdir)) die(`no source tree at ${srcdir} (run split first?)`);
    const rebuilt = compileWorld(srcdir, resolveDictsRoot(srcdir, f1(flags, "dicts")));
    const stamp = stampExpectation(file);
    if (stamp?.malformed) {
      console.error(`error: ${basename(file)}: ${stamp.malformed} - fix build.yaml (doctor checks its shape)`);
      process.exit(1);
    }
    if (stamp) {
      // Stamp-aware gate: worldOverview.name must equal the build.yaml stamp
      // exactly; every other field must match compile(src) exactly. This is
      // GREEN on correctly build-stamped worlds and RED on real drift, on a
      // stale/wrong stamp, and on the raw-compile bypass (unstamped name).
      let onDisk;
      try {
        onDisk = JSON.parse(readFileSync(file, "utf8"));
      } catch (e) {
        console.error(`error: ${basename(file)} is unparseable json: ${String(e.message || e).slice(0, 80)}`);
        process.exit(1);
      }
      const name = onDisk.worldOverview?.name;
      if (name !== stamp.expected) {
        console.error(`stamp mismatch: ${basename(file)} worldOverview.name is ${JSON.stringify(name)} but build.yaml stamps ${JSON.stringify(stamp.expected)} - run the owner-sanctioned build (or "fmworld compile ${basename(file)} ${srcdir} --stamp-title ${JSON.stringify(stamp.expected)}") so the shipped title carries the version`);
        process.exit(1);
      }
      // neutralize the name (verified above against the stamp), then strict
      // compare everything else
      const neutralized = { ...rebuilt, worldOverview: { ...rebuilt.worldOverview, name } };
      if (serializeWorld(neutralized) === serializeWorld(onDisk)) {
        console.log(`up to date: compiled sources match ${basename(file)} (build.yaml stamp verified: ${name})`);
        break;
      }
      const lines = diffTrees(neutralized, onDisk);
      console.error(lines.length
        ? `drift: ${basename(file)} diverges from compile(src) beyond worldOverview.name:\n${lines.join("\n")}`
        : `drift: ${basename(file)} differs from compile(src) beyond worldOverview.name (key order or formatting)`);
      process.exit(1);
    }
    // no stamp config: strict byte compare + mtime direction
    const reser = serializeWorld(rebuilt);
    const disk = readFileSync(file, "utf8");
    if (reser === disk) {
      console.log(`up to date: compiled sources match ${basename(file)}`);
      break;
    }
    const jsonMtime = statSync(file).mtimeMs;
    const srcMtime = newestMtime(srcdir);
    if (srcMtime > jsonMtime) {
      console.error(`recompile needed: sources under ${srcdir} are newer than ${basename(file)} - run "fmworld compile ${basename(file)} ${srcdir}"`);
    } else {
      console.error(`drift: ${basename(file)} is newer than the sources - it looks hand-edited; recompiling will overwrite those edits`);
    }
    process.exit(1);
    break;
  }

  case "check": {
    // Bundled per-world gate: validate + lint (warnings fail) + src sync.
    // Stages run as the same CLI in child processes, so the semantics are
    // exactly the standalone commands'; any stage failing turns the bundle red.
    if (!file) die("usage: fmworld check <world.json> [<srcdir>]");
    const self = fileURLToPath(import.meta.url);
    const syncArgs = pos[1] ? [pos[1]] : [];
    const dictsArgs = typeof f1(flags, "dicts") === "string" ? ["--dicts", f1(flags, "dicts")] : [];
    const stages = [
      ["validate", ["validate", file]],
      ["lint", ["lint", file, "--fail-on-warns", ...dictsArgs]],
      ["sync", ["sources-status", file, ...syncArgs, ...dictsArgs]],
    ];
    const failed = [];
    for (const [name, stageArgs] of stages) {
      console.log(`== check: ${name} ==`);
      const r = spawnSync(process.execPath, [self, ...stageArgs], { stdio: "inherit" });
      if (r.status !== 0) failed.push(name);
    }
    if (failed.length) {
      console.error(`check: RED (${failed.join(", ")} failed)`);
      process.exit(1);
    }
    console.log("check: GREEN (validate + lint + src sync)");
    break;
  }
  case "script-check": {
    // Run every script in the world through a Node VM with a best-effort stub
    // surface: catches syntax errors, undefined globals, obvious runtime
    // crashes and runaway loops. A smoke level, not the app's real runtime;
    // the static rules (validate/lint) carry the referential checks.
    if (!file) die("usage: fmworld script-check <world.json>");
    const w = loadWorld(file);
    const scripts = scriptInventory(w);
    if (!scripts.length) { console.log(`script-check: no scripts in ${basename(file)}`); break; }
    let failures = 0;
    for (const sc of scripts) {
      const res = runScriptInVm(sc, w);
      if (res.ok) console.log(`ok: ${sc.homeLabel} (${sc.timing})`);
      else { failures += 1; console.log(`ERROR: ${sc.homeLabel} (${sc.timing}): ${res.error}`); }
    }
    if (failures) { console.error(`script-check: ${failures} of ${scripts.length} script(s) failed`); process.exit(1); }
    console.log(`script-check: ${scripts.length} script(s), all clean`);
    break;
  }
  default:
    console.log(`fmworld — Formamorph world CLI

  validate <file> [--verbose]          referential + schema checks
  summary <file>                       YAML overview of the world
  show <file> <selector>               print one node (media stripped)
                                          selectors: overview stat:<id> loc:<id> ent:<id>
                                                     dict:<id> entry:<id> trait:<id>
                                                     group:<id> opening:<id> update:<id> conn:<id>
                                                     placeholder:<id> phval:<id>
  patch <file> <selector> <field> --search S --replace R [--dry]
  add-stat <file> --where world|persona --id --name [--min --max --starting
            --desc --unit raw|percent --hidden --morph "Name[:by],..."
            --descriptors "T:text;T:text"]
  add-group <file> --id --name [--desc --ai-desc --max-picks --min-picks --order]
  set-group <file> <groupId> [--min-picks N] [--max-picks N] [--desc D] [--ai-desc D]
  add-trait <file> --group G --id --name [--desc --ai-desc --default --order
            --mods "statId:facet:amount,..."]
  add-dict <file> --id --name [--desc]
  add-entry <file> --dict D --id --name --keys k1,k2 --value V [--constant] [--position before|after]
  add-loc <file> --id --name [--parent L] [--start] [--player-desc --ai-desc --ai-summary --tags --x --y]
  add-ent <file> --id --name [--type Person] [--persona] [--at locId] [--quote-color key|auto] [--vrm-pick default|world:<id>|library:<id>] [--player-desc --ai-desc --ai-summary --tags --aliases a,b]
  place <file> <ent:selector> --at <locId> | --remove   (placement via entity routines)
  migrate-placement <file> [--keep-legacy]              (move locations[].entities intent into entity routines)
  add-opening <file> --id --kind narration|action --text T --weight N
  add-update <file> --id --name --prompt P --stats a,b
  add-connection <file> --a locId --b locId [--hint-a TEXT] [--hint-b TEXT] [--id ID]
  add-placeholder <file> --id --name
  add-phvalue <file> --ph PHID --text TEXT [--id ID]
  add-tool <file> --name N --desc D --code CODE [--id ID] [--params-json JSON]
                                          [--handler-timing T] [--handler-reply R]
                                          [--handler-json JSON] [--empty-result T]
                                          [--offered-to LIST]
  add-script <file> --timing T --code CODE [--name N] [--id ID] [--order N]
  add-item <file> --name N [--id ID] [--desc D] [--ai-desc D] [--ai-summary D]
  add-effect <file> --name N --desc D [--id ID] [--duration instant|permanent|time:H]
                                          [--modifiers-json JSON]
  add-option <file> --name N [--id ID] [--type boolean] [--default true|false]
                                          [--desc D] [--mid-game] [--option-json JSON]
  edit <file> <selector> [--set k=v ...] [--set-json k=json] [--unset k ...]
  rm <file> <selector> [--cascade]        (cleans references; refuses starting loc / persona)
  pick <file> <selector> <index>          move images[index] to the head (displayed image)
  lint <file> [--strict]                  quality warnings bench (warnings only by default)
  script-check <file>                     run every script in a VM (smoke level)
  refs <file> <selector>                  inbound references to a node
  diff <fileA> <fileB>                    media-aware node-level diff
  scaffold <outfile> --name NAME [--author A] [--desc D]
  gen <file> --targets thumbnail,loc:<id>,ent:<id> [--comfy URL] [--ckpt NAME]
        [--outdir DIR] [--prompt key=text] [--ref key=/path.png] [--denoise N]
        [--seed N] [--steps N] [--cfg N] [--sampler N] [--neg TEXT] [--style TEXT]
  embed <file> --from DIR --map "key=file.webp[#Name],..." [--quality Q] [--append]
  optimize-images <file>          downscale over-budget or lossless embedded images to lossy WebP within the engine's caps (autofires on compile; --no-image-opt skips it)
  normalize-media <file>          derive worldOverview.mediaList from named media (app resolves script media writes by name against it)

  # standalone Dictionary files (reusable lorebooks, formamorphKind: dictionary)
  dict-new <file> --name NAME [--author A] [--desc D] [--tags t1,t2]
  dict-validate <file>                schema gate (same contract as world validate)
  dict-lint <file> [--strict]         quality warnings (substring keys, inert, regex)
  srcdiff <world.json> [<srcdir>] [--strict]  src-vs-json divergence report
                                          (with a build.yaml beside the json,
                                          worldOverview.name is verified
                                          against the stamp, not tree-diffed)
  check <world.json> [<srcdir>]         bundled gate: validate + lint
                                          (--fail-on-warns) + src sync
  stats <world.json> [...] [--yaml] [--kb-book ID] [--per-book]
                                 per-world counts table (+ per-book rows with
                                 --per-book) for comparison docs
  doctor [--root DIR] [--manifests LIST]   toolchain health: GREEN/RED summary
  kb-parity [--repair] [--strict] <world.json> [...]  shared-book keyword drift
                                   (report; --repair syncs via source + compile;
                                   non-gating unless --strict)
  dict-add <file> --id --name --keys k1,k2 --value V [--position before|after]
            [--constant] [--secondary-keys a,b] [--use-regex] [--case-sensitive]
            [--match-whole-words] [--priority N] [--scan-depth N]
  dict-edit <file> <entry-id> [--set k=v ...] [--unset k ...]
  dict-rm <file> <entry-id>
  dict-import-world <dictfile> --from-world <world.json>   (pull world dicts in)

  # world sources: author content as small YAML files, compile to world json
  split <world.json> <srcdir>             decompose a world into the source tree
  compile <world.json> <srcdir> [--stamp-title T]
                                          assemble sources -> world json (validate fail-closed, .bak);
                                          --stamp-title sets worldOverview.name before the gate
  migrate <world.json> <srcdir>           split + verify round-trip is byte-identical
  sources-status <world.json> [<srcdir>]  src-sync gate: json == compile(src);
                                          with a build.yaml beside the json,
                                          worldOverview.name must equal the
                                          stamped title (template + semver) and
                                          every other field is strict

  config                            show resolved settings and their sources

Mutating commands validate after the change and keep <file>.bak.`);
}