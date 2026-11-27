/** Read-only inspection tools: look (frames, contact sheets), detect_shots, analyze_music. */
import fs from "node:fs";
import path from "node:path";
import { FONT_PATH, need } from "./components.js";
import type { JobCtx } from "./jobs.js";
import { getMedia } from "./media.js";
import { DIRS, ReelError, fmtTime, newId, round, runOk } from "./util.js";

/** Escapes a path for use inside an ffmpeg filter option value. */
export function escFilterPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}
export const FONT = () => escFilterPath(FONT_PATH);

/**
 * A select filter that keeps the first frame at or after every `every` seconds (t = 0, every, 2*every, …).
 * Frames keep their real timestamps, so a pts label on each tile is that frame's exact time.
 * (The fps filter relabels frames, which shifted contact-sheet labels by up to half the interval.)
 */
export function sampleEvery(every: number): string {
  const e = every.toFixed(4);
  return `select='isnan(prev_t)+gt(floor(t/${e}+0.0001),floor(prev_t/${e}+0.0001))'`;
}

export interface Region { x: number; y: number; w: number; h: number }

export interface LookArgs {
  media_id: string;
  src_start: number;
  src_end?: number;
  every_s?: number;
  region?: Region;
  grid?: boolean;
}

export interface LookResult {
  image: Buffer;
  text: string;
}

const MAX_TILES = 60;

/** Draws x-position guides every 240 source px, labelled in source pixels, for choosing crops. */
function gridFilter(srcW: number, x0: number, scale: number, fontSize: number): string {
  const parts: string[] = [];
  for (let x = Math.ceil((x0 + 1) / 240) * 240; x < x0 + srcW; x += 240) {
    const px = Math.round((x - x0) * scale);
    parts.push(`drawbox=x=${px}:y=0:w=1:h=ih:color=yellow@0.7:t=fill`);
    parts.push(`drawtext=fontfile='${FONT()}':text='${x}':x=${px + 3}:y=3:fontsize=${fontSize}:fontcolor=yellow:borderw=2:bordercolor=black`);
  }
  return parts.join(",");
}

export async function look(a: LookArgs, ctx?: JobCtx): Promise<LookResult> {
  const m = getMedia(a.media_id);
  if (!m.video) throw new ReelError("no_video", `${a.media_id} has no video.`, "look works on videos; use analyze_music for songs.");
  if (a.src_start < 0 || a.src_start > m.duration) throw new ReelError("bad_time", `src_start ${a.src_start} is outside the media (0–${m.duration}s).`, `Use a time from 0 to ${m.duration}.`);
  const r = a.region;
  if (r && (r.x < 0 || r.y < 0 || r.w < 16 || r.h < 16 || r.x + r.w > m.video.width || r.y + r.h > m.video.height))
    throw new ReelError("bad_region", `region ${JSON.stringify(r)} must be inside the ${m.video.width}×${m.video.height} source frame.`, "Read positions with look(grid=true).");
  const ffmpeg = await need("ffmpeg");
  const out = path.join(DIRS.work, newId("look") + ".jpg");
  const srcW = r ? r.w : m.video.width;
  const x0 = r ? r.x : 0;
  const crop = r ? `crop=${r.w}:${r.h}:${r.x}:${r.y},` : "";
  const signal = ctx?.signal;
  const gridNote = a.grid ? " Yellow lines are source x positions in pixels (the image is scaled; the labels are not)." : "";

  try {
    if (a.src_end === undefined) {
      // One frame, up to 1280 px wide (a small region is enlarged up to 4x). The source time goes in a strip
      // below the picture so it never covers anything.
      const scale = Math.min(1280 / srcW, r ? 4 : 1);
      const vf = [
        crop + `scale=iw*${scale}:-2`,
        a.grid ? gridFilter(srcW, x0, scale, 18) : "",
        "pad=iw:ih+40:0:0:black",
        `drawtext=fontfile='${FONT()}':text='${fmtTime(a.src_start).replace(/:/g, "\\:")}':x=8:y=h-34:fontsize=28:fontcolor=white`,
      ].filter(Boolean).join(",");
      await runOk(ffmpeg, ["-v", "error", "-y", "-ss", String(a.src_start), "-i", m.path, "-frames:v", "1", "-vf", vf, "-q:v", "3", out], { signal });
      return { image: fs.readFileSync(out), text: `Frame at src ${fmtTime(a.src_start)} (${a.src_start}s)${r ? `, region ${JSON.stringify(r)} shown at ${round(scale, 2)}x` : ""}.${gridNote}` };
    }

    const end = Math.min(a.src_end, m.duration);
    const span = end - a.src_start;
    if (span <= 0) throw new ReelError("bad_time", "src_end must be after src_start.", "Give src_end later than src_start.");
    let every = a.every_s ?? Math.max(0.5, span / 24);
    if (Math.ceil(span / every - 1e-6) > MAX_TILES) every = span / MAX_TILES;
    const n = Math.max(1, Math.ceil(span / every - 1e-6));
    const cols = Math.min(6, n);
    const rows = Math.ceil(n / cols);
    const tileW = 384;
    const scale = tileW / srcW;
    const vf = [
      sampleEvery(every),
      crop + `scale=${tileW}:-2`,
      a.grid ? gridFilter(srcW, x0, scale, 11) : "",
      `drawtext=fontfile='${FONT()}':text='%{pts\\:hms\\:${a.src_start}}':x=4:y=h-th-4:fontsize=20:fontcolor=white:borderw=2:bordercolor=black`,
      `tile=${cols}x${rows}:padding=4:color=black`,
    ].filter(Boolean).join(",");
    ctx?.progress(`Making a contact sheet of ${n} frames`);
    await runOk(ffmpeg, ["-v", "error", "-y", "-ss", String(a.src_start), "-t", String(span), "-i", m.path, "-vf", vf, "-frames:v", "1", "-q:v", "4", out], { signal });
    const times = Array.from({ length: n }, (_, i) => round(a.src_start + i * every, 2));
    return {
      image: fs.readFileSync(out),
      text: `Contact sheet: ${n} frames, one every ${round(every, 2)}s, src ${fmtTime(a.src_start)}–${fmtTime(end)}, ${cols} per row, read left to right. Tile times (s): ${times.join(", ")}. Each tile is the first frame at or after its time and is labelled with that frame's exact source time.${r ? ` Region ${JSON.stringify(r)}.` : ""}${gridNote}`,
    };
  } finally {
    fs.rmSync(out, { force: true });
  }
}

// ---------- camera cuts ----------

/** Runs ffmpeg's scene score over a range and returns the source times of frames above the threshold. */
async function sceneTimes(ffmpeg: string, file: string, start: number, dur: number, vf: string, signal?: AbortSignal): Promise<number[]> {
  const r = await runOk(ffmpeg, ["-hide_banner", "-ss", String(start), "-t", String(dur), "-i", file, "-an", "-vf", `${vf},showinfo`, "-f", "null", "-"], { signal });
  return [...r.stderr.matchAll(/pts_time:([\d.]+)/g)].map((mt) => start + parseFloat(mt[1]));
}

export const DEFAULT_SHOT_THRESHOLD = 0.12;

/**
 * Two passes: every frame at low resolution finds hard cuts to the exact frame; 4 fps finds dissolves and wipes,
 * which change too slowly between neighbouring frames. A dissolve is reported only where no hard cut is nearby.
 */
export async function detectShots(media_id: string, src_start: number, src_end: number, threshold = DEFAULT_SHOT_THRESHOLD, ctx?: JobCtx): Promise<Record<string, unknown>> {
  const m = getMedia(media_id);
  if (!m.video) throw new ReelError("no_video", `${media_id} has no video.`, "detect_shots works on videos.");
  const ffmpeg = await need("ffmpeg");
  const end = Math.min(src_end, m.duration);
  if (!(end > src_start) || src_start < 0) throw new ReelError("bad_time", "src_end must be after src_start, inside the media.", `Use times from 0 to ${m.duration}.`);
  const dur = end - src_start;
  ctx?.progress("Looking for hard cuts");
  const hard = await sceneTimes(ffmpeg, m.path, src_start, dur, `scale=160:-2,select='gt(scene,${threshold})'`, ctx?.signal);
  ctx?.progress("Looking for dissolves", 0.6);
  const soft = await sceneTimes(ffmpeg, m.path, src_start, dur, `fps=4,scale=160:-2,select='gt(scene,${Math.max(0.05, threshold * 1.5)})'`, ctx?.signal);
  const fd = 1 / (m.video.fps || 25);

  const cuts: { src_t: number; kind: "cut" | "dissolve" }[] = [];
  for (const t of hard) if (!cuts.length || t - cuts[cuts.length - 1].src_t > 0.3) cuts.push({ src_t: t, kind: "cut" });
  for (const t of soft) {
    // the 4 fps pass reports the frame after the change; a dissolve's middle is about half a step earlier
    const mid = t - 0.125;
    if (!cuts.some((c) => Math.abs(c.src_t - mid) < 0.6)) cuts.push({ src_t: mid, kind: "dissolve" });
  }
  cuts.sort((a, b) => a.src_t - b.src_t);
  const bounds = [{ src_t: src_start, kind: "start" as const }, ...cuts, { src_t: end, kind: "end" as const }];
  const shots = bounds.slice(0, -1).map((b, i) => {
    const clean = b.kind === "cut" ? b.src_t + 2 * fd : b.kind === "dissolve" ? b.src_t + 0.5 : b.src_t;
    return { src_start: round(b.src_t, 2), clean_in: round(Math.min(clean, bounds[i + 1].src_t), 2), src_end: round(bounds[i + 1].src_t, 2), length_s: round(bounds[i + 1].src_t - b.src_t, 2), starts_with: b.kind };
  });
  return {
    cuts_src: cuts.map((c) => round(c.src_t, 2)),
    cuts: cuts.map((c) => ({ src_t: round(c.src_t, 2), kind: c.kind })),
    shots,
    threshold,
    note: "Hard cuts are exact to a frame; dissolves and wipes found are approximate (±0.3 s). A short dissolve between similar-looking shots (common at the start and end of replays) can be missed entirely, so before starting a clip near a replay boundary check a contact sheet with every_s 0.1. Start clips at a shot's clean_in, which skips the cut frame or the dissolve. Fast camera moves can add a false cut, so confirm with look(). Raise threshold if you get too many cuts, lower it (to 0.06) if some are missed.",
  };
}

// ---------- music analysis ----------

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k], ai = im[i + k];
        const br = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const bi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ar + br; im[i + k] = ai + bi;
        re[i + k + len / 2] = ar - br; im[i + k + len / 2] = ai - bi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

export async function decodeMono(file: string, sr: number, start?: number, dur?: number, signal?: AbortSignal): Promise<Float32Array> {
  const ffmpeg = await need("ffmpeg");
  const args = ["-v", "error"];
  if (start !== undefined) args.push("-ss", String(start));
  if (dur !== undefined) args.push("-t", String(dur));
  args.push("-i", file, "-vn", "-ac", "1", "-ar", String(sr), "-f", "f32le", "-");
  const r = await runOk(ffmpeg, args, { signal });
  const b = r.stdout;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** Lets the event loop run (so job_status keeps answering) during long pure-JS loops. */
const breathe = () => new Promise<void>((r) => setImmediate(r));

export async function analyzeMusic(media_id: string, ctx?: JobCtx): Promise<Record<string, unknown>> {
  const m = getMedia(media_id);
  if (!m.audio) throw new ReelError("no_audio", `${media_id} has no audio.`, "Use a song or a video with sound.");
  const sr = 22050, hop = 512;
  ctx?.progress("Decoding audio", 0);
  const x = await decodeMono(m.path, sr, undefined, undefined, ctx?.signal);
  const n = Math.floor(x.length / hop);
  const fps = sr / hop;
  const db = new Float64Array(n);
  const flux = new Float64Array(n);
  let prev = new Float64Array(hop / 2 + 1);
  const win = Float64Array.from({ length: hop }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (hop - 1)));
  for (let f = 0; f < n; f++) {
    if (f % 2000 === 0) {
      ctx?.progress("Analysing the spectrum", 0.1 + 0.6 * (f / n));
      if (ctx?.signal.aborted) throw new ReelError("cancelled", "Cancelled.");
      await breathe();
    }
    const re = new Float64Array(hop), im = new Float64Array(hop);
    let e = 0;
    for (let i = 0; i < hop; i++) {
      const v = x[f * hop + i];
      e += v * v;
      re[i] = v * win[i];
    }
    db[f] = 10 * Math.log10(e / hop + 1e-12);
    fft(re, im);
    const mag = new Float64Array(hop / 2 + 1);
    let fl = 0;
    for (let k = 0; k <= hop / 2; k++) {
      mag[k] = Math.log1p(Math.hypot(re[k], im[k]));
      if (f > 0) fl += Math.max(0, mag[k] - prev[k]);
    }
    flux[f] = fl;
    prev = mag;
  }
  ctx?.progress("Finding tempo and drops", 0.75);
  await breathe();
  // normalise flux
  const mean = flux.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(flux.reduce((a, b) => a + (b - mean) ** 2, 0) / n) || 1;
  for (let i = 0; i < n; i++) flux[i] = (flux[i] - mean) / sd;

  // tempo: autocorrelation of flux between 70 and 180 BPM
  const lo = Math.floor((fps * 60) / 180), hi = Math.ceil((fps * 60) / 70);
  let bestLag = lo, bestAc = -Infinity;
  for (let lag = lo; lag <= hi; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += flux[i] * flux[i + lag];
    if (s > bestAc) { bestAc = s; bestLag = lag; }
  }
  // refine fractional lag with parabolic interpolation
  const ac = (lag: number) => { let s = 0; for (let i = 0; i + lag < n; i++) s += flux[i] * flux[i + lag]; return s; };
  const a0 = ac(bestLag - 1), a2 = ac(bestLag + 1);
  const frac = (a0 - a2) / (2 * (a0 - 2 * bestAc + a2) || 1);
  const period = bestLag + (Math.abs(frac) < 1 ? frac : 0);
  const bpm = (60 * fps) / period;
  let bestPhase = 0, bestPhaseSum = -Infinity;
  for (let p = 0; p < bestLag; p++) {
    let s = 0;
    for (let t = p; t < n; t += period) s += flux[Math.round(t)] ?? 0;
    if (s > bestPhaseSum) { bestPhaseSum = s; bestPhase = p; }
  }
  const firstBeat = bestPhase / fps;
  const beatLen = period / fps;

  // loudness per second
  const per = Math.round(fps);
  const secs = Math.floor(n / per);
  const secDb: number[] = [];
  for (let s = 0; s < secs; s++) {
    let acc = 0;
    for (let i = 0; i < per; i++) acc += db[s * per + i];
    secDb.push(acc / per);
  }
  const snap = (t: number) => {
    const s = firstBeat + Math.round((t - firstBeat) / beatLen) * beatLen;
    return Math.abs(s - t) < beatLen / 2 ? { t: s, on_beat: true } : { t, on_beat: false };
  };
  const result = findDrops(db, flux, fps, m.duration, snap);
  return {
    duration_s: m.duration,
    tempo_bpm: round(bpm, 1),
    ...(bpm < 90 ? { tempo_note: `This may be half the felt tempo (${round(bpm * 2, 1)} BPM); the beat grid works either way.` } : {}),
    beat_s: round(beatLen, 4),
    first_beat_s: round(firstBeat, 3),
    beat_formula: `beat k is at ${round(firstBeat, 3)} + k * ${round(beatLen, 4)} s`,
    ...result,
    loudness_db_per_2s: secDb.reduce<number[]>((acc, v, i) => (i % 2 ? acc : [...acc, round((v + (secDb[i + 1] ?? v)) / 2, 1)]), []),
    note: "loudness_db_per_2s[i] covers song seconds 2i–2i+2.",
  };
}

/** A drop must lift the music by at least this much (energy average after vs before). */
export const DROP_MIN_DB = 6;

/**
 * Finds real drops: places where the music, already playing, gets much louder (a quiet section or breakdown, then a
 * loud one). Loudness is averaged as energy, so a brief dip doesn't fake a rise; the song's own start (silence into
 * music) never counts. Also returns accents: the strongest hits on the beat, which are what a song without drops offers.
 */
export function findDrops(db: Float64Array, flux: Float64Array, fps: number, duration: number, snap: (t: number) => { t: number; on_beat: boolean }) {
  const n = db.length;
  const pow = Float64Array.from(db, (v) => Math.pow(10, v / 10));
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + pow[i];
  const level = (a: number, b: number) => {
    const i0 = Math.max(0, Math.floor(a * fps)), i1 = Math.min(n, Math.floor(b * fps));
    return i1 > i0 ? 10 * Math.log10((cum[i1] - cum[i0]) / (i1 - i0) + 1e-12) : -120;
  };
  // the music has started once the level over half a second comes within 35 dB of the song's loudest part
  let peak = -120;
  for (let t = 0; t + 0.5 <= n / fps; t += 0.25) peak = Math.max(peak, level(t, t + 0.5));
  let musicStart = 0;
  while (musicStart + 0.5 <= n / fps && level(musicStart, musicStart + 0.5) < peak - 35) musicStart += 0.05;
  musicStart = round(musicStart, 2);

  const BEFORE = 3, AFTER = 1.5;
  const cands: { t: number; rise: number }[] = [];
  for (let t = musicStart + BEFORE + 0.5; t < n / fps - AFTER; t += 0.05) cands.push({ t, rise: level(t, t + AFTER) - level(t - BEFORE, t - 0.1) });
  const drops: { song_t: number; rise_db: number; on_beat: boolean }[] = [];
  for (const c of [...cands].sort((p, q) => q.rise - p.rise)) {
    if (c.rise < DROP_MIN_DB || drops.length >= 5) break;
    if (drops.some((d) => Math.abs(d.song_t - c.t) < 8)) continue;
    // The coarse windows only locate the rise. A drop often comes in two steps (a riser, then the full hit), and the
    // moment to land on is the full hit: the first point where the music reaches the loud level that follows.
    const plateau = level(c.t + 0.75, c.t + AFTER + 1);
    let best = c.t;
    for (let tau = Math.max(musicStart + 0.6, c.t - 0.5); tau <= c.t + AFTER && tau < n / fps - 0.2; tau += 1 / fps)
      if (level(tau, tau + 0.1) >= plateau - 1.5) { best = tau; break; }
    const s = snap(best);
    drops.push({ song_t: round(s.t, 2), rise_db: round(c.rise, 1), on_beat: s.on_beat });
  }
  drops.sort((p, q) => q.rise_db - p.rise_db);

  // accents: local maxima of the onset strength, at least 6 s apart, away from the very start and end
  const w = Math.round(0.3 * fps);
  const peaks: { i: number; v: number }[] = [];
  for (let i = Math.ceil((musicStart + 1) * fps); i < n - 2 * fps; i++) {
    let max = true;
    for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w) && max; j++) if (flux[j] > flux[i]) max = false;
    if (max && flux[i] > 2) peaks.push({ i, v: flux[i] });
  }
  const accents: { song_t: number; strength: number; on_beat: boolean }[] = [];
  for (const p of peaks.sort((a, b) => b.v - a.v)) {
    if (accents.length >= 6) break;
    const s = snap(p.i / fps);
    if (accents.some((a) => Math.abs(a.song_t - s.t) < 6)) continue;
    accents.push({ song_t: round(s.t, 2), strength: round(p.v, 1), on_beat: s.on_beat });
  }

  // how even the loudness is once the music is playing: the spread of 1-second levels (10th to 90th percentile)
  const secs: number[] = [];
  for (let t = musicStart; t + 1 <= n / fps - 1; t += 1) secs.push(level(t, t + 1));
  secs.sort((a, b) => a - b);
  const spread = secs.length ? round(secs[Math.floor(secs.length * 0.9)] - secs[Math.floor(secs.length * 0.1)], 1) : 0;

  const has_drop = drops.length > 0;
  const verdict = has_drop
    ? `This song has ${drops.length === 1 ? "a clear drop" : `${drops.length} clear drops`}; the biggest is at song ${drops[0].song_t}s, where the music gets ${drops[0].rise_db} dB louder. Land the key moment on it with set_music align {song_t, at}.`
    : `This song has no drop: once it starts (at ${musicStart}s) it stays about equally loud to the end (1-second levels vary by only ${spread} dB). Landing the key moment on it gives a hit in time with the beat, but no lift in energy. Tell the user before editing and let them choose: keep this song and land the moment on one of its accents (the strongest hits), or pick a song with a quiet build-up or a breakdown followed by a loud section, which is what makes a drop.`;
  return {
    has_drop,
    verdict,
    music_starts_s: musicStart,
    loudness_spread_db: spread,
    drops,
    accents,
    drop_rule: `A drop is where the music, already playing, gets at least ${DROP_MIN_DB} dB louder (energy over ${AFTER} s after vs ${BEFORE} s before). The song's own start never counts. Accents are its strongest hits, ranked by strength.`,
  };
}
