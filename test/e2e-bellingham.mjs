// End-to-end test: drives the reelfoot MCP server over stdio exactly as an agent would,
// and rebuilds the Bellingham reel (Real Madrid v PSV) with and without text.
//
// Needs your own copies of the test media (not in the repo):
//   REELFOOT_TEST_VIDEO  default ../highlights.mp4  (match highlights, 1080p)
//   REELFOOT_TEST_SONG   default ../song.mp3
// Usage: npm run build && npm run test:e2e   [--skip-transcribe]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "test", "output");
fs.mkdirSync(OUT, { recursive: true });
const VIDEO = path.resolve(process.env.REELFOOT_TEST_VIDEO || path.join(ROOT, "..", "highlights.mp4"));
const SONG = path.resolve(process.env.REELFOOT_TEST_SONG || path.join(ROOT, "..", "song.mp3"));
const SKIP_TRANSCRIBE = process.argv.includes("--skip-transcribe");
// The reference song has known tempo and drop times; any other song is checked against what analyze_music measures.
const REF_SONG = !process.env.REELFOOT_TEST_SONG || path.basename(SONG) === "song.mp3";
const TAG = REF_SONG ? "" : "_" + path.basename(SONG, path.extname(SONG)).replace(/[^\w-]+/g, "_");
const GOAL_REEL_T = 9.167; // where the goal lands in this cut (frame-exact)
for (const f of [VIDEO, SONG]) if (!fs.existsSync(f)) { console.error(`Missing test media: ${f}`); process.exit(2); }

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "dist", "index.js")],
  env: { ...process.env, REELFOOT_ALLOWED_DIRS: [path.dirname(VIDEO), path.dirname(SONG), ROOT].join(path.delimiter) },
  stderr: "inherit",
});
const client = new Client({ name: "reelfoot-e2e", version: "0.0.0" });
await client.connect(transport);

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`); if (!ok) failures++; };
const t0 = Date.now();

/** Calls a tool, follows job_ids until done, returns {json, image, isError}. */
async function call(name, args, { expectError = false } = {}) {
  let r = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const parse = (res) => {
    const text = res.content.find((c) => c.type === "text")?.text ?? "{}";
    const img = res.content.find((c) => c.type === "image");
    let json; try { json = JSON.parse(text); } catch { json = { text }; }
    return { json, image: img ? Buffer.from(img.data, "base64") : null, isError: !!res.isError };
  };
  let p = parse(r);
  while (!p.isError && p.json.job_id && p.json.state === "running") {
    console.log(`   … ${name}: ${p.json.message} ${p.json.progress ?? ""}`);
    r = await client.callTool({ name: "job_status", arguments: { job_id: p.json.job_id, wait_s: 30 } }, undefined, { timeout: 600_000 });
    p = parse(r);
  }
  if (p.isError && !expectError) throw new Error(`${name} failed: ${JSON.stringify(p.json)}`);
  return p;
}
const save = (img, file) => { fs.writeFileSync(path.join(OUT, file), img); return file; };

// ---- tool list ----
const tools = (await client.listTools()).tools.map((t) => t.name).sort();
check(tools.length === 18, `server lists 18 tools (${tools.length}: ${tools.join(", ")})`);

// ---- setup + media ----
const st = await call("setup_status", {});
check(st.json.components.find((c) => c.component === "ffmpeg")?.installed, "ffmpeg available");

const v = (await call("add_media", { source: VIDEO })).json;
check(v.video?.width === 1920 && v.duration_s > 700, `video registered: ${v.media_id} ${v.video?.width}x${v.video?.height}, ${v.duration_s}s`);
const m = (await call("add_media", { source: SONG })).json;
check(m.audio && !m.video, `song registered: ${m.media_id}, ${m.duration_s}s`);

const denied = await call("add_media", { source: path.join(path.parse(ROOT).root, "Windows", "win.ini") }, { expectError: true });
check(denied.isError && denied.json.error.code === "path_not_allowed", "reading outside allowed folders is refused");

// ---- finding the moment ----
const mus = (await call("analyze_music", { media_id: m.media_id })).json;
let drop;
if (REF_SONG) {
  drop = mus.drops.find((d) => Math.abs(d.song_t - 156.2) < 1.5);
  check(Math.abs(mus.tempo_bpm - 152) < 3 || Math.abs(mus.tempo_bpm - 76) < 2, `tempo ${mus.tempo_bpm} BPM (expected ~152)`);
  check(!!drop, `drop found near 156.2s (drops: ${mus.drops.map((d) => d.song_t).join(", ")})`);
} else {
  check(mus.tempo_bpm >= 60 && mus.tempo_bpm <= 200 && mus.beat_s > 0, `tempo ${mus.tempo_bpm} BPM, beat ${mus.beat_s}s (plausible)`);
  check(typeof mus.has_drop === "boolean" && mus.has_drop === mus.drops.length > 0 && /drop/.test(mus.verdict), `has_drop ${mus.has_drop}: ${mus.verdict}`);
  check(mus.drops.every((d) => d.rise_db >= 6), `every reported drop is at least 6 dB (${mus.drops.map((d) => `${d.song_t}s +${d.rise_db}`).join(", ") || "none"})`);
  check(mus.has_drop || mus.accents.length > 0, `a song without drops still offers accents (${mus.accents.map((a) => a.song_t).join(", ")})`);
  // a drop (or, without one, an accent) that leaves room for the 9 s before the goal and the 20 s after it
  const marks = mus.has_drop ? mus.drops : mus.accents;
  drop = marks.find((d) => d.song_t >= GOAL_REEL_T && d.song_t + 20 <= mus.duration_s) ?? marks[0];
  const k = (drop.song_t - mus.first_beat_s) / mus.beat_s;
  check(!drop.on_beat || Math.abs(k - Math.round(k)) < 0.01, `chosen drop ${drop.song_t}s ${drop.on_beat ? "sits on the beat grid" : "is off-beat (no beat near it)"}`);
}

if (!SKIP_TRANSCRIBE) {
  const tr = (await call("transcribe", { media_id: v.media_id, query: "Bellingham", language: "english" })).json;
  const near = tr.matches.filter((h) => h.src_start > 350 && h.src_start < 420);
  check(near.length > 0, `transcript finds Bellingham near the goal (${tr.matches.length} matches; e.g. ${tr.matches.slice(0, 3).map((h) => h.at + " " + h.text).join(" | ")})`);
}

const frame = await call("look", { media_id: v.media_id, src_start: "6:13.3" });
check(!!frame.image, `look frame -> ${save(frame.image, "look_frame_6m13.jpg")}`);
const sheet = await call("look", { media_id: v.media_id, src_start: "6:00", src_end: "6:20", every_s: 1, grid: true });
check(!!sheet.image, `look contact sheet with grid -> ${save(sheet.image, "look_sheet_6m00.jpg")}`);
const zoom = await call("look", { media_id: v.media_id, src_start: "6:13.3", region: { x: 0, y: 0, w: 960, h: 540 } });
check(!!zoom.image, `look region zoom -> ${save(zoom.image, "look_region.jpg")}`);

const shots = (await call("detect_shots", { media_id: v.media_id, src_start: "5:50", src_end: "7:05" })).json;
check(shots.cuts_src.some((c) => Math.abs(c - 372.9) < 0.4) && shots.cuts_src.some((c) => Math.abs(c - 382.9) < 0.4) && shots.cuts_src.length >= 4, `detect_shots finds the cut to the celebration (6:12.9) and the replays (6:22.9); found ${shots.cuts_src.length} cuts: ${shots.cuts_src.join(", ")}`);

// ---- building the reel ----
const p = (await call("create_project", { aspect: "9:16", max_seconds: 30 })).json;
const P = p.project_id;
const V = v.media_id;
const clip = async (a) => (await call("add_clip", { project_id: P, media_id: V, ...a })).json.clip;
await clip({ src_in: "6:30.4", src_out: "6:32.4", speed: 0.7, layout: "square_blur", crop: [[0, 360], [2, 620]] });
await clip({ src_in: "6:04.0", src_out: "6:12.5", layout: "square_blur", crop: [[0, 520], [4.3, 348], [5.1, 300], [8.5, 300]], blur: [{ x: 60, y: 46, w: 570, h: 58 }] });
await clip({ src_in: "6:12.9", src_out: "6:14.6", layout: "fill", crop: [[0, 700], [1.7, 802]] });
const s4 = await clip({ src_in: "6:39.6", src_out: "6:43.0", speed: 0.5, layout: "square_blur", crop: [[0, 120], [1.333, 0], [3.4, 0]] });
await clip({ src_in: "6:48.0", src_out: "6:51.0", speed: 0.75, layout: "square_blur", crop: [[0, 560], [2.947, 0], [3, 0]] });
await clip({ src_in: "6:53.0", src_out: "6:58.3", layout: "fill", crop: [[0, 720], [1.2, 760], [2.0, 1060], [3.0, 980], [4.0, 760], [5.3, 680]] });

const goal = { media_id: V, src_t: "6:10.3" };
const music = (await call("set_music", { project_id: P, media_id: m.media_id, align: { song_t: drop?.song_t ?? 156.2, at: goal } })).json;
if (REF_SONG) check(Math.abs(music.music.song_at_reel_0 - 147.04) < 1.5, `music starts at song ${music.music.song_at_reel_0}s so the drop hits the goal (baseline: 147.04)`);
else check(Math.abs(music.music.song_at_reel_0 - (drop.song_t - GOAL_REEL_T)) < 0.02, `music starts at song ${music.music.song_at_reel_0}s so the ${drop.song_t}s drop hits the goal at reel ${GOAL_REEL_T}s`);

const aud = (src_in, src_out, at, gain) => call("add_audio", { project_id: P, media_id: V, src_in, src_out, at, gain });
await aud("6:29.0", "6:32.8", 0, 1.6);
await aud("6:04.94", "6:12.5", { media_id: V, src_t: "6:04.94" }, 1.3);
await aud("6:12.9", "6:14.6", { media_id: V, src_t: "6:12.9" }, 1.1);
await aud("6:37.0", "6:41.6", { media_id: V, src_t: "6:39.7" }, 1.6);
await aud("6:45.3", "6:47.0", { media_id: V, src_t: "6:48.225" }, 1.6);
await call("add_effect", { project_id: P, type: "flash", at: goal });
await call("add_effect", { project_id: P, type: "zoom_punch", at: goal });
await call("add_effect", { project_id: P, type: "flash", at: s4.reel_start, duration: 0.15, strength: 0.64 });

let proj = (await call("get_project", { project_id: P })).json;
check(Math.abs(proj.total_s - 29.157) < 0.05, `reel is ${proj.total_s}s (baseline 29.16s)`);
const goalFx = proj.effects.find((e) => e.type === "zoom_punch");
check(Math.abs(goalFx.reel_at - 9.157) < 0.02, `goal lands at reel ${goalFx.reel_at}s (baseline 9.157s)`);
check(proj.warnings.length === 0, `no warnings (${JSON.stringify(proj.warnings)})`);

// update/remove round trip
const tmp = (await call("add_effect", { project_id: P, type: "flash", at: 1 })).json.effect;
const upd = await call("update_item", { id: tmp.id, changes: { at: 2 } });
check(upd.json.item.at === 2, "update_item changes an effect");
const rm = await call("remove_item", { id: tmp.id });
check(rm.json.kind === "effect", "remove_item removes it");
const bad = await call("add_clip", { project_id: P, media_id: V, src_in: "6:00", src_out: "6:05", layout: "fill", crop: { auto: "ball" } }, { expectError: true });
check(bad.isError && bad.json.error.code === "not_implemented", "auto crop returns a clear not_implemented error");

// ---- preview + render without text ----
const pv = await call("preview", { project_id: P, every_s: 1 });
check(!!pv.image, `preview -> ${save(pv.image, `preview_notext${TAG}.jpg`)}`);
const r1 = (await call("render", { project_id: P, output_path: path.join(OUT, `reelfoot_notext${TAG}.mp4`), overwrite: true })).json;
check(fs.existsSync(r1.output_path), `render without text -> ${r1.output_path} (${r1.size_mb} MB)`);

// ---- add agent-written text, render again ----
const txt = (text, at, position, style, extra = {}) => call("add_text", { project_id: P, text, at, position, style, origin: "agent", ...extra });
await txt("He juggled it twice...", 0, "top", "hook");
await txt("...then did this", 1.3,{ x: 540, y: 370 }, "hook", { color: "yellow" });
await txt("Wait for it...", { media_id: V, src_t: "6:07.0" }, "bottom", "caption", { until: goal });
await txt("GOLAZO", goal, "bottom", "big");
await txt("Jude Bellingham", { media_id: V, src_t: "6:12.9" }, "lower", "hook");
await txt("Outside of the boot", s4.reel_start, "top", "caption", { color: "yellow" });
await txt("Rate it 1-10 below", { media_id: V, src_t: "6:55.4" }, "lower", "cta");
proj = (await call("get_project", { project_id: P })).json;
check(proj.texts.length === 7 && proj.texts.every((t) => t.origin === "agent"), "7 agent texts recorded with origin");
const pv2 = await call("preview", { project_id: P, every_s: 1 });
check(!!pv2.image, `preview with text -> ${save(pv2.image, `preview_text${TAG}.jpg`)}`);
const r2 = (await call("render", { project_id: P, output_path: path.join(OUT, `reelfoot_text${TAG}.mp4`), overwrite: true })).json;
check(fs.existsSync(r2.output_path), `render with text -> ${r2.output_path}`);

// ---- verify outputs with ffmpeg ----
for (const f of [r1.output_path, r2.output_path]) {
  const res = mediaInfo(f);
  check(res.width === 1080 && res.height === 1920, `${path.basename(f)}: ${res.width}x${res.height}`);
  check(Math.abs(res.duration - 29.16) < 0.15, `${path.basename(f)}: duration ${res.duration}s`);
  check(res.lufs !== null && Math.abs(res.lufs - -14) < 0.5, `${path.basename(f)}: loudness ${res.lufs} LUFS (target -14)`);
}

/** Size, duration and integrated loudness of a rendered file (ffmpeg writes these to stderr). */
function mediaInfo(f) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", f, "-af", "ebur128", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stderr;
  const size = r.match(/, (\d{3,4})x(\d{3,4})/);
  const dur = r.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const lufs = [...r.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop();
  return {
    width: size ? +size[1] : 0, height: size ? +size[2] : 0,
    duration: dur ? +dur[1] * 3600 + +dur[2] * 60 + +dur[3] : 0,
    lufs: lufs ? +lufs[1] : null,
  };
}

await client.close();
console.log(`\n${failures ? `${failures} check(s) FAILED` : "All checks passed"} in ${Math.round((Date.now() - t0) / 1000)}s. Outputs in ${OUT}`);
process.exit(failures ? 1 : 0);
