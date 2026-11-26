/** Turns a project into ffmpeg runs: one per clip, then a final pass for effects, text and the audio mix. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { need } from "./components.js";
import { escFilterPath, sampleEvery, FONT } from "./inspect.js";
import type { JobCtx } from "./jobs.js";
import { getMedia } from "./media.js";
import { type Clip, type Project, type Timeline, cropBox, musicStart, timeline, warnings } from "./project.js";
import { STYLES, layoutText, textColor } from "./text.js";
import { DIRS, ReelError, checkAllowed, newId, round, run, runOk } from "./util.js";

interface Geom { W: number; H: number; k: number; fps: number; preview: boolean }

/** Piecewise-linear keyframes [(t, v), …] as an ffmpeg expression of `v` (default t). */
export function envExpr(points: [number, number][], v = "t"): string {
  if (points.length === 1) return String(points[0][1]);
  let expr = String(points[points.length - 1][1]);
  for (let i = points.length - 2; i >= 0; i--) {
    const [t0, v0] = points[i], [t1, v1] = points[i + 1];
    expr = `if(lt(${v},${t1.toFixed(3)}),${v0}+(${v1 - v0})*(${v}-${t0.toFixed(3)})/${Math.max(t1 - t0, 1e-3).toFixed(3)},${expr})`;
  }
  return points[0][0] > 0 ? `if(lt(${v},${points[0][0].toFixed(3)}),${points[0][1]},${expr})` : expr;
}

const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);

function cropX(c: Clip, maxX: number): string {
  const center = Math.round(maxX / 2);
  let e: string;
  if (c.crop === undefined) e = String(center);
  else if (typeof c.crop === "number") e = String(c.crop);
  else if (Array.isArray(c.crop)) e = envExpr(c.crop);
  else e = String(center);
  return `'min(${maxX},max(0,${e}))'`;
}

function clipGraph(p: Project, c: Clip, g: Geom): string {
  const parts: string[] = ["[0:v]setpts=PTS-STARTPTS[s0]"];
  c.blur.forEach((r, i) => {
    parts.push(`[s${i}]split[m${i}][r${i}]`, `[r${i}]crop=${r.w}:${r.h}:${r.x}:${r.y},gblur=sigma=14[rb${i}]`, `[m${i}][rb${i}]overlay=${r.x}:${r.y}[s${i + 1}]`);
  });
  const base = `[s${c.blur.length}]`;
  const layout = p.aspect === "1:1" && c.layout === "square_blur" ? "fill" : c.layout;
  const box = cropBox(p, { ...c, layout });
  const maxX = box.srcW - box.w;
  const cy = Math.round((box.srcH - box.h) / 2);
  // tpad repeats the last frame if the source runs a frame short, so every clip has exactly its timeline frame count.
  const tail = `setpts=PTS/${c.speed},fps=${g.fps},tpad=stop_mode=clone:stop_duration=1,format=yuv420p[v]`;
  const bw = even(g.W / 4), bh = even(g.H / 4);
  const bg = `scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},gblur=sigma=12,eq=brightness=-0.10:saturation=1.25,scale=${g.W}:${g.H}`;
  if (layout === "fill") {
    parts.push(`${base}crop=${box.w}:${box.h}:x=${cropX(c, maxX)}:y=${cy},scale=${g.W}:${g.H}:flags=lanczos,${tail}`);
  } else if (layout === "square_blur") {
    parts.push(`${base}split[a][b]`, `[a]${bg}[bg]`, `[b]crop=${box.w}:${box.h}:x=${cropX(c, maxX)}:y=${cy},scale=${g.W}:${g.W}:flags=lanczos[fg]`, `[bg][fg]overlay=0:${even((g.H - g.W) / 2)},${tail}`);
  } else {
    parts.push(`${base}split[a][b]`, `[a]${bg}[bg]`, `[b]scale=${g.W}:-2:flags=lanczos[fg]`, `[bg][fg]overlay=0:(H-h)/2,${tail}`);
  }
  return parts.join(";");
}

async function renderClip(p: Project, c: Timeline["clips"][number], g: Geom, workDir: string, ctx: JobCtx): Promise<string> {
  const m = getMedia(c.media_id);
  const spec = { ...c, id: undefined, reel_start: undefined, reel_end: undefined };
  const key = crypto.createHash("sha1").update(JSON.stringify({ c: spec, g, p: m.path, a: p.aspect, v: 3 })).digest("hex").slice(0, 16);
  const out = path.join(workDir, `seg_${key}.mp4`);
  if (fs.existsSync(out)) return out;
  const ffmpeg = await need("ffmpeg");
  const tmp = path.join(workDir, `seg_${key}.${newId("tmp")}.mp4`);
  try {
    await runOk(ffmpeg, [
      "-v", "error", "-y", "-ss", c.src_in.toFixed(3), "-t", (c.src_out - c.src_in + 0.1).toFixed(3), "-i", m.path,
      "-filter_complex", clipGraph(p, c, g), "-map", "[v]", "-an", "-frames:v", String(c.frames),
      "-c:v", "libx264", "-crf", g.preview ? "28" : "14", "-preset", g.preview ? "ultrafast" : "medium", "-r", String(g.fps), tmp,
    ], { signal: ctx.signal });
    fs.renameSync(tmp, out);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return out;
}

// ---------- text ----------

function textFilters(p: Project, g: Geom, tl: Timeline, workDir: string): string[] {
  const out: string[] = [];
  for (const t of p.texts) {
    const a = tl.resolve(t.at);
    if (a === null) continue;
    let b = t.until !== undefined ? tl.resolve(t.until) : null;
    if (b === null) b = tl.clips.find((c) => a >= c.reel_start && a < c.reel_end)?.reel_end ?? tl.total;
    if (b <= a) continue;
    const lay = layoutText(p.aspect, p.width, p.height, t);
    const color = textColor(t.color, STYLES[t.style].color);
    const font = escFilterPath(lay.font.path);
    lay.lines.forEach((line, i) => {
      const tf = path.join(workDir, `${t.id}_${i}.txt`);
      fs.writeFileSync(tf, line, "utf8");
      const fs_ = Math.round(lay.size * g.k);
      const y = Math.round((lay.y0 + i * lay.lineH) * g.k);
      const x = lay.cx === null ? "(w-text_w)/2" : `${Math.round(lay.cx * g.k)}-text_w/2`;
      out.push(
        `drawtext=fontfile='${font}':textfile='${escFilterPath(tf)}':expansion=none:fontsize=${fs_}:fontcolor=${color}` +
          `:borderw=${Math.max(2, Math.round((lay.size / 14) * g.k))}:bordercolor=black:shadowx=0:shadowy=${Math.max(1, Math.round(6 * g.k))}:shadowcolor=black@0.5` +
          `:x=${x}:y=${y}:alpha='min(1,(t-${a.toFixed(3)})/0.12)':enable='between(t,${a.toFixed(3)},${b!.toFixed(3)})'`,
      );
    });
  }
  return out;
}

// ---------- final pass ----------

function videoChain(p: Project, g: Geom, tl: Timeline, workDir: string): string {
  const f: string[] = [];
  const punches = p.effects.filter((e) => e.type === "zoom_punch").map((e) => ({ t: tl.resolve(e.at), e })).filter((x) => x.t !== null);
  if (punches.length) {
    const z = punches.map(({ t, e }) => {
      const amp = 0.18 * (e.strength ?? 1);
      const rate = 3 / (e.duration ?? 0.5);
      return `if(gte(it,${t!.toFixed(3)}),${amp}*exp(-(it-${t!.toFixed(3)})*${rate.toFixed(3)}),0)`;
    }).join("+");
    f.push(`zoompan=z='1+${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${g.W}x${g.H}:fps=${g.fps}`);
  }
  const flashes = p.effects.filter((e) => e.type === "flash").map((e) => ({ t: tl.resolve(e.at), e })).filter((x) => x.t !== null);
  if (flashes.length) {
    const b = flashes.map(({ t, e }) => {
      const d = e.duration ?? 0.3, amp = 0.55 * (e.strength ?? 1);
      return `if(between(t,${t!.toFixed(3)},${(t! + d).toFixed(3)}),${amp}*(1-(t-${t!.toFixed(3)})/${d}),0)`;
    }).join("+");
    f.push(`eq=brightness='${b}':eval=frame`);
  }
  f.push(...textFilters(p, g, tl, workDir));
  f.push("format=yuv420p");
  return `[0:v]${f.join(",")}[vout]`;
}

function atempoChain(speed: number): string {
  const parts: string[] = [];
  let s = speed;
  while (s < 0.5) { parts.push("atempo=0.5"); s /= 0.5; }
  while (s > 2) { parts.push("atempo=2"); s /= 2; }
  if (Math.abs(s - 1) > 1e-3) parts.push(`atempo=${s.toFixed(4)}`);
  return parts.join(",");
}

function audioPlan(p: Project, tl: Timeline): { inputs: string[]; filters: string[]; sources: number } {
  const total = tl.total;
  const inputs: string[] = ["-f", "lavfi", "-t", total.toFixed(3), "-i", "anullsrc=r=48000:cl=stereo"];
  const filters: string[] = [];
  const labels: string[] = ["[0:a]"];
  let idx = 1;
  const speech: [number, number][] = [];
  const prep = "aresample=48000,aformat=channel_layouts=stereo";

  for (const a of p.audio) {
    const at = tl.resolve(a.at);
    if (at === null || at >= total) continue;
    const len = a.src_out - a.src_in;
    inputs.push("-ss", a.src_in.toFixed(3), "-t", len.toFixed(3), "-i", getMedia(a.media_id).path);
    const ms = Math.round(at * 1000);
    filters.push(`[${idx}:a]${prep},volume=${a.gain},afade=t=in:d=0.08,afade=t=out:st=${Math.max(0, len - 0.3).toFixed(3)}:d=0.3,adelay=delays=${ms}:all=1[x${idx}]`);
    labels.push(`[x${idx}]`);
    speech.push([at, at + len]);
    idx++;
  }
  for (const c of tl.clips) {
    if (!c.keep_audio || !getMedia(c.media_id).audio) continue;
    const len = c.src_out - c.src_in;
    inputs.push("-ss", c.src_in.toFixed(3), "-t", len.toFixed(3), "-i", getMedia(c.media_id).path);
    const tempo = atempoChain(c.speed);
    const outLen = c.reel_end - c.reel_start;
    filters.push(`[${idx}:a]${prep},${tempo ? tempo + "," : ""}volume=${c.audio_gain},atrim=0:${outLen.toFixed(3)},afade=t=in:d=0.05,afade=t=out:st=${Math.max(0, outLen - 0.1).toFixed(3)}:d=0.1,adelay=delays=${Math.round(c.reel_start * 1000)}:all=1[x${idx}]`);
    labels.push(`[x${idx}]`);
    speech.push([c.reel_start, c.reel_end]);
    idx++;
  }
  const mStart = musicStart(p, tl);
  if (p.music && mStart !== null && mStart < getMedia(p.music.media_id).duration) {
    const mu = p.music;
    const start = mStart;
    const song = getMedia(mu.media_id).path;
    const delay = Math.max(0, -start);
    inputs.push(...(start > 0 ? ["-ss", start.toFixed(3)] : []), "-t", (total + 0.5).toFixed(3), "-i", song);
    // ducking envelope in reel time
    let vol = String(mu.volume);
    if (mu.ducking && speech.length) {
      const low = Math.pow(10, mu.duck_db / 20);
      const merged: [number, number][] = [];
      for (const [s, e] of [...speech].sort((x, y) => x[0] - y[0])) {
        const last = merged[merged.length - 1];
        if (last && s <= last[1] + 0.4) last[1] = Math.max(last[1], e);
        else merged.push([s, e]);
      }
      const pts: [number, number][] = [[0, 1]];
      for (const [s, e] of merged) {
        const s0 = Math.max(pts[pts.length - 1][0] + 0.001, s - 0.15);
        pts.push([s0, 1], [Math.max(s0 + 0.001, s), low], [Math.max(s0 + 0.002, e), low], [e + 0.25, 1]);
      }
      vol = `${mu.volume}*(${envExpr(pts)})`;
    }
    const fo = Math.min(mu.fade_out, total / 3);
    filters.push(
      `[${idx}:a]${prep},adelay=delays=${Math.round(delay * 1000)}:all=1,volume='${vol}':eval=frame,` +
        `afade=t=in:st=${delay.toFixed(3)}:d=${mu.fade_in},afade=t=out:st=${Math.max(0, total - fo).toFixed(3)}:d=${fo}[mus]`,
    );
    labels.push("[mus]");
    idx++;
  }
  filters.push(`${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=first,alimiter=limit=0.95[aout]`);
  return { inputs, filters, sources: labels.length - 1 };
}

const LOUD = "I=-14:TP=-1.5:LRA=11";

/**
 * Mixes all audio to a WAV, then measures it so the final pass can normalise loudness in one exact,
 * linear step (two-pass loudnorm). One-pass loudnorm drifts by 1-2 LU on short reels.
 * A silent mix (no music, no kept audio) skips loudness correction: loudnorm can't measure silence.
 */
async function mixAudio(p: Project, tl: Timeline, workDir: string, ffmpeg: string, ctx: JobCtx): Promise<{ file: string; loudnorm: string | null }> {
  const a = audioPlan(p, tl);
  const file = path.join(workDir, `mix_${newId("m")}.wav`);
  await runOk(ffmpeg, ["-v", "error", "-y", ...a.inputs, "-filter_complex", a.filters.join(";"), "-map", "[aout]", "-t", tl.total.toFixed(3), "-c:a", "pcm_s24le", "-ar", "48000", file], { signal: ctx.signal });
  if (!a.sources) return { file, loudnorm: null };
  const r = await run(ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-af", `loudnorm=${LOUD}:print_format=json`, "-f", "null", "-"], { signal: ctx.signal });
  const js = r.stderr.slice(r.stderr.lastIndexOf("{"), r.stderr.lastIndexOf("}") + 1);
  try {
    const m = JSON.parse(js) as Record<string, string>;
    const vals = [m.input_i, m.input_tp, m.input_lra, m.input_thresh, m.target_offset].map(parseFloat);
    if (!vals.every(Number.isFinite) || vals[0] < -70) return { file, loudnorm: null }; // (near) silent
    return { file, loudnorm: `loudnorm=${LOUD}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true` };
  } catch {
    return { file, loudnorm: null };
  }
}

/** Renders into a temporary file next to outFile and moves it into place only when ffmpeg succeeded. */
async function build(p: Project, g: Geom, outFile: string, ctx: JobCtx, withAudio: boolean): Promise<{ total: number }> {
  const tl = timeline(p);
  if (!tl.clips.length) throw new ReelError("empty_project", "The project has no clips.", "Add clips with add_clip first.");
  const ffmpeg = await need("ffmpeg", ctx.progress);
  const workDir = path.join(DIRS.work, p.id);
  fs.mkdirSync(workDir, { recursive: true });

  const segs: string[] = [];
  for (const [i, c] of tl.clips.entries()) {
    ctx.progress(`Rendering clip ${i + 1} of ${tl.clips.length}`, (0.7 * i) / tl.clips.length);
    segs.push(await renderClip(p, c, g, workDir, ctx));
  }
  const list = path.join(workDir, `concat_${newId("l")}.txt`);
  fs.writeFileSync(list, segs.map((s) => `file '${s.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
  const tmpOut = path.join(path.dirname(outFile), `.${path.basename(outFile, ".mp4")}.${newId("part")}.mp4`);
  let mixFile: string | null = null;
  try {
    ctx.progress("Mixing and finishing", 0.7);
    const args = ["-v", "error", "-y", "-progress", "pipe:1", "-nostats", "-f", "concat", "-safe", "0", "-i", list];
    let fc = videoChain(p, g, tl, workDir);
    const maps = ["-map", "[vout]"];
    if (withAudio) {
      const mix = await mixAudio(p, tl, workDir, ffmpeg, ctx);
      mixFile = mix.file;
      args.push("-i", mix.file);
      fc += `;[1:a]${mix.loudnorm ? mix.loudnorm + "," : ""}aresample=48000[aout]`;
      maps.push("-map", "[aout]");
    }
    const enc = g.preview
      ? ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "28"]
      : ["-c:v", "libx264", "-preset", "slow", "-crf", "18", "-profile:v", "high"];
    args.push("-filter_complex", fc, ...maps, "-t", tl.total.toFixed(3), ...enc, "-pix_fmt", "yuv420p", "-r", String(g.fps));
    if (withAudio) args.push("-c:a", "aac", "-b:a", "192k");
    args.push("-movflags", "+faststart", tmpOut);
    const r = await run(ffmpeg, args, {
      signal: ctx.signal,
      onStdout: (s) => {
        const mt = s.match(/out_time_ms=(\d+)/g);
        if (mt) {
          const sec = parseInt(mt[mt.length - 1].split("=")[1]) / 1e6;
          ctx.progress("Mixing and finishing", 0.7 + 0.3 * Math.min(1, sec / tl.total));
        }
      },
    });
    if (ctx.signal.aborted) throw new ReelError("cancelled", "Cancelled.");
    if (r.code !== 0) throw new ReelError("render_failed", "ffmpeg failed while finishing the reel:\n" + r.stderr.trim().split(/\r?\n/).slice(-6).join("\n"), "Check get_project for warnings; if it keeps failing, report this message.");
    fs.renameSync(tmpOut, outFile);
  } finally {
    fs.rmSync(tmpOut, { force: true });
    fs.rmSync(list, { force: true });
    if (mixFile) fs.rmSync(mixFile, { force: true });
  }
  return { total: tl.total };
}

/** Checks the output path before a render starts (so errors come back at once, not from the job). */
export function checkOutput(outputPath: string, overwrite: boolean): string {
  if (!/\.mp4$/i.test(outputPath)) throw new ReelError("bad_path", "output_path must end in .mp4.", "Use a path like C:/Users/me/Videos/reel.mp4.");
  const out = checkAllowed(outputPath, "write");
  if (fs.existsSync(out) && !overwrite)
    throw new ReelError("file_exists", `${out} already exists.`, "Pass overwrite=true to replace it, or choose another file name.");
  return out;
}

export async function render(p: Project, out: string, ctx: JobCtx): Promise<Record<string, unknown>> {
  const existed = fs.existsSync(out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const { total } = await build(p, { W: p.width, H: p.height, k: 1, fps: p.fps, preview: false }, out, ctx, true);
  return { output_path: out, duration_s: total, size_mb: round(fs.statSync(out).size / 1e6, 1), replaced_existing_file: existed, warnings: warnings(p) };
}

export async function preview(p: Project, everyS: number, ctx: JobCtx): Promise<{ image: Buffer; text: string; preview_path: string }> {
  const g: Geom = { W: 360, H: p.aspect === "1:1" ? 360 : 640, k: 1 / 3, fps: p.fps, preview: true };
  const workDir = path.join(DIRS.work, p.id);
  fs.mkdirSync(workDir, { recursive: true });
  const vid = path.join(workDir, "preview.mp4");
  const { total } = await build(p, g, vid, ctx, false);
  const ffmpeg = await need("ffmpeg");
  const n = Math.max(1, Math.ceil(total / everyS - 1e-6));
  const cols = Math.min(8, n), rows = Math.ceil(n / cols);
  const sheet = path.join(workDir, `preview_${newId("s")}.jpg`);
  const tileW = p.aspect === "1:1" ? 240 : 200;
  try {
    await runOk(ffmpeg, [
      "-v", "error", "-y", "-i", vid, "-vf",
      `${sampleEvery(everyS)},scale=${tileW}:-2,drawtext=fontfile='${FONT()}':text='%{pts\\:hms}':x=4:y=4:fontsize=16:fontcolor=white:borderw=2:bordercolor=black,tile=${cols}x${rows}:padding=4:color=black`,
      "-frames:v", "1", "-q:v", "4", sheet,
    ], { signal: ctx.signal });
    const times = Array.from({ length: n }, (_, i) => round(i * everyS, 2));
    return {
      image: fs.readFileSync(sheet),
      text: `Preview: ${n} frames of the ${total}s reel, one every ${everyS}s (reel times ${times.join(", ")}), ${cols} per row. Each tile is the first frame at or after its time and is labelled with that frame's exact reel time. No audio. Low-res video: ${vid}`,
      preview_path: vid,
    };
  } finally {
    fs.rmSync(sheet, { force: true });
  }
}
