/** The reel being edited: clips in order, music, extra audio, effects and optional text. */
import path from "node:path";
import { getMedia } from "./media.js";
import { MAX_TEXT_CHARS, STYLES, type TextPos, type TextStyle, layoutText, textColor } from "./text.js";
import { DIRS, ReelError, fmtTime, newId, parseTime, readJson, round, writeJson } from "./util.js";
import type { Region } from "./inspect.js";

export type { TextPos, TextStyle };
export type Aspect = "9:16" | "1:1";
export type Layout = "fill" | "square_blur" | "fit_blur";
export type Time = number | string;
/**
 * A reel time, or a moment in a source video that the server maps to reel time through the clips.
 * clip_id picks the clip when the same source moment is in more than one (e.g. a slow-motion repeat).
 */
export type Anchor = Time | { media_id: string; src_t: Time; clip_id?: string };
export type Crop = number | [number, number][] | { auto: "ball" | "person"; near?: unknown } | undefined;

export interface Clip {
  id: string;
  media_id: string;
  src_in: number;
  src_out: number;
  speed: number;
  layout: Layout;
  crop?: Crop;
  keep_audio: boolean;
  audio_gain: number;
  blur: Region[];
}
export interface Music {
  id: string;
  media_id: string;
  align: { song_t: Time; at: Anchor } | { song_start: Time };
  volume: number;
  ducking: boolean;
  duck_db: number;
  fade_in: number;
  fade_out: number;
}
export interface AudioItem { id: string; media_id: string; src_in: number; src_out: number; at: Anchor; gain: number }
export type EffectType = "flash" | "zoom_punch";
export interface Effect { id: string; type: EffectType; at: Anchor; duration?: number; strength?: number }
export interface TextItem {
  id: string;
  text: string;
  at: Anchor;
  until?: Anchor;
  position: TextPos;
  style: TextStyle;
  color?: string;
  origin: "user" | "agent";
}
export interface Project {
  id: string;
  aspect: Aspect;
  width: number;
  height: number;
  fps: number;
  max_seconds: number;
  clips: Clip[];
  music?: Music;
  audio: AudioItem[];
  effects: Effect[];
  texts: TextItem[];
  created: string;
  updated: string;
}

const FILE = path.join(DIRS.state, "projects.json");
const projects: Record<string, Project> = readJson(FILE, {});
const save = (p: Project) => {
  p.updated = new Date().toISOString();
  writeJson(FILE, projects);
};

export function getProject(id: string): Project {
  const p = projects[id];
  if (!p) throw new ReelError("not_found", `No project ${id}.`, "Use the project_id from create_project, or call create_project.");
  return p;
}

export function createProject(aspect: Aspect, max_seconds: number): Project {
  const [width, height] = aspect === "1:1" ? [1080, 1080] : [1080, 1920];
  const now = new Date().toISOString();
  const p: Project = { id: newId("p"), aspect, width, height, fps: 30, max_seconds, clips: [], audio: [], effects: [], texts: [], created: now, updated: now };
  projects[p.id] = p;
  save(p);
  return p;
}

// ---------- validation helpers ----------

function checkRange(media_id: string, a: number, b: number, what: string): void {
  const m = getMedia(media_id);
  if (!(a >= 0 && b > a && b <= m.duration + 0.05))
    throw new ReelError(
      "bad_time",
      `${what} ${fmtTime(a)}–${fmtTime(b)} must be inside the media (0–${fmtTime(m.duration)}) with the end after the start.`,
      `Use times between 0 and ${round(m.duration, 2)} s, end after start.`,
    );
}

function checkNumber(name: string, v: unknown, lo: number, hi: number): void {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi)
    throw new ReelError(`bad_${name}`, `${name} must be a number from ${lo} to ${hi} (got ${JSON.stringify(v)}).`, `Use a value between ${lo} and ${hi}.`);
}

function checkAnchor(p: Project, at: Anchor): void {
  if (typeof at === "object") {
    getMedia(at.media_id);
    parseTime(at.src_t);
    if (at.clip_id !== undefined && !p.clips.some((c) => c.id === at.clip_id))
      throw new ReelError("not_found", `No clip ${at.clip_id} in this project.`, "Use a clip id from get_project, or leave clip_id out.");
  } else if (parseTime(at) < 0) throw new ReelError("bad_time", "Reel times can't be negative.", "Use 0 or later.");
}

function checkCrop(c: Crop): void {
  if (c && typeof c === "object" && !Array.isArray(c) && "auto" in c)
    throw new ReelError("not_implemented", "Automatic crop tracking isn't available yet.", "Give crop as a fixed x in source pixels, or keyframes [[t, x], …] where t is seconds after src_in. Use look(grid=true) to read x positions.");
  if (c !== undefined && typeof c !== "number" && !Array.isArray(c)) throw new ReelError("bad_crop", "crop must be a number or keyframes [[t, x], …].");
  if (typeof c === "number" && !Number.isFinite(c)) throw new ReelError("bad_crop", "crop must be a finite number.");
  if (Array.isArray(c)) {
    if (!c.length || c.some((k) => !Array.isArray(k) || k.length !== 2 || !k.every(Number.isFinite)))
      throw new ReelError("bad_crop", "Crop keyframes must be [[t, x], …] numbers.", "Example: [[0, 400], [2.5, 620]].");
    for (let i = 1; i < c.length; i++) if (c[i][0] <= c[i - 1][0]) throw new ReelError("bad_crop", "Crop keyframe times must increase.", "Sort the keyframes by t.");
  }
}

function checkPosition(index: unknown, count: number): number {
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > count)
    throw new ReelError("bad_position", `position must be a whole number from 0 to ${count} (got ${JSON.stringify(index)}).`, `0 is the first clip; ${count} is the end.`);
  return index;
}

// ---------- items ----------

export interface ClipInput {
  media_id: string;
  src_in: Time;
  src_out: Time;
  speed?: number;
  layout: Layout;
  crop?: Crop;
  keep_audio?: boolean;
  audio_gain?: number;
  blur?: Region[];
  position?: number;
}

export function addClip(p: Project, a: ClipInput): Clip {
  const m = getMedia(a.media_id);
  if (!m.video) throw new ReelError("no_video", `${a.media_id} has no video; use it as music or audio instead.`, "Use set_music or add_audio for audio-only media.");
  const c: Clip = {
    id: newId("c"),
    media_id: a.media_id,
    src_in: parseTime(a.src_in),
    src_out: parseTime(a.src_out),
    speed: a.speed ?? 1,
    layout: a.layout,
    crop: a.crop,
    keep_audio: a.keep_audio ?? false,
    audio_gain: a.audio_gain ?? 1,
    blur: a.blur ?? [],
  };
  validateClip(c);
  const pos = a.position === undefined ? p.clips.length : checkPosition(a.position, p.clips.length);
  p.clips.splice(pos, 0, c);
  save(p);
  return c;
}

function validateClip(c: Clip): void {
  checkRange(c.media_id, c.src_in, c.src_out, "Clip");
  if (typeof c.speed !== "number" || !(c.speed >= 0.25 && c.speed <= 4))
    throw new ReelError("bad_speed", `speed must be between 0.25 and 4 (got ${JSON.stringify(c.speed)}).`, "Use 0.5–0.75 for slow motion, 1 for normal speed.");
  if (!["fill", "square_blur", "fit_blur"].includes(c.layout)) throw new ReelError("bad_layout", `Unknown layout ${JSON.stringify(c.layout)}.`, "Use fill, square_blur or fit_blur.");
  checkNumber("audio_gain", c.audio_gain, 0, 4);
  checkCrop(c.crop);
  const m = getMedia(c.media_id);
  if (!Array.isArray(c.blur)) throw new ReelError("bad_region", "blur must be a list of {x, y, w, h}.");
  for (const r of c.blur)
    if (![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.x < 0 || r.y < 0 || r.w < 4 || r.h < 4 || r.x + r.w > m.video!.width || r.y + r.h > m.video!.height)
      throw new ReelError("bad_region", `Blur area ${JSON.stringify(r)} must be inside the ${m.video!.width}×${m.video!.height} source frame.`, "Read positions with look(grid=true).");
}

function validateMusic(p: Project, mu: Music): void {
  const m = getMedia(mu.media_id);
  if (!m.audio) throw new ReelError("no_audio", `${mu.media_id} has no audio.`, "Use a song or a video with sound.");
  const al = mu.align as Record<string, unknown>;
  if ("song_t" in al) {
    const t = parseTime(al.song_t as Time);
    if (t < 0 || t > m.duration) throw new ReelError("bad_time", `song_t ${t}s is outside the song (0–${round(m.duration, 2)}s).`, "Pick a song_t from analyze_music.");
    checkAnchor(p, al.at as Anchor);
  } else if ("song_start" in al) {
    const t = parseTime(al.song_start as Time);
    if (t < 0 || t >= m.duration) throw new ReelError("bad_time", `song_start ${t}s is outside the song (0–${round(m.duration, 2)}s).`, "Use a song time from 0 to the song's length.");
  } else throw new ReelError("bad_align", "align must be {song_t, at} or {song_start}.");
  checkNumber("volume", mu.volume, 0, 4);
  checkNumber("duck_db", mu.duck_db, -30, 0);
  checkNumber("fade_in", mu.fade_in, 0, 5);
  checkNumber("fade_out", mu.fade_out, 0, 10);
}

export function setMusic(p: Project, a: Omit<Music, "id" | "volume" | "ducking" | "duck_db" | "fade_in" | "fade_out"> & Partial<Music>): Music {
  const mu: Music = {
    id: p.music?.id ?? newId("mu"),
    media_id: a.media_id,
    align: a.align,
    volume: a.volume ?? 1,
    ducking: a.ducking ?? true,
    duck_db: a.duck_db ?? -8,
    fade_in: a.fade_in ?? 0.25,
    fade_out: a.fade_out ?? 1.3,
  };
  validateMusic(p, mu);
  p.music = mu;
  save(p);
  return mu;
}

function validateAudio(p: Project, it: AudioItem): void {
  if (!getMedia(it.media_id).audio) throw new ReelError("no_audio", `${it.media_id} has no audio.`, "Use media that has sound.");
  checkRange(it.media_id, it.src_in, it.src_out, "Audio");
  checkAnchor(p, it.at);
  checkNumber("gain", it.gain, 0, 4);
}

export function addAudio(p: Project, a: { media_id: string; src_in: Time; src_out: Time; at: Anchor; gain?: number }): AudioItem {
  const it: AudioItem = { id: newId("a"), media_id: a.media_id, src_in: parseTime(a.src_in), src_out: parseTime(a.src_out), at: a.at, gain: a.gain ?? 1 };
  validateAudio(p, it);
  p.audio.push(it);
  save(p);
  return it;
}

function validateEffect(p: Project, fx: Effect): void {
  if (!["flash", "zoom_punch"].includes(fx.type)) throw new ReelError("bad_effect", `Unknown effect ${JSON.stringify(fx.type)}.`, "Use flash or zoom_punch.");
  checkAnchor(p, fx.at);
  if (fx.duration !== undefined) checkNumber("duration", fx.duration, 0.05, 3);
  if (fx.strength !== undefined) checkNumber("strength", fx.strength, 0.1, 3);
}

export function addEffect(p: Project, a: { type: EffectType; at: Anchor; duration?: number; strength?: number }): Effect {
  const fx: Effect = { id: newId("fx"), ...a };
  validateEffect(p, fx);
  p.effects.push(fx);
  save(p);
  return fx;
}

function validateText(p: Project, t: TextItem): void {
  if (typeof t.text !== "string" || !t.text.trim()) throw new ReelError("bad_text", "Text is empty.", "To have no text, just don't call add_text.");
  if (t.text.length > MAX_TEXT_CHARS)
    throw new ReelError("text_too_long", `Text is ${t.text.length} characters; the limit is ${MAX_TEXT_CHARS}.`, "Shorten it, or split it into several texts shown one after another.");
  if (!(t.style in STYLES)) throw new ReelError("bad_style", `Unknown style ${JSON.stringify(t.style)}.`, `Use ${Object.keys(STYLES).join(", ")}.`);
  if (t.origin !== "user" && t.origin !== "agent") throw new ReelError("bad_origin", "origin must be 'user' or 'agent'.");
  const pos = t.position;
  if (typeof pos === "object" ? !(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) : !["top", "center", "lower", "bottom"].includes(pos))
    throw new ReelError("bad_position", `Unknown text position ${JSON.stringify(pos)}.`, "Use top, center, lower, bottom or {x, y} in reel pixels.");
  if (t.color !== undefined) textColor(t.color, "white");
  const lay = layoutText(p.aspect, p.width, p.height, t); // throws unsupported_characters
  if (!lay.fits) throw new ReelError("text_too_long", "This text doesn't fit on screen in this style even at the smallest size.", "Shorten it or use a smaller style (label or caption).");
  checkAnchor(p, t.at);
  if (t.until !== undefined) {
    checkAnchor(p, t.until);
    const tl = timeline(p);
    const a = tl.resolve(t.at), b = tl.resolve(t.until);
    if (a !== null && b !== null && b <= a)
      throw new ReelError("bad_time", `until (reel ${b}s) must be after at (reel ${a}s).`, "Set until later than at, or leave it out to show the text until the end of its clip.");
  }
}

export function addText(p: Project, a: Omit<TextItem, "id">): TextItem {
  const t: TextItem = { id: newId("t"), ...a, text: typeof a.text === "string" ? a.text.trim() : a.text };
  validateText(p, t);
  p.texts.push(t);
  save(p);
  return t;
}

/** Finds which project and list an item id belongs to. */
function locate(id: string): { p: Project; kind: Kind; index: number } {
  for (const p of Object.values(projects)) {
    let i = p.clips.findIndex((c) => c.id === id);
    if (i >= 0) return { p, kind: "clip", index: i };
    i = p.audio.findIndex((c) => c.id === id);
    if (i >= 0) return { p, kind: "audio", index: i };
    i = p.effects.findIndex((c) => c.id === id);
    if (i >= 0) return { p, kind: "effect", index: i };
    i = p.texts.findIndex((c) => c.id === id);
    if (i >= 0) return { p, kind: "text", index: i };
    if (p.music?.id === id) return { p, kind: "music", index: 0 };
  }
  throw new ReelError("not_found", `No clip, audio, effect, text or music with id ${id}.`, "get_project lists every item id.");
}

type Kind = "clip" | "audio" | "effect" | "text" | "music";

/** Fields update_item may change, per kind. Optional ones can be cleared with null. */
export const EDITABLE: Record<Kind, { fields: string[]; optional: string[] }> = {
  clip: { fields: ["src_in", "src_out", "speed", "layout", "crop", "keep_audio", "audio_gain", "blur", "position"], optional: ["crop"] },
  audio: { fields: ["media_id", "src_in", "src_out", "at", "gain"], optional: [] },
  effect: { fields: ["type", "at", "duration", "strength"], optional: ["duration", "strength"] },
  text: { fields: ["text", "at", "until", "position", "style", "color", "origin"], optional: ["until", "color"] },
  music: { fields: ["media_id", "align", "volume", "ducking", "duck_db", "fade_in", "fade_out"], optional: [] },
};

const TIME_FIELDS = ["src_in", "src_out"];

export function updateItem(id: string, changes: Record<string, unknown>): { project: Project; kind: string; item: unknown } {
  const { p, kind, index } = locate(id);
  const allowed = EDITABLE[kind];
  const unknown = Object.keys(changes).filter((k) => !allowed.fields.includes(k));
  if (unknown.length)
    throw new ReelError("bad_change", `A ${kind} has no field ${unknown.map((k) => JSON.stringify(k)).join(", ")}.`, `A ${kind} can change: ${allowed.fields.join(", ")}.`);
  const list = kind === "clip" ? p.clips : kind === "audio" ? p.audio : kind === "effect" ? p.effects : kind === "text" ? p.texts : null;
  const before = (list ? list[index] : p.music!) as unknown as Record<string, unknown>;
  const next: Record<string, unknown> = { ...before };
  for (const [k, v] of Object.entries(changes)) {
    if (kind === "clip" && k === "position") continue; // a clip's position is its place in the order, handled below
    if (v === null) {
      if (!allowed.optional.includes(k)) throw new ReelError("bad_change", `${k} can't be cleared.`, `Only ${allowed.optional.join(", ") || "no fields"} can be set to null.`);
      delete next[k];
    } else next[k] = TIME_FIELDS.includes(k) ? parseTime(v as Time) : v;
  }
  if (kind === "text" && typeof next.text === "string") next.text = next.text.trim();
  if (kind === "clip") validateClip(next as unknown as Clip);
  if (kind === "audio") validateAudio(p, next as unknown as AudioItem);
  if (kind === "effect") validateEffect(p, next as unknown as Effect);
  if (kind === "text") validateText(p, next as unknown as TextItem);
  if (kind === "music") validateMusic(p, next as unknown as Music);
  if (list) {
    (list as unknown[])[index] = next;
    if (kind === "clip" && "position" in changes) {
      const to = checkPosition(changes.position, p.clips.length - 1);
      const [c] = p.clips.splice(index, 1);
      p.clips.splice(to, 0, c);
    }
  } else p.music = next as unknown as Music;
  save(p);
  return { project: p, kind, item: next };
}

export function removeItem(id: string): { project: Project; kind: string } {
  const { p, kind, index } = locate(id);
  if (kind === "clip") p.clips.splice(index, 1);
  else if (kind === "audio") p.audio.splice(index, 1);
  else if (kind === "effect") p.effects.splice(index, 1);
  else if (kind === "text") p.texts.splice(index, 1);
  else p.music = undefined;
  save(p);
  return { project: p, kind };
}

// ---------- timeline ----------

export interface Timeline {
  total: number;
  clips: (Clip & { reel_start: number; reel_end: number; frames: number })[];
  resolve: (a: Anchor) => number | null;
  /** Clips that contain a source anchor (more than one means the anchor is ambiguous). */
  matches: (a: Anchor) => string[];
}

/**
 * Reel times are counted in whole frames: each clip lasts round(length / speed * fps) frames and is rendered with
 * exactly that many, so reported times match the rendered file (no drift from per-clip rounding).
 */
export function timeline(p: Project): Timeline {
  const fps = p.fps;
  let f = 0;
  const clips = p.clips.map((c) => {
    const frames = Math.max(1, Math.round(((c.src_out - c.src_in) / c.speed) * fps));
    const r = { ...c, frames, reel_start: round(f / fps), reel_end: round((f + frames) / fps) };
    f += frames;
    return r;
  });
  const inside = (c: (typeof clips)[number], media: string, st: number) => c.media_id === media && st >= c.src_in - 1e-6 && st <= c.src_out + 1e-6;
  const matches = (a: Anchor): string[] => {
    if (typeof a !== "object") return [];
    const st = parseTime(a.src_t);
    return clips.filter((c) => inside(c, a.media_id, st)).map((c) => c.id);
  };
  const resolve = (a: Anchor): number | null => {
    if (typeof a !== "object") return parseTime(a);
    const st = parseTime(a.src_t);
    const c = a.clip_id ? clips.find((c) => c.id === a.clip_id && inside(c, a.media_id, st)) : clips.find((c) => inside(c, a.media_id, st));
    return c ? round(Math.min(c.reel_end, c.reel_start + (st - c.src_in) / c.speed)) : null;
  };
  return { total: round(f / fps), clips, resolve, matches };
}

/** Crop window size in source pixels for a clip's layout (square_blur in a 1:1 reel is the same as fill). */
export function cropBox(p: Project, c: Clip): { w: number; h: number; srcW: number; srcH: number } {
  const v = getMedia(c.media_id).video!;
  const r = c.layout === "fill" ? p.width / p.height : 1;
  if (c.layout === "fit_blur") return { w: v.width, h: v.height, srcW: v.width, srcH: v.height };
  if (v.width / v.height > r) return { w: Math.round((v.height * r) / 2) * 2, h: v.height, srcW: v.width, srcH: v.height };
  return { w: v.width, h: Math.round(v.width / r / 2) * 2, srcW: v.width, srcH: v.height };
}

// UI-safe zones for 9:16 (TikTok/Instagram buttons on the right, caption and bar at the bottom).
const UNSAFE_9_16 = { bottom: 1650, top: 140 };

export function warnings(p: Project, tl = timeline(p)): string[] {
  const w: string[] = [];
  if (!p.clips.length) w.push("No clips yet.");
  if (tl.total > p.max_seconds) w.push(`The reel is ${tl.total}s, over max_seconds (${p.max_seconds}). Trim or speed up clips.`);
  for (const c of tl.clips) {
    const box = cropBox(p, c);
    const maxX = box.srcW - box.w;
    const xs = typeof c.crop === "number" ? [c.crop] : Array.isArray(c.crop) ? c.crop.map((k) => k[1]) : [];
    if (xs.some((x) => x < 0 || x > maxX)) w.push(`Clip ${c.id}: crop x must be 0–${maxX} for this layout; values outside are clamped, so the framing may not be what you meant.`);
    if (Array.isArray(c.crop) && c.crop[c.crop.length - 1][0] > c.src_out - c.src_in + 0.01) w.push(`Clip ${c.id}: crop keyframes go past the clip's length (${round(c.src_out - c.src_in, 2)}s of source).`);
    if (c.keep_audio && !getMedia(c.media_id).audio) w.push(`Clip ${c.id}: keep_audio is on but the source has no audio.`);
  }
  const anchors: [string, Anchor | undefined][] = [
    ...p.audio.map((a) => [a.id, a.at] as [string, Anchor]),
    ...p.effects.map((e) => [e.id, e.at] as [string, Anchor]),
    ...p.texts.flatMap((t) => [[t.id, t.at], [t.id, t.until]] as [string, Anchor | undefined][]),
  ];
  if (p.music && "song_t" in p.music.align) anchors.push([p.music.id, p.music.align.at]);
  for (const [id, a] of anchors) {
    if (a === undefined) continue;
    const r = tl.resolve(a);
    if (r === null) w.push(`${id}: the source moment ${JSON.stringify(a)} isn't inside ${typeof a === "object" && a.clip_id ? `clip ${a.clip_id}` : "any clip"}, so it's ignored.`);
    else if (r > tl.total + 0.01) w.push(`${id}: reel time ${r}s is after the end of the reel (${tl.total}s).`);
    const m = tl.matches(a);
    if (typeof a === "object" && !a.clip_id && m.length > 1)
      w.push(`${id}: the source moment is in clips ${m.join(", ")}; it uses the first (${m[0]}). Add clip_id to the anchor to pick another.`);
  }
  for (const t of p.texts) {
    const a = tl.resolve(t.at);
    const b = t.until !== undefined ? tl.resolve(t.until) : null;
    if (a !== null && b !== null && b <= a) w.push(`Text ${t.id}: until (reel ${b}s) is not after at (reel ${a}s), so it never shows.`);
    if (typeof t.position === "object") {
      const { x, y } = t.position;
      if (x < 0 || x > p.width || y < 0 || y > p.height) w.push(`Text ${t.id}: {x: ${x}, y: ${y}} is outside the ${p.width}×${p.height} frame.`);
      else if (p.aspect === "9:16" && (y > UNSAFE_9_16.bottom || y < UNSAFE_9_16.top))
        w.push(`Text ${t.id}: y=${y} is under the app's buttons or captions; keep y between ${UNSAFE_9_16.top} and ${UNSAFE_9_16.bottom}.`);
    }
  }
  if (p.music) {
    const m = getMedia(p.music.media_id);
    const start = musicStart(p, tl);
    if (start !== null && start >= m.duration) w.push("The song is already over when the reel starts, so there is no music.");
    else if (start !== null && start + tl.total > m.duration) w.push(`The song ends ${round(start + tl.total - m.duration, 1)}s before the reel does.`);
  }
  return w;
}

/** Song time that plays at reel time 0 (may be negative: the song then starts later). */
export function musicStart(p: Project, tl = timeline(p)): number | null {
  if (!p.music) return null;
  const al = p.music.align;
  if ("song_start" in al) return parseTime(al.song_start);
  const r = tl.resolve(al.at);
  return r === null ? null : round(parseTime(al.song_t) - r);
}

export function projectView(p: Project): Record<string, unknown> {
  const tl = timeline(p);
  const at = (a: Anchor | undefined) => (a === undefined ? undefined : tl.resolve(a));
  return {
    project_id: p.id,
    aspect: p.aspect,
    size: `${p.width}x${p.height}`,
    fps: p.fps,
    max_seconds: p.max_seconds,
    total_s: tl.total,
    clips: tl.clips.map((c, i) => {
      const box = cropBox(p, c);
      return { index: i, ...c, crop_window: c.layout === "fit_blur" ? null : { w: box.w, h: box.h, max_x: box.srcW - box.w } };
    }),
    music: p.music ? { ...p.music, song_at_reel_0: musicStart(p, tl) } : null,
    audio: p.audio.map((a) => ({ ...a, reel_at: at(a.at), reel_end: at(a.at) === null ? null : round(at(a.at)! + a.src_out - a.src_in) })),
    effects: p.effects.map((e) => ({ ...e, reel_at: at(e.at) })),
    texts: p.texts.map((t) => ({ ...t, reel_at: at(t.at), reel_until: at(t.until) })),
    warnings: warnings(p, tl),
  };
}
