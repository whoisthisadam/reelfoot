// Scenario tests: real edits (made by an AI agent from reelfoot's tool descriptions alone) replayed over MCP stdio
// with a different song each, then rendered and checked. No AI involved when this runs.
//
// Each test/scenarios/<name>.json holds the edit (clips, crops, texts, effects) and names its video and song.
// The media isn't in the repo:
//   REELFOOT_SCENARIO_VIDEOS  folder with the match videos (default ../videos); a missing video is downloaded from its link
//   REELFOOT_SCENARIO_MUSIC   folder with the songs (default ../music); a missing song skips the scenario (see the song's url)
// Usage: npm run build && npm run test:scenarios [-- name ...]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "test", "output", "scenarios");
fs.mkdirSync(OUT, { recursive: true });
const VIDEOS = path.resolve(process.env.REELFOOT_SCENARIO_VIDEOS || path.join(ROOT, "..", "videos"));
const MUSIC = path.resolve(process.env.REELFOOT_SCENARIO_MUSIC || path.join(ROOT, "..", "music"));
const FFMPEG = process.env.REELFOOT_FFMPEG || "ffmpeg";
const only = process.argv.slice(2);
const files = fs.readdirSync(path.join(ROOT, "test", "scenarios")).filter((f) => f.endsWith(".json") && (!only.length || only.includes(f.replace(/\.json$/, ""))));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "reelfoot-scenarios-"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "dist", "index.js")],
  env: { ...process.env, REELFOOT_HOME: HOME, REELFOOT_ALLOWED_DIRS: [VIDEOS, MUSIC, ROOT].join(path.delimiter) },
  stderr: "inherit",
});
const client = new Client({ name: "reelfoot-scenarios", version: "0.0.0" });
await client.connect(transport);

let failures = 0;
const summary = [];
const check = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`); if (!ok) failures++; return ok; };
const parse = (res) => {
  const text = res.content.find((c) => c.type === "text")?.text ?? "{}";
  const img = res.content.find((c) => c.type === "image");
  let json; try { json = JSON.parse(text); } catch { json = { text }; }
  return { json, text, image: img ? Buffer.from(img.data, "base64") : null, isError: !!res.isError };
};
async function call(name, args) {
  let p = parse(await client.callTool({ name, arguments: args }, undefined, { timeout: 900_000 }));
  while (!p.isError && p.json.job_id && p.json.state === "running") {
    console.log(`   … ${name}: ${p.json.message} ${p.json.progress ?? ""}`);
    p = parse(await client.callTool({ name: "job_status", arguments: { job_id: p.json.job_id, wait_s: 30 } }, undefined, { timeout: 900_000 }));
  }
  if (p.isError) throw new Error(`${name} failed: ${p.text}`);
  return p;
}
const ff = (args) => spawnSync(FFMPEG, ["-hide_banner", "-nostats", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stderr;
const meanDb = (file, start, dur) => {
  const m = ff(["-ss", String(Math.max(0, start)), "-t", String(dur), "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"]).match(/mean_volume: (-?[\d.]+) dB/);
  return m ? +m[1] : -99;
};

for (const f of files) {
  const sc = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "scenarios", f), "utf8"));
  console.log(`\n===== ${sc.name}: ${sc.title}`);
  const songPath = path.join(MUSIC, sc.song.file);
  if (!fs.existsSync(songPath)) {
    console.log(`SKIP  song missing: ${songPath} (get it from ${sc.song.url}; ${sc.song.licence})`);
    continue;
  }
  const t0 = Date.now();
  try {
    const localVideo = path.join(VIDEOS, sc.source.file);
    const v = (await call("add_media", { source: fs.existsSync(localVideo) ? localVideo : sc.source.url })).json;
    check(Math.abs(v.duration_s - sc.source.duration_s) < 1, `video ${fs.existsSync(localVideo) ? "file" : "link"}: ${v.duration_s}s`);
    const s = (await call("add_media", { source: songPath })).json;
    const V = v.media_id;
    const sub = (o) => JSON.parse(JSON.stringify(o).split('"$VIDEO"').join(JSON.stringify(V)));

    const mus = (await call("analyze_music", { media_id: s.media_id })).json;
    check(mus.tempo_bpm >= 60 && mus.tempo_bpm <= 200, `${sc.song.file}: ${mus.tempo_bpm} BPM, has_drop ${mus.has_drop}: ${mus.verdict}`);

    const P = (await call("create_project", { aspect: sc.aspect, max_seconds: sc.max_seconds })).json.project_id;
    for (const c of sub(sc.clips)) await call("add_clip", { project_id: P, media_id: V, ...c });
    let proj = (await call("get_project", { project_id: P })).json;
    const moment = sub(sc.moment);
    const mc = proj.clips.find((c) => c.media_id === V && moment.src_t >= c.src_in && moment.src_t <= c.src_out);
    const tm = Math.round((mc.reel_start + (moment.src_t - mc.src_in) / mc.speed) * 1000) / 1000;
    // the biggest drop that leaves room for the reel before and after the moment; otherwise the biggest one
    // a drop if the song has one, otherwise an accent, that leaves room for the reel before and after the moment
    const marks = mus.has_drop ? mus.drops : mus.accents;
    const drop = { rise_db: 0, ...(marks.find((d) => d.song_t >= tm && d.song_t - tm + proj.total_s <= mus.duration_s) ?? marks[0]) };
    await call("set_music", { project_id: P, media_id: s.media_id, align: { song_t: drop.song_t, at: moment }, ...sc.music });
    for (const a of sub(sc.audio)) await call("add_audio", { project_id: P, media_id: a.media_id ?? V, ...a });
    for (const e of sub(sc.effects)) await call("add_effect", { project_id: P, ...e });
    for (const t of sub(sc.texts)) await call("add_text", { project_id: P, ...t });

    proj = (await call("get_project", { project_id: P })).json;
    check(proj.clips.length === sc.clips.length && proj.texts.length === sc.texts.length && proj.effects.length === sc.effects.length, `edit rebuilt: ${proj.clips.length} clips, ${proj.texts.length} texts (${[...new Set(proj.texts.map((t) => t.origin))].join("/") || "no text"}), ${proj.effects.length} effects, ${proj.total_s}s`);
    check(!proj.warnings.length, `no warnings${proj.warnings.length ? ": " + proj.warnings.join(" | ") : ""}`);
    check(proj.texts.every((t) => t.reel_at !== null), "every text resolves to a reel time");
    check(Math.abs(proj.music.song_at_reel_0 - (drop.song_t - tm)) < 0.02, `the ${drop.song_t}s drop lands on the moment at reel ${tm}s (song starts at ${proj.music.song_at_reel_0}s)`);

    const pv = await call("preview", { project_id: P, every_s: 1 });
    if (pv.image) fs.writeFileSync(path.join(OUT, `${sc.name}_preview.jpg`), pv.image);
    check(!!pv.image, `preview -> test/output/scenarios/${sc.name}_preview.jpg`);

    const out = path.join(OUT, `${sc.name}.mp4`);
    const r = (await call("render", { project_id: P, output_path: out, overwrite: true })).json;
    const info = ff(["-i", r.output_path, "-af", "ebur128", "-f", "null", "-"]);
    const size = info.match(/, (\d{3,4})x(\d{3,4})/);
    const dur = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
    const lufs = +([...info.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop()?.[1] ?? NaN);
    const want = sc.aspect === "1:1" ? "1080x1080" : "1080x1920";
    const seconds = dur ? +dur[1] * 3600 + +dur[2] * 60 + +dur[3] : 0;
    check(size && `${size[1]}x${size[2]}` === want, `render ${want}`);
    check(Math.abs(seconds - proj.total_s) < 0.05, `render length ${seconds}s matches the project (${proj.total_s}s)`);
    check(Math.abs(lufs + 14) < 0.5, `loudness ${lufs} LUFS (target -14)`);
    if (sc.music_only_at_moment && mus.has_drop) {
      const before = meanDb(r.output_path, tm - 1.6, 1.4), after = meanDb(r.output_path, tm + 0.15, 1.4);
      check(after - before >= Math.min(3, drop.rise_db / 2), `the drop is audible in the render: ${before} dB before the moment, ${after} dB after (+${(after - before).toFixed(1)} dB)`);
    }
    summary.push(`${sc.name}: ${out} (${proj.total_s}s, ${want}, ${sc.song.file} drop ${drop.song_t}s at reel ${tm}s) in ${Math.round((Date.now() - t0) / 1000)} s`);
  } catch (e) {
    check(false, `${sc.name} stopped: ${e.message}`);
  }
}

console.log(`\n${summary.join("\n")}\n\n${failures ? `${failures} check(s) FAILED` : "All checks passed"}. Outputs: ${OUT}`);
await client.close();
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
