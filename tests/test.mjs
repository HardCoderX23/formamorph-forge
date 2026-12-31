// Tests for the fmworld CLI. Run with: node --test tests/test.mjs
// (the file form; directory form is not runner-supported in this env)
// Uses node:test (built in, Node >= 18). No dependencies.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "tools", "fmworld.mjs");
const FIXTURES = join(HERE, "fixtures");

function run(...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function tmpWorld(name = "Test World") {
  const dir = mkdtempSync(join(tmpdir(), "fmw-"));
  const file = join(dir, "world.json");
  const r = run("scaffold", file, "--name", name);
  assert.equal(r.code, 0, "scaffold failed: " + r.err);
  return { dir, file, w: () => JSON.parse(readFileSync(file, "utf8")) };
}

function writeWorld(file, obj) {
  writeFileSync(file, JSON.stringify(obj, null, 2));
}

test("scaffold produces a world that validates", () => {
  const { file, w } = tmpWorld();
  const r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.equal(w().version, "3.12.0");
  assert.equal(w().appVersion, "3.12.0");
  assert.equal(w().locations.filter((l) => l.isStarting).length, 1);
  assert.equal(w().entities.filter((e) => e.customPersona).length, 1);
});

test("summary renders YAML with the world name", () => {
  const { file } = tmpWorld("Summary World");
  const r = run("summary", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^world: "Summary World"$/m);
});

test("show prints a node with media stripped", () => {
  const { file, w } = tmpWorld();
  const data = w();
  data.worldOverview.thumbnail = "data:image/webp;base64,AAAA";
  writeWorld(file, data);
  const r = run("show", file, "overview");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /<media/);
  assert.doesNotMatch(r.out, /AAAA/);
});

test("show on unknown selector fails", () => {
  const { file } = tmpWorld();
  const r = run("show", file, "stat:nope");
  assert.equal(r.code, 1);
});

test("validate catches duplicate ids", () => {
  const { file, w } = tmpWorld();
  const data = w();
  data.locations.push({ ...data.locations[0], name: "Dupe" });
  writeWorld(file, data);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /duplicate ids/);
});

test("validate catches non-ascending descriptor thresholds", () => {
  const { file, w } = tmpWorld();
  const data = w();
  const p = data.entities.find((e) => e.customPersona);
  p.stats.push({
    id: "bad", name: "Bad", type: "number", description: "", min: 0, max: 100,
    value: 0, starting: 0, regen: 0, thresholdUnit: "percent",
    descriptors: [
      { id: "b1", threshold: 80, description: "a" },
      { id: "b2", threshold: 20, description: "b" },
    ],
  });
  writeWorld(file, data);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /not ascending/);
});

test("validate catches dangling connection and parentId refs", () => {
  const { file, w } = tmpWorld();
  const data = w();
  data.connections.push({ id: "c1", a: "loc-start", b: "loc-ghost", aToB: { hint: "" }, bToA: { hint: "" } });
  data.locations[0].parentId = "loc-ghost";
  writeWorld(file, data);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /loc-ghost/);
});

test("validate allows several starting locations but rejects zero", () => {
  const { file, w } = tmpWorld();
  const data = w();
  data.locations.push({ id: "loc-2", name: "Two", isStarting: true, canvasPosition: { x: 0, y: 0 } });
  writeWorld(file, data);
  const ok = run("validate", file);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /starting locations/);
  const none = w();
  none.locations.forEach((l) => { l.isStarting = false; });
  writeWorld(file, none);
  const bad = run("validate", file);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /no starting location/);
});

test("add-stat then show round-trips", () => {
  const { file, w } = tmpWorld();
  const r = run("add-stat", file, "--where", "persona", "--id", "luck", "--name", "Luck",
    "--min", "0", "--max", "100", "--starting", "50", "--desc", "fortune",
    "--descriptors", "25:low;75:high;100:maximum");
  assert.equal(r.code, 0, r.err);
  const s = w().entities.find((e) => e.customPersona).stats.find((s) => s.id === "luck");
  assert.equal(s.starting, 50);
  assert.equal(s.descriptors.length, 3);
  const show = run("show", file, "stat:luck");
  assert.match(show.out, /"name": "Luck"/);
  assert.equal(run("validate", file).code, 0);
});

test("edit sets, unset, and set-json fields", () => {
  const { file, w } = tmpWorld();
  run("add-ent", file, "--id", "npc", "--name", "NPC", "--type", "Person");
  let r = run("edit", file, "ent:npc", "--set", "aliases=a,b", "--set-json", 'stats=[]', "--set", "hidden=true");
  assert.equal(r.code, 0, r.err);
  let n = w().entities.find((e) => e.id === "npc");
  assert.deepEqual(n.aliases, "a,b"); // plain string (JSON.parse of "a,b" fails)
  assert.deepEqual(n.stats, []);
  assert.equal(n.hidden, true);
  r = run("edit", file, "ent:npc", "--set-json", 'aliases=["a","b"]', "--unset", "hidden");
  assert.equal(r.code, 0, r.err);
  n = w().entities.find((e) => e.id === "npc");
  assert.deepEqual(n.aliases, ["a", "b"]);
  assert.equal("hidden" in n, false);
  assert.equal(run("validate", file).code, 0);
});

test("patch --dry leaves the file untouched; real patch applies", () => {
  const { file, w } = tmpWorld();
  run("add-opening", file, "--id", "op", "--kind", "narration", "--text", "alpha beta alpha gamma", "--weight", "2");
  const before = readFileSync(file, "utf8");
  const dry = run("patch", file, "opening:op", "text", "--search", "gamma", "--replace", "GAMMA", "--dry");
  assert.equal(dry.code, 0, dry.err);
  assert.equal(readFileSync(file, "utf8"), before, "dry run must not write");
  const real = run("patch", file, "opening:op", "text", "--search", "alpha beta", "--replace", "ALPHA beta");
  assert.equal(real.code, 0, real.err);
  assert.match(w().worldOverview.openings[0].text, /^ALPHA beta/);
});

test("patch refuses ambiguous search strings", () => {
  const { file } = tmpWorld();
  run("add-opening", file, "--id", "op", "--kind", "narration", "--text", "alpha beta alpha", "--weight", "1");
  const r = run("patch", file, "opening:op", "text", "--search", "alpha", "--replace", "X");
  assert.equal(r.code, 1);
  assert.match(r.err, /not unique/);
});

test("rm stat cleans trait modifiers and statUpdates refs", () => {
  const { file, w } = tmpWorld();
  run("add-group", file, "--id", "g1", "--name", "G1");
  run("add-stat", file, "--where", "persona", "--id", "tmpstat", "--name", "Tmp", "--min", "0", "--max", "10", "--starting", "0", "--desc", "t");
  run("add-trait", file, "--group", "g1", "--id", "t1", "--name", "T1", "--mods", "tmpstat:value:5");
  run("add-update", file, "--id", "u1", "--name", "U1", "--prompt", "p", "--stats", "Tmp");
  const r = run("rm", file, "stat:tmpstat");
  assert.equal(r.code, 0, r.err);
  const data = w();
  const p = data.entities.find((e) => e.customPersona);
  assert.deepEqual(p.traits.find((t) => t.id === "t1").modifiers, []);
  assert.deepEqual(data.statUpdates.find((s) => s.id === "u1").stats, []);
  assert.equal(p.stats.some((s) => s.id === "tmpstat"), false);
});

test("rm location cleans connections and re-parents children", () => {
  const { file, w } = tmpWorld();
  run("add-loc", file, "--id", "a", "--name", "A", "--parent", "loc-start");
  run("add-loc", file, "--id", "b", "--name", "B", "--parent", "a");
  run("add-connection", file, "--a", "loc-start", "--b", "a", "--id", "c1");
  const r = run("rm", file, "loc:a");
  assert.equal(r.code, 0, r.err);
  const data = w();
  assert.equal(data.connections.some((c) => c.a === "a" || c.b === "a"), false);
  assert.equal(data.locations.find((l) => l.id === "b").parentId, "loc-start");
});

test("rm opening cleans its weight", () => {
  const { file, w } = tmpWorld();
  run("add-opening", file, "--id", "op", "--kind", "action", "--text", "x", "--weight", "4");
  const r = run("rm", file, "opening:op");
  assert.equal(r.code, 0, r.err);
  assert.equal("op" in w().worldOverview.openingWeights, false);
});

test("rm refuses starting location, persona, and un-cascaded groups", () => {
  const { file } = tmpWorld();
  assert.equal(run("rm", file, "loc:loc-start").code, 1);
  assert.equal(run("rm", file, "ent:pc-player").code, 1);
  run("add-group", file, "--id", "g", "--name", "G");
  run("add-trait", file, "--group", "g", "--id", "t", "--name", "T");
  const noCascade = run("rm", file, "group:g");
  assert.equal(noCascade.code, 1);
  assert.match(noCascade.err, /--cascade/);
  assert.equal(run("rm", file, "group:g", "--cascade").code, 0);
});

test("group min-picks can be tightened after traits exist", () => {
  const { file, w } = tmpWorld();
  const r1 = run("add-group", file, "--id", "g", "--name", "G");
  assert.equal(r1.code, 0, r1.err); // minPicks defaults to 0 so this validates
  run("add-trait", file, "--group", "g", "--id", "t", "--name", "T", "--default");
  const r2 = run("set-group", file, "g", "--min-picks", "1");
  assert.equal(r2.code, 0, r2.err);
  assert.equal(w().entities.find((e) => e.customPersona).traitGroups.find((g) => g.id === "g").minPicks, 1);
});

test("embed wires webp data-URLs into thumbnail and entity", () => {
  const { file, w } = tmpWorld();
  const r = run("embed", file, "--from", FIXTURES, "--map", "thumbnail=tiny.webp,ent:pc-player=tiny.webp");
  assert.equal(r.code, 0, r.err);
  const data = w();
  assert.match(data.worldOverview.thumbnail, /^data:image\/webp;base64,/);
  assert.match(data.entities.find((e) => e.id === "pc-player").images[0].data, /^data:image\/webp;base64,/);
  assert.equal(run("validate", file).code, 0);
});

test("embed --append adds to the images array instead of replacing", () => {
  const { file, w } = tmpWorld();
  run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny.webp");
  run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny.webp", "--append");
  assert.equal(w().entities.find((e) => e.id === "pc-player").images.length, 2);
  assert.equal(run("validate", file).code, 0);
});

test("embed carries a display name via #Name", () => {
  const { file, w } = tmpWorld();
  const r = run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny.webp#My Look");
  assert.equal(r.code, 0, r.err);
  const im = w().entities.find((e) => e.id === "pc-player").images[0];
  assert.equal(im.name, "My Look");
  assert.match(im.data, /^data:image\/webp;base64,/);
});

test("normalize-media derives worldOverview.mediaList from named media", () => {
  const { file, w } = tmpWorld();
  run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny.webp#Base Look");
  assert.equal(Object.keys(w().worldOverview.mediaList || {}).length, 0);
  const r = run("normalize-media", file);
  assert.equal(r.code, 0, r.err);
  const list = Object.values(w().worldOverview.mediaList);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "Base Look");
  assert.equal(list[0].kind, "image");
  assert.match(list[0].data, /^data:image\/webp;base64,/);
  // the link is mapped to the registry entry's media id
  const link = w().entities.find((e) => e.id === "pc-player").images[0];
  assert.equal(link.mediaId, list[0].id);
  // idempotent: a second run adds nothing and re-maps nothing
  const second = run("normalize-media", file);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /0 media entries added, 0 link\(s\) mapped/);
  assert.equal(Object.values(w().worldOverview.mediaList).length, 1);
  assert.equal(run("validate", file).code, 0);
});

test("embed converts png to webp when cwebp is available", (t) => {
  const probe = spawnSync("cwebp", ["-version"], { encoding: "utf8" });
  if (probe.status !== 0) return t.skip("cwebp not installed");
  const { file, w } = tmpWorld();
  // 1x1 png
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const dir = mkdtempSync(join(tmpdir(), "fmw-png-"));
  writeFileSync(join(dir, "one.png"), png);
  const r = run("embed", file, "--from", dir, "--map", "thumbnail=one.png");
  assert.equal(r.code, 0, r.err);
  assert.match(w().worldOverview.thumbnail, /^data:image\/webp;base64,/);
});

test("placeholder and connection lifecycle", () => {
  const { file, w } = tmpWorld();
  run("add-placeholder", file, "--id", "ph", "--name", "PH");
  run("add-phvalue", file, "--ph", "ph", "--text", "value one");
  const vid = w().placeholders.find((p) => p.id === "ph").values[0].id;
  assert.equal(run("rm", file, "phval:" + vid).code, 0);
  assert.equal(w().placeholders.find((p) => p.id === "ph").values.length, 0);
  run("add-loc", file, "--id", "x", "--name", "X");
  run("add-connection", file, "--a", "loc-start", "--b", "x", "--id", "cx");
  assert.equal(run("rm", file, "conn:cx").code, 0);
  assert.equal(w().connections.length, 0);
  assert.equal(run("rm", file, "placeholder:ph").code, 0);
});

test(".env in cwd is read and config reports sources", () => {
  const dir = mkdtempSync(join(tmpdir(), "fmw-env-"));
  writeFileSync(join(dir, ".env"), '# comment\nexport FM_COMFY_URL="http://env.test:1234"\nFM_CKPT=TestCkpt.safetensors\n');
  const r = spawnSync(process.execPath, [CLI, "config"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /comfy\s+http:\/\/env\.test:1234\s+\(\.env\)/);
  assert.match(r.stdout, /ckpt\s+TestCkpt\.safetensors\s+\(\.env\)/);
  assert.match(r.stdout, new RegExp("dotenv\\s+[^\\n]*" + dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/\\.env"));
});

test("real environment variables override .env", () => {
  const dir = mkdtempSync(join(tmpdir(), "fmw-env2-"));
  writeFileSync(join(dir, ".env"), "FM_COMFY_URL=http://env.test:1234\n");
  const r = spawnSync(process.execPath, [CLI, "config"], {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, FM_COMFY_URL: "http://real.test:9999" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /comfy\s+http:\/\/real\.test:9999\s+\(environment\)/);
});

test("config reports non-env settings as default and lists dotenv sources", () => {
  const dir = mkdtempSync(join(tmpdir(), "fmw-env3-"));
  const r = spawnSync(process.execPath, [CLI, "config"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /comfy\s+\S+\s+\((default|\.env|environment)\)/);
  assert.match(r.stdout, /steps\s+30\s+\(default\)/);
  assert.match(r.stdout, /cfg\s+5\s+\(default\)/);
  assert.match(r.stdout, /dotenv\s+/);
});

test("pick reorders images so the chosen index displays", () => {
  const { file, w } = tmpWorld();
  run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny.webp");
  run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny2.webp", "--append");
  const a = "data:image/webp;base64," + readFileSync(join(FIXTURES, "tiny.webp")).toString("base64");
  const b = "data:image/webp;base64," + readFileSync(join(FIXTURES, "tiny2.webp")).toString("base64");
  assert.equal(w().entities.find((e) => e.id === "pc-player").images[0].data, a);
  run("pick", file, "ent:pc-player", "1");
  assert.equal(w().entities.find((e) => e.id === "pc-player").images[0].data, b);
  assert.equal(w().entities.find((e) => e.id === "pc-player").images[1].data, a);
});

test("lint flags thin structure without failing", () => {
  const { file } = tmpWorld();
  run("add-stat", file, "--where", "persona", "--id", "bare", "--name", "Bare", "--desc", "x");
  run("add-placeholder", file, "--id", "ph2", "--name", "Thin");
  run("add-phvalue", file, "--ph", "ph2", "--text", "only one");
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stat bare has no descriptors/);
  assert.match(r.out, /placeholder ph2 has <3 values/);
  assert.equal(run("lint", file, "--strict").code, 1);
});

test("lint flags stamp drift when build.yaml semver is missing from the name", () => {
  const { dir, file, w } = tmpWorld("Drift World");
  const obj = w();
  obj.worldOverview.name = "Drift World";
  writeWorld(file, obj);
  writeFileSync(join(dir, "build.yaml"), "semver: 0.0.2\nalpha: true\n");
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stamp drift: build\.yaml semver 0\.0\.2 but worldOverview\.name lacks the 0\.0\.2 suffix/);
  // a stamped name clears the drift warning
  obj.worldOverview.name = "Drift World 0.0.2";
  writeWorld(file, obj);
  assert.ok(!/stamp drift/.test(run("lint", file).out));
  // no build.yaml beside the json: no drift warning at all
  rmSync(join(dir, "build.yaml"));
  assert.ok(!/stamp drift/.test(run("lint", file).out));
});

test("lint --fail-on-warns fails on warnings but not on infos alone", () => {
  const { file } = tmpWorld();
  // scaffold carries warnings (missing imageTags etc.) and no infos-only world
  // is needed: assert the flag gates warns, and plain lint stays exit-0
  const plain = run("lint", file);
  assert.equal(plain.code, 0, "plain lint must not fail the run on warns");
  assert.match(plain.out, /^warn: /m);
  const strictWarns = run("lint", file, "--fail-on-warns");
  assert.equal(strictWarns.code, 1, "--fail-on-warns must exit 1 when warnings exist");
});

test("lint flags missing playerDescription (info) and entity-less locations (warn, raised above the app)", () => {
  const { file } = tmpWorld();
  // scaffold: pc-player is customPersona with no playerDescription (info), and
  // loc-start is referenced by no non-persona entity. The app classifies
  // location-no-entities as info; fmworld raises it to a warning so the ship
  // gate fails until the location is occupied.
  const out = run("lint", file).out;
  assert.match(out, /info: entity pc-player \(Player\) has no playerDescription/);
  assert.match(out, /warn: location loc-start \(Starting Location\) contains no entities/);
  // placing a non-persona entity clears the location class (customPersona placements
  // do NOT count toward "contains entities", mirroring the app's rule)
  run("add-ent", file, "--id", "npc", "--name", "NPC", "--type", "Person");
  assert.equal(run("place", file, "ent:npc", "--at", "loc-start").code, 0);
  const out2 = run("lint", file).out;
  assert.doesNotMatch(out2, /location loc-start \(Starting Location\) contains no entities/);
  // the playerDescription class is per-entity and survives the placement
  assert.match(out2, /info: entity pc-player \(Player\) has no playerDescription/);
});

test("lint flags dict keyword dups (warn), substring clusters and shared-kb parity (info)", () => {
  const { file, w } = tmpWorld();
  const j = w();
  j.dictionaries = [
    { id: "dict-a", name: "A", entries: [
      { id: "e1", name: "E1", key: ["facehugger", "collar"], value: "x" },
      { id: "e2", name: "E2", key: ["facehugger", "collar holder"], value: "y" },
    ] },
    { id: "dict-b", name: "B", entries: [
      { id: "e3", name: "E3", key: ["collar"], value: "z" },
    ] },
  ];
  writeWorld(file, j);
  let out = run("lint", file).out;
  assert.match(out, /warn: .*keyword "facehugger" repeated inside book dict-a/);
  assert.match(out, /info: .*substring cluster/);
  assert.match(out, /info: .*keyword "collar" appears in 2 books/);
  assert.doesNotMatch(out, /shared book/); // single file: no parity check
  const { file: file2 } = tmpWorld("World Two");
  const j2 = JSON.parse(readFileSync(file2, "utf8"));
  j2.dictionaries = [{ id: "dict-a", name: "A", entries: [
    { id: "e1", name: "E1", key: ["facehugger"], value: "x" },
  ] }];
  writeWorld(file2, j2);
  out = run("lint", file, file2).out;
  // shared vocabulary = entries held by 2+ worlds; the world-2-only entry
  // is borrowed, not drift
  assert.match(out, /shared book dict-a: world.json missing 1 keyword/);
  assert.match(out, /borrowed|present in/);
});

test("fmworld diff reports src-vs-json divergence in both directions", () => {
  const { dir, file } = tmpWorld();
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  assert.match(run("srcdiff", file).out, /in sync/);
  // json hand-edited without recompiling
  const j = JSON.parse(readFileSync(file, "utf8"));
  j.locations[0].name = "Hand Edited";
  writeWorld(file, j);
  let out = run("srcdiff", file).out;
  assert.match(out, /diff: locations\/.*field name differs/);
  // restore json from src, then edit src without recompiling
  assert.equal(run("compile", file, srcdir).code, 0);
  assert.match(run("srcdiff", file).out, /in sync/);
  const idx = YAML.parse(readFileSync(join(srcdir, "locations", "index.yaml"), "utf8"));
  const lp = join(srcdir, "locations", `${idx[0]}.yaml`);
  const node = YAML.parse(readFileSync(lp, "utf8"));
  node.name = "Src Edited";
  writeFileSync(lp, YAML.stringify(node, { lineWidth: 0 }));
  out = run("srcdiff", file).out;
  assert.match(out, /diff: locations\/.*field name differs/);
  assert.equal(run("srcdiff", file, "--strict").code, 1);
});

test("kb-parity reports drift and borrows, repairs via source + compile", () => {
  const a = tmpWorld("World A");
  const b = tmpWorld("World B");
  const ja = a.w();
  const jb = b.w();
  ja.dictionaries = [{ id: "dict-x", name: "X", entries: [
    { id: "e1", name: "E1", key: ["alpha", "beta"], value: "v" },
    { id: "e2", name: "E2", key: ["gamma"], value: "w" },
  ] }];
  jb.dictionaries = [{ id: "dict-x", name: "X", entries: [
    { id: "e1", name: "E1", key: ["alpha"], value: "v" },
  ] }];
  const fa = join(a.dir, "world-a.json");
  const fb = join(b.dir, "world-b.json");
  writeWorld(fa, ja);
  writeWorld(fb, jb);
  assert.equal(run("split", fa, join(a.dir, "src")).code, 0);
  assert.equal(run("split", fb, join(b.dir, "src")).code, 0);
  const rep = run("kb-parity", fa, fb);
  assert.equal(rep.code, 0); // non-gating by default even with drift
  assert.match(rep.out, /drift: dict-x: world-b\.json missing 1 keyword/);
  assert.match(rep.out, /borrowed: dict-x\/e2 present in world-a\.json only/);
  const fixed = run("kb-parity", "--repair", fa, fb);
  assert.equal(fixed.code, 0);
  assert.match(fixed.out, /repair: world-b\.json: dict-x\/e1 \+= 1 keyword/);
  const rb = JSON.parse(readFileSync(fb, "utf8"));
  const e1 = rb.dictionaries.find((d) => d.id === "dict-x").entries.find((e) => e.id === "e1");
  assert.deepEqual([...e1.key].sort(), ["alpha", "beta"]);
  const src = readFileSync(join(b.dir, "src", "dictionaries", "dict-x.yaml"), "utf8");
  assert.ok(src.includes("beta"), "source yaml carries the synced keyword");
  assert.equal(run("validate", fb).code, 0);
  assert.match(run("kb-parity", fa, fb).out, /no shared-book drift/);
});

test("lint flags dangling trait group refs (world and entity scoped)", () => {
  const { file, w } = tmpWorld();
  const j = w();
  j.traits = [{ id: "t-ok", groupId: "tg-a" }, { id: "t-dang", groupId: "tg-missing" }];
  j.traitGroups = [{ id: "tg-a", name: "A" }];
  let other = j.entities.find((e) => !e.customPersona);
  if (!other) { other = { id: "ent-x", name: "X" }; j.entities.push(other); }
  other.traitGroups = [{ id: "tg-e", name: "E" }];
  other.traits = [{ id: "et-ok", groupId: "tg-e" }, { id: "et-dang", groupId: "tg-z" }];
  writeWorld(file, j);
  let out = run("lint", file).out;
  assert.match(out, /trait t-dang: groupId tg-missing not in world traitGroups/);
  assert.match(out, /entity .*: trait et-dang groupId tg-z not in world or entity traitGroups/);
  assert.doesNotMatch(out, /trait t-ok/);
  assert.doesNotMatch(out, /trait et-ok/);
  // resolving refs: no group warnings at all
  const j2 = w();
  j2.traits = [{ id: "t-ok", groupId: "tg-a" }];
  const other2 = j2.entities.find((e) => !e.customPersona);
  assert.ok(other2, "fixture entity present");
  other2.traits = [{ id: "et-ok", groupId: "tg-e" }];
  writeWorld(file, j2);
  out = run("lint", file).out;
  assert.doesNotMatch(out, /not in world traitGroups|not in world or entity traitGroups/);
});

test("split normalizes raw-string data-URL image entries with a warning", () => {
  const { dir, file } = tmpWorld();
  run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny.webp");
  const j = JSON.parse(readFileSync(file, "utf8"));
  const ent = j.entities.find((e) => Array.isArray(e.images) && e.images.length);
  ent.images[0] = ent.images[0].data; // corrupt: raw-string data URL
  writeWorld(file, j);
  const srcdir = join(dir, "src");
  const r = run("split", file, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /raw data-URL/);
  const y = readFileSync(join(srcdir, "entities", `${ent.id}.yaml`), "utf8");
  assert.doesNotMatch(y, /data:image/);
  assert.ok(y.includes(`images/${ent.id}-0.webp`), "path ref in source yaml");
  const out = join(dir, "recompiled.json");
  assert.equal(run("compile", out, srcdir).code, 0);
  const rw = JSON.parse(readFileSync(out, "utf8"));
  assert.ok(rw.entities.find((e) => e.id === ent.id).images[0].data.startsWith("data:image"));
});

test("lint --sources flags source-tree standard violations", () => {
  const { dir, file } = tmpWorld();
  run("embed", file, "--from", FIXTURES, "--map", "ent:pc-player=tiny.webp");
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  // clean tree: no source-tree warnings
  const clean = run("lint", file, "--sources", srcdir).out;
  assert.doesNotMatch(clean, /source-tree:/);
  // corrupt 1: base64 inline in a source (media must be by path)
  const ent = join(srcdir, "entities", "pc-player.yaml");
  const y = YAML.parse(readFileSync(ent, "utf8"));
  y.images[0] = { data: "data:image/webp;base64,AAAA" };
  writeFileSync(ent, YAML.stringify(y, { lineWidth: 0 }));
  assert.match(run("lint", file, "--sources", srcdir).out, /source-tree: .*base64/);
  // corrupt 2: folder collection without index.yaml (array order is the standard)
  rmSync(join(srcdir, "entities", "index.yaml"));
  assert.match(run("lint", file, "--sources", srcdir).out, /source-tree: .*index\.yaml/);
  // corrupt 3: manifest value that is not a path string
  writeFileSync(join(srcdir, "world.yaml"),
    YAML.stringify({ id: "x", version: "3.3.0", worldOverview: "system/overview.yaml", entities: { inline: true } }, { lineWidth: 0 }));
  assert.match(run("lint", file, "--sources", srcdir).out, /source-tree: .*world\.yaml/);
});

test("lint flags alias shapes and unused placeholders", () => {
  const { file, w } = tmpWorld();
  run("add-ent", file, "--id", "n2", "--name", "Gate Guard", "--aliases", "the gate guard,best friend");
  run("add-placeholder", file, "--id", "phx", "--name", "Unused Thing");
  for (const t of ["a", "b", "c"]) run("add-phvalue", file, "--ph", "phx", "--text", t);
  const r = run("lint", file);
  assert.match(r.out, /alias-leading-article: entity "Gate Guard"/);
  assert.match(r.out, /alias-lowercase-no-twin: entity "Gate Guard"/);
  assert.match(r.out, /placeholder phx .*defined but never used/);
  run("place", file, "ent:n2", "--at", "loc-start");
  // a plain name mention does NOT count as use; only a chip or a pin does
  run("edit", file, "ent:n2", "--set", "playerDescription=mentions Unused Thing near the gate");
  assert.match(run("lint", file).out, /defined but never used/);
  // chip with a REAL value id (add-phvalue assigns uuids) - the drill must resolve
  const phxVal = w().placeholders.find((p) => p.id === "phx").values[0].id;
  run("edit", file, "ent:n2", "--set", `playerDescription=carries {{ph:phx:world:${phxVal}}} near the gate`);
  assert.doesNotMatch(run("lint", file).out, /phx .*defined but never used/);
});

test("place assigns and removes entity placement; lint mirrors app rules", () => {
  const { file, w } = tmpWorld();
  run("add-ent", file, "--id", "npc", "--name", "NPC");
  let r = run("lint", file);
  assert.match(r.out, /entity npc .*placed in no location/);
  assert.match(r.out, /warn: location loc-start/);
  run("place", file, "ent:npc", "--at", "loc-start");
  const ent = w().entities.find((e) => e.id === "npc");
  assert.equal(ent.routines.length, 1);
  // canonical shape: schedule lives on the start, never on the routine;
  // name and weight are read unguarded by the app's presence UI
  const start = ent.routines[0].starts[0];
  assert.equal(start.place, "loc-start");
  assert.equal(start.schedule[0].action.place, "loc-start");
  assert.equal(typeof ent.routines[0].name, "string");
  assert.equal(start.weight, 1);
  assert.equal(ent.routines[0].schedule, undefined);
  assert.equal(run("validate", file).code, 0);
  r = run("lint", file);
  assert.doesNotMatch(r.out, /placed in no location/);
  assert.doesNotMatch(r.out, /contains no entities/);
  run("place", file, "ent:npc", "--remove");
  assert.equal((w().entities.find((e) => e.id === "npc").routines || []).length, 0);
  assert.match(run("lint", file).out, /placed in no location/);
});

test("lint covers story-support rules: chips, regexes, thresholds, weather, bounds", () => {
  const { file, w } = tmpWorld();
  // unknown placeholder chip in prose - U2 promoted chip-unknown to a validate
  // error, so it is planted by direct write (edit's post-condition would refuse it)
  // invalid regex entry + secondaryKeys without a primary key
  run("add-dict", file, "--id", "dk", "--name", "DK");
  run("add-entry", file, "--dict", "dk", "--id", "e1", "--name", "A", "--keys", "[unclosed", "--value", "x");
  // e1's useRegex + e2 (secondary-without-primary) are planted by direct write -
  // U10 promoted both to validate errors, so the CRUD post-condition refuses them
  const dr = w();
  const dk = dr.dictionaries.find((d) => d.id === "dk");
  dk.entries.find((e) => e.id === "e1").useRegex = true;
  dk.entries.push({ id: "e2", name: "B", secondaryKeys: ["extra"], value: "y" });
  writeWorld(file, dr);
  // duplicate descriptor threshold + start above top descriptor
  const d = w();
  d.stats.push({ id: "st1", name: "St1", type: "number", description: "", min: 0, max: 100, value: 10, starting: 10, regen: 0, thresholdUnit: "percent", descriptors: [{ id: "d1", threshold: 50, description: "Mid" }] });
  d.stats[0].descriptors.push({ id: "dup", threshold: 50, description: "Same band" });
  d.stats[0].starting = 200;
  writeWorld(file, d);
  const c = w();
  c.worldOverview.systemPrompt = "Follow the {{ph:nope-1:world:x}} marker.";
  writeWorld(file, c);
  const vr = run("validate", file);
  assert.equal(vr.code, 1);
  assert.match(vr.err, /chip-unknown-placeholder.*nope-1/);
  // U10: dict regex-invalid + secondary-without-primary are validate errors now
  assert.match(vr.err, /dictionary-regex-invalid/);
  assert.match(vr.err, /dictionary-secondary-without-primary/);
  const out = run("lint", file).out;
  assert.match(out, /duplicate descriptor threshold/);
  assert.match(out, /starting value 200 sits above the top descriptor/);
});

test("lint flags descriptor thresholds outside the stat's range (app rule stat-descriptor-out-of-range)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  // Softlock Debt/Her Money pattern: percent thresholds over a negative floor. -1% of
  // the -100000..10000000 span lands at -201000, below the floor - the band never fires.
  d.stats.push({ id: "debt", name: "Debt", type: "number", description: "", min: -100000, max: 10000000, value: 0, starting: 0, regen: 0, thresholdUnit: "percent", descriptors: [
    { id: "debt-credit", threshold: -1, description: "Credit owed to him" },
    { id: "debt-program", threshold: 100, description: "Owed to the program" } ] });
  // percent threshold above max
  d.stats.push({ id: "over", name: "Over", type: "number", description: "", min: 0, max: 100, value: 50, starting: 50, regen: 0, thresholdUnit: "percent", descriptors: [
    { id: "o1", threshold: 150, description: "Too high" } ] });
  // raw threshold outside the range
  d.stats.push({ id: "rawout", name: "Rawout", type: "number", description: "", min: 0, max: 100, value: 50, starting: 50, regen: 0, thresholdUnit: "raw", descriptors: [
    { id: "r1", threshold: 150, description: "Too high" } ] });
  // negative floor banded on the span (the-road MG Affection pattern): no finding
  d.stats.push({ id: "aff", name: "Aff", type: "number", description: "", min: -4, max: 4, value: 0, starting: 0, regen: 0, thresholdUnit: "percent", descriptors: [
    { id: "a1", threshold: 0, description: "Enemy" },
    { id: "a2", threshold: 50, description: "Acquaintance" },
    { id: "a3", threshold: 100, description: "Soulmates" } ] });
  writeWorld(file, d);
  const out = run("lint", file).out;
  assert.match(out, /stat debt: descriptor "Credit owed to him" threshold -1 lands at raw -201000, outside the stat's range -100000\.\.10000000/);
  assert.match(out, /stat over: descriptor "Too high" threshold 150 lands at raw 150, outside the stat's range 0\.\.100/);
  assert.match(out, /stat rawout: descriptor "Too high" threshold 150 lands at raw 150, outside the stat's range 0\.\.100/);
  assert.doesNotMatch(out, /stat aff:/);
});

test("lint start-above-top descriptor reads percent thresholds over the span", () => {
  const { file, w } = tmpWorld();
  const d = w();
  // min -10 / max 30, top threshold 0 -> raw -10 (0% of the span is the floor, not zero);
  // a start of 0 sits above the top band. Percent-of-max would have computed 0 and missed it.
  d.stats.push({ id: "dngr", name: "Dngr", type: "number", description: "", min: -10, max: 30, value: 0, starting: 0, regen: 0, thresholdUnit: "percent", descriptors: [
    { id: "d1", threshold: 0, description: "Quiet" } ] });
  writeWorld(file, d);
  const out = run("lint", file).out;
  assert.match(out, /stat dngr: starting value 0 sits above the top descriptor \(effective -10\)/);
});

test("lint warns trait value deltas clamped at the stat floor (stat-trait-delta-clamped)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.traitGroups = [{ id: "tg-c", name: "C", order: 1, minPicks: 0, maxPicks: 3 }];
  d.stats.push({ id: "st-floor", name: "Floor", type: "number", description: "", min: 0, max: 100, value: 0, starting: 0, regen: 0, thresholdUnit: "percent", descriptors: [{ id: "f1", threshold: 50, description: "Mid" }] });
  d.stats.push({ id: "st-open", name: "Open", type: "number", description: "", min: 0, max: 100, value: 50, starting: 50, regen: 0, thresholdUnit: "percent", descriptors: [{ id: "o1", threshold: 50, description: "Mid" }] });
  d.traits = [
    // negative delta on a stat sitting at its floor: the clamp cancels it
    { id: "tr-neg", name: "Neg", groupId: "tg-c", order: 1, modifiers: [{ id: "m1", kind: "stat", statId: "st-floor", facet: "value", amount: -5 }] },
    // negative delta on a stat with headroom: applies, no finding
    { id: "tr-ok", name: "Ok", groupId: "tg-c", order: 2, modifiers: [{ id: "m2", kind: "stat", statId: "st-open", facet: "value", amount: -5 }] },
    // a min-facet row raises the floor above an otherwise-open start
    { id: "tr-min", name: "Min", groupId: "tg-c", order: 3, modifiers: [
      { id: "m3", kind: "stat", statId: "st-open", facet: "min", amount: 60 },
      { id: "m4", kind: "stat", statId: "st-open", facet: "value", amount: -5 }] },
  ];
  writeWorld(file, d);
  const out = run("lint", file).out;
  assert.match(out, /stat-trait-delta-clamped: stat "st-floor" \(Floor\): trait "tr-neg" \(Neg\) asks -5 but the stat starts at 0, at or under the trait's floor 0/);
  assert.doesNotMatch(out, /stat-trait-delta-clamped: stat "st-open" \(Open\): trait "tr-ok"/);
  assert.match(out, /stat-trait-delta-clamped: stat "st-open" \(Open\): trait "tr-min" \(Min\) asks -5 but the stat starts at 50, at or under the trait's floor 60/);
});

test("lint flags dangling statGroup/placeholderGroup references", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.statGroups = [{ id: "sg1", name: "Core", order: 0 }, { id: "sg2", name: "Child", parentId: "sg-missing", order: 1 }, { id: "sg3", name: "Bad", system: "widgets" }];
  d.stats.push({ id: "stat1", name: "Stat1", type: "number", description: "", min: 0, max: 100, value: 10, starting: 10, regen: 0, thresholdUnit: "percent", groupId: "sg-missing2", descriptors: [{ id: "sd1", threshold: 50, description: "Mid" }] });
  d.placeholderGroups = [{ id: "pg1", name: "P", parentId: "pg-nope" }];
  (d.placeholders ||= []).push({ id: "ph1", name: "One", groupId: "pg-missing", values: [{ id: "v1", text: "a" }, { id: "v2", text: "b" }, { id: "v3", text: "c" }] });
  writeWorld(file, d);
  const out = run("lint", file).out;
  assert.match(out, /stat stat1: groupId sg-missing2 matches no statGroup/);
  assert.match(out, /statGroup sg2: parentId sg-missing matches no statGroup/);
  assert.match(out, /statGroup sg3: unknown system value/);
  assert.match(out, /placeholder ph1: groupId pg-missing matches no placeholderGroup/);
  assert.match(out, /placeholderGroup pg1: parentId pg-nope matches no placeholderGroup/);
});

test("validate requires the six app-mandatory collections and flags unknown top-level fields", () => {
  const { file, w } = tmpWorld();
  const d = w();
  delete d.statUpdates;
  d.worldOverview.weather = { defaultWeather: "tornado" };
  writeWorld(file, d);
  let r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /required top-level field missing: statUpdates/);
  const d2 = w();
  d2.worldOverview.weather = { defaultWeather: "tornado" };
  d2.bodys = [{ id: "b1" }]; // typo of "bodies"
  writeWorld(file, d2);
  r = run("validate", file);
  assert.match(r.out + r.err, /unknown top-level field\(s\): bodys/);
});

test("validate warns (not errors) on worlds without a persona entity", () => {
  const { dir, file, w } = tmpWorld();
  const d = w();
  d.entities = d.entities.filter((e) => !e.customPersona);
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /no persona entity and no persona:true options/);
  // persona:true options satisfy the requirement (multi-persona community worlds)
  const file2 = join(dir, "world2.json");
  run("scaffold", file2, "--name", "Test World");
  const d2 = JSON.parse(readFileSync(file2, "utf8"));
  for (const e of d2.entities) { if (e.customPersona) { delete e.customPersona; e.persona = true; } }
  writeFileSync(file2, JSON.stringify(d2, null, 2));
  const r2 = run("validate", file2);
  assert.equal(r2.code, 0, r2.err);
  assert.match(run("lint", file2).out, /playable persona option/);
});

test("validate rejects trait-group minPicks above maxPicks", () => {
  const { file, w } = tmpWorld();
  const d = w();
  const p = d.entities.find((e) => e.customPersona);
  (p.traitGroups ||= []).push({ id: "tg-bad", name: "Bad", minPicks: 3, maxPicks: 1 });
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /minPicks 3 above maxPicks 1/);
});

test("quoteColor round-trips and unknown swatches warn", () => {
  const { file, w } = tmpWorld();
  run("add-ent", file, "--id", "n1", "--name", "N1", "--quote-color", "violet");
  run("add-ent", file, "--id", "n2", "--name", "N2", "--quote-color", "auto");
  assert.equal(w().entities.find((e) => e.id === "n1").quoteColor, "violet");
  assert.equal(w().entities.find((e) => e.id === "n2").quoteColor, undefined);
  run("add-ent", file, "--id", "n3", "--name", "N3", "--quote-color", "chartreuse");
  assert.match(run("lint", file).out, /quoteColor "chartreuse" is not an app swatch/);
  run("add-ent", file, "--id", "n4", "--name", "N4", "--quote-color", "teal");
  assert.doesNotMatch(run("lint", file).out, /quoteColor "teal"/);
});

test("validate rejects starts without a schedule array", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.entities[0].routines = [{ id: "r1", name: "R", starts: [{ id: "s1", place: "loc-start", weight: 1 }] }];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /schedule must be an array/);
  const d2 = w();
  d2.entities[0].routines = [{ id: "r1", starts: [{ id: "s1", place: "loc-start", schedule: [] }] }];
  writeWorld(file, d2);
  const r2 = run("validate", file);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /name must be a string/);
  const d3 = w();
  d3.entities[0].routines = [{ id: "r1", name: "R", starts: [{ id: "s1", place: "loc-start", schedule: [] }] }];
  writeWorld(file, d3);
  const r3 = run("validate", file);
  assert.equal(r3.code, 1);
  assert.match(r3.err, /weight must be a number/);
});

test("migrate-placement moves locations[].entities intent into entity routines", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.entities.push({ id: "npc", name: "NPC", kind: "unique", customPersona: false, playerDescription: "", aiDescription: "", aiSummary: "", imageTags: "", stats: [], traitGroups: [], traits: [] });
  d.locations[0].entities = ["npc"];
  writeWorld(file, d);
  assert.match(run("lint", file).out, /entity npc .*placed in no location/);
  assert.match(run("lint", file).out, /ignores that field/);
  const r = run("migrate-placement", file);
  assert.match(r.out, /migrated 1 placement/);
  assert.equal(w().entities.find((e) => e.id === "npc").routines.length, 1);
  assert.equal(w().locations[0].entities, undefined);
  const r2 = run("lint", file);
  assert.doesNotMatch(r2.out, /placed in no location/);
  assert.doesNotMatch(r2.out, /ignores that field/);
});

test("refs reports inbound references", () => {
  const { file } = tmpWorld();
  run("add-stat", file, "--where", "persona", "--id", "refstat", "--name", "Ref", "--desc", "x", "--descriptors", "50:x");
  run("add-group", file, "--id", "rg", "--name", "RG");
  run("add-trait", file, "--group", "rg", "--id", "rt", "--name", "RT", "--mods", "refstat:value:5");
  run("add-update", file, "--id", "ru", "--name", "RU", "--prompt", "p", "--stats", "Ref");
  const r = run("refs", file, "stat:refstat");
  assert.match(r.out, /trait rt modifier \(value 5\)/);
  assert.match(r.out, /statUpdate ru/);
  assert.match(run("refs", file, "loc:loc-start").out, /no inbound references/);
});

test("diff reports added/removed/changed nodes and media", () => {
  const { file, dir } = tmpWorld();
  run("embed", file, "--from", FIXTURES, "--map", "thumbnail=tiny.webp");
  const other = join(dir, "other.json");
  const w = JSON.parse(readFileSync(file, "utf8"));
  w.stats.push({ id: "newstat", name: "New", type: "number", description: "", min: 0, max: 10, value: 0, starting: 0, regen: 0, thresholdUnit: "percent", descriptors: [] });
  w.worldOverview.name = "Renamed World";
  writeFileSync(other, JSON.stringify(w));
  let r = run("diff", file, other);
  assert.match(r.out, /\+ stat newstat/);
  assert.match(r.out, /~ worldOverview: name changed/);
  const w2 = JSON.parse(readFileSync(other, "utf8"));
  w2.worldOverview.name = "Test World";
  w2.worldOverview.thumbnail = "data:image/webp;base64," + readFileSync(join(FIXTURES, "tiny2.webp")).toString("base64");
  writeFileSync(other, JSON.stringify(w2));
  r = run("diff", file, other);
  assert.doesNotMatch(r.out, /name changed/);
  assert.match(r.out, /~ worldOverview: thumbnail media/);
  assert.match(run("diff", file, file).out, /no differences/);
});

test("add-loc rejects dangling parent at validation time", () => {
  const { file } = tmpWorld();
  const r = run("add-loc", file, "--id", "orphan", "--name", "Orphan", "--parent", "ghost");
  assert.equal(r.code, 1);
  assert.match(r.err, /parentId/);
});
// ---------- standalone dictionary files ----------

function tmpDict(name = "Test Dictionary") {
  const dir = mkdtempSync(join(tmpdir(), "fmd-"));
  const file = join(dir, "dict.json");
  const r = run("dict-new", file, "--name", name);
  assert.equal(r.code, 0, "dict-new failed: " + r.err);
  return { dir, file, d: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("dict-new scaffolds a valid dictionary", () => {
  const { file, d } = tmpDict("My Book");
  assert.equal(d().formamorphKind, "dictionary");
  assert.equal(d().name, "My Book");
  assert.deepEqual(d().entries, []);
  const r = run("dict-validate", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /valid:/);
});

test("dict-new refuses to overwrite", () => {
  const { file } = tmpDict();
  const r = run("dict-new", file, "--name", "Again");
  assert.equal(r.code, 1);
  assert.match(r.err, /refusing to overwrite/);
});

test("dict-validate rejects a wrong formamorphKind", () => {
  const { file, d } = tmpDict();
  const obj = d();
  obj.formamorphKind = "world";
  writeFileSync(file, JSON.stringify(obj));
  const r = run("dict-validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /formamorphKind/);
});

test("dict-add appends, re-validates, and keeps a .bak", () => {
  const { file, d } = tmpDict();
  const r = run("dict-add", file, "--id", "e1", "--name", "Alpha", "--keys", "alpha,alphabet", "--value", "Definition of alpha.");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /updated \(backup/);
  assert.equal(d().entries.length, 1);
  assert.equal(d().entries[0].id, "e1");
  assert.deepEqual(d().entries[0].key, ["alpha", "alphabet"]);
  assert.equal(d().entries[0].position, "after");
  // backup exists (readFileSync throws if missing)
  assert.ok(readFileSync(file + ".bak", "utf8").length > 0);
});

test("dict-add rejects a duplicate id", () => {
  const { file } = tmpDict();
  run("dict-add", file, "--id", "e1", "--name", "Alpha", "--keys", "alpha", "--value", "x");
  const r = run("dict-add", file, "--id", "e1", "--name", "Beta", "--keys", "beta", "--value", "y");
  assert.equal(r.code, 1);
  assert.match(r.err, /already exists/);
});

test("dict-add rejects empty keys without --constant", () => {
  const { file } = tmpDict();
  const r = run("dict-add", file, "--id", "e1", "--name", "X", "--value", "y");
  assert.equal(r.code, 1);
  assert.match(r.err, /--keys required/);
});

test("dict-add --constant allows no keys", () => {
  const { file, d } = tmpDict();
  const r = run("dict-add", file, "--id", "always", "--name", "Always", "--value", "always on", "--constant");
  assert.equal(r.code, 0, r.err);
  assert.equal(d().entries[0].constant, true);
  assert.equal(run("dict-validate", file).code, 0);
});

test("dict-add fails post-change validation on a bad position", () => {
  const { file } = tmpDict();
  const r = run("dict-add", file, "--id", "e1", "--name", "X", "--keys", "x", "--value", "y", "--position", "sideways");
  assert.equal(r.code, 1);
  assert.match(r.err, /position must be before\|after/);
});

test("dict-edit sets and unsets fields", () => {
  const { file, d } = tmpDict();
  run("dict-add", file, "--id", "e1", "--name", "Alpha", "--keys", "alpha", "--value", "old");
  let r = run("dict-edit", file, "e1", "--set", "value=new", "--set", "position=before");
  assert.equal(r.code, 0, r.err);
  assert.equal(d().entries[0].value, "new");
  assert.equal(d().entries[0].position, "before");
  r = run("dict-edit", file, "e1", "--unset", "position");
  assert.equal(r.code, 0, r.err);
  assert.equal(d().entries[0].position, undefined);
});

test("dict-rm removes an entry", () => {
  const { file, d } = tmpDict();
  run("dict-add", file, "--id", "e1", "--name", "Alpha", "--keys", "alpha", "--value", "x");
  run("dict-add", file, "--id", "e2", "--name", "Beta", "--keys", "beta", "--value", "y");
  const r = run("dict-rm", file, "e1");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(d2ids(file), ["e2"]);
  const rm = run("dict-rm", file, "nope");
  assert.equal(rm.code, 1);
});
function d2ids(file) { return JSON.parse(readFileSync(file, "utf8")).entries.map((e) => e.id); }

test("dict-lint flags substring keyword pairs", () => {
  const { file } = tmpDict();
  run("dict-add", file, "--id", "a", "--name", "A", "--keys", "cat", "--value", "x");
  run("dict-add", file, "--id", "b", "--name", "B", "--keys", "catch", "--value", "y");
  const r = run("dict-lint", file);
  assert.match(r.out, /dictionary-keyword-substring/);
});

test("dict-import-world pulls a world's dictionaries into the dict file", () => {
  const { file: wf } = tmpWorld();
  run("add-dict", wf, "--id", "dk", "--name", "DK");
  run("add-entry", wf, "--dict", "dk", "--id", "we1", "--name", "World Entry", "--keys", "wkey", "--value", "from the world");
  const { file: df, d } = tmpDict("Imported");
  const r = run("dict-import-world", df, "--from-world", wf);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /imported 1 entries/);
  assert.equal(d().entries.length, 1);
  assert.equal(d().entries[0].id, "we1");
  assert.deepEqual(d().entries[0].key, ["wkey"]);
  // re-import skips duplicates
  const r2 = run("dict-import-world", df, "--from-world", wf);
  assert.match(r2.out, /0 duplicate|1 duplicate/);
  assert.equal(d().entries.length, 1);
});

// ---------- F13: option pins as pin sources + inversion detection ----------

function ph3(id, name, texts) {
  return { id, name, values: texts.map((t, i) => ({ id: "v" + i, text: t })) };
}

test("lint does NOT count options.onPins/offPins as unused-check pin sources (app parity)", () => {
  // The app's World Doctor detector counts only chips + trait placeholderPins as
  // usage; options.onPins/offPins are NOT a channel, so a placeholder pinned only
  // by an option ("element gate") is flagged unused - fmworld mirrors that. (The
  // option pins are still validated for dangling refs + inversion by their own
  // checks; this is only about the unused-channel set.)
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [
    ph3("ph-on", "On Pinned", ["a", "b", "c"]),
    ph3("ph-off", "Off Pinned", ["a", "b", "c"]),
    ph3("ph-unused", "Unused", ["a", "b", "c"]),
  ];
  d.options = [
    { id: "opt1", name: "Opt One", type: "boolean", default: false,
      onPins: [{ placeholderId: "ph-on", valueId: "v0", value: "a" }] },
    { id: "opt2", name: "Opt Two", type: "boolean", default: true,
      offPins: [{ placeholderId: "ph-off", valueId: "v0", value: "a" }] },
  ];
  writeWorld(file, d);
  const out = run("lint", file).out;
  // option-pinned (onPins OR offPins) placeholders ARE flagged - options are not a usage channel
  assert.match(out, /ph-on .*never used/);
  assert.match(out, /ph-off .*never used/);
  assert.match(out, /ph-unused .*never used/);
});

test("dangling pins: unknown placeholder is a validate error, unknown value a lint warning", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [ph3("ph1", "P1", ["x", "y", "z"])];
  d.options = [
    { id: "opt1", name: "O1", type: "boolean", default: false,
      onPins: [
        { placeholderId: "ph-nope", valueId: "v0", value: "x" },
        { placeholderId: "ph1", valueId: "v-nope", value: "x" },
      ] },
  ];
  writeWorld(file, d);
  // unknown placeholder -> validate error (placeholder-pin-broken, U2)
  const vr = run("validate", file);
  assert.equal(vr.code, 1);
  assert.match(vr.err, /placeholder-pin-broken/);
  assert.match(vr.err, /ph-nope/);
  // unknown value on a known placeholder -> lint warning (placeholder-pin-unknown-value)
  d.options[0].onPins = [{ placeholderId: "ph1", valueId: "v-nope", value: "x" }];
  writeWorld(file, d);
  assert.equal(run("validate", file).code, 0);
  assert.match(run("lint", file).out, /placeholder-pin-unknown-value/);
});

test("lint flags the F1 pin-inversion class and clears the fixed shape", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [{ id: "ph-el", name: "EL", values: [
    { id: "v-en", text: "Content ENABLED: may appear" },
    { id: "v-dis", text: "Content DISABLED: never introduce" },
    { id: "v-x", text: "unused third" },
  ] }];
  // F1 bug shape: a "Disable X" option whose onPins valueId points at the ENABLED
  // value while the inline value claims DISABLED. The app resolves valueId (wins),
  // so checking the box injects ENABLED - the inline DISABLED text is dead.
  d.options = [{ id: "opt-el", name: "Disable X Content", type: "boolean", default: false,
    onPins: [{ placeholderId: "ph-el", valueId: "v-en", value: "Content DISABLED: never introduce" }] }];
  writeWorld(file, d);
  const out = run("lint", file).out;
  assert.match(out, /option-pin-inversion/);
  assert.match(out, /opt-el/);
  // fixed shape: valueId points at the DISABLED value and the inline matches -> clean
  const d2 = w();
  d2.options[0].onPins = [{ placeholderId: "ph-el", valueId: "v-dis", value: "Content DISABLED: never introduce" }];
  writeWorld(file, d2);
  assert.doesNotMatch(run("lint", file).out, /option-pin-inversion/);
});

// ---------- world sources: split / compile / migrate / sources-status ----------

function worldWithMedia() {
  // scaffold + embed real webp media (thumbnail, entity, location) so the
  // round-trip exercises image extraction + re-inlining
  const { dir, file, w } = tmpWorld();
  run("embed", file, "--from", FIXTURES, "--map", "thumbnail=tiny.webp,ent:pc-player=tiny.webp");
  run("add-loc", file, "--id", "loc-garden", "--name", "Garden");
  run("embed", file, "--from", FIXTURES, "--map", "loc:loc-garden=tiny.webp");
  return { dir, file, w: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("split -> compile round-trips a media-bearing world byte-identically", () => {
  const { dir, file } = worldWithMedia();
  const original = readFileSync(file, "utf8");
  const srcdir = join(dir, "src");
  let r = run("split", file, srcdir);
  assert.equal(r.code, 0, r.err);
  // sources must NOT carry base64 (the whole point)
  const tree = readdirSync(srcdir, { recursive: true }).map((f) => join(srcdir, f));
  const yamlFiles = tree.filter((f) => f.endsWith(".yaml"));
  for (const f of yamlFiles) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /data:image/, `${f} should reference images by path, not inline base64`);
  }
  // extracted image files exist
  assert.ok(tree.some((f) => f.endsWith(".webp")), "split should extract image files");
  const out = join(dir, "compiled.json");
  r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(out, "utf8"), original, "recompiled world must be byte-identical");
});

test("split/compile preserve extra image-entry provenance fields (tags/usage)", () => {
  const { dir, file, w } = worldWithMedia();
  // attach provenance extras in compiled-json key order (data first)
  const j = w();
  const e = j.entities.find((x) => x.id === "pc-player");
  e.images = e.images.map((im) => ({ data: im.data, tags: ["flat-cage"], usage: "identity" }));
  writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
  const original = readFileSync(file, "utf8");
  const srcdir = join(dir, "src");
  let r = run("split", file, srcdir);
  assert.equal(r.code, 0, r.err);
  // sources keep the extras as {src, ...extras} - not a bare path, no base64
  const ent = YAML.parse(readFileSync(join(srcdir, "entities", "pc-player.yaml"), "utf8"));
  assert.equal(ent.images[0].src, "images/pc-player-0.webp");
  assert.deepEqual(ent.images[0].tags, ["flat-cage"]);
  assert.equal(ent.images[0].usage, "identity");
  assert.equal(ent.images[0].sourceSha, undefined);
  assert.ok(!("data" in ent.images[0]), "sources must not carry base64");
  const out = join(dir, "compiled.json");
  r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(out, "utf8"), original, "extras must survive split->compile byte-identically");
});

// ---------- trait-row modifiers normalization + lint (app-compat 3.11.1) ----------
// The app's trait engine calls `trait.modifiers.filter` unguarded; a trait row
// without a modifiers array crashes the editor. Src rows sometimes carry a
// non-schema `mods` key instead - compile normalizes, lint surfaces both.

test("compile normalizes a trait row that carries only a non-schema mods key", () => {
  const { dir, file } = tmpWorld();
  let r = run("add-ent", file, "--id", "ent-test", "--name", "Test Entity");
  assert.equal(r.code, 0, r.err);
  const srcdir = join(dir, "src");
  r = run("split", file, srcdir);
  assert.equal(r.code, 0, r.err);
  const entPath = join(srcdir, "entities", "ent-test.yaml");
  const ent = YAML.parse(readFileSync(entPath, "utf8"));
  ent.traits = [{
    id: "tr-mods-only", name: "Mods Only",
    mods: [{ id: "tr-mods-only:m0", kind: "stat", statId: "stat-test", facet: "value", amount: -20 }],
  }];
  writeFileSync(entPath, YAML.stringify(ent));
  const out = join(dir, "compiled.json");
  r = run("compile", out, srcdir);
  assert.equal(r.code, 0, "compile must normalize, not fail: " + r.err);
  const w = JSON.parse(readFileSync(out, "utf8"));
  const t = w.entities.find((e) => e.id === "ent-test").traits.find((x) => x.id === "tr-mods-only");
  assert.deepEqual(t.modifiers, [], "trait row must carry an empty modifiers array");
  assert.equal(t.mods.length, 1, "the dead mods rows are left untouched for lint to surface");
});

test("validate flags a trait row missing its modifiers array", () => {
  const { file, w } = tmpWorld();
  let r = run("add-ent", file, "--id", "ent-test", "--name", "Test Entity");
  assert.equal(r.code, 0, r.err);
  const j = w();
  j.entities.find((x) => x.id === "ent-test").traits = [{ id: "tr-bad", name: "Bad" }];
  writeWorld(file, j);
  r = run("validate", file);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /trait tr-bad: missing a modifiers array/);
});

test("validate flags a world trait row missing its modifiers array (vmaids crash class, world tier)", () => {
  // the crash class behind the vmaids open-failure: the app's trait engine reads
  // trait.modifiers.filter unguarded, on every trait tier it applies. traitRowsOf
  // covers world traits too, not just entity rows.
  const { file, w } = tmpWorld();
  const j = w();
  j.traits = [{ id: "tr-bad-w", name: "Bad" }];
  writeWorld(file, j);
  const r = run("validate", file);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /trait tr-bad-w: missing a modifiers array/);
});

test("validate warns on the non-schema mods key (dead modifier data)", () => {
  const { file, w } = tmpWorld();
  let r = run("add-ent", file, "--id", "ent-test", "--name", "Test Entity");
  assert.equal(r.code, 0, r.err);
  const j = w();
  j.entities.find((x) => x.id === "ent-test").traits = [{
    id: "tr-mods", name: "Mods", modifiers: [],
    mods: [{ id: "tr-mods:m0", kind: "stat", statId: "stat-test", facet: "value", amount: 1 }],
  }];
  writeWorld(file, j);
  r = run("validate", file);
  assert.equal(r.code, 0, "a mods key alone is a warning, not an error: " + r.err);
  assert.match(r.out, /non-schema 'mods' key/);
});

// ---------- 3.12.0 authoring target (owner decision: all worlds target Formamorph 3.12.0) ----------

test("scaffold targets the 3.12.0 authoring version", () => {
  const { w } = tmpWorld();
  const j = w();
  assert.equal(j.version, "3.12.0");
  assert.equal(j.appVersion, "3.12.0");
});

test("lint warns when a world targets an app older than 3.12.0", () => {
  const { file, w } = tmpWorld();
  let j = w();
  j.appVersion = "3.11.0";
  writeWorld(file, j);
  let r = run("lint", file);
  assert.match(r.out, /appVersion 3\.11\.0 is below the 3\.12\.0 authoring target/);
  j = w();
  j.appVersion = "3.12.0";
  writeWorld(file, j);
  r = run("lint", file);
  assert.doesNotMatch(r.out, /below the 3\.12\.0 authoring target/);
  j = w();
  j.appVersion = "3.13.1";
  writeWorld(file, j);
  r = run("lint", file);
  assert.doesNotMatch(r.out, /below the 3\.12\.0 authoring target/);
});

// ---------- image downscaling (app Downscale parity, autofire on compile) ----------
// sharp is an optional dependency; the image tests load it dynamically so the
// rest of the suite does not depend on it. Budgets mirror the engine's IMAGE_CAPS.

async function pngDataUrl(width, height) {
  const sharp = (await import("sharp")).default;
  const buf = await sharp({ create: { width, height, channels: 3, background: { r: 10, g: 200, b: 30 } } }).png().toBuffer();
  return `data:image/png;base64,${buf.toString("base64")}`;
}

async function imageDims(dataUrl) {
  const sharp = (await import("sharp")).default;
  const buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  const meta = await sharp(buf).metadata();
  return { w: meta.width, h: meta.height, bytes: buf.length, mime: dataUrl.slice(5, dataUrl.indexOf(";")) };
}

test("optimize-images downscales an over-dimension image to its cap", async () => {
  const { file, w } = tmpWorld();
  const j = w();
  j.entities.find((e) => e.id === "pc-player").images = [{ data: await pngDataUrl(2000, 1500) }];
  writeWorld(file, j);
  const r = run("optimize-images", file);
  assert.equal(r.code, 0, r.err);
  const after = w().entities.find((e) => e.id === "pc-player").images[0].data;
  const dims = await imageDims(after);
  assert.equal(dims.mime, "image/webp");
  assert.ok(Math.max(dims.w, dims.h) <= 1280, `expected <=1280px, got ${dims.w}x${dims.h}`);
  assert.ok(dims.bytes <= 256000, `expected <=256000 bytes, got ${dims.bytes}`);
});

test("optimize-images converts a within-budget lossless PNG to WebP", async () => {
  const { file, w } = tmpWorld();
  const j = w();
  j.entities.find((e) => e.id === "pc-player").images = [{ data: await pngDataUrl(120, 90) }];
  writeWorld(file, j);
  const r = run("optimize-images", file);
  assert.equal(r.code, 0, r.err);
  const after = w().entities.find((e) => e.id === "pc-player").images[0].data;
  assert.equal(after.slice(5, after.indexOf(";")), "image/webp", "lossless PNG must convert to WebP");
});

test("optimize-images leaves a within-budget lossy WebP untouched", () => {
  const { file, w } = tmpWorld();
  const j = w();
  const tiny = readFileSync(join(FIXTURES, "tiny.webp")).toString("base64");
  j.entities.find((e) => e.id === "pc-player").images = [{ data: `data:image/webp;base64,${tiny}` }];
  const before = j.entities.find((e) => e.id === "pc-player").images[0].data;
  writeWorld(file, j);
  const r = run("optimize-images", file);
  assert.equal(r.code, 0, r.err);
  assert.equal(w().entities.find((e) => e.id === "pc-player").images[0].data, before, "within-budget lossy WebP must not change");
});

test("compile autofires image downscaling; --no-image-opt skips it", async (t) => {
  const probe = spawnSync("cwebp", ["-version"], { encoding: "utf8" });
  if (probe.status !== 0) return t.skip("cwebp not installed");
  const { dir, file, w } = tmpWorld();
  const j = w();
  j.entities.find((e) => e.id === "pc-player").images = [{ data: await pngDataUrl(2000, 1500) }];
  writeWorld(file, j);
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  const out = join(dir, "compiled.json");
  let r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  const compiled = JSON.parse(readFileSync(out, "utf8"));
  const dims = await imageDims(compiled.entities.find((e) => e.id === "pc-player").images[0].data);
  assert.equal(dims.mime, "image/webp", "compile must downscale the lossless PNG to WebP");
  assert.ok(Math.max(dims.w, dims.h) <= 1280, `compile must resize to <=1280px, got ${dims.w}x${dims.h}`);
  // --no-image-opt leaves the source image as-is
  const out2 = join(dir, "compiled-raw.json");
  r = run("compile", out2, srcdir, "--no-image-opt");
  assert.equal(r.code, 0, r.err);
  const raw = JSON.parse(readFileSync(out2, "utf8"));
  const rawDims = await imageDims(raw.entities.find((e) => e.id === "pc-player").images[0].data);
  assert.ok(Math.max(rawDims.w, rawDims.h) > 1280, `--no-image-opt must skip downscaling, got ${rawDims.w}x${rawDims.h}`);
});

test("compile is fail-closed: a dangling reference in sources blocks the write", async () => {
  const { dir, file } = worldWithMedia();
  const srcdir = join(dir, "src");
  run("split", file, srcdir);
  // corrupt: point a connection at a location that does not exist
  const conn = join(srcdir, "system", "connections.yaml");
  const conns = YAML.parse(readFileSync(conn, "utf8")) || [];
  conns.push({ id: "c-bad", a: "loc-start", b: "loc-does-not-exist" });
  writeFileSync(conn, YAML.stringify(conns, { lineWidth: 0 }));
  const out = join(dir, "compiled.json");
  const before = existsSync(out) ? readFileSync(out, "utf8") : null;
  const r = run("compile", out, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /failed validation|NOT written/);
  assert.equal(existsSync(out) ? readFileSync(out, "utf8") : null, before, "invalid compile must not write the output");
});

test("migrate verifies round-trip and leaves the world untouched", () => {
  const { dir, file } = worldWithMedia();
  const original = readFileSync(file, "utf8");
  const srcdir = join(dir, "src");
  const r = run("migrate", file, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /byte-identical/);
  assert.equal(readFileSync(file, "utf8"), original, "migrate must not alter the world json");
  assert.ok(existsSync(join(srcdir, "world.yaml")), "migrate should produce the source tree");
});

// ---------- persona traitGroups string refs (app-compat class) ----------
// The vmaids DRY convention: world-level traitGroups definitions + persona
// traitGroups as bare string ids. The app's import maps over persona
// traitGroups and evaluates `'placeholderPins' in element`, which throws a
// TypeError on a string - compile must resolve refs into group objects and
// validate must reject the string form in json.

function worldWithStringTraitGroupRefs() {
  const { dir, file, w } = tmpWorld();
  const j = w();
  j.traitGroups = [{
    id: "tg-origin", name: "Origin", order: 1,
    playerDescription: "pick your origin", aiDescription: "origin pick ai",
    minPicks: 0, maxPicks: 1,
  }];
  j.entities.find((e) => e.customPersona).traitGroups = ["tg-origin"];
  writeWorld(file, j);
  return { dir, file, w: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("compile resolves persona traitGroups string refs into group objects", () => {
  const { dir, file } = worldWithStringTraitGroupRefs();
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  // src keeps the DRY string refs
  const ent = YAML.parse(readFileSync(join(srcdir, "entities", "pc-player.yaml"), "utf8"));
  assert.deepEqual(ent.traitGroups, ["tg-origin"]);
  const out = join(dir, "compiled.json");
  const r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  const compiled = JSON.parse(readFileSync(out, "utf8"));
  const tg = compiled.entities.find((e) => e.customPersona).traitGroups;
  assert.equal(typeof tg[0], "object", "compiled persona traitGroups must be objects");
  assert.equal(tg[0].id, "tg-origin");
  assert.deepEqual(tg[0], compiled.traitGroups[0], "resolved group equals its world-level definition");
  // the resolved output validates and stays in sync with its sources
  assert.equal(run("validate", out).code, 0);
  assert.match(run("sources-status", out, srcdir).out, /up to date/);
  // the fixed form round-trips: split(compiled) -> compile is byte-identical
  const srcdir2 = join(dir, "src2");
  assert.equal(run("split", out, srcdir2).code, 0);
  const out2 = join(dir, "compiled2.json");
  assert.equal(run("compile", out2, srcdir2).code, 0);
  assert.equal(readFileSync(out2, "utf8"), readFileSync(out, "utf8"));
});

test("compile fails closed on a dangling traitGroups string ref", () => {
  const { dir, file } = worldWithStringTraitGroupRefs();
  const srcdir = join(dir, "src");
  run("split", file, srcdir);
  const ent = join(srcdir, "entities", "pc-player.yaml");
  const node = YAML.parse(readFileSync(ent, "utf8"));
  node.traitGroups = ["tg-ghost"];
  writeFileSync(ent, YAML.stringify(node, { lineWidth: 0 }));
  const out = join(dir, "compiled.json");
  const r = run("compile", out, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /tg-ghost/);
  assert.ok(!existsSync(out), "a failed compile must not write output");
});

test("validate rejects bare-string persona traitGroups entries", () => {
  const { dir, file, w } = tmpWorld();
  const j = w();
  j.entities.find((e) => e.customPersona).traitGroups = ["tg-vessel"];
  writeWorld(file, j);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /traitGroups\[0\].*bare string "tg-vessel"/);
  assert.ok(!/TypeError/.test(r.err), "clean error, no stack trace");
});

test("migrate round-trips a string-ref traitGroups world", () => {
  const { dir, file, w } = worldWithStringTraitGroupRefs();
  // canonical serialization (trailing newline) as migrate compares bytes
  writeFileSync(file, JSON.stringify(w(), null, 2) + "\n");
  const original = readFileSync(file, "utf8");
  const srcdir = join(dir, "src");
  const r = run("migrate", file, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /byte-identical/);
  assert.equal(readFileSync(file, "utf8"), original, "migrate must not alter the world json");
  // src keeps the DRY string refs; compile is what emits objects
  const ent = YAML.parse(readFileSync(join(srcdir, "entities", "pc-player.yaml"), "utf8"));
  assert.deepEqual(ent.traitGroups, ["tg-origin"]);
});

test("minPicks groups count world-level traits (vmaids placement)", () => {
  const { dir, file, w } = tmpWorld();
  const j = w();
  // world-level group defs + world-level traits; persona lists string refs
  // and carries no traits of its own (the vmaids src shape)
  j.traitGroups = [{ id: "tg-vessel", name: "Vessel", order: 1, playerDescription: "p", aiDescription: "a", minPicks: 1, maxPicks: 1 }];
  j.traits = [{ id: "tr-female", name: "Female", groupId: "tg-vessel", order: 1, isDefault: true, playerDescription: "p", aiDescription: "a", modifiers: [] }];
  j.entities.find((e) => e.customPersona).traitGroups = ["tg-vessel"];
  writeWorld(file, j);
  // the string form fails validate (app-compat rule)
  assert.equal(run("validate", file).code, 1);
  // compile resolves the refs; the minPicks group is satisfied by the
  // world-level trait (and its isDefault), so the resolved world is clean
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  const out = join(dir, "compiled.json");
  const r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.equal(run("validate", out).code, 0, "resolved world must validate");
  const lr = run("lint", out);
  assert.equal(lr.code, 0, lr.err);
  assert.ok(!/requires picks but has no isDefault trait/.test(lr.out), "world-level isDefault counts");
  const compiled = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(typeof compiled.entities.find((e) => e.customPersona).traitGroups[0], "object");
});

test("sources-status: up to date, then recompile-needed, then drift", async () => {
  const { dir, file } = worldWithMedia();
  const srcdir = join(dir, "src");
  run("split", file, srcdir);
  const out = join(dir, "compiled.json");
  run("compile", out, srcdir);
  // up to date
  let r = run("sources-status", out, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /up to date/);
  // edit a source -> recompile needed
  sleep(20);
  const locFile = join(srcdir, "locations", "loc-garden.yaml");
  const node = YAML.parse(readFileSync(locFile, "utf8"));
  node.name = "Garden Renamed";
  writeFileSync(locFile, YAML.stringify(node, { lineWidth: 0 }));
  sleep(20);
  r = run("sources-status", out, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /recompile needed/);
  // restore source, recompile, then hand-edit the JSON -> drift
  run("compile", out, srcdir);
  sleep(20);
  const w = JSON.parse(readFileSync(out, "utf8"));
  w.worldOverview.name = "Hand Edited";
  writeFileSync(out, JSON.stringify(w, null, 2) + "\n");
  sleep(20);
  r = run("sources-status", out, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /drift/);
});

test("kb-parity strict gates and repair skips borrowed or sourceless worlds", () => {
  const a = tmpWorld("World A");
  const b = tmpWorld("World B");
  const ja = a.w();
  const jb = b.w();
  ja.dictionaries = [{ id: "dict-x", name: "X", entries: [
    { id: "e1", name: "E1", key: ["alpha", "beta"], value: "v" },
    { id: "e2", name: "E2", key: ["gamma"], value: "w" },
  ] }];
  jb.dictionaries = [{ id: "dict-x", name: "X", entries: [
    { id: "e1", name: "E1", key: ["alpha"], value: "v" },
  ] }];
  const fa = join(a.dir, "world-a.json");
  const fb = join(b.dir, "world-b.json");
  writeWorld(fa, ja);
  writeWorld(fb, jb);
  assert.equal(run("split", fa, join(a.dir, "src")).code, 0);
  assert.equal(run("split", fb, join(b.dir, "src")).code, 0);
  // negative: --strict turns drift into a failing gate
  assert.equal(run("kb-parity", fa, fb, "--strict").code, 1);
  // repair leaves borrowed entries alone (e2 stays world-a-only)
  const rep = run("kb-parity", "--repair", fa, fb);
  assert.equal(rep.code, 0);
  const rb = JSON.parse(readFileSync(fb, "utf8"));
  const ids = rb.dictionaries.find((d) => d.id === "dict-x").entries.map((e) => e.id);
  assert.deepEqual(ids, ["e1"], "borrowed entry e2 not invented in world B");
  // negative: a world without a source tree skips cleanly, no crash
  rmSync(join(b.dir, "src"), { recursive: true, force: true });
  const jb2 = JSON.parse(readFileSync(fb, "utf8"));
  jb2.dictionaries[0].entries[0].key = ["alpha"];
  writeWorld(fb, jb2);
  const nosrc = run("kb-parity", "--repair", fa, fb);
  assert.equal(nosrc.code, 0);
  assert.match(nosrc.err, /repair: world-b\.json: no source file/);
});

test("srcdiff strict gates and reports order and membership drift", () => {
  const { dir, file, w } = tmpWorld();
  const j0 = w();
  j0.locations.push({ ...structuredClone(j0.locations[0]), id: "loc-two", name: "Two", isStarting: false });
  writeWorld(file, j0);
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  assert.equal(run("srcdiff", file).code, 0); // positive: in sync
  // negative: json array order swapped against src order
  const j = JSON.parse(readFileSync(file, "utf8"));
  j.locations.reverse();
  writeWorld(file, j);
  let out = run("srcdiff", file).out;
  assert.match(out, /diff: locations: order differs/);
  assert.equal(run("srcdiff", file, "--strict").code, 1);
  // negative: membership drift both directions
  run("compile", file, srcdir); // restore json from src
  const idx = YAML.parse(readFileSync(join(srcdir, "locations", "index.yaml"), "utf8"));
  rmSync(join(srcdir, "locations", `${idx[1]}.yaml`), { force: true });
  const idx2 = idx.filter((x, i) => i !== 1);
  writeFileSync(join(srcdir, "locations", "index.yaml"), YAML.stringify(idx2, { lineWidth: 0 }));
  let out2 = run("srcdiff", file).out;
  assert.match(out2, new RegExp(`diff: locations/${idx[1]}: only in world json`));
  // negative: missing source tree is a usage error, not a silent pass
  assert.equal(run("srcdiff", file, join(dir, "nope")).code, 1);
});

test("error paths: malformed json, missing fields, empty books, broken refs fail clean", () => {
  const dir = mkdtempSync(join(tmpdir(), "fmw-edge-"));
  const { file } = tmpWorld();
  // 1. malformed json: clean error, no stack trace
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{ not json");
  const r1 = run("validate", bad);
  assert.equal(r1.code, 1);
  assert.match(r1.err + r1.out, /invalid JSON/);
  assert.ok(!/TypeError|at validate/.test(r1.err + r1.out), "no stack trace");
  // 2. missing worldOverview: clean field errors, not a crash
  const j = JSON.parse(readFileSync(file, "utf8"));
  delete j.worldOverview;
  const nowof = join(dir, "nowo.json");
  writeFileSync(nowof, JSON.stringify(j, null, 2));
  const r2 = run("validate", nowof);
  assert.equal(r2.code, 1);
  assert.match(r2.out + r2.err, /required top-level field missing: worldOverview/);
  assert.ok(!/TypeError/.test(r2.err + r2.out), "no stack trace");
  // 3. empty books: valid, counted zero, lint and parity stay clean
  const j2 = JSON.parse(readFileSync(file, "utf8"));
  j2.dictionaries = [{ id: "dict-e", name: "E", entries: [] }];
  const eb = join(dir, "emptybook.json");
  writeFileSync(eb, JSON.stringify(j2, null, 2));
  assert.equal(run("validate", eb).code, 0);
  assert.match(run("stats", eb).out, /\| 0 \|$/m);
  const r4 = run("lint", eb);
  assert.ok(!/TypeError/.test(r4.out + r4.err), "lint clean on empty book");
  const j3 = JSON.parse(JSON.stringify(j2));
  j3.id = "other-world";
  const fb = join(dir, "wb.json");
  writeFileSync(fb, JSON.stringify(j3, null, 2));
  const r5 = run("kb-parity", eb, fb);
  assert.equal(r5.code, 0);
  assert.match(r5.out, /no shared-book drift/);
  // 4. broken refs: connection, statUpdate stat, entity location
  const j4 = JSON.parse(readFileSync(file, "utf8"));
  j4.connections = [...(j4.connections || []), { id: "c-ghost", a: "loc-start", b: "loc-ghost" }];
  j4.statUpdates = [...(j4.statUpdates || []), { id: "u-ghost", stats: ["stat-ghost"] }];
  j4.entities[0].locations = [...(j4.entities[0].locations || []), "loc-ghost2"];
  const br = join(dir, "broken.json");
  writeFileSync(br, JSON.stringify(j4, null, 2));
  const r6 = run("validate", br);
  assert.equal(r6.code, 1);
  assert.match(r6.out + r6.err, /connection c-ghost: b=loc-ghost is not a location/);
  assert.match(r6.out + r6.err, /statUpdate u-ghost: unknown stat name "stat-ghost"/);
  assert.match(r6.out + r6.err, /locations loc-ghost2 not found/);
  rmSync(dir, { recursive: true, force: true });
});

test("fmworld stats reports per-world counts as a table and yaml", () => {
  const a = tmpWorld("World A");
  const b = tmpWorld("World B");
  const fa = join(a.dir, "world-a.json");
  const fb = join(b.dir, "world-b.json");
  writeWorld(fa, a.w());
  writeWorld(fb, b.w());
  const count = (f) => {
    const w = JSON.parse(readFileSync(f, "utf8"));
    const persona = (w.entities || []).find((e) => e.customPersona);
    return {
      id: w.id,
      stats: (w.stats || []).length,
      persona: (persona?.stats || []).length,
      locations: (w.locations || []).length,
      connections: (w.connections || []).length,
      entities: (w.entities || []).length,
      traits: (w.traits || []).length,
      books: (w.dictionaries || []).length,
      dict: (w.dictionaries || []).reduce((n, d) => n + (d.entries || []).length, 0),
    };
  };
  const out = run("stats", fa, fb).out;
  assert.match(out, /\| world \| stats \| persona stats \| locations \| connections \| entities \| traits \| books \| dict entries \|/);
  for (const f of [fa, fb]) {
    const c = count(f);
    const row = out.split("\n").find((l) => l.startsWith(`| ${c.id} |`));
    assert.ok(row, `table row for ${c.id}`);
    assert.equal(row, `| ${c.id} | ${c.stats} | ${c.persona} | ${c.locations} | ${c.connections} | ${c.entities} | ${c.traits} | ${c.books} | ${c.dict} |`);
  }
  // --kb-book adds a per-book column (missing book = 0)
  const kbOut = run("stats", fa, "--kb-book", "dict-x").out;
  assert.match(kbOut, /\| dict-x entries \|/);
  const kbRow = kbOut.split("\n").find((l) => l.startsWith(`| ${count(fa).id} |`));
  assert.ok(kbRow.endsWith("| 0 |"), "missing book counts zero");
  const yamlOut = run("stats", fa, "--yaml").out;
  const rows = YAML.parse(yamlOut);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].world, count(fa).id);
  assert.equal(rows[0]["dict entries"], count(fa).dict);
  // --per-book: one row per dictionary book, in order
  const wa = JSON.parse(readFileSync(fa, "utf8"));
  const pbOut = run("stats", fa, "--per-book").out;
  const pbIdx = pbOut.indexOf("| world | book | entries |");
  assert.ok(pbIdx >= 0, "per-book table present");
  const pbRows = pbOut.slice(pbIdx).split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("| ---") && !l.startsWith("| world "));
  assert.equal(pbRows.length, (wa.dictionaries || []).length);
  (wa.dictionaries || []).forEach((b, i) => {
    assert.equal(pbRows[i], `| ${wa.id} | ${b.id} | ${(b.entries || []).length} |`);
  });
});

test("fmworld doctor reports GREEN on a healthy root and RED on broken parts", () => {
  const dir = mkdtempSync(join(tmpdir(), "fmw-doctor-"));
  const wdir = join(dir, "worlds", "softlock");
  mkdirSync(wdir, { recursive: true });
  const wf = join(wdir, "softlock.json");
  assert.equal(run("scaffold", wf, "--name", "Softlock").code, 0);
  const goodYaml = "semver: 0.1.0\nalpha: false\ntitle: \"Softlock - world {semver}\"\n";
  writeFileSync(join(wdir, "build.yaml"), goodYaml);
  const mdir = join(dir, "manifests");
  mkdirSync(mdir, { recursive: true });
  writeFileSync(join(mdir, "a-manifest.yaml"), "jobs:\n  - id: j1\n");
  const green = run("doctor", "--root", dir, "--manifests", mdir);
  assert.equal(green.code, 0);
  assert.match(green.out, /doctor: GREEN/);
  assert.match(green.out, /manifest parses: a-manifest\.yaml/);
  // --worlds overrides the layout (worlds repo checkout: world dirs at root)
  const empty = mkdtempSync(join(tmpdir(), "fmw-doctor2-"));
  const alt = run("doctor", "--root", empty, "--worlds", join(dir, "worlds"), "--manifests", mdir);
  assert.equal(alt.code, 0);
  assert.match(alt.out, /doctor: GREEN/);
  rmSync(empty, { recursive: true, force: true });
  // negative: malformed semver
  writeFileSync(join(wdir, "build.yaml"), "semver: one-point-oh\nalpha: false\ntitle: \"x {semver}\"\n");
  const semverBad = run("doctor", "--root", dir);
  assert.equal(semverBad.code, 1);
  assert.match(semverBad.out, /build\.yaml malformed \(semver\)/);
  assert.match(semverBad.out, /doctor: RED/);
  // negative: unparseable manifest
  writeFileSync(join(wdir, "build.yaml"), goodYaml);
  writeFileSync(join(mdir, "a-manifest.yaml"), "jobs: [\n  unclosed\n");
  const manBad = run("doctor", "--root", dir, "--manifests", mdir);
  assert.equal(manBad.code, 1);
  assert.match(manBad.out, /manifest unparseable: a-manifest\.yaml/);
  // negative: unparseable world json
  writeFileSync(wf, "{ not json");
  const jsonBad = run("doctor", "--root", dir);
  assert.equal(jsonBad.code, 1);
  assert.match(jsonBad.out, /RED/);
  rmSync(dir, { recursive: true, force: true });
});

test("split is idempotent", () => {
  const { dir, file } = worldWithMedia();
  const srcdir = join(dir, "src");
  run("split", file, srcdir);
  const snap = () => readdirSync(srcdir, { recursive: true }).sort().map((f) => {
    const p = join(srcdir, f);
    return statSync(p).isDirectory() ? f + "/" : f + ":" + readFileSync(p, "utf8").length;
  }).join("\n");
  const a = snap();
  run("split", file, srcdir);
  assert.equal(snap(), a, "re-running split should produce an identical tree");
});

// ---------- locationContext 'start' read-failure class (schedule-row time contract) ----------
// The app's routine-time code (locationContext chunk: `e.time === "allDay" ? -1 :
// e.time.start`, and nu/iu/ou/ru iterating `n.time.start/end`) reads each schedule
// row's `time` UNGUARDED. A row without a valid `time` crashes the game with
// "Cannot read properties of undefined (reading 'start')". Well-formed worlds carry
// time:"allDay" or {start:number,end:number} (verified across external worlds).

function worldWithScheduleRows(rows) {
  const { dir, file, w } = tmpWorld();
  const d = w();
  const ent = (d.entities || []).find((e) => e.id === "pc-player") || (d.entities || [])[0];
  ent.routines = [{
    id: "rt-test", name: "Test Routine",
    starts: [{ id: "st-test", place: "loc-start", weight: 1, schedule: rows }],
  }];
  writeWorld(file, d);
  return { dir, file, w: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("validate catches the schedule-row missing-`time` crash class", () => {
  // the crash shape: a hand-authored {id, action} row with no time -> app reads time.start unguarded
  const { file } = worldWithScheduleRows([{ id: "row-1", action: { kind: "stay", place: "loc-start" } }]);
  const r = run("validate", file);
  assert.equal(r.code, 1, "a schedule row without `time` must fail validate (app crash class)");
  assert.match(r.err, /missing `time`/);
  assert.match(r.err, /reading 'start'/);
});

test("validate accepts well-formed schedule-row time values", () => {
  for (const time of ["allDay", { start: 0, end: 6 }, { start: 12, end: 18 }]) {
    const { file } = worldWithScheduleRows([{ id: "row-1", time, action: { kind: "stay", place: "loc-start" } }]);
    const r = run("validate", file);
    assert.equal(r.code, 0, `time=${JSON.stringify(time)} should validate clean: ` + r.err);
  }
});

test("validate catches malformed schedule-row time", () => {
  for (const time of [{}, { start: "x", end: "y" }, "allDayy", 42]) {
    const { file } = worldWithScheduleRows([{ id: "row-1", time, action: { kind: "stay", place: "loc-start" } }]);
    const r = run("validate", file);
    assert.equal(r.code, 1, `time=${JSON.stringify(time)} must fail validate`);
    assert.match(r.err, /malformed `time`|missing `time`/);
  }
});

// ---------- placeholder-usage parity with the app bench detector ----------
// The app's World Doctor `placeholder-unused` rule (app.asar 3.11.1, bench rule
// u5/L8) flags a placeholder when NOTHING it counts references it. Its channels:
//   - chips: {{ph:...}} in prose (s5/$ie text set)
//   - trait placeholderPins: world traits + entity traits ONLY (L8)
// It does NOT count options.onPins/offPins (options are not in L8) - so a
// placeholder pinned only by an option (an "element gate") is flagged unused by
// the app even though the runtime resolves the pin. fmworld lint must mirror this
// so "lint red == app notification".

function parityWorld() {
  const { dir, file, w } = tmpWorld();
  const d = w();
  d.placeholders = [
    { id: "ph-chip", name: "ChipRef", values: [{ id: "v1", text: "a" }, { id: "v2", text: "b" }] },
    { id: "ph-traitpin", name: "TraitPinned", values: [{ id: "v1", text: "a" }, { id: "v2", text: "b" }] },
    { id: "ph-optpin", name: "OptPinned", values: [{ id: "v1", text: "a" }, { id: "v2", text: "b" }] },
  ];
  d.worldOverview.systemPrompt += " resolves {{ph:ph-chip:world:v1}} inline";
  d.traits = [{ id: "t-pin", name: "Pin Trait", placeholderPins: [{ placeholderId: "ph-traitpin", valueId: "v1" }] }];
  // element-gate shape: pinned ONLY via options.onPins (the channel the app ignores)
  d.options = [{ id: "opt-gate", name: "Disable Gate", type: "boolean", default: false,
    onPins: [{ placeholderId: "ph-optpin", valueId: "v2", value: "b" }] }];
  writeWorld(file, d);
  return { dir, file, w: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("lint placeholder-unused mirrors the app detector: options.onPins is NOT a usage channel", () => {
  const { file } = parityWorld();
  const out = run("lint", file).out;
  // chip-referenced and trait-pinned placeholders are NOT flagged
  assert.doesNotMatch(out, /ph-chip .*never used/);
  assert.doesNotMatch(out, /ph-traitpin .*never used/);
  // options-pinned-only placeholder IS flagged (app parity: the element-gate class)
  assert.match(out, /ph-optpin .*never used/);
});

test("lint reproduces the app's 8-placeholder element-gate set shape", () => {
  // mirrors a real world's element-gate setup: 4 unreferenced + 4 element-gate
  // placeholders pinned only via options.onPins -> the app flags all 8; lint must too
  const { dir, file } = tmpWorld();
  const d = w0(file);
  function w0() { return JSON.parse(readFileSync(file, "utf8")); }
  d.placeholders = [];
  for (const id of ["ph-a", "ph-b", "ph-c", "ph-d"]) d.placeholders.push({ id, name: id, values: [{ id: "v1", text: "x" }] });
  const gates = ["alpha", "beta", "gamma", "delta"];
  d.options = gates.map((el) => ({
    id: "opt-el-" + el, name: "Disable " + el, type: "boolean", default: false,
    onPins: [{ placeholderId: "ph-el-" + el, valueId: "v-dis", value: "disabled" }],
  }));
  for (const el of gates) d.placeholders.push({ id: "ph-el-" + el, name: el, values: [{ id: "v-dis", text: "disabled" }] });
  writeWorld(file, d);
  const out = run("lint", file).out;
  // all 8 flagged: the 4 bare + the 4 element-gate (options-only pinning)
  for (const id of ["ph-a", "ph-b", "ph-c", "ph-d", "ph-el-alpha", "ph-el-beta", "ph-el-gamma", "ph-el-delta"]) {
    assert.match(out, new RegExp(id + " .*never used"), id + " should be flagged unused");
  }
});

test("lint warns trait-pinned placeholders no chip carries (app rule placeholder-pinned-unused)", () => {
  // parityWorld: ph-traitpin is trait-pinned but no text carries its chip - the
  // forgot-to-place case the app reports as a warning, not an info.
  const { file, w } = parityWorld();
  const out = run("lint", file).out;
  assert.match(out, /placeholder-pinned-unused: placeholder ph-traitpin \(TraitPinned\) is pinned by trait\(s\) "Pin Trait" \(t-pin\) but no \{\{ph:\.\.\.\}\} chip carries it/);
  // once a chip carries it, the pinned value is seen and the warning clears
  const d = w();
  d.worldOverview.systemPrompt += " carries {{ph:ph-traitpin:world:v1}} inline";
  writeWorld(file, d);
  const out2 = run("lint", file).out;
  assert.doesNotMatch(out2, /placeholder-pinned-unused/);
});

// ---------- build-stamp-aware sync gate: sources-status / srcdiff / check ----------

// The check bundle includes lint --fail-on-warns, so test worlds must be
// lint-clean: imageTags present, systemPrompt >= 400 chars.
function makeLintClean(w) {
  for (const e of w.entities || []) e.imageTags ||= ["test"];
  for (const l of w.locations || []) l.imageTags ||= ["test"];
  let sp = w.worldOverview.systemPrompt || "";
  while (sp.length < 400) sp += " House rules and voice formats for the narrator go here. ";
  w.worldOverview.systemPrompt = sp;
  return w;
}

// A correctly build-stamped world: scaffold -> occupy the starting location
// (check gates location-no-entities at warning level) -> lint-clean -> split ->
// build.yaml (title template + semver) -> compile with the resolved stamp.
function stampedWorld() {
  const { dir, file } = tmpWorld("Stamp World");
  assert.equal(run("add-ent", file, "--id", "npc", "--name", "NPC").code, 0);
  assert.equal(run("place", file, "ent:npc", "--at", "loc-start").code, 0);
  writeWorld(file, makeLintClean(JSON.parse(readFileSync(file, "utf8"))));
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  writeFileSync(join(dir, "build.yaml"),
    'semver: 1.2.3\nalpha: true\ntitle: "Stamp World {semver}"\n');
  assert.equal(run("compile", file, srcdir, "--stamp-title", "Stamp World 1.2.3").code, 0);
  return { dir, file, srcdir };
}

test("compile --stamp-title stamps worldOverview.name; without it the base name ships", () => {
  const { dir, file } = tmpWorld("Stamp World");
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  const plain = join(dir, "plain.json");
  assert.equal(run("compile", plain, srcdir).code, 0);
  assert.equal(JSON.parse(readFileSync(plain, "utf8")).worldOverview.name, "Stamp World");
  const stamped = join(dir, "stamped.json");
  assert.equal(run("compile", stamped, srcdir, "--stamp-title", "Stamp World 1.2.3").code, 0);
  assert.equal(JSON.parse(readFileSync(stamped, "utf8")).worldOverview.name, "Stamp World 1.2.3");
  assert.equal(run("validate", stamped).code, 0);
});

test("sources-status verifies the build.yaml stamp and stays green on a stamped world", () => {
  const { file, srcdir } = stampedWorld();
  const r = run("sources-status", file, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /up to date/);
  assert.match(r.out, /stamp verified/);
});

test("sources-status flags the raw-compile bypass: unstamped name is a stamp mismatch", () => {
  const { file, srcdir } = stampedWorld();
  // raw compile emits the clean base name - the stamp never landed
  assert.equal(run("compile", file, srcdir).code, 0);
  const r = run("sources-status", file, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /stamp mismatch/);
});

test("compile notes the build.yaml stamp at the bypass moment", () => {
  const { dir, file } = tmpWorld();
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  const out = join(dir, "compiled.json");
  // no build.yaml beside the output: silent raw compile
  let r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.ok(!/note: build\.yaml/.test(r.out), "no stamp note without a build.yaml");
  // build.yaml beside the output: the note names the expected stamp
  writeFileSync(join(dir, "build.yaml"),
    'semver: 0.0.2\nalpha: true\ntitle: "Test World {semver}"\n');
  r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /note: build\.yaml beside compiled\.json .*--stamp-title "Test World 0\.0\.2"/);
  // --stamp-title given: the stamp is handled, no note
  r = run("compile", out, srcdir, "--stamp-title", "Test World 0.0.2");
  assert.equal(r.code, 0, r.err);
  assert.ok(!/note: build\.yaml/.test(r.out), "no note when --stamp-title handles the stamp");
  // malformed build.yaml: the note flags it (the sync gate fails on it)
  writeFileSync(join(dir, "build.yaml"),
    'semver: 0.0.2\nalpha: true\ntitle: "no placeholder"\n');
  r = run("compile", out, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /note: build\.yaml beside compiled\.json is malformed/);
});

test("sources-status flags a stale or wrong stamp against build.yaml", () => {
  const { file, srcdir } = stampedWorld();
  const w = JSON.parse(readFileSync(file, "utf8"));
  w.worldOverview.name = "Stamp World 9.9.9";
  writeFileSync(file, JSON.stringify(w, null, 2) + "\n");
  const r = run("sources-status", file, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /stamp mismatch/);
});

test("sources-status with a stamp: every field except the stamped name is strict", () => {
  const { file, srcdir } = stampedWorld();
  // real drift: a source field edited without recompiling
  const locFile = join(srcdir, "locations", "loc-start.yaml");
  const node = YAML.parse(readFileSync(locFile, "utf8"));
  node.name = "Renamed Start";
  writeFileSync(locFile, YAML.stringify(node, { lineWidth: 0 }));
  let r = run("sources-status", file, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /drift/);
  // recompile WITH the stamp: back to green
  assert.equal(run("compile", file, srcdir, "--stamp-title", "Stamp World 1.2.3").code, 0);
  assert.equal(run("sources-status", file, srcdir).code, 0);
  // stamp semantics pin: editing ONLY the src base name does not trip the
  // gate - the build.yaml title template owns the shipped displayed title
  const ovFile = join(srcdir, "system", "overview.yaml");
  const ov = YAML.parse(readFileSync(ovFile, "utf8"));
  ov.name = "Stamp World II";
  writeFileSync(ovFile, YAML.stringify(ov, { lineWidth: 0 }));
  assert.equal(run("compile", file, srcdir, "--stamp-title", "Stamp World 1.2.3").code, 0);
  assert.equal(run("sources-status", file, srcdir).code, 0, "base name is stamp-exempt by design");
});

test("sources-status fails loudly on a malformed build.yaml instead of guessing", () => {
  const { dir, file, srcdir } = stampedWorld();
  writeFileSync(join(dir, "build.yaml"),
    'semver: not-a-version\nalpha: true\ntitle: "Stamp World {semver}"\n');
  const r = run("sources-status", file, srcdir);
  assert.equal(r.code, 1);
  assert.match(r.err, /build\.yaml/);
});

test("srcdiff verifies the stamp separately and exempts worldOverview.name from the tree diff", () => {
  const { file, srcdir } = stampedWorld();
  let r = run("srcdiff", file, srcdir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /in sync/);
  assert.doesNotMatch(r.out, /worldOverview/);
  // wrong stamp: one localized line; --strict gates red
  const w = JSON.parse(readFileSync(file, "utf8"));
  w.worldOverview.name = "Stamp World 0.0.1";
  writeFileSync(file, JSON.stringify(w, null, 2) + "\n");
  r = run("srcdiff", file, srcdir);
  assert.match(r.out, /worldOverview\.name/);
  assert.equal(run("srcdiff", file, srcdir, "--strict").code, 1);
});

test("check bundles validate + lint + src sync into one gate", () => {
  const { file, srcdir } = stampedWorld();
  let r = run("check", file);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /== check: validate ==/);
  assert.match(r.out, /== check: lint ==/);
  assert.match(r.out, /== check: sync ==/);
  assert.match(r.out, /check: GREEN/);
  // drift makes the bundle red
  const locFile = join(srcdir, "locations", "loc-start.yaml");
  const node = YAML.parse(readFileSync(locFile, "utf8"));
  node.aiDescription = "Hand-drifted";
  writeFileSync(locFile, YAML.stringify(node, { lineWidth: 0 }));
  r = run("check", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /check: RED/);
});

test("sources-status and check default <srcdir> to the sibling src/ directory", () => {
  const { file } = stampedWorld();
  assert.equal(run("sources-status", file).code, 0);
  assert.equal(run("check", file).code, 0);
});

// ---------- script code scanner (upstream bench parity: U1) ----------
// Static scan of script code across every home (world/stat/trait/item/effect/tool).
// Findings carry the upstream bench rule id for traceability. Upstream errors
// (script-unknown-stat, script-unknown-body) are validate errors; upstream
// warnings (script-unknown-media, script-two-writers, script-before-reads-delta,
// script-overrides-trait) are lint warnings. `script-check` runs the code in a VM.

const TINY_DATA = "data:image/webp;base64," + readFileSync(join(FIXTURES, "tiny.webp")).toString("base64");

function scriptWorld(mutator, name = "Script World") {
  const { dir, file, w } = tmpWorld(name);
  const j = w();
  j.stats = [{ id: "st-anima", name: "Anima", type: "number", description: "", min: 0, max: 100,
    value: 50, starting: 50, regen: 0, descriptors: [] }];
  mutator(j);
  writeWorld(file, j);
  return { dir, file, w: () => JSON.parse(readFileSync(file, "utf8")) };
}

const statScript = (code, timing = "before", id = "sc-1") =>
  [{ id, timing, code }];

test("validate rejects unknown stat references in script code", () => {
  // stats route: unknown stat name
  const { file } = scriptWorld((j) => {
    j.stats[0].scripts = statScript("stats.Ghost.value = 1;");
  });
  let r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /script-unknown-stat/);
  assert.match(r.err, /Ghost/);
  // known stat passes
  const ok = scriptWorld((j) => {
    j.stats[0].scripts = statScript("stats.Anima.value += 1;");
  });
  assert.equal(run("validate", ok.file).code, 0);
  // entities route: unknown entity, and unknown stat on a known entity
  const ent = scriptWorld((j) => {
    j.entities.push({ id: "ent-mira", name: "Mira", type: "Person", stats: [{ id: "st-vit", name: "Vitality", type: "number", description: "", min: 0, max: 10, value: 5, starting: 5, regen: 0, descriptors: [] }] });
    j.stats[0].scripts = statScript("entities.Ghost.stats.Anima.value = 1; entities.Mira.stats.Nothing.value = 1;");
  });
  r = run("validate", ent.file);
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown entity "Ghost"/);
  assert.match(r.err, /unknown stat "Nothing"/);
  // persona route: no playable persona has the stat
  const per = scriptWorld((j) => {
    j.stats[0].scripts = statScript("persona.stats.Ghost.value = 1;");
  });
  r = run("validate", per.file);
  assert.equal(r.code, 1);
  assert.match(r.err, /no playable persona has stat "Ghost"/);
  // .name comparison against an unknown stat name
  const cmp = scriptWorld((j) => {
    j.stats[0].scripts = statScript('if (stats.Anima.name === "Ghost") {}');
  });
  r = run("validate", cmp.file);
  assert.equal(r.code, 1);
  assert.match(r.err, /script-unknown-stat/);
  assert.match(r.err, /"Ghost"/);
});

test("validate exempts namespace-prefixed memory record names from the unknown-stat check", () => {
  // Handler code compares memory record names through the same .name idiom as stat
  // lookups; the namespaced literals are record vocabulary, not world stats
  // (toolkit pattern: roll:/aspect:/clock:/conflict:/contest:/challenge:/carry:).
  const rec = scriptWorld((j) => {
    j.stats[0].scripts = statScript(
      'for (const m of memories) { if (m && m.name === "roll:latest") { latest = m; break; } }' +
      'if (m && m.name === "aspect:" + id) { return "dup"; }' +
      'for (const m of memories) { if (m && m.name === "clock:") { c = m; } }');
  });
  assert.equal(run("validate", rec.file).code, 0, "namespaced record names must not flag");
  // true positive: a plain unknown stat name still flags
  const bad = scriptWorld((j) => {
    j.stats[0].scripts = statScript('if (s.name === "NotAStat") { x = 1; }');
  });
  const r = run("validate", bad.file);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /script-unknown-stat/);
  assert.match(r.err, /NotAStat/);
});

test("validate rejects unknown body assignments in script code", () => {
  const { file } = scriptWorld((j) => {
    j.stats[0].scripts = statScript('persona.body = "Ghost Form";');
  });
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /script-unknown-body/);
  assert.match(r.err, /Ghost Form/);
  // a known Body name passes; computed names are skipped
  const ok = scriptWorld((j) => {
    j.bodies = [{ id: "bd-1", name: "Ghost Form" }];
    j.stats[0].scripts = statScript('persona.body = "Ghost Form"; const n = "X"; persona.body = n;');
  });
  assert.equal(run("validate", ok.file).code, 0);
});

test("script scanner covers every script home (world script + tool handler)", () => {
  const { file } = scriptWorld((j) => {
    j.scripts = [{ id: "ws-1", timing: "before", code: "stats.Ghost.value = 1;" }];
    j.tools = [{ id: "tl-1", name: "bad_tool", description: "d", params: [],
      handler: { kind: "script", timing: "call", code: "stats.Ghost.value = 1;" } }];
  });
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /script-unknown-stat/);
  // both homes flagged: world script + tool handler
  const hits = (r.err.match(/script-unknown-stat/g) || []).length;
  assert.ok(hits >= 2, `expected findings from world script and tool handler, got ${hits}`);
});

test("lint warns unknown media names in script code", () => {
  const { file } = scriptWorld((j) => {
    j.stats[0].scripts = statScript('persona.entityImage = "Nope Look";');
  });
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /script-unknown-media/);
  assert.match(r.out, /Nope Look/);
  // a named media entry passes
  const ok = scriptWorld((j) => {
    j.entities.find((e) => e.customPersona).images = [{ data: TINY_DATA, name: "Nope Look" }];
    j.stats[0].scripts = statScript('persona.entityImage = "Nope Look";');
  });
  const r2 = run("lint", ok.file);
  assert.ok(!/script-unknown-media/.test(r2.out), "named media must not warn");
});

test("lint warns two writers on the same stat field at one timing", () => {
  const { file } = scriptWorld((j) => {
    j.stats[0].scripts = statScript("stats.Anima.value = 1;");
    j.stats.push({ id: "st-vit", name: "Vitality", type: "number", description: "", min: 0, max: 10,
      value: 5, starting: 5, regen: 0, descriptors: [],
      scripts: statScript("stats.Anima.value = 2;", "before", "sc-2") });
  });
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /script-two-writers/);
  // a different timing is not a collision
  const split = scriptWorld((j) => {
    j.stats[0].scripts = statScript("stats.Anima.value = 1;", "before");
    j.stats.push({ id: "st-vit", name: "Vitality", type: "number", description: "", min: 0, max: 10,
      value: 5, starting: 5, regen: 0, descriptors: [],
      scripts: statScript("stats.Anima.value = 2;", "after", "sc-2") });
  });
  assert.ok(!/script-two-writers/.test(run("lint", split.file).out));
});

test("lint exempts audit ledger counters from the two-writers check", () => {
  // Ledger/audit counters (world stat ids prefixed audit_) are written by
  // multiple toolkit tools by design (spend/gain/compel/contest accumulate the
  // same ledger): the two-writers check exempts them.
  const ledger = scriptWorld((j) => {
    j.stats[0] = { id: "audit_actor_spent", name: "audit_actor_spent", type: "number", description: "", min: 0, max: 1000, value: 0, starting: 0, regen: 0, descriptors: [] };
    j.stats[0].scripts = statScript("stats.audit_actor_spent.value += 1;", "before");
    j.stats.push({ id: "st-ledger-writer", name: "Ledger Writer", type: "number", description: "", min: 0, max: 10, value: 1, starting: 1, regen: 0, descriptors: [],
      scripts: statScript("stats.audit_actor_spent.value += 2;", "before", "sc-2") });
  });
  assert.ok(!/script-two-writers/.test(run("lint", ledger.file).out), "audit ledger counter must not warn");
  // true positive: a non-ledger stat written by two scripts at one timing still flags
  const plain = scriptWorld((j) => {
    j.stats[0].scripts = statScript("stats.Anima.value = 1;", "before");
    j.stats.push({ id: "st-vit", name: "Vitality", type: "number", description: "", min: 0, max: 10, value: 5, starting: 5, regen: 0, descriptors: [],
      scripts: statScript("stats.Anima.value = 2;", "before", "sc-2") });
  });
  assert.match(run("lint", plain.file).out, /script-two-writers/);
});

test("lint warns before-timing scripts that read delta", () => {
  const { file } = scriptWorld((j) => {
    j.stats[0].scripts = statScript("const d = stats.Anima.delta;");
  });
  const r = run("lint", file);
  assert.match(r.out, /script-before-reads-delta/);
  const after = scriptWorld((j) => {
    j.stats[0].scripts = statScript("const d = stats.Anima.delta;", "after");
  });
  assert.ok(!/script-before-reads-delta/.test(run("lint", after.file).out));
});

test("lint warns a script that overrides a trait stat change", () => {
  const { file } = scriptWorld((j) => {
    j.traitGroups = [{ id: "tg-1", name: "G", order: 1, minPicks: 0, maxPicks: 1 }];
    j.traits = [{ id: "tr-1", name: "T1", groupId: "tg-1", order: 1,
      modifiers: [{ id: "m-1", kind: "stat", statId: "st-anima", facet: "value", amount: 5 }] }];
    // absolute write, no self read -> overrides the trait change
    j.stats[0].scripts = statScript("self.value = 50;");
  });
  const r = run("lint", file);
  assert.match(r.out, /script-overrides-trait/);
  // a box that reads the stat itself recomputes from the current value -> exempt
  const keeps = scriptWorld((j) => {
    j.traitGroups = [{ id: "tg-1", name: "G", order: 1, minPicks: 0, maxPicks: 1 }];
    j.traits = [{ id: "tr-1", name: "T1", groupId: "tg-1", order: 1,
      modifiers: [{ id: "m-1", kind: "stat", statId: "st-anima", facet: "value", amount: 5 }] }];
    j.stats[0].scripts = statScript("self.value = self.value + 1;");
  });
  assert.ok(!/script-overrides-trait/.test(run("lint", keeps.file).out));
});

test("script-check runs script code in a VM and reports failures", () => {
  const clean = scriptWorld((j) => {
    j.stats[0].scripts = statScript("self.value = self.value + stats.Anima.value * 2;");
  });
  let r = run("script-check", clean.file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /ok/);
  // syntax error
  const broken = scriptWorld((j) => {
    j.stats[0].scripts = statScript("self.value = (;", "before", "sc-bad");
  });
  r = run("script-check", broken.file);
  assert.equal(r.code, 1);
  assert.match(r.out + r.err, /sc-bad|SyntaxError|Unexpected/i);
  // unknown global
  const globalMiss = scriptWorld((j) => {
    j.stats[0].scripts = statScript("notAGlobal.foo = 1;");
  });
  r = run("script-check", globalMiss.file);
  assert.equal(r.code, 1);
  assert.match(r.out + r.err, /notAGlobal|ReferenceError/i);
  // world without scripts: clean pass
  const plain = tmpWorld("Plain World");
  r = run("script-check", plain.file);
  assert.equal(r.code, 0, r.err);
});

// ---------- placeholder pin integrity (upstream bench parity: U2) ----------
// Pin surfaces: options[].onPins/offPins, traits[].placeholderPins (world +
// entity traits), placeholders[].values[].pins (plus defensive walks of
// location/descriptor pins). Upstream errors are validate errors:
// placeholder-pin-broken, chip-unknown-placeholder (promoted from lint warn),
// placeholder-pin-self, placeholder-pin-cycle, placeholder-reference-cycle,
// placeholder-dangling-reference. Upstream warnings are lint warnings:
// placeholder-pin-unknown-value, placeholder-pin-entity-tie.
// Chip format: {{ph:<id>:<scope>:<valueId>}} - the valueId segment drills into
// the placeholder's values.

test("validate rejects dangling pins from every source (placeholder-pin-broken)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  // value ids are globally unique in our schema - no ph3 reuse here
  d.placeholders = [
    { id: "ph1", name: "P1", values: [{ id: "v1a", text: "x" }, { id: "v1b", text: "y" }] },
    { id: "ph2", name: "P2", values: [{ id: "v2a", text: "z" }] },
  ];
  d.options = [{ id: "opt1", name: "O1", type: "boolean", default: false,
    onPins: [{ placeholderId: "ph-nope", valueId: "v1a", value: "x" }] }];
  d.traits = [{ id: "tr1", name: "T1", modifiers: [], placeholderPins: [{ placeholderId: "ph-gone", value: "q" }] }];
  d.placeholders[0].values[0].pins = [{ placeholderId: "ph-vnope", value: "z" }];
  writeWorld(file, d);
  let r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /placeholder-pin-broken/);
  assert.match(r.err, /ph-nope/);
  assert.match(r.err, /ph-gone/);
  assert.match(r.err, /ph-vnope/);
  // known targets pass
  d.options[0].onPins = [{ placeholderId: "ph1", valueId: "v1a", value: "x" }];
  d.traits[0].placeholderPins = [{ placeholderId: "ph2", value: "q" }];
  d.placeholders[0].values[0].pins = [{ placeholderId: "ph2", value: "z" }];
  writeWorld(file, d);
  assert.equal(run("validate", file).code, 0);
});

test("validate rejects unknown chip placeholders (promoted to error)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [ph3("ph1", "P1", ["x"])];
  d.worldOverview.readme = "see {{ph:ph-nope}} here";
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /chip-unknown-placeholder/);
  assert.match(r.err, /ph-nope/);
  d.worldOverview.readme = "see {{ph:ph1}} here";
  writeWorld(file, d);
  assert.equal(run("validate", file).code, 0);
});

test("validate rejects value self-pins (placeholder-pin-self)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [ph3("ph1", "P1", ["x", "y"])];
  d.placeholders[0].values[0].pins = [{ placeholderId: "ph1", value: "x" }];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /placeholder-pin-self/);
});

test("validate rejects value-pin cycles (placeholder-pin-cycle)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [
    { id: "pha", name: "A", values: [{ id: "va", text: "x" }] },
    { id: "phb", name: "B", values: [{ id: "vb", text: "y" }] },
  ];
  d.placeholders[0].values[0].pins = [{ placeholderId: "phb", value: "by" }];
  d.placeholders[1].values[0].pins = [{ placeholderId: "pha", value: "ax" }];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /placeholder-pin-cycle/);
  // a chain (no ring) passes
  d.placeholders[1].values[0].pins = [];
  writeWorld(file, d);
  assert.equal(run("validate", file).code, 0);
});

test("validate rejects chip reference cycles in placeholder values (placeholder-reference-cycle)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [
    { id: "pha", name: "A", values: [{ id: "va", text: "see {{ph:phb}}" }] },
    { id: "phb", name: "B", values: [{ id: "vb", text: "see {{ph:pha}}" }] },
  ];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /placeholder-reference-cycle/);
  // self-reference: a value chip naming its own placeholder (single-node ring)
  d.placeholders = [{ id: "pha", name: "A", values: [{ id: "va", text: "see {{ph:pha}}" }] }];
  writeWorld(file, d);
  const r2 = run("validate", file);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /placeholder-reference-cycle/);
});

test("validate rejects chips drilling into unknown values (placeholder-dangling-reference)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [ph3("ph1", "P1", ["x", "y"])];
  d.worldOverview.readme = "see {{ph:ph1:world:v-nope}} here";
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /placeholder-dangling-reference/);
  assert.match(r.err, /v-nope/);
  // valid drill passes
  d.worldOverview.readme = "see {{ph:ph1:world:v0}} here";
  writeWorld(file, d);
  assert.equal(run("validate", file).code, 0);
});

test("lint warns pins naming unknown values (placeholder-pin-unknown-value)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [ph3("ph1", "P1", ["x", "y"])];
  d.options = [{ id: "opt1", name: "O1", type: "boolean", default: false,
    onPins: [{ placeholderId: "ph1", valueId: "v-nope", value: "fallback text" }] }];
  writeWorld(file, d);
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /placeholder-pin-unknown-value/);
  assert.match(r.out, /applies as written/);
  // no inline value -> ignored wording
  d.options[0].onPins = [{ placeholderId: "ph1", valueId: "v-nope" }];
  writeWorld(file, d);
  assert.match(run("lint", file).out, /ignored/);
});

test("lint warns entity pin ties on one target (placeholder-pin-entity-tie)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.placeholders = [ph3("ph1", "P1", ["x", "y"])];
  d.entities = [
    { id: "e1", name: "E1", type: "Person",
      traits: [{ id: "tr1", name: "T1", placeholderPins: [{ placeholderId: "ph1", value: "ax" }] }] },
    { id: "e2", name: "E2", type: "Person",
      traits: [{ id: "tr2", name: "T2", placeholderPins: [{ placeholderId: "ph1", value: "bx" }] }] },
  ];
  writeWorld(file, d);
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /placeholder-pin-entity-tie/);
  // same value from both entities -> no tie (they agree)
  d.entities[1].traits[0].placeholderPins = [{ placeholderId: "ph1", value: "ax" }];
  writeWorld(file, d);
  assert.ok(!/placeholder-pin-entity-tie/.test(run("lint", file).out));
});

// ---------- trait gate analysis (upstream bench parity: U3, static subset) ----------
// Static analysis of trait gates (`requires` rows). Upstream errors are
// validate errors: trait-group-min-unreachable, trait-group-defaults-below-min,
// trait-requirement-never-unlockable. Upstream warnings are lint warnings:
// trait-requirement-row-never-holds, trait-requirement-global-same-owner,
// trait-gate-reads-own-stat, trait-group-always-on-over-max,
// trait-group-defaults-over-max.
// Documented static approximations: no opensTogether rival search, no
// persona/settlement simulation, owner resolution by scope membership.
// The cycle/unstable/unresolved remainder needs play-order semantics (follow-on).

const gatedTraitWorld = (mut = () => {}) => {
  const t = tmpWorld();
  const d = t.w();
  d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 0, maxPicks: 2 }];
  d.traits = [
    { id: "tr-x", name: "X", groupId: "tg-g", order: 1, modifiers: [] },
    { id: "tr-gated", name: "Gated", groupId: "tg-g", order: 2, modifiers: [],
      requires: [{ all: [{ kind: "trait", id: "tr-x" }, { kind: "trait", id: "tr-x", not: true }] }] },
  ];
  mut(d);
  writeWorld(t.file, d);
  return t;
};

test("lint warns requirement rows that can never hold (trait-requirement-row-never-holds)", () => {
  // a dead row alongside a satisfiable one: the trait still unlocks, the row warns
  const { file } = gatedTraitWorld((d) => {
    d.traits[1].requires = [
      { all: [{ kind: "trait", id: "tr-x" }, { kind: "trait", id: "tr-x", not: true }] },
      { all: [{ kind: "trait", id: "tr-x" }] },
    ];
  });
  const r = run("lint", file);
  assert.match(r.out, /trait-requirement-row-never-holds/);
  // a satisfiable row does not warn
  const ok = gatedTraitWorld((d) => {
    d.traits[1].requires = [{ all: [{ kind: "trait", id: "tr-x" }] }];
  });
  assert.ok(!/trait-requirement-row-never-holds/.test(run("lint", ok.file).out));
});

test("validate rejects traits that can never unlock (trait-requirement-never-unlockable)", () => {
  const { file } = gatedTraitWorld(); // single dead row -> stuck
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /trait-requirement-never-unlockable/);
});

test("validate rejects groups whose reachable traits are below minPicks (trait-group-min-unreachable)", () => {
  // no-gate case (subsumes the old "N traits < minPicks" check)
  const plain = gatedTraitWorld((d) => {
    d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 2, maxPicks: 2 }];
    d.traits = [{ id: "tr-a", name: "A", groupId: "tg-g", order: 1, isDefault: true, modifiers: [] }];
  });
  let r = run("validate", plain.file);
  assert.equal(r.code, 1);
  assert.match(r.err, /trait-group-min-unreachable/);
  // gate-aware case: a stuck trait is not reachable
  const stuck = gatedTraitWorld((d) => {
    d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 2, maxPicks: 2 }];
    d.traits = [
      { id: "tr-a", name: "A", groupId: "tg-g", order: 1, isDefault: true, modifiers: [] },
      { id: "tr-b", name: "B", groupId: "tg-g", order: 2, isDefault: true, modifiers: [],
        requires: [{ all: [{ kind: "trait", id: "tr-a" }, { kind: "trait", id: "tr-a", not: true }] }] },
    ];
  });
  r = run("validate", stuck.file);
  assert.equal(r.code, 1);
  assert.match(r.err, /trait-group-min-unreachable/);
});

test("validate rejects groups whose defaults are below minPicks (trait-group-defaults-below-min)", () => {
  const { file } = gatedTraitWorld((d) => {
    d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 1, maxPicks: 2 }];
    d.traits = [{ id: "tr-a", name: "A", groupId: "tg-g", order: 1, modifiers: [] }]; // not default
  });
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /trait-group-defaults-below-min/);
});

test("lint warns groups whose always-on traits exceed maxPicks (trait-group-always-on-over-max)", () => {
  const { file } = gatedTraitWorld((d) => {
    d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 0, maxPicks: 1 }];
    d.traits = [
      { id: "tr-a", name: "A", groupId: "tg-g", order: 1, mode: "alwaysOn", modifiers: [] },
      { id: "tr-b", name: "B", groupId: "tg-g", order: 2, mode: "alwaysOn", modifiers: [] },
    ];
  });
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /trait-group-always-on-over-max/);
  // within max -> no warn
  const ok = gatedTraitWorld((d) => {
    d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 0, maxPicks: 2 }];
    d.traits = [
      { id: "tr-a", name: "A", groupId: "tg-g", order: 1, mode: "alwaysOn", modifiers: [] },
      { id: "tr-b", name: "B", groupId: "tg-g", order: 2, mode: "alwaysOn", modifiers: [] },
    ];
  });
  assert.ok(!/trait-group-always-on-over-max/.test(run("lint", ok.file).out));
});

test("lint warns groups whose default traits exceed maxPicks (trait-group-defaults-over-max)", () => {
  const { file } = gatedTraitWorld((d) => {
    d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 0, maxPicks: 1 }];
    d.traits = [
      { id: "tr-a", name: "A", groupId: "tg-g", order: 1, isDefault: true, modifiers: [] },
      { id: "tr-b", name: "B", groupId: "tg-g", order: 2, isDefault: true, modifiers: [] },
    ];
  });
  const r = run("lint", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /trait-group-defaults-over-max/);
  // always-on defaults are forced, not picked: they do not count against maxPicks
  const ok = gatedTraitWorld((d) => {
    d.traitGroups = [{ id: "tg-g", name: "G", order: 1, minPicks: 0, maxPicks: 1 }];
    d.traits = [
      { id: "tr-a", name: "A", groupId: "tg-g", order: 1, isDefault: true, mode: "alwaysOn", modifiers: [] },
      { id: "tr-b", name: "B", groupId: "tg-g", order: 2, isDefault: true, modifiers: [] },
    ];
  });
  assert.ok(!/trait-group-defaults-over-max/.test(run("lint", ok.file).out));
});

test("lint warns global traits gating on entity-held targets (trait-requirement-global-same-owner)", () => {
  const t = tmpWorld();
  const d = t.w();
  d.entities = [
    ...(d.entities || []),
    { id: "ent-x", name: "X", type: "Person",
      stats: [{ id: "st-ent", name: "EntStat", type: "number", description: "", min: 0, max: 10, value: 5, starting: 5, regen: 0, descriptors: [] }] },
  ];
  d.traits = [
    { id: "tr-gated", name: "Gated", order: 1, modifiers: [],
      requires: [{ all: [{ kind: "stat", id: "st-ent" }] }] },
  ];
  writeWorld(t.file, d);
  const r = run("lint", t.file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /trait-requirement-global-same-owner/);
});

test("lint warns gates reading a stat their own regen moves (trait-gate-reads-own-stat)", () => {
  const t = tmpWorld();
  const d = t.w();
  d.stats = [{ id: "st-x", name: "X", type: "number", description: "", min: 0, max: 100, value: 50, starting: 50, regen: 0, descriptors: [] }];
  d.traits = [
    { id: "tr-gated", name: "Gated", order: 1,
      modifiers: [{ id: "m-regen", kind: "stat", statId: "st-x", facet: "regen", amount: 1 }],
      requires: [{ all: [{ kind: "stat", id: "st-x" }] }] },
  ];
  writeWorld(t.file, d);
  const r = run("lint", t.file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /trait-gate-reads-own-stat/);
});

// ---------- CRUD for tools/scripts/items/effects/options (U7) ----------
// Create/read/update/delete for the five schema-known-but-command-less
// surfaces. Read (show) and update (edit) already work via the selector map;
// these add create (add-*) and delete (rm kinds). Post-condition validation
// is the contract: every add/rm goes through mutate() (validate after write,
// fail-closed). Tools/scripts are the priority (the proven hand-authoring gap).

test("add-tool creates a valid tool with a script handler", () => {
  const { file, w } = tmpWorld();
  const r = run("add-tool", file, "--name", "switch_look", "--desc", "Switch the look.",
    "--code", 'persona.entityImage = args.look; return "ok";');
  assert.equal(r.code, 0, r.err);
  const t = w().tools.find((x) => x.name === "switch_look");
  assert.ok(t, "tool created");
  assert.equal(t.handler.kind, "script");
  assert.equal(t.handler.timing, "call");
  assert.match(t.handler.code, /entityImage/);
  assert.equal(run("validate", file).code, 0);
});

test("add-tool accepts params and a custom handler timing", () => {
  const { file, w } = tmpWorld();
  const params = JSON.stringify([{ name: "look", type: "enum", description: "look", required: true, options: ["a", "b"] }]);
  const r = run("add-tool", file, "--name", "t2", "--desc", "d", "--params-json", params,
    "--code", "return 1;", "--handler-timing", "output");
  assert.equal(r.code, 0, r.err);
  const t = w().tools.find((x) => x.name === "t2");
  assert.equal(t.params.length, 1);
  assert.equal(t.handler.timing, "output");
});

test("validate rejects tools the app would drop on import", () => {
  const { file, w } = tmpWorld();
  const d = w();
  // the shape that failed the app import in the field: no emptyResult, no offeredTo
  d.tools = [{ id: "t-bad", name: "t_bad", description: "d", params: [],
    handler: { kind: "script", code: "return 1;" } }];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /tool-missing-empty-result/);
  assert.match(r.err, /tool-missing-offered-to/);
});

test("validate rejects tool names the app would drop (bad chars or duplicate)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  const ok = { description: "d", params: [], handler: { kind: "script", code: "return 1;" }, emptyResult: "", offeredTo: ["narration"] };
  d.tools = [
    { id: "t1", name: "Cum Resolution", ...ok },
    { id: "t2", name: "ok_name", ...ok },
    { id: "t3", name: "OK_NAME", ...ok },
  ];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /tool-bad-name/);
  assert.match(r.err, /tool-name-repeated/);
});

test("validate rejects malformed params, duplicate params, bad callLimit, and bad handler shapes", () => {
  const { file, w } = tmpWorld();
  const d = w();
  const base = { description: "d", emptyResult: "", offeredTo: ["narration"] };
  const p = (name, type) => ({ name, type, description: "", required: false, options: [] });
  d.tools = [
    { id: "t1", name: "t1", ...base, params: [{ name: "x", type: "string", description: "", required: false }] },
    { id: "t2", name: "t2", ...base, params: [p("a", "string"), p("a", "number")] },
    { id: "t3", name: "t3", ...base, params: [], callLimit: 0 },
    { id: "t4", name: "t4", ...base, params: [], handler: { kind: "lookup", source: "memories", param: "k", returns: "full" } },
    { id: "t5", name: "t5", ...base, params: [], handler: { kind: "template" } },
  ];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  for (const id of ["tool-bad-param", "tool-param-twice", "tool-bad-call-limit", "tool-bad-handler"]) assert.match(r.err, new RegExp(id));
});

// Mechanical parity matrix for the tool family: one case per rejection branch of the
// app's parseTool / parseParam / parseHandler (toolValidation.ts), each pinned to the
// fmworld check that must fire. If a fmworld gate is removed or regressed, this fails.
const G = { id: "t", name: "good_name", description: "d", params: [], emptyResult: "", offeredTo: ["narration"], handler: { kind: "script", code: "return 1;" } };
const P = (name, type) => ({ name, type, description: "", required: false, options: [] });
const TOOL_PARITY = [
  ["tool-bad-field", ["not-an-object"]],
  ["tool-bad-field", [{ ...G, id: "" }]],
  ["tool-bad-field", [{ ...G, name: 5 }]],
  ["tool-bad-name", [{ ...G, name: "bad name" }]],
  ["tool-bad-field", [{ ...G, description: 5 }]],
  ["tool-bad-field", [{ ...G, params: "x" }]],
  ["tool-bad-param", [{ ...G, params: [{ name: "x", type: "string", description: "", required: false }] }]],
  ["tool-bad-param", [{ ...G, params: [P("", "string")] }]],
  ["tool-bad-param", [{ ...G, params: [P("x", "blob")] }]],
  ["tool-bad-param", [{ ...G, params: [{ ...P("x", "string"), required: "yes" }] }]],
  ["tool-param-twice", [{ ...G, params: [P("x", "string"), P("x", "number")] }]],
  ["tool-bad-call-limit", [{ ...G, callLimit: 0 }]],
  ["tool-bad-handler", [{ ...G, handler: { kind: "widget" } }]],
  ["tool-bad-handler", [{ ...G, handler: { kind: "lookup", source: "memories", param: "k", returns: "full" } }]],
  ["tool-bad-handler", [{ ...G, handler: { kind: "template" } }]],
  ["tool-bad-handler", [{ ...G, handler: { kind: "script" } }]],
  ["tool-bad-timing", [{ ...G, handler: { kind: "script", code: "return 1;", timing: "whenever" } }]],
  ["tool-bad-handler", [{ ...G, handler: { kind: "script", code: "return 1;", reply: 5 } }]],
  ["tool-bad-handler", [{ ...G, handler: { kind: "script", code: "return 1;", stack: "yes" } }]],
  ["tool-missing-empty-result", [{ ...G, emptyResult: undefined }]],
  ["tool-missing-offered-to", [{ ...G, offeredTo: "x" }]],
  ["tool-name-repeated", [{ ...G }, { ...G, id: "t2" }]],
];

test("parity: every app tool-rejection branch is gated by a fmworld check", () => {
  for (const [expect, tools] of TOOL_PARITY) {
    const { file, w } = tmpWorld();
    const d = w();
    d.tools = tools;
    writeWorld(file, d);
    const r = run("validate", file);
    assert.equal(r.code, 1, `expected validate to fail for ${expect}: ${r.err}`);
    assert.match(r.err, new RegExp(expect), `missing ${expect} for case ${JSON.stringify(tools)}`);
  }
});

// Behavioral parity for the dictionary family: one case per app dictionary
// rejection rule, pinned to the fmworld gate that must fire.
const DICT_PARITY = [
  ["dictionary-entry-inert", { id: "d", name: "D", entries: [{ id: "e", name: "E", key: [], constant: false, value: "v" }] }],
  ["dictionary-regex-invalid", { id: "d", name: "D", entries: [{ id: "e", name: "E", key: ["["], useRegex: true, value: "v" }] }],
  ["dictionary-secondary-without-primary", { id: "d", name: "D", entries: [{ id: "e", name: "E", key: [], secondaryKeys: ["x"], constant: false, value: "v" }] }],
];

test("parity: every app dictionary-rejection branch is gated by a fmworld check", () => {
  for (const [expect, dict] of DICT_PARITY) {
    const { file, w } = tmpWorld();
    const d = w();
    d.dictionaries = [dict];
    writeWorld(file, d);
    const r = run("validate", file);
    assert.equal(r.code, 1, `expected validate to fail for ${expect}`);
    assert.match(r.err, new RegExp(expect), `missing ${expect}`);
  }
});

// Manifest parity: every app validation/drop rule enumerated in the gap audit
// (all families) maps to a fmworld gate that actually exists in the CLI source.
// The tool + dict families are additionally exercised behaviorally above.
const PARITY_MANIFEST = [
  ["tools", "tool id/name/description/params presence", "tool-bad-field"],
  ["tools", "name format", "tool-bad-name"],
  ["tools", "duplicate name", "tool-name-repeated"],
  ["tools", "param field shape", "tool-bad-param"],
  ["tools", "duplicate param", "tool-param-twice"],
  ["tools", "callLimit", "tool-bad-call-limit"],
  ["tools", "handler shape", "tool-bad-handler"],
  ["tools", "handler timing", "tool-bad-timing"],
  ["tools", "emptyResult", "tool-missing-empty-result"],
  ["tools", "offeredTo", "tool-missing-offered-to"],
  ["dicts", "inert entry", "dictionary-entry-inert"],
  ["dicts", "invalid regex", "dictionary-regex-invalid"],
  ["dicts", "secondary w/o primary", "dictionary-secondary-without-primary"],
  ["dicts", "keyword substring", "dictionary-keyword-substring"],
  ["placeholders", "dangling reference", "placeholder-dangling-reference"],
  ["placeholders", "pin broken", "placeholder-pin-broken"],
  ["placeholders", "pin self", "placeholder-pin-self"],
  ["placeholders", "pin cycle", "placeholder-pin-cycle"],
  ["placeholders", "pin unknown value", "placeholder-pin-unknown-value"],
  ["placeholders", "pin entity tie", "placeholder-pin-entity-tie"],
  ["placeholders", "reference cycle", "placeholder-reference-cycle"],
  ["placeholders", "unknown chip", "chip-unknown-placeholder"],
  ["media", "not webp", "image-not-webp"],
  ["media", "mislabeled", "image-mislabeled"],
  ["media", "oversized", "world-oversized-images"],
  ["items", "becomes missing item", "item-becomes-missing-item"],
  ["links", "broken connection", "link-connection-broken"],
  ["entities", "match collision", "entity-match-collision"],
  ["entities", "name in wildcard pool", "entity-name-in-wildcard-pool"],
  ["entities", "alias leading article", "alias-leading-article"],
  ["entities", "alias lowercase twin", "alias-lowercase-no-twin"],
  ["entities", "alias self duplicate", "alias-self-duplicate"],
  ["gate", "unknown/newer format", "format gate"],
];

test("parity: every enumerated app rule maps to a live fmworld gate", () => {
  const src = readFileSync(CLI, "utf8");
  for (const [family, rule, id] of PARITY_MANIFEST) {
    assert.ok(src.includes(id), `missing fmworld gate "${id}" for ${family}: ${rule}`);
  }
});

test("validate warns unknown offeredTo stage; a complete tool passes", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.tools = [{ id: "t-ok", name: "t_ok", description: "d", params: [],
    handler: { kind: "script", timing: "call", code: "return 1;" },
    emptyResult: "none", offeredTo: ["narration", "bogus_stage"] }];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /tool-offered-to-unknown-stage/);
});

test("validate rejects unreadable tool handlers and bad timing", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.tools = [
    { id: "t-h", name: "t_h", description: "d", params: [], handler: { kind: "bogus" },
      emptyResult: "", offeredTo: ["narration"] },
    { id: "t-t", name: "t_t", description: "d", params: [],
      handler: { kind: "script", timing: "start", code: "return 1;" },
      emptyResult: "", offeredTo: ["narration"] },
  ];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /tool-bad-handler/);
  assert.match(r.err, /tool-bad-timing/);
});

test("add-tool writes offeredTo (default narration, --offered-to override)", () => {
  const { file, w } = tmpWorld();
  assert.equal(run("add-tool", file, "--name", "t1", "--desc", "d", "--code", "return 1;").code, 0);
  assert.deepEqual(w().tools[0].offeredTo, ["narration"]);
  assert.equal(run("add-tool", file, "--name", "t2", "--desc", "d", "--code", "return 1;",
    "--offered-to", "narration,choices").code, 0);
  assert.deepEqual(w().tools[1].offeredTo, ["narration", "choices"]);
});

test("add-tool requires a name and code/handler", () => {
  const { file } = tmpWorld();
  assert.equal(run("add-tool", file, "--desc", "no name").code, 1);
  assert.equal(run("add-tool", file, "--name", "nohandler").code, 1);
});

test("add-script creates a world script", () => {
  const { file, w } = tmpWorld();
  // scanner-clean code (the scaffold has no stats; a stat reference would be
  // correctly rejected by the U1 post-condition scanner)
  const r = run("add-script", file, "--timing", "before", "--code", "return 1;", "--name", "s1");
  assert.equal(r.code, 0, r.err);
  const s = w().scripts.find((x) => x.id === "s1" || x.name === "s1");
  assert.ok(s);
  assert.equal(s.timing, "before");
  assert.equal(run("validate", file).code, 0);
});

test("add-item creates an item", () => {
  const { file, w } = tmpWorld();
  const r = run("add-item", file, "--name", "Sword", "--desc", "A sword.", "--ai-desc", "A sharp sword.");
  assert.equal(r.code, 0, r.err);
  const it = w().items.find((x) => x.name === "Sword");
  assert.ok(it);
  assert.equal(it.playerDescription, "A sword.");
  assert.equal(run("validate", file).code, 0);
});

test("add-effect creates an effect with a duration", () => {
  const { file, w } = tmpWorld();
  const r = run("add-effect", file, "--name", "Blessed", "--desc", "Blessed.", "--duration", "time:2");
  assert.equal(r.code, 0, r.err);
  const e = w().effects.find((x) => x.name === "Blessed");
  assert.ok(e);
  assert.deepEqual(e.duration, { kind: "time", hours: 2 });
  assert.equal(run("validate", file).code, 0);
});

test("add-option creates a boolean option", () => {
  const { file, w } = tmpWorld();
  const r = run("add-option", file, "--name", "Hard Mode", "--type", "boolean", "--default", "true");
  assert.equal(r.code, 0, r.err);
  const o = w().options.find((x) => x.name === "Hard Mode");
  assert.ok(o);
  assert.equal(o.type, "boolean");
  assert.equal(o.default, true);
  assert.equal(run("validate", file).code, 0);
});

test("rm removes tools, scripts, items, effects and options", () => {
  const { file, w } = tmpWorld();
  run("add-tool", file, "--name", "t", "--desc", "d", "--code", "return 1;");
  run("add-script", file, "--timing", "before", "--code", "x", "--id", "sc1");
  run("add-item", file, "--name", "I");
  run("add-effect", file, "--name", "E", "--desc", "d");
  run("add-option", file, "--name", "O", "--type", "boolean");
  assert.equal(run("rm", file, "tool:" + w().tools[0].id).code, 0);
  assert.equal(run("rm", file, "script:sc1").code, 0);
  assert.equal(run("rm", file, "item:" + w().items[0].id).code, 0);
  assert.equal(run("rm", file, "effect:" + w().effects[0].id).code, 0);
  assert.equal(run("rm", file, "option:" + w().options[0].id).code, 0);
  const d = w();
  assert.equal((d.tools || []).length, 0);
  assert.equal((d.scripts || []).length, 0);
  assert.equal((d.items || []).length, 0);
  assert.equal((d.effects || []).length, 0);
  assert.equal((d.options || []).length, 0);
});

// ---------- alias / matching hygiene (upstream bench parity: U4, static subset) ----------
// Entity-name/alias matching hygiene. Upstream warnings are lint warnings
// (alias-leading-article, entity-match-collision, entity-name-in-wildcard-pool);
// upstream infos are lint infos (alias-lowercase-no-twin, alias-self-duplicate)
// - reported, not gated (the accepted-infos ledger is the U8 unit). Findings
// carry the upstream rule id.
// Documented static approximations: matchKey singularizes conservatively
// (approximation of pluralize.singular); names/aliases analyzed as authored (no
// placeholder-chip resolution).

const aliasWorld = (mut = () => {}) => {
  const t = tmpWorld();
  const d = t.w();
  d.entities = d.entities || [];
  mut(d);
  writeWorld(t.file, d);
  return t;
};

test("lint warns entity aliases with a leading article (alias-leading-article)", () => {
  const { file } = aliasWorld((d) => {
    d.entities.push({ id: "ent-vis", name: "Visitor", type: "Person", aliases: ["the visitor"] });
  });
  const r = run("lint", file);
  assert.match(r.out, /alias-leading-article/);
  // no article -> no warn
  const ok = aliasWorld((d) => {
    d.entities.push({ id: "ent-vis", name: "Visitor", type: "Person", aliases: ["visitor"] });
  });
  assert.ok(!/alias-leading-article/.test(run("lint", ok.file).out));
});

test("lint reports a lowercase alias with no capitalized twin (alias-lowercase-no-twin)", () => {
  const { file } = aliasWorld((d) => {
    d.entities.push({ id: "ent-doc", name: "Doctor", type: "Person", aliases: ["medical officer"] });
  });
  const r = run("lint", file);
  assert.match(r.out, /alias-lowercase-no-twin/);
  // a capitalized twin suppresses it
  const ok = aliasWorld((d) => {
    d.entities.push({ id: "ent-doc", name: "Doctor", type: "Person", aliases: ["medical officer", "Medical officer"] });
  });
  assert.ok(!/alias-lowercase-no-twin/.test(run("lint", ok.file).out));
});

test("lint reports an alias the entity's own name already covers (alias-self-duplicate)", () => {
  const { file } = aliasWorld((d) => {
    d.entities.push({ id: "ent-gg", name: "Gate Guard", type: "Person", aliases: ["gate guard"] });
  });
  const r = run("lint", file);
  assert.match(r.out, /alias-self-duplicate/);
});

test("lint warns when two entities claim the same match key (entity-match-collision)", () => {
  const { file } = aliasWorld((d) => {
    d.entities.push({ id: "ent-g1", name: "Guard", type: "Person" });
    d.entities.push({ id: "ent-g2", name: "Guards", type: "Person" });
  });
  const r = run("lint", file);
  assert.match(r.out, /entity-match-collision/);
  // distinct names -> no collision
  const ok = aliasWorld((d) => {
    d.entities.push({ id: "ent-g1", name: "Guard", type: "Person" });
    d.entities.push({ id: "ent-g2", name: "Smith", type: "Person" });
  });
  assert.ok(!/entity-match-collision/.test(run("lint", ok.file).out));
});

test("lint warns when an entity name is a wildcard-pool value (entity-name-in-wildcard-pool)", () => {
  const { file } = aliasWorld((d) => {
    d.entities.push({ id: "ent-m", name: "Maiden", type: "Person" });
    d.placeholders = [
      ...(d.placeholders || []),
      { id: "ph-w", name: "Names", values: [{ id: "v1", text: "Maiden" }, { id: "v2", text: "Smith" }] },
    ];
  });
  const r = run("lint", file);
  assert.match(r.out, /entity-name-in-wildcard-pool/);
});

// ---------- accepted-infos ledger (upstream-audit U8) ----------
// Infos the owner ruled ACCEPT are recorded in the accepted-infos ledger; lint
// marks a rule-carrying info whose rule-id is accepted "(accepted)" so it is
// not re-litigated. Ledger path: FM_ACCEPTED_INFOS override, else the skill
// repo's reference/accepted-infos.yaml.

test("lint marks accepted infos from the accepted-infos ledger", () => {
  const { dir, file } = aliasWorld((d) => {
    d.entities.push({ id: "ent-gg", name: "Gate Guard", type: "Person", aliases: ["gate guard"] });
  });
  // the world produces an alias-self-duplicate info; unmarked without a ledger
  const plain = run("lint", file);
  assert.match(plain.out, /alias-self-duplicate/);
  assert.ok(!/alias-self-duplicate.*\(accepted\)/.test(plain.out), "unmarked without a ledger");
  // a ledger accepting alias-self-duplicate marks it
  const ledger = join(dir, "ledger.yaml");
  writeFileSync(ledger, "accepted:\n  - rule: alias-self-duplicate\n    ref: test-ruling\n    date: 2026-12-14\n    note: test fixture\n");
  process.env.FM_ACCEPTED_INFOS = ledger;
  try {
    const marked = run("lint", file);
    assert.match(marked.out, /alias-self-duplicate.*\(accepted\)/);
  } finally {
    delete process.env.FM_ACCEPTED_INFOS;
  }
});

// ---------- image / media integrity (upstream bench parity: U5, static subset) ----------
// Embedded-image integrity. All three in-scope rules are upstream INFO severity
// -> lint infos (reported, not gated; accepted ones record in the
// reference/accepted-infos ledger). Layered/mask rules are OUT per the scope
// call. Findings carry the upstream rule id. Image sites: worldOverview.thumbnail,
// entities[].images[].data, locations[].images[].data, items[].images[].data.

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const WEBP_HEAD = b64([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0, 0, 0, 0]);
const PNG_HEAD = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);

test("lint reports an image whose label disagrees with its bytes (image-mislabeled)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  // a webp-headed payload mislabeled as png
  d.worldOverview.thumbnail = "data:image/png;base64," + WEBP_HEAD;
  writeWorld(file, d);
  const r = run("lint", file);
  assert.match(r.out, /image-mislabeled/);
  // a correctly labeled webp does not warn
  const ok = tmpWorld();
  const od = ok.w();
  od.worldOverview.thumbnail = "data:image/webp;base64," + WEBP_HEAD;
  writeWorld(ok.file, od);
  assert.ok(!/image-mislabeled/.test(run("lint", ok.file).out));
});

test("lint reports an image over its usage budget (world-oversized-images)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  // ~205KB of base64 over the 200KB thumbnail budget (payload need not be a real image)
  d.worldOverview.thumbnail = "data:image/webp;base64," + "A".repeat(273200);
  writeWorld(file, d);
  const r = run("lint", file);
  assert.match(r.out, /world-oversized-images/);
});

test("lint reports a convertible image a lossless WebP would improve (image-not-webp)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  const p = d.entities.find((e) => e.customPersona);
  p.images = [{ data: "data:image/png;base64," + PNG_HEAD }];
  writeWorld(file, d);
  const r = run("lint", file);
  assert.match(r.out, /image-not-webp/);
  // a webp image is not convertible -> no info
  const ok = tmpWorld();
  const od = ok.w();
  const op = od.entities.find((e) => e.customPersona);
  op.images = [{ data: "data:image/webp;base64," + WEBP_HEAD }];
  writeWorld(ok.file, od);
  assert.ok(!/image-not-webp/.test(run("lint", ok.file).out));
});

// ---------- items / link validation (upstream bench parity: U6, static subset) ----------
// item-becomes-missing-item is an upstream ERROR -> validate error;
// link-connection-broken is an upstream WARNING -> lint warning (both hard-fix
// per the directive). Findings carry the upstream rule id.

test("validate rejects an item that becomes a missing item (item-becomes-missing-item)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.items = [{ id: "it-a", name: "Coin", uses: 3, whenEmpty: { kind: "becomes", itemId: "it-gone" } }];
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /item-becomes-missing-item/);
  // the target item exists -> valid
  d.items.push({ id: "it-gone", name: "Gone", uses: 1 });
  writeWorld(file, d);
  assert.equal(run("validate", file).code, 0);
});

test("validate ignores When Empty on an item with no Uses (item-becomes-missing-item)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  // no `uses` -> When Empty is never read, so a missing becomes-target is fine
  d.items = [{ id: "it-a", name: "Coin", whenEmpty: { kind: "becomes", itemId: "it-gone" } }];
  writeWorld(file, d);
  assert.equal(run("validate", file).code, 0);
});

test("lint warns a link connection that resolves to nothing (link-connection-broken)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  const e = d.entities.find((x) => x.customPersona) || d.entities[0];
  e.link = { connections: { srcRef: "no-such-id" } };
  writeWorld(file, d);
  const r = run("lint", file);
  assert.match(r.out, /link-connection-broken/);
  // a connection to a real location resolves -> no warn
  const locId = d.locations[0].id;
  e.link = { connections: { srcRef: locId } };
  writeWorld(file, d);
  assert.ok(!/link-connection-broken/.test(run("lint", file).out));
});

// ---------- load format gate + dictionary level parity (U9+U10, FINAL audit unit) ----------
// U9: the world `format` must be a known world format; a format newer than the
// target app's readable ceiling (15) is newer content - lint warn (upstream
// assertReadable/NewerContentError parity). U10: dictionary entry validity
// (regex-invalid, secondary-without-primary, inert) is upstream ERROR severity
// -> validate errors (were lint warns).

test("lint warns when a world format is newer than the target app reads (U9)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.format = 16; // newer than the readable ceiling (15)
  writeWorld(file, d);
  const r = run("lint", file);
  assert.match(r.out, /format gate.*newer than the target app reads/);
  // a known readable format does not warn
  const ok = tmpWorld();
  const od = ok.w();
  od.format = 15;
  writeWorld(ok.file, od);
  assert.ok(!/format gate/.test(run("lint", ok.file).out));
});

test("validate rejects a malformed world format (U9)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.format = "fifteen"; // not a number
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /format gate.*not a known world format/);
});

test("dict-validate rejects an invalid-regex entry and an inert entry (U10)", () => {
  const { file, d } = tmpDict("Bad Book");
  const obj = d();
  obj.entries = [
    { id: "e1", name: "A", key: ["[unclosed"], value: "x", useRegex: true },
    { id: "e2", name: "B", key: [], value: "y" },
  ];
  writeFileSync(file, JSON.stringify(obj));
  const r = run("dict-validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /dictionary-regex-invalid/);
  assert.match(r.err, /dictionary-entry-inert/);
});

// ---- avatar surface: vrmStore / vrmPick / morphBindings (unit 2) ----

// Minimal well-formed GLB whose Body node carries the given shape-key names in
// mesh extras (the three-vrm export convention the app's morph catalog reads).
function glbWithBodyKeys(names) {
  const json = {
    asset: { version: "2.0" },
    nodes: [{ name: "Body", mesh: 0 }],
    meshes: [{ name: "Body (merged)", primitives: [{ attributes: { POSITION: 0 } }], extras: { targetNames: names } }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 1] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  };
  let jsonStr = JSON.stringify(json);
  while (jsonStr.length % 4) jsonStr += " ";
  const jsonBuf = Buffer.from(jsonStr, "utf8");
  const bin = Buffer.alloc(36);
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 4);
  header.writeUInt32LE(2, 8);
  const jc = Buffer.alloc(8);
  jc.writeUInt32LE(jsonBuf.length, 0);
  jc.write("JSON", 4, "ascii");
  const bc = Buffer.alloc(8);
  bc.writeUInt32LE(bin.length, 0);
  bc.write("BIN", 4, "ascii");
  return Buffer.concat([header, jc, jsonBuf, bc, bin]).toString("base64");
}

function personaEntityId(w) {
  return (w.entities || []).find((e) => e.customPersona).id;
}

test("add-stat --morph writes morphBindings with and without by", () => {
  const { file, w } = tmpWorld();
  const r = run("add-stat", file, "--where", "world", "--id", "bulk", "--name", "Bulk",
    "--min", "0", "--max", "100", "--morph", "Thickness:1.5");
  assert.equal(r.code, 0, r.err);
  const st = w().stats.find((s) => s.id === "bulk");
  assert.deepEqual(st.morphBindings, [{ name: "Thickness", by: 1.5 }]);
  const r2 = run("add-stat", file, "--where", "world", "--id", "torso", "--name", "Torso",
    "--morph", "Waist:-0.5,FemX");
  assert.equal(r2.code, 0, r2.err);
  const st2 = w().stats.find((s) => s.id === "torso");
  assert.deepEqual(st2.morphBindings, [{ name: "Waist", by: -0.5 }, { name: "FemX" }]);
});

test("add-stat --morph rejects a non-numeric by", () => {
  const { file } = tmpWorld();
  const r = run("add-stat", file, "--where", "world", "--id", "x", "--name", "X", "--morph", "Bust:wide");
  assert.equal(r.code, 1);
  assert.match(r.err, /not a number/);
});

test("add-ent --vrm-pick accepts the three pick kinds", () => {
  const { file, w } = tmpWorld();
  for (const [spec, want] of [
    ["default", { kind: "default" }],
    ["world:sis", { kind: "world", id: "sis" }],
    ["library:abc", { kind: "library", id: "abc" }],
  ]) {
    const r = run("add-ent", file, "--id", "e-" + spec.split(":")[0], "--name", "E " + spec, "--vrm-pick", spec);
    assert.equal(r.code, 0, r.err);
    const e = w().entities.find((x) => x.id === "e-" + spec.split(":")[0]);
    assert.deepEqual(e.vrmPick, want);
  }
  const bad = run("add-ent", file, "--id", "e-bad", "--name", "Bad", "--vrm-pick", "bogus");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /vrm-pick must be/);
  const emptyPick = run("add-ent", file, "--id", "e-empty", "--name", "NoId", "--vrm-pick", "world:");
  assert.equal(emptyPick.code, 1);
  assert.match(emptyPick.err, /requires an id/);
});

test("validate errors on malformed vrmPick shapes", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.entities.find((e) => e.customPersona).vrmPick = { kind: "bogus" };
  writeWorld(file, d);
  let r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /vrmPick kind "bogus" is not one of default, world, library/);
  const d2 = w();
  d2.entities.find((e) => e.customPersona).vrmPick = { kind: "world" };
  writeWorld(file, d2);
  r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /vrmPick world requires a non-empty id/);
});

test("validate warns on a dangling world pick (no store, and store without entry)", () => {
  const { file, w } = tmpWorld();
  const pid = personaEntityId(w());
  let d = w();
  d.entities.find((e) => e.id === pid).vrmPick = { kind: "world", id: "no-avatar" };
  writeWorld(file, d);
  let r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /vrmPick world:no-avatar is dangling \(the world has no vrmStore\)/);
  d = w();
  d.vrmStore = { other: { name: "Other", file: { data: "x", type: "model/gltf-binary" } } };
  d.entities.find((e) => e.id === pid).vrmPick = { kind: "world", id: "no-avatar" };
  writeWorld(file, d);
  r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /vrmStore has no entry "no-avatar"/);
});

test("validate errors on malformed vrmStore entries", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.vrmStore = { a: { name: "A" }, b: "nope", c: { name: "C", file: { type: "model/gltf-binary" } } };
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /vrmStore a: file must be a MediaAsset/);
  assert.match(r.err, /vrmStore b: entry must be an object/);
  assert.match(r.err, /vrmStore c: file must be a MediaAsset/);
});

test("validate errors on malformed morphBindings", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.stats = d.stats || [];
  d.stats.push({ id: "bad1", name: "Bad1", type: "number", min: 0, max: 1, regen: 0, descriptors: [], morphBindings: [{ name: 5 }] });
  d.stats.push({ id: "bad2", name: "Bad2", type: "number", min: 0, max: 1, regen: 0, descriptors: [], morphBindings: [{ name: "X", by: "2" }] });
  d.stats.push({ id: "bad3", name: "Bad3", type: "number", min: 0, max: 1, regen: 0, descriptors: [], morphBindings: "Bust" });
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 1);
  assert.match(r.err, /bad1: morphBindings\[0\].name must be a non-empty string/);
  assert.match(r.err, /bad2: morphBindings\[0\].by must be a finite number/);
  assert.match(r.err, /bad3: morphBindings must be an array/);
});

test("binding names check against vrmStore Body sliders (exact, alias, unknown, corrupt)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.vrmStore = {
    sis: { name: "Sissymorph", file: { data: "data:model/gltf-binary;base64," + glbWithBodyKeys(["Waist", "Bust", "Thickness"]), type: "model/gltf-binary" } },
    junk: { name: "Junk", file: { data: "not-a-glb", type: "model/gltf-binary" } },
  };
  d.stats.push({ id: "s-ok", name: "Ok", type: "number", min: 0, max: 1, regen: 0, descriptors: [], morphBindings: [{ name: "Bust" }] });
  d.stats.push({ id: "s-alias", name: "Alias", type: "number", min: 0, max: 1, regen: 0, descriptors: [], morphBindings: [{ name: "Chest", by: 2 }] });
  d.stats.push({ id: "s-unknown", name: "Unknown", type: "number", min: 0, max: 1, regen: 0, descriptors: [], morphBindings: [{ name: "HipWidth" }] });
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.ok(!/s-ok/.test(r.out), "exact match must not warn: " + r.out);
  assert.ok(!/s-alias/.test(r.out), "alias match (Chest~Bust) must not warn: " + r.out);
  assert.match(r.out, /s-unknown: morph binding "HipWidth" matches no Body slider in vrmStore/);
});

test("persona stats are shape-checked but not name-checked against the store", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.vrmStore = { sis: { name: "Sis", file: { data: glbWithBodyKeys(["Waist"]), type: "model/gltf-binary" } } };
  const pid = personaEntityId(d);
  const p = d.entities.find((e) => e.id === pid);
  p.stats = p.stats || [];
  p.stats.push({ id: "p-unknown", name: "PUnknown", type: "number", min: 0, max: 1, regen: 0, descriptors: [], morphBindings: [{ name: "NotOnDeviceModel" }] });
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.ok(!/p-unknown/.test(r.out), "entity stats bind device avatars - no store name check: " + r.out);
});

test("vrmStore is a known top-level field (no unknown-field warning)", () => {
  const { file, w } = tmpWorld();
  const d = w();
  d.vrmStore = {};
  writeWorld(file, d);
  const r = run("validate", file);
  assert.equal(r.code, 0, r.err);
  assert.ok(!/unknown top-level field/.test(r.out), r.out);
});

test("edit --set-json round-trips vrmPick and morphBindings", () => {
  const { file, w } = tmpWorld();
  const pid = personaEntityId(w());
  let r = run("edit", file, "ent:" + pid, "--set-json", 'vrmPick={"kind":"default"}');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(w().entities.find((e) => e.id === pid).vrmPick, { kind: "default" });
  r = run("add-stat", file, "--where", "persona", "--id", "bulk", "--name", "Bulk", "--morph", "Thickness:1");
  assert.equal(r.code, 0, r.err);
  const st = w().entities.find((e) => e.id === pid).stats.find((s) => s.id === "bulk");
  assert.deepEqual(st.morphBindings, [{ name: "Thickness", by: 1 }]);
  r = run("edit", file, "stat:bulk", "--set-json", 'morphBindings=[{"name":"Waist","by":-0.5}]');
  assert.equal(r.code, 0, r.err);
  const st2 = w().entities.find((e) => e.id === pid).stats.find((s) => s.id === "bulk");
  assert.deepEqual(st2.morphBindings, [{ name: "Waist", by: -0.5 }]);
});

// --- avatar-check: morph binding names vs a standalone .vrm's Body sliders ---
function glbFixture(targetNames) {
  const json = JSON.stringify({ nodes: [{ name: "Body", mesh: 0 }], meshes: [{ name: "BodyMesh", extras: { targetNames } }] });
  let body = Buffer.from(json, "utf8");
  const pad = (4 - (body.length % 4)) % 4;
  body = Buffer.concat([body, Buffer.alloc(pad, 0x20)]);
  const jsonChunk = Buffer.alloc(8);
  jsonChunk.writeUInt32LE(body.length, 0);
  jsonChunk.write("JSON", 4, "ascii");
  const hdr = Buffer.alloc(12);
  hdr.write("glTF", 0, "ascii");
  hdr.writeUInt32LE(2, 4);
  hdr.writeUInt32LE(12 + 8 + body.length, 8);
  return Buffer.concat([hdr, jsonChunk, body]);
}

test("avatar-check flags binding names missing from the avatar sliders", () => {
  const { dir, file, w } = tmpWorld();
  const data = w();
  const p = data.entities.find((e) => e.customPersona);
  p.stats = [{ id: "demo", name: "Demo", type: "number", morphBindings: [
    { name: "Waist", by: 1 }, { name: "Chest", by: 1 }, { name: "HipWidth", by: 1 } ] }];
  writeWorld(file, data);
  const vrm = join(dir, "avatar.vrm");
  writeFileSync(vrm, glbFixture(["Waist", "Bust", "Thickness"]));
  const r = run("avatar-check", file, vrm);
  assert.equal(r.code, 1, "expected failure on unknown slider name");
  assert.match(r.err, /HipWidth/);
  assert.doesNotMatch(r.err, /Chest/, "alias Chest->Bust must resolve");
  assert.match(r.err + r.out, /Waist, Bust, Thickness/);
});

test("avatar-check passes when every binding resolves", () => {
  const { dir, file, w } = tmpWorld();
  const data = w();
  const p = data.entities.find((e) => e.customPersona);
  p.stats = [{ id: "demo", name: "Demo", type: "number", morphBindings: [{ name: "Bust", by: 1 }] }];
  writeWorld(file, data);
  const vrm = join(dir, "avatar.vrm");
  writeFileSync(vrm, glbFixture(["Waist", "Bust", "Thickness"]));
  const r = run("avatar-check", file, vrm);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /1 morph binding names resolve/);
});

test("avatar-check skips unparseable avatars instead of failing", () => {
  const { dir, file } = tmpWorld();
  const vrm = join(dir, "bad.vrm");
  writeFileSync(vrm, "not a glb");
  const r = run("avatar-check", file, vrm);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /skipped/);
});

// ---------- external dictionaries (shared books) ----------

const SHARED_BOOK = `id: test-shared
name: Test Shared Book
enabled: true
description: Shared vocabulary for the fixture world.
entries:
  - id: ts-cage
    enabled: true
    name: Cage
    key:
      - cage
      - padlock
    value: "A shared cage definition the worlds instance."
    constant: true
`;

function externalFixture() {
  const { dir, file } = tmpWorld();
  const srcdir = join(dir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  const dicts = join(dir, "dicts");
  mkdirSync(dicts, { recursive: true });
  writeFileSync(join(dicts, "testbook.yaml"), SHARED_BOOK);
  return { dir, file, srcdir, dicts };
}

function declareExternal(srcdir, name) {
  const idx = join(srcdir, "dictionaries", "index.yaml");
  const ids = YAML.parse(readFileSync(idx, "utf8")) || [];
  ids.push(`external:${name}`);
  writeFileSync(idx, YAML.stringify(ids, { lineWidth: 0 }));
}

test("compile inlines external dictionaries declared in the index", () => {
  const { file, srcdir, dicts } = externalFixture();
  declareExternal(srcdir, "testbook");
  const r = run("compile", file, srcdir, "--dicts", dicts);
  assert.equal(r.code, 0, r.err);
  const w = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(w.dictionaries.length, 1);
  assert.equal(w.dictionaries[0].id, "test-shared");
  assert.equal(w.dictionaries[0].entries[0].id, "ts-cage");
  // no per-world copy of the shared book is written into src
  assert.ok(!existsSync(join(srcdir, "dictionaries", "test-shared.yaml")));
});

test("compile fails closed when a declared external dictionary is missing or malformed", () => {
  const { file, srcdir, dicts } = externalFixture();
  const idx = join(srcdir, "dictionaries", "index.yaml");
  writeFileSync(idx, YAML.stringify(["external:nope"], { lineWidth: 0 }));
  const r = run("compile", file, srcdir, "--dicts", dicts);
  assert.equal(r.code, 1);
  assert.match(r.err, /external dictionary "nope" not found/);
  writeFileSync(join(dicts, "testbook.yaml"), "name: No id, no entries\n");
  writeFileSync(idx, YAML.stringify(["external:testbook"], { lineWidth: 0 }));
  const r2 = run("compile", file, srcdir, "--dicts", dicts);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /carries no id/);
});

test("external books round-trip and the src-sync gate covers them", () => {
  const { file, srcdir, dicts } = externalFixture();
  declareExternal(srcdir, "testbook");
  assert.equal(run("compile", file, srcdir, "--dicts", dicts).code, 0);
  let r = run("sources-status", file, srcdir, "--dicts", dicts);
  assert.equal(r.code, 0, r.out + r.err);
  // editing the shared book without recompiling is drift
  writeFileSync(join(dicts, "testbook.yaml"), SHARED_BOOK.replace("padlock", "chain"));
  r = run("sources-status", file, srcdir, "--dicts", dicts);
  assert.equal(r.code, 1);
  assert.match(r.err, /drift|recompile/);
  // recompile picks the book back up; split preserves the declaration and
  // writes no local copy; the round trip stays byte-identical
  assert.equal(run("compile", file, srcdir, "--dicts", dicts).code, 0);
  const before = readFileSync(file, "utf8");
  assert.equal(run("split", file, srcdir).code, 0);
  const idx = YAML.parse(readFileSync(join(srcdir, "dictionaries", "index.yaml"), "utf8"));
  assert.deepEqual(idx, ["external:testbook"]);
  assert.ok(!existsSync(join(srcdir, "dictionaries", "test-shared.yaml")));
  assert.equal(run("compile", file, srcdir, "--dicts", dicts).code, 0);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("lint gates key collisions involving an imported book (dict-key-collision)", () => {
  const { file, srcdir, dicts } = externalFixture();
  declareExternal(srcdir, "testbook");
  assert.equal(run("compile", file, srcdir, "--dicts", dicts).code, 0);
  // a local book entry claiming the same key as the shared book collides
  const d = JSON.parse(readFileSync(file, "utf8"));
  d.dictionaries.push({
    id: "dict-local", name: "Local", enabled: true, description: "", thumbnail: null,
    entries: [{ id: "loc-cage", enabled: true, name: "Local cage", key: ["cage"], value: "World-specific instance.", constant: true }],
  });
  writeWorld(file, d);
  const out = run("lint", file, "--dicts", dicts).out;
  assert.match(out, /dict-key-collision: keyword "cage" is claimed by test-shared\/ts-cage \+ dict-local\/loc-cage/);
  assert.match(out, /rename or deconflict one side/);
  const strict = run("lint", file, "--dicts", dicts, "--fail-on-warns");
  assert.equal(strict.code, 1);
  // without the declaration, the same overlap is plain cross-book info (no gate)
  writeFileSync(join(srcdir, "dictionaries", "index.yaml"), YAML.stringify([], { lineWidth: 0 }));
  const out2 = run("lint", file).out;
  assert.doesNotMatch(out2, /dict-key-collision/);
  assert.match(out2, /dict keyword "cage" appears in 2 books/);
});

test("lint warns when a declaration cannot resolve a dicts root", () => {
  const { file, srcdir } = externalFixture();
  declareExternal(srcdir, "testbook");
  // no --dicts and no dictionaries/ + worlds/ ancestor: the gate says it is blind
  const out = run("lint", file).out;
  assert.match(out, /dict-external-unresolved/);
});

test("compile resolves the shared dictionaries directory by walk-up in a repo layout", () => {
  const base = mkdtempSync(join(tmpdir(), "fmw-"));
  const repo = join(base, "repo");
  const wdir = join(repo, "worlds", "testw");
  mkdirSync(join(repo, "dictionaries"), { recursive: true });
  mkdirSync(wdir, { recursive: true });
  writeFileSync(join(repo, "dictionaries", "testbook.yaml"), SHARED_BOOK);
  const file = join(wdir, "testw.json");
  assert.equal(run("scaffold", file, "--name", "Test World").code, 0);
  const srcdir = join(wdir, "src");
  assert.equal(run("split", file, srcdir).code, 0);
  declareExternal(srcdir, "testbook");
  // no --dicts: the walk-up from the srcdir's parent finds repo/dictionaries
  const r = run("compile", file, srcdir);
  assert.equal(r.code, 0, r.err);
  const w = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(w.dictionaries[0].id, "test-shared");
});

test("dict-check gates shared-book shape", () => {
  const { dicts } = externalFixture();
  const ok = run("dict-check", join(dicts, "testbook.yaml"));
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /ok: .*testbook\.yaml \(1 entries\)/);
  const bad = join(dicts, "bad.yaml");
  writeFileSync(bad, "id: x\nentries:\n  - name: no id\n");
  const r = run("dict-check", bad);
  assert.equal(r.code, 1);
  assert.match(r.err, /entries\[0\] carries no id/);
});
