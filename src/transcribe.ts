/** Speech to text with Whisper (transformers.js, runs on CPU, model downloads on first use) plus fuzzy search. */
import fs from "node:fs";
import path from "node:path";
import { decodeMono } from "./inspect.js";
import type { JobCtx } from "./jobs.js";
import { getMedia } from "./media.js";
import { DIRS, ReelError, fmtTime, readJson, round, writeJson } from "./util.js";

export interface Segment { src_start: number; src_end: number; text: string }

const MODELS: Record<string, string> = {
  tiny: "onnx-community/whisper-tiny",
  base: "onnx-community/whisper-base",
  small: "onnx-community/whisper-small",
};

const TDIR = path.join(DIRS.state, "transcripts");
fs.mkdirSync(TDIR, { recursive: true });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pipelines: Record<string, Promise<any>> = {};

async function getAsr(model: string, ctx: JobCtx) {
  if (!pipelines[model]) {
    pipelines[model] = (async () => {
      const tf = await import("@huggingface/transformers");
      tf.env.cacheDir = DIRS.models;
      tf.env.allowLocalModels = false;
      ctx.progress(`Loading speech model (${model}); the first time this downloads it`);
      return tf.pipeline("automatic-speech-recognition", MODELS[model], {
        dtype: { encoder_model: "fp32", decoder_model_merged: "q8" },
        device: "cpu",
        progress_callback: (e: { status: string; file?: string; progress?: number }) => {
          if (e.status === "progress" && e.file && e.progress !== undefined) ctx.progress(`Downloading speech model: ${e.file} ${Math.round(e.progress)}%`);
        },
      } as never);
    })().catch((e) => {
      delete pipelines[model];
      throw e;
    });
  }
  return pipelines[model];
}

export interface Transcript { segments: Segment[]; dropped: number; note?: string }

export async function transcribe(media_id: string, model: string, language: string | undefined, ctx: JobCtx): Promise<Transcript> {
  const m = getMedia(media_id);
  if (!m.audio) throw new ReelError("no_audio", `${media_id} has no audio to transcribe.`);
  if (!MODELS[model]) throw new ReelError("bad_model", `Unknown model ${model}.`, `Use ${Object.keys(MODELS).join(", ")}.`);
  const file = path.join(TDIR, `${media_id}_${model}${language ? "_" + language : ""}.json`);
  const cached = readJson<Segment[] | null>(file, null);
  if (cached) return finish(cached, m.duration);

  const asr = await getAsr(model, ctx);
  ctx.progress("Decoding audio");
  const sr = 16000;
  const audio = await decodeMono(m.path, sr);
  // Work in 1-minute blocks so progress moves steadily and cancel takes effect between blocks.
  const block = 60 * sr;
  const segs: Segment[] = [];
  for (let off = 0; off < audio.length; off += block) {
    if (ctx.signal.aborted) throw new ReelError("cancelled", "Cancelled.");
    const startS = off / sr;
    ctx.progress(`Transcribing ${fmtTime(startS)} of ${fmtTime(m.duration)}`, off / audio.length);
    const piece = audio.subarray(off, Math.min(audio.length, off + block + sr)); // 1 s overlap
    const out = await asr(piece, {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true,
      task: "transcribe",
      ...(language ? { language } : {}),
    });
    for (const c of out.chunks ?? []) {
      const [s, e] = c.timestamp as [number, number | null];
      const text = String(c.text).trim();
      if (!text) continue;
      const st = round(startS + s, 2);
      if (segs.length && st < segs[segs.length - 1].src_end - 0.5 && text === segs[segs.length - 1].text) continue;
      segs.push({ src_start: st, src_end: round(startS + (e ?? s + 2), 2), text });
    }
  }
  writeJson(file, segs);
  return finish(segs, m.duration);
}

function finish(raw: Segment[], duration: number): Transcript {
  const { segs, dropped } = clean(raw, duration);
  const out = dedupe(segs);
  const speech = out.reduce((a, s) => a + (s.src_end - s.src_start), 0);
  const note =
    speech < 0.1 * duration
      ? "Little or no speech was found (the video may have no commentary). Find moments with look() and detect_shots instead."
      : "Speech recognition can mishear names and times can be off by a few seconds; confirm every moment with look().";
  return { segments: out, dropped: dropped + (segs.length - out.length), note };
}

/**
 * Removes typical Whisper mistakes: lines after the end of the media, one character or word looped ("A A A A…"),
 * a single "line" spanning 30+ s, and the same sentence repeated 3+ times in a row (it loops on music and crowd noise).
 */
export function clean(raw: Segment[], duration: number): { segs: Segment[]; dropped: number } {
  let dropped = 0;
  const kept: Segment[] = [];
  for (const s0 of raw) {
    const s = { ...s0, src_end: Math.min(s0.src_end, duration) };
    const n = norm(s.text).replace(/\s+/g, " ").trim();
    const words = n ? n.split(" ") : [];
    const bad =
      s.src_start >= duration - 0.05 ||
      !n ||
      /(.)\1{9,}/.test(s.text.replace(/\s+/g, "")) ||
      (words.length >= 8 && new Set(words).size / words.length < 0.3) ||
      s.src_end - s.src_start > 30;
    if (bad) dropped++;
    else kept.push(s);
  }
  const key = (s: Segment) => norm(s.text).replace(/\s+/g, " ").trim();
  const segs: Segment[] = [];
  for (let i = 0; i < kept.length; i++) {
    let j = i;
    while (j + 1 < kept.length && key(kept[j + 1]) === key(kept[i])) j++;
    const run = j - i + 1;
    if (run >= 3) {
      // a short exclamation ("Goal!") may be real once; a looped sentence is not
      if (key(kept[i]).split(" ").length <= 3) { segs.push(kept[i]); dropped += run - 1; }
      else dropped += run;
      i = j;
    } else segs.push(kept[i]);
  }
  return { segs, dropped };
}

/** Drops lines Whisper repeats where its 30-second chunks overlap (same words again within ~15 s). */
export function dedupe(segs: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (const s of segs) {
    const n = norm(s.text).replace(/\s+/g, " ").trim();
    const repeat = n.length >= 12 && out.some((o) => s.src_start - o.src_start < 15 && norm(o.text).replace(/\s+/g, " ").includes(n));
    if (!repeat) out.push(s);
  }
  return out;
}

// ---------- fuzzy search ----------

function lev(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]+/g, " ");

/** Similarity of a query word to a transcript word, tolerant of extra syllables Whisper adds ("Schupellingham"). */
function wordSim(q: string, w: string): number {
  if (w === q) return 1;
  if (w.length >= 4 && (w.includes(q) || q.includes(w))) return 0.9;
  const full = 1 - lev(q, w) / Math.max(q.length, w.length);
  // compare against every part of a longer word too: Whisper glues syllables onto names
  // ("Schupellingham" for Bellingham, "Franckissier" for Kessié)
  let part = 0;
  if (q.length >= 4 && w.length > q.length)
    for (let i = 0; i + q.length <= w.length; i++) part = Math.max(part, 1 - lev(q, w.slice(i, i + q.length)) / q.length - 0.1);
  return Math.max(full, part);
}

const STOP = new Set(["the", "a", "an", "of", "to", "and", "in", "on", "for", "is", "it", "by", "at", "with", "from"]);

/**
 * Fuzzy search. Each query word is matched against the line and the next line (if it starts within 8 s), so
 * "Kessie penalty" finds a moment even when the two words fall in neighbouring lines. A line is a hit when at
 * least one query word matches; hits are ranked by how many words matched, then by similarity.
 */
export function search(segs: Segment[], query: string, threshold = 0.7): Record<string, unknown>[] {
  const all = norm(query).split(/\s+/).filter(Boolean);
  const qWords = all.filter((w) => !STOP.has(w)).length ? all.filter((w) => !STOP.has(w)) : all;
  if (!qWords.length) return [];
  const hits: Record<string, unknown>[] = [];
  segs.forEach((s, i) => {
    const next = segs[i + 1] && segs[i + 1].src_start - s.src_start <= 8 ? segs[i + 1] : null;
    const words = norm(s.text + (next ? " " + next.text : "")).split(/\s+/).filter(Boolean);
    const joined = words.map((w, k) => w + (words[k + 1] ?? "")); // "belling ham" -> "bellingham"
    const sims = qWords.map((q) => Math.max(0, ...words.map((w) => wordSim(q, w)), ...joined.map((w) => wordSim(q, w))));
    const matched = sims.filter((x) => x >= threshold).length;
    if (!matched) return;
    // the line itself must contain at least one matching word (not only its neighbour)
    const own = norm(s.text).split(/\s+/).filter(Boolean);
    const ownJoined = own.map((w, k) => w + (own[k + 1] ?? ""));
    if (!qWords.some((q) => Math.max(0, ...own.map((w) => wordSim(q, w)), ...ownJoined.map((w) => wordSim(q, w))) >= threshold)) return;
    const score = sims.reduce((a, b) => a + b, 0) / qWords.length;
    hits.push({ src_start: s.src_start, src_end: s.src_end, at: fmtTime(s.src_start), text: s.text, matched_words: `${matched}/${qWords.length}`, score: round(score, 2), _m: matched });
  });
  return hits
    .sort((a, b) => (b._m as number) - (a._m as number) || (b.score as number) - (a.score as number))
    .map(({ _m, ...h }) => h);
}
