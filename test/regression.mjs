// Regression test: one scripted check for each bug the agent tests found (2026-11-25), driven over MCP stdio.
// No AI involved. Needs the same local media as the e2e test:
//   REELFOOT_TEST_VIDEO  default ../highlights.mp4  (Real Madrid v PSV highlights, 1080p)
//   REELFOOT_TEST_SONG   default ../song.mp3
// Runs in a throwaway REELFOOT_HOME with a 1 s job wait, so the job_id / job_status paths are exercised too.
// Usage: npm run build && npm run test:regression
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "test", "output", "regression");
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const VIDEO = path.resolve(process.env.REELFOOT_TEST_VIDEO || path.join(ROOT, "..", "highlights.mp4"));
const SONG = path.resolve(process.env.REELFOOT_TEST_SONG || path.join(ROOT, "..", "song.mp3"));
for (const f of [VIDEO, SONG]) if (!fs.existsSync(f)) { console.error(`Missing test media: ${f}`); process.exit(2); }
const FFMPEG = process.env.REELFOOT_FFMPEG || "ffmpeg";
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "reelfoot-regression-"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "dist", "index.js")],
  env: { ...process.env, REELFOOT_HOME: HOME, REELFOOT_WAIT_S: "1", REELFOOT_ALLOWED_DIRS: [path.dirname(VIDEO), path.dirname(SONG), ROOT].join(path.delimiter) },
  stderr: "inherit",
});
const client = new Client({ name: "reelfoot-regression", version: "0.0.0" });
await client.connect(transport);

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`); if (!ok) failures++; };
const t0 = Date.now();

const parse = (res) => {
  const text = res.content.find((c) => c.type === "text")?.text ?? "{}";
  const img = res.content.find((c) => c.type === "image");
  let json; try { json = JSON.parse(text); } catch { json = { text }; }
  return { json, text, image: img ? Buffer.from(img.data, "base64") : null, isError: !!res.isError };
};
const raw = async (name, args) => parse(await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 }));
/** Calls a tool and follows its job_id until done. */
async function call(name, args) {
  let p = await raw(name, args);
  while (!p.isError && p.json.job_id && p.json.state === "running") p = await raw("job_status", { job_id: p.json.job_id, wait_s: 30 });
  return p;
}
const ok = async (name, args) => {
  const p = await call(name, args);
  if (p.isError) throw new Error(`${name} failed: ${p.text}`);
  return p;
};
const errCode = (p) => p.json?.error?.code;
const ff = (args) => spawnSync(FFMPEG, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const V = (await ok("add_media", { source: VIDEO })).json.media_id;
const S = (await ok("add_media", { source: SONG })).json.media_id;

// ---------- 1. reel times match the rendered cuts (slow-motion clips used to drift ~0.2 s by 27 s) ----------
{
  const pid = (await ok("create_project", { max_seconds: 60 })).json.project_id;
  const shots = [
    [362.0, 366.33, 0.7], [374.6, 376.1, 1], [378.9, 381.77, 0.7], [390.2, 393.35, 0.7],
    [406.8, 410.95, 0.75], [412.8, 415.9, 0.7], [362.0, 363.1, 1], [390.2, 392.0, 0.5],
  ];
  for (const [a, b, speed] of shots) await ok("add_clip", { project_id: pid, media_id: V, src_in: a, src_out: b, speed, layout: "fill" });
  const proj = (await ok("get_project", { project_id: pid })).json;
  const pv = await ok("preview", { project_id: pid, every_s: 2 });
  const vid = pv.json.preview_path;
  check(!!vid && fs.existsSync(vid), "preview returns its low-res video");
  const sc = ff(["-hide_banner", "-i", vid, "-vf", "select='gt(scene,0.1)',showinfo", "-f", "null", "-"]);
  const cuts = [...sc.stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => +m[1]);
  const count = ff(["-hide_banner", "-i", vid, "-map", "0:v", "-c", "copy", "-f", "null", "-"]);
  const frames = +([...count.stderr.matchAll(/frame=\s*(\d+)/g)].pop()?.[1] ?? 0);
  const expected = proj.clips.slice(1).map((c) => c.reel_start);
  const errs = expected.map((t) => Math.min(...cuts.map((c) => Math.abs(c - t))));
  const worst = Math.max(...errs);
  check(worst <= 0.035, `every cut lands where get_project says (worst error ${worst.toFixed(3)} s over ${expected.length} cuts; must be ≤ 1 frame)`);
  check(Math.abs(frames / 30 - proj.total_s) <= 0.034, `preview length ${(frames / 30).toFixed(3)} s equals total_s ${proj.total_s}`);
  fs.copyFileSync(vid, path.join(OUT, "timing_preview.mp4"));
}

// ---------- 2. contact-sheet tiles are the frames their labels say ----------
{
  // the same sampling the server uses, checked on the frame timestamps it picks
  const r = ff(["-hide_banner", "-ss", "300", "-t", "120", "-i", VIDEO, "-vf", "select='isnan(prev_t)+gt(floor(t/30.0000+0.0001),floor(prev_t/30.0000+0.0001))',showinfo", "-f", "null", "-"]);
  // (a 5th frame exactly at the end of the range is picked too; the tile grid only has room for 4)
  const picked = [...r.stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => +m[1]).slice(0, 4);
  const off = picked.map((t, i) => Math.abs(t - i * 30));
  check(picked.length === 4 && Math.max(...off) < 0.05, `sampling every 30 s picks frames at 0/30/60/90 s (got ${picked.map((t) => t.toFixed(2)).join(", ")})`);
  const sheet = await raw("look", { media_id: V, src_start: 0, src_end: 700 });
  check(sheet.json.state === "running" && !!sheet.json.job_id, "look over a long range returns a job_id instead of blocking");
  let s = sheet;
  while (s.json.state === "running") s = await raw("job_status", { job_id: sheet.json.job_id, wait_s: 30 });
  check(!!s.image && /exact source time/.test(s.text), "the long contact sheet arrives through job_status as an image");
  if (s.image) fs.writeFileSync(path.join(OUT, "contact_sheet.jpg"), s.image);
  const zoom = await ok("look", { media_id: V, src_start: 370, src_end: 372, every_s: 0.5, region: { x: 0, y: 0, w: 640, h: 200 } });
  check(!!zoom.image && /Region/.test(zoom.text), "region zoom works on contact sheets");
}

// ---------- 3. detect_shots finds the cuts the agents had to find by eye ----------
{
  const r = (await ok("detect_shots", { media_id: V, src_start: 350, src_end: 440 })).json;
  const known = [350.5, 353, 372.9, 376.2, 378.7, 382.9, 412.75];
  const missed = known.filter((k) => !r.cuts_src.some((c) => Math.abs(c - k) < 0.35));
  check(!missed.length, `default threshold finds the known hard cuts (missed: ${missed.join(", ") || "none"}; found ${r.cuts_src.length}: ${r.cuts_src.join(", ")})`);
  check(/can be missed/.test(r.note), "the note warns that short dissolves can be missed (the 390.1 s one is, by design)");
  check(r.shots.every((s) => s.clean_in >= s.src_start && s.clean_in <= s.src_end), "every shot has a clean_in inside it");
}

// ---------- 4. text: edits keep placement, other scripts, validation ----------
{
  const pid = (await ok("create_project", {})).json.project_id;
  await ok("add_clip", { project_id: pid, media_id: V, src_in: 362, src_out: 366, layout: "square_blur" });
  const t = (await ok("add_text", { project_id: pid, text: "BELLINGHAM", at: 0.5, until: 3.5, position: "lower", style: "big", origin: "user" })).json.text;
  await ok("update_item", { id: t.id, changes: { style: "hook", color: "green" } });
  const after = (await ok("get_project", { project_id: pid })).json.texts[0];
  check(after.position === "lower" && after.style === "hook", "update_item on a text keeps its position");
  const ru = await call("add_text", { project_id: pid, text: "Гол Беллингема!", at: 1, position: "top", style: "label", origin: "user" });
  check(!ru.isError, "Cyrillic text is accepted");
  const emoji = await call("add_text", { project_id: pid, text: "Тор ⚽ 进球", at: 1, origin: "user" });
  check(errCode(emoji) === "unsupported_characters", `emoji/CJK give a typed error (${errCode(emoji)})`);
  const bad = await call("add_text", { project_id: pid, text: "X", at: 1, color: "purple", origin: "agent" });
  check(errCode(bad) === "bad_color", `a bad colour is rejected by add_text (${errCode(bad)})`);
  const unknown = await call("update_item", { id: t.id, changes: { bogus_field: 1 } });
  check(errCode(unknown) === "bad_change", `unknown fields are rejected (${errCode(unknown)})`);
  const pv = await ok("preview", { project_id: pid, every_s: 1 });
  if (pv.image) fs.writeFileSync(path.join(OUT, "text_preview.jpg"), pv.image);
  check(!!pv.image, "preview with Latin + Cyrillic text renders (see test/output/regression/text_preview.jpg)");
}

// ---------- 5. typed errors where the schema used to answer -32602 ----------
{
  const pid = (await ok("create_project", {})).json.project_id;
  const speed0 = await call("add_clip", { project_id: pid, media_id: V, src_in: 362, src_out: 364, speed: 0, layout: "fill" });
  check(errCode(speed0) === "bad_speed" && !!speed0.json.error.fix, `speed 0 gives bad_speed with a fix (${errCode(speed0)})`);
  const pos = await call("add_clip", { project_id: pid, media_id: V, src_in: 362, src_out: 364, layout: "fill", position: 7 });
  check(errCode(pos) === "bad_position", `a position past the end gives bad_position (${errCode(pos)})`);
  const empty = await call("add_text", { project_id: pid, text: "", at: 0, origin: "agent" });
  check(errCode(empty) === "bad_text", `empty text gives bad_text (${errCode(empty)})`);
  const song = await call("set_music", { project_id: pid, media_id: S, align: { song_start: 500 } });
  check(errCode(song) === "bad_time", `a song time past the end of the song gives bad_time (${errCode(song)})`);
  const missing = await call("add_media", { source: path.join(ROOT, "no-such-file.mp4") });
  check(errCode(missing) === "not_found" && !!missing.json.error.fix, "a missing file gives not_found with a fix");
}

// ---------- 6. ambiguous anchors ----------
{
  const pid = (await ok("create_project", {})).json.project_id;
  const c1 = (await ok("add_clip", { project_id: pid, media_id: V, src_in: 368, src_out: 371, layout: "fill" })).json.clip;
  const c2 = (await ok("add_clip", { project_id: pid, media_id: V, src_in: 368, src_out: 371, speed: 0.5, layout: "fill" })).json.clip;
  const fx = await ok("add_effect", { project_id: pid, type: "flash", at: { media_id: V, src_t: 370.3 } });
  check(fx.json.warnings.some((w) => w.includes("clip_id")), "an anchor in two clips warns and suggests clip_id");
  check(!("project_id" in fx.json.effect), "an effect doesn't store the tool's project_id argument");
  const fx2 = (await ok("add_effect", { project_id: pid, type: "flash", at: { media_id: V, src_t: 370.3, clip_id: c2.id } })).json.effect;
  check(Math.abs(fx2.reel_at - (c2.reel_start + 2.3 / 0.5)) < 0.01, `clip_id picks the second clip (reel ${fx2.reel_at})`);
  void c1;
}

// ---------- 7. render: short silent reel, cancel leaves nothing, no silent overwrite ----------
{
  const pid = (await ok("create_project", {})).json.project_id;
  await ok("add_clip", { project_id: pid, media_id: V, src_in: 362, src_out: 364, layout: "fill" });
  const out = path.join(OUT, "silent_2s.mp4");
  const r = await call("render", { project_id: pid, output_path: out });
  check(!r.isError && fs.existsSync(out), `a 2 s reel with no audio renders (${r.isError ? r.text : "ok"})`);
  const again = await call("render", { project_id: pid, output_path: out });
  check(errCode(again) === "file_exists", `rendering onto an existing file needs overwrite=true (${errCode(again)})`);
  const forced = await call("render", { project_id: pid, output_path: out, overwrite: true });
  check(!forced.isError && forced.json.replaced_existing_file === true, "overwrite=true replaces it and says so");

  const big = (await ok("create_project", { max_seconds: 120 })).json.project_id;
  for (let i = 0; i < 6; i++) await ok("add_clip", { project_id: big, media_id: V, src_in: 300 + i * 10, src_out: 309 + i * 10, layout: "square_blur" });
  await ok("set_music", { project_id: big, media_id: S, align: { song_start: 10 } });
  const cancelOut = path.join(OUT, "cancel_me.mp4");
  const job = await raw("render", { project_id: big, output_path: cancelOut });
  const cancelled = await raw("job_status", { job_id: job.json.job_id, cancel: true });
  const left = fs.readdirSync(OUT).filter((f) => f.includes("cancel_me"));
  check(cancelled.json.state === "cancelled", `cancel reports state cancelled (${cancelled.json.state})`);
  check(!left.length, `a cancelled render leaves no file (${left.join(", ") || "none"})`);
}

console.log(`\n${failures ? `${failures} check(s) FAILED` : "All checks passed"} in ${Math.round((Date.now() - t0) / 1000)} s. Outputs: ${OUT}`);
await client.close();
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
