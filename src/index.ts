#!/usr/bin/env node
/** reelfoot MCP server: tools an agent uses to edit a video plus a song into a short vertical reel. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { installAll, status } from "./components.js";
import { DEFAULT_SHOT_THRESHOLD, analyzeMusic, detectShots, look } from "./inspect.js";
import { cancelJob, jobView, runJob, waitJob } from "./jobs.js";
import { addLocal, addUrl, isUrl, mediaView } from "./media.js";
import {
  addAudio, addClip, addEffect, addText, createProject, getProject, projectView, removeItem, setMusic, timeline, updateItem,
} from "./project.js";
import { checkOutput, preview, render } from "./render.js";
import { search, transcribe } from "./transcribe.js";
import { ReelError, parseTime } from "./util.js";

const VERSION = "0.1.0";

const INSTRUCTIONS = `reelfoot edits videos into short reels (9:16 by default, or 1:1). You are the editor: you find the moment, choose shots, crops and music timing, and write any on-screen text. The server only reports facts and does exactly what you ask.

Typical flow:
1. add_media for the video (a local path or a link to any site) and for the song.
2. Find the moment: check the description and chapters from add_media; transcribe(query=...) to find names or phrases; look() for contact sheets and frames; detect_shots for cuts and replays; analyze_music for tempo and drops.
3. create_project, then add_clip for each shot in order. Use look(grid=true) to choose crop x positions in source pixels.
4. set_music, usually aligning a song drop (song_t) to the key moment ({media_id, src_t}). Optional: add_audio for commentary lines, add_effect (flash, zoom_punch).
5. Text is optional and has three modes: no text (don't call add_text), the user's own words (origin "user"), or lines you write (origin "agent"). Ask the user which they want if it isn't clear.
6. get_project to check warnings, preview to see frames, then render.

Times: src_* = source video time, song_* = music time, reel_* = finished reel time. Seconds (370.3) or "m:ss.s" ("6:10.3"). Anchors like {media_id, src_t} follow the clips when you reorder or trim them; add clip_id when the same source moment is in two clips (e.g. a slow-motion repeat). Reel times are whole frames (30 fps) and match the rendered file exactly.
Framing: crop x is the left edge of the crop window in source pixels. For a 1920x1080 source the window is 608 px wide for fill in 9:16, and 1080 px wide for square_blur and for every layout in 1:1 (square_blur in 1:1 is the same as fill). get_project shows each clip's crop_window {w, h, max_x}. In 9:16 square_blur puts the square at reel y 420–1500; text at "lower" (y 1300) sits over its bottom edge, "bottom" (y 1520) is below it.
Long tools (downloads, transcription, look over long ranges, detect_shots, preview, render) wait up to ~50 s, then return a job_id; poll job_status(job_id, wait_s up to 55).
Reels never include a progress bar or timeline tracker. The user is responsible for having the right to use the footage and music.`;

const server = new McpServer({ name: "reelfoot", version: VERSION }, { instructions: INSTRUCTIONS });

// ---------- helpers ----------

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Result = { content: Content[]; isError?: boolean };

const json = (o: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(o, null, 1) }] });

function fail(e: unknown): Result {
  const err = e instanceof ReelError ? e : new ReelError("internal_error", e instanceof Error ? e.message : String(e));
  if (!(e instanceof ReelError)) console.error(e);
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: err.code, message: err.message, fix: err.fix } }, null, 1) }] };
}

/** Turns a job's result into MCP content (images go back as images). */
function resultContent(r: unknown): Content[] {
  if (r && typeof r === "object" && "image" in r && Buffer.isBuffer((r as { image: unknown }).image)) {
    const { image, ...rest } = r as { image: Buffer } & Record<string, unknown>;
    const keys = Object.keys(rest);
    const text = keys.length === 1 && keys[0] === "text" ? String(rest.text) : JSON.stringify(rest, null, 1);
    return [{ type: "image", data: image.toString("base64"), mimeType: "image/jpeg" }, { type: "text", text }];
  }
  return [{ type: "text", text: JSON.stringify(r, null, 1) }];
}

async function asJob(kind: string, fn: Parameters<typeof runJob>[1], waitS?: number): Promise<Result> {
  const { job, finished } = await runJob(kind, fn, waitS);
  const v = jobView(job);
  if (finished && job.state === "done") return { content: resultContent(job.result) };
  if (finished && job.state === "failed") return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: v.error }, null, 1) }] };
  return json({ ...v, note: "Still running. Call job_status with this job_id (wait_s up to 55) until state is done." });
}

function tool<S extends z.ZodRawShape>(name: string, title: string, description: string, shape: S, fn: (a: z.infer<z.ZodObject<S>>) => Promise<Result>, readOnly = false) {
  server.registerTool(
    name,
    { title, description, inputSchema: shape, annotations: { readOnlyHint: readOnly, openWorldHint: name === "add_media" } },
    (async (a: z.infer<z.ZodObject<S>>) => {
      try {
        return await fn(a);
      } catch (e) {
        return fail(e);
      }
    }) as never,
  );
}

const Time = z.union([z.number(), z.string()]).describe('Seconds (370.3) or "m:ss.s" ("6:10.3")');
const Anchor = z
  .union([Time, z.object({ media_id: z.string(), src_t: Time, clip_id: z.string().optional() })])
  .describe("A reel time, or a source moment {media_id, src_t} that follows the clips when they move. Add clip_id if that moment is in more than one clip (otherwise the first is used).");
const Region = z.object({ x: z.number().int(), y: z.number().int(), w: z.number().int(), h: z.number().int() }).describe("Rectangle in source pixels");
const Crop = z
  .union([
    z.number(),
    z.array(z.tuple([z.number(), z.number()])),
    z.object({ auto: z.enum(["ball", "person"]), near: z.any().optional() }),
  ])
  .describe("Left edge x of the crop window in source pixels: a number, or keyframes [[t, x], ...] with t = seconds of SOURCE time after src_in, also on slowed clips (on a clip at speed 0.5, t = 2 is 4 s into that clip in the reel). {auto} tracking is not available yet. Omit to centre.");

// ---------- setup and media ----------

tool("setup_status", "Setup status", "Lists reelfoot's components (ffmpeg, yt-dlp, font, speech model) and whether each is installed. install=true downloads missing ones now; otherwise they download automatically when first needed.", { install: z.boolean().optional() }, async (a) => {
  if (a.install) {
    const r = await asJob("install", async (ctx) => { await installAll(ctx.progress); return { components: await status() }; });
    return r;
  }
  return json({ version: VERSION, components: await status() });
}, true);

tool(
  "add_media",
  "Add a video or song",
  "Registers a video or audio file for editing. `source` is a local path or a link to a video on almost any site (YouTube, X, Reddit, Twitch, Google Drive, Dropbox, direct .mp4 links, and ~1,700 more). Returns media_id, duration, resolution, and for links the title, description and chapters (often enough to find the moment). Errors are typed: login_required (retry with cookies_from_browser, e.g. 'firefox'), drm_protected, geo_blocked, not_found, unsupported_site, too_large.",
  {
    source: z.string().describe("Local file path or http(s) link"),
    max_height: z.number().int().min(144).max(2160).default(1080).describe("For links: highest video resolution to download"),
    cookies_from_browser: z.string().optional().describe("For links that need a login: browser to read cookies from (firefox, edge, safari, brave, chrome). Used once, never stored. Chrome on Windows can't be read."),
    cookies_file: z.string().optional().describe("For links that need a login: path to a Netscape cookies.txt file"),
  },
  async (a) => {
    if (!isUrl(a.source)) return json(mediaView(await addLocal(a.source)));
    return asJob("download", async (ctx) => mediaView(await addUrl(a.source.trim(), a, ctx)));
  },
);

// ---------- finding the moment ----------

tool(
  "transcribe",
  "Transcribe speech",
  "Speech to text with source timestamps (Whisper, on this computer). Cached per media. With `query`, returns the lines that match any of its words, tolerating misspelled names (e.g. 'Bellingham' finds 'Schupellingham'); hits that match more words rank first, and a line's neighbour within 8 s counts too. Typical recognition mistakes (looped or repeated lines, text after the end) are removed and counted in `dropped`. Names are often misheard, so confirm moments with look(). First run downloads the model (~250 MB for small); expect roughly half the video's length to transcribe, with progress every minute of video.",
  {
    media_id: z.string(),
    query: z.string().optional().describe("Names or phrases to find"),
    src_start: Time.optional(),
    src_end: Time.optional(),
    model: z.enum(["tiny", "base", "small"]).default("small"),
    language: z.string().optional().describe("e.g. 'english'; omit to auto-detect"),
  },
  async (a) =>
    asJob("transcribe", async (ctx) => {
      const tr = await transcribe(a.media_id, a.model, a.language, ctx);
      const s0 = a.src_start !== undefined ? parseTime(a.src_start) : -Infinity;
      const s1 = a.src_end !== undefined ? parseTime(a.src_end) : Infinity;
      const segs = tr.segments.filter((s) => s.src_end >= s0 && s.src_start <= s1);
      const info = { dropped: tr.dropped, note: tr.note };
      if (a.query) return { query: a.query, matches: search(segs, a.query), ...info };
      return { segments: segs.map((s) => ({ ...s, at: `${Math.floor(s.src_start / 60)}:${(s.src_start % 60).toFixed(1).padStart(4, "0")}` })), ...info };
    }),
  true,
);

tool(
  "look",
  "Look at frames",
  "Returns an image. One frame: give src_start only (up to 1280 px wide, time shown in a strip below the picture). Contact sheet: give src_start and src_end; one tile every `every_s` seconds (default: the range / 24, at least 0.5 s), at most 60 tiles, each labelled with its exact source time. `region` {x, y, w, h} zooms into part of the frame on single frames and contact sheets alike, e.g. to read a shirt name or the scoreboard. grid=true draws x positions in source pixels (the image is scaled; the labels are source pixels), for choosing crops. Sheets over long ranges can take a few minutes and may return a job_id.",
  { media_id: z.string(), src_start: Time, src_end: Time.optional(), every_s: z.number().positive().optional(), region: Region.optional(), grid: z.boolean().optional() },
  async (a) =>
    asJob("look", async (ctx) => look({ ...a, src_start: parseTime(a.src_start), src_end: a.src_end !== undefined ? parseTime(a.src_end) : undefined }, ctx)),
  true,
);

tool(
  "detect_shots",
  "Detect camera cuts",
  "Finds camera cuts between src_start and src_end, so clips can start on clean cuts and replays are easy to spot. Returns cuts (each a hard 'cut', exact to a frame, or an approximate 'dissolve'/wipe) and the shots between them. Start a clip at a shot's clean_in, not exactly on the cut, to avoid a frame of the previous shot or a half-dissolved frame. Short dissolves between similar shots can be missed; check replay boundaries with look(every_s=0.1).",
  { media_id: z.string(), src_start: Time, src_end: Time, threshold: z.number().min(0.03).max(0.9).default(DEFAULT_SHOT_THRESHOLD).describe("Lower finds more cuts (and more false ones)") },
  async (a) => asJob("detect_shots", async (ctx) => detectShots(a.media_id, parseTime(a.src_start), parseTime(a.src_end), a.threshold, ctx)),
  true,
);

tool(
  "analyze_music",
  "Analyze music",
  "Tempo, beat grid, loudness over time, drops and accents. has_drop and verdict say in plain words whether the song has a real drop: a place where the music, already playing, gets at least 6 dB louder (a quiet build-up or breakdown, then a loud section). drops lists them with song_t and rise_db; land the key moment on one with set_music. Many songs have no drop (equally loud throughout); then drops is empty and accents lists the strongest hits on the beat. Landing on an accent is in time but gives no lift in energy, so tell the user the song has no drop and let them choose: keep it and land on an accent, or pick another song.",
  { media_id: z.string() },
  async (a) => asJob("analyze_music", async (ctx) => analyzeMusic(a.media_id, ctx)),
  true,
);

// ---------- building the reel ----------

tool(
  "create_project",
  "Create a reel project",
  "Starts a new reel. aspect '9:16' (1080x1920, default) or '1:1' (1080x1080). Returns project_id.",
  { aspect: z.enum(["9:16", "1:1"]).default("9:16"), max_seconds: z.number().positive().max(600).default(30) },
  async (a) => json(projectView(createProject(a.aspect, a.max_seconds))),
);

tool(
  "add_clip",
  "Add a clip",
  "Adds a shot to the end of the reel (or at `position`). layout: 'fill' = crop to fill the whole frame (close-ups; for a 1920x1080 source the crop window is 608 px wide in 9:16, 1080 px in 1:1); 'square_blur' = a 1080x1080 window shown as a square over a blurred copy (wide shots, keeps more of the play; in 1:1 it is the same as fill); 'fit_blur' = the whole frame over blur, no crop. speed 0.25–4; below 1 is slow motion. keep_audio keeps the clip's own sound (commentary, crowd). blur hides source areas such as a scoreboard the crop cuts in half. Returns the clip with its reel times and crop_window {w, h, max_x}.",
  {
    project_id: z.string(),
    media_id: z.string(),
    src_in: Time,
    src_out: Time,
    speed: z.number().default(1).describe("0.25–4; 0.5–0.75 for slow motion"),
    layout: z.enum(["fill", "square_blur", "fit_blur"]),
    crop: Crop.optional(),
    keep_audio: z.boolean().default(false),
    audio_gain: z.number().min(0).max(4).default(1),
    blur: z.array(Region).optional(),
    position: z.number().optional().describe("0-based index; omit to append"),
  },
  async (a) => {
    const p = getProject(a.project_id);
    const c = addClip(p, a);
    const v = projectView(p);
    return json({ clip: (v.clips as { id: string }[]).find((x) => x.id === c.id), total_s: v.total_s, warnings: v.warnings });
  },
);

tool(
  "set_music",
  "Set the music",
  "Sets (or replaces) the background song. align {song_t, at} makes a song moment (e.g. a drop from analyze_music) land on a reel or source moment (e.g. {media_id, src_t} of the goal); align {song_start} just starts the song at that song time. Song times must be inside the song. ducking lowers the music automatically under add_audio lines and kept clip audio. preview has no audio, so check the timing with get_project (music.song_at_reel_0) and in the final render.",
  {
    project_id: z.string(),
    media_id: z.string(),
    align: z
      .union([z.object({ song_t: Time, at: Anchor }), z.object({ song_start: Time })])
      .describe('Either {song_t, at}: song time song_t (e.g. a drop or accent from analyze_music) plays at `at`, e.g. {song_t: 156.31, at: {media_id: "m_…", src_t: "6:10.3"}}; or {song_start}: the song time that plays at reel 0, e.g. {song_start: 0}.'),
    volume: z.number().min(0).max(4).default(1),
    ducking: z.boolean().default(true),
    duck_db: z.number().min(-30).max(0).default(-8),
    fade_in: z.number().min(0).max(5).default(0.25),
    fade_out: z.number().min(0).max(10).default(1.3),
  },
  async (a) => {
    const p = getProject(a.project_id);
    const { project_id: _p, ...rest } = a;
    setMusic(p, rest);
    const v = projectView(p);
    return json({ music: v.music, warnings: v.warnings });
  },
);

tool(
  "add_audio",
  "Add an audio clip",
  "Places a piece of audio from any media (e.g. a commentary line from the source video) at a reel time or source moment. The music ducks under it if ducking is on.",
  { project_id: z.string(), media_id: z.string(), src_in: Time, src_out: Time, at: Anchor, gain: z.number().min(0).max(4).default(1) },
  async (a) => {
    const p = getProject(a.project_id);
    const it = addAudio(p, a);
    const v = projectView(p);
    return json({ audio: (v.audio as { id: string }[]).find((x) => x.id === it.id), warnings: v.warnings });
  },
);

tool(
  "add_effect",
  "Add an effect",
  "Adds an effect at a reel time or source moment. flash = a white flash (default 0.3 s); zoom_punch = a quick zoom-in that settles (default 0.5 s). strength scales it (1 = default).",
  { project_id: z.string(), type: z.enum(["flash", "zoom_punch"]), at: Anchor, duration: z.number().min(0.05).max(3).optional(), strength: z.number().min(0.1).max(3).optional() },
  async (a) => {
    const p = getProject(a.project_id);
    const { project_id: _p, ...rest } = a;
    const fx = addEffect(p, rest);
    const v = projectView(p);
    return json({ effect: (v.effects as { id: string }[]).find((x) => x.id === fx.id), warnings: v.warnings });
  },
);

tool(
  "add_text",
  "Add on-screen text (optional)",
  "Optional. Never call it if the user wants no text. Use the user's exact words with origin 'user', or lines you wrote with origin 'agent' (origin is recorded, never shown). Text is drawn in capitals (so 'x4' shows as 'X4') in a heavy condensed font with a black outline, and fades in over 0.12 s. Latin, Cyrillic and Greek letters work; emoji and Chinese/Japanese/Korean/Arabic/Hebrew script are rejected. Up to 200 characters; long text wraps onto up to 4 lines, shrinking if needed, and is rejected if it can't fit. style: hook (92 px), label (58), big (150, yellow), caption (66), cta (96, yellow); sizes are 80% in 1:1. position: top, center, lower, bottom (all clear of the app buttons; in 9:16 square_blur clips 'lower' overlaps the bottom of the square, 'bottom' is below it) or {x, y} (x = centre of the text, y = top, reel pixels). Shows from `at` until `until` (default: the end of the clip it starts in).",
  {
    project_id: z.string(),
    text: z.string(),
    at: Anchor,
    until: Anchor.optional(),
    position: z.union([z.enum(["top", "center", "lower", "bottom"]), z.object({ x: z.number(), y: z.number() })]).default("top"),
    style: z.enum(["hook", "label", "big", "caption", "cta"]).default("caption"),
    color: z.string().optional().describe("white, yellow, black, red, green, blue or #RRGGBB; default from style"),
    origin: z.enum(["user", "agent"]),
  },
  async (a) => {
    const p = getProject(a.project_id);
    const { project_id: _p, ...rest } = a;
    const t = addText(p, rest);
    const v = projectView(p);
    return json({ text: (v.texts as { id: string }[]).find((x) => x.id === t.id), warnings: v.warnings });
  },
);

tool(
  "update_item",
  "Change an item",
  "Changes any clip, audio, effect, text or music by id; fields you don't name keep their values. Fields: clip — src_in, src_out, speed, layout, crop, keep_audio, audio_gain, blur, position (its place in the order, 0-based); audio — media_id, src_in, src_out, at, gain; effect — type, at, duration, strength; text — text, at, until, position (top/center/lower/bottom or {x, y}), style, color, origin; music — media_id, align, volume, ducking, duck_db, fade_in, fade_out. Set an optional field (crop, until, color, duration, strength) to null to clear it. Unknown fields are rejected. Reel times of later clips update automatically.",
  { id: z.string(), changes: z.record(z.string(), z.any()) },
  async (a) => {
    const r = updateItem(a.id, a.changes);
    return json({ kind: r.kind, item: r.item, total_s: timeline(r.project).total, warnings: projectView(r.project).warnings });
  },
);

tool("remove_item", "Remove an item", "Removes any clip, audio, effect, text or music by id.", { id: z.string() }, async (a) => {
  const r = removeItem(a.id);
  return json({ removed: a.id, kind: r.kind, total_s: timeline(r.project).total, warnings: projectView(r.project).warnings });
});

tool("get_project", "Get the project", "The whole edit: every clip, audio, effect and text with ids and reel times, the music alignment, total length and warnings (too long, crop outside the frame, a moment no clip covers, text under the app buttons).", { project_id: z.string() }, async (a) => json(projectView(getProject(a.project_id))), true);

// ---------- output ----------

tool(
  "preview",
  "Preview the reel",
  "Renders a quick low-res version (no audio) and returns one image of frames every `every_s` seconds, each labelled with its exact reel time, so you can check framing, text and effects before the full render. Cuts in the preview are where get_project says they are.",
  { project_id: z.string(), every_s: z.number().min(0.25).max(10).default(1) },
  async (a) => {
    const p = getProject(a.project_id);
    return asJob("preview", async (ctx) => preview(p, a.every_s, ctx));
  },
  true,
);

tool(
  "render",
  "Render the reel",
  "Full-quality render to an .mp4 (H.264, AAC, loudness −14 LUFS, ready for TikTok, Reels and Shorts). Returns the output path when done, or a job_id to poll. An existing file is only replaced with overwrite=true. The file appears only when the render succeeds; a failed or cancelled render leaves nothing behind.",
  {
    project_id: z.string(),
    output_path: z.string().describe("Where to save the .mp4 (must be in an allowed folder)"),
    overwrite: z.boolean().default(false).describe("Replace the file if it already exists"),
  },
  async (a) => {
    const p = getProject(a.project_id);
    const out = checkOutput(a.output_path, a.overwrite);
    return asJob("render", async (ctx) => render(p, out, ctx));
  },
);

tool(
  "job_status",
  "Job status",
  "Progress, result or error of a long-running job. wait_s waits up to that many seconds (max 55) for it to finish. cancel=true stops it and waits for it to stop (state 'cancelled'); a cancelled render leaves no file.",
  { job_id: z.string(), wait_s: z.number().min(0).max(55).default(20), cancel: z.boolean().optional() },
  async (a) => {
    if (a.cancel) return json(jobView(await cancelJob(a.job_id)));
    const job = await waitJob(a.job_id, a.wait_s);
    const v = jobView(job);
    if (job.state === "done") return { content: resultContent(job.result) };
    if (job.state === "failed") return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: v.error }, null, 1) }] };
    return json(v);
  },
  true,
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`reelfoot ${VERSION} running on stdio`);
