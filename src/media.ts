import fs from "node:fs";
import path from "node:path";
import { need, ownsYtdlp, updateYtdlp } from "./components.js";
import type { JobCtx } from "./jobs.js";
import { DIRS, ReelError, checkAllowed, newId, readJson, round, run, writeJson } from "./util.js";

export interface Media {
  id: string;
  path: string;
  source: string; // original path or URL
  duration: number;
  video: { width: number; height: number; fps: number; codec: string } | null;
  audio: { sample_rate: number; channels: string; codec: string } | null;
  title?: string;
  description?: string;
  chapters?: { start: number; end: number; title: string }[];
  uploader?: string;
  key: string; // cache key
}

const FILE = path.join(DIRS.state, "media.json");
let store: Record<string, Media> = readJson(FILE, {});
const save = () => writeJson(FILE, store);

export function getMedia(id: string): Media {
  const m = store[id];
  if (!m) throw new ReelError("not_found", `No media ${id}.`, "Call add_media first and use the media_id it returns.");
  if (!fs.existsSync(m.path)) throw new ReelError("not_found", `The file for ${id} is gone: ${m.path}.`, "Call add_media again.");
  return m;
}

export function mediaView(m: Media): Record<string, unknown> {
  return {
    media_id: m.id,
    path: m.path,
    source: m.source,
    duration_s: m.duration,
    video: m.video,
    audio: m.audio,
    title: m.title,
    uploader: m.uploader,
    description: m.description ? m.description.slice(0, 1500) : undefined,
    chapters: m.chapters?.length ? m.chapters : undefined,
  };
}

/** Reads duration and stream info from ffmpeg's banner (avoids needing ffprobe). */
export async function probe(file: string): Promise<Pick<Media, "duration" | "video" | "audio">> {
  const ffmpeg = await need("ffmpeg");
  const r = await run(ffmpeg, ["-hide_banner", "-i", file]);
  const err = r.stderr;
  const d = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!d) throw new ReelError("unreadable_media", `ffmpeg can't read ${file}.`, "Check that it's a video or audio file.");
  const duration = round(+d[1] * 3600 + +d[2] * 60 + +d[3], 3);
  let video: Media["video"] = null;
  let audio: Media["audio"] = null;
  for (const line of err.split(/\r?\n/)) {
    if (!video && /Stream #.*Video:/.test(line) && !/attached pic/.test(line)) {
      const size = line.match(/,\s*(\d{2,5})x(\d{2,5})/);
      const fps = line.match(/([\d.]+)\s*fps/) || line.match(/([\d.]+)\s*tbr/);
      const codec = line.match(/Video:\s*(\w+)/);
      if (size) video = { width: +size[1], height: +size[2], fps: fps ? +fps[1] : 30, codec: codec?.[1] ?? "?" };
    }
    if (!audio && /Stream #.*Audio:/.test(line)) {
      const sr = line.match(/(\d+)\s*Hz/);
      const codec = line.match(/Audio:\s*(\w+)/);
      const ch = line.match(/Hz,\s*([^,]+)/);
      audio = { sample_rate: sr ? +sr[1] : 0, channels: ch?.[1].trim() ?? "?", codec: codec?.[1] ?? "?" };
    }
  }
  return { duration, video, audio };
}

export async function addLocal(p: string): Promise<Media> {
  const abs = checkAllowed(p, "read");
  if (!fs.existsSync(abs)) throw new ReelError("not_found", `File not found: ${abs}.`, "Check the path (use the full path, e.g. C:/Users/me/Videos/match.mp4), or ask the user where the file is.");
  const st = fs.statSync(abs);
  const key = `file:${abs}:${st.size}:${st.mtimeMs}`;
  const cached = Object.values(store).find((m) => m.key === key);
  if (cached) return cached;
  const info = await probe(abs);
  const m: Media = { id: newId("m"), path: abs, source: abs, key, ...info };
  store[m.id] = m;
  save();
  return m;
}

export const isUrl = (s: string) => /^https?:\/\//i.test(s.trim());

const MAX_SECONDS = Number(process.env.REELFOOT_MAX_DOWNLOAD_S || 3 * 3600);
const MAX_SIZE = process.env.REELFOOT_MAX_DOWNLOAD_SIZE || "2G";

/** Maps yt-dlp's error text to a typed error with a fix the agent can tell the user. */
export function classifyYtdlpError(stderr: string): ReelError {
  const t = stderr.toLowerCase();
  const last = stderr.trim().split(/\r?\n/).filter((l) => /error/i.test(l)).pop() ?? stderr.trim().split(/\r?\n/).pop() ?? "";
  const msg = last.replace(/^ERROR:\s*/, "").slice(0, 400);
  if (t.includes("drm")) return new ReelError("drm_protected", `This video is DRM-protected and can't be downloaded: ${msg}`, "Ask the user for a local copy of the video they have the rights to use.");
  if (/(logged-in|log in|login|sign in|cookies|authentication|private video|members-only|confirm your age)/.test(t))
    return new ReelError("login_required", `This site needs a login for this video: ${msg}`, 'Retry with cookies_from_browser: "firefox" (the user must be signed in there), or a cookies_file. Chrome on Windows can\'t be read.');
  if (/(geo.?restrict|geo.?block|available in your country|in your region|from your location)/.test(t)) return new ReelError("geo_blocked", `This video is blocked in this country: ${msg}`, "Ask the user for a local copy.");
  if (t.includes("unsupported url")) return new ReelError("unsupported_site", `This link isn't a video page reelfoot can read: ${msg}`, "Ask for a direct link to the video page or file, or a local file.");
  if (t.includes("larger than max-filesize") || t.includes("too_long")) return new ReelError("too_large", `The video is too large: ${msg}`, `The limit is ${MAX_SIZE} and ${MAX_SECONDS / 3600} h. Ask for a shorter clip.`);
  if (/(404|not found|video unavailable|has been removed|does not exist)/.test(t)) return new ReelError("not_found", `The video wasn't found: ${msg}`, "Check the link.");
  return new ReelError("download_failed", `Download failed: ${msg}`, "Check the link, or ask the user for a local file.");
}

export interface UrlOpts {
  max_height: number;
  cookies_from_browser?: string;
  cookies_file?: string;
}

export async function addUrl(url: string, opts: UrlOpts, ctx: JobCtx): Promise<Media> {
  const key = `url:${url}:${opts.max_height}`;
  const cached = Object.values(store).find((m) => m.key === key && fs.existsSync(m.path));
  if (cached) return cached;

  ctx.progress("Preparing downloader");
  const ffmpeg = await need("ffmpeg", ctx.progress);
  const ytdlp = await need("yt-dlp", ctx.progress);
  const common = ["--no-playlist", "--no-warnings", "--js-runtimes", `node:${process.execPath}`, "--ffmpeg-location", ffmpeg];
  if (opts.cookies_from_browser) common.push("--cookies-from-browser", opts.cookies_from_browser);
  if (opts.cookies_file) common.push("--cookies", checkAllowed(opts.cookies_file, "read"));

  const attempt = async () => {
    ctx.progress("Reading video info");
    const info = await run(ytdlp, ["-J", ...common, url], { signal: ctx.signal, maxStdout: 50_000_000 });
    if (info.code !== 0) throw classifyYtdlpError(info.stderr);
    const meta = JSON.parse(info.stdout.toString());
    if (meta.duration && meta.duration > MAX_SECONDS)
      throw new ReelError("too_large", `The video is ${(meta.duration / 3600).toFixed(1)} h long.`, `The limit is ${MAX_SECONDS / 3600} h. Ask for a shorter video.`);

    const id = newId("m");
    const dir = path.join(DIRS.media, id);
    fs.mkdirSync(dir, { recursive: true });
    const h = opts.max_height;
    const args = [
      ...common,
      "-f", `bv*[height<=${h}]+ba/b[height<=${h}]/bv*+ba/b`,
      "-S", `res:${h},vcodec:h264,acodec:m4a`,
      "--merge-output-format", "mp4",
      "--max-filesize", MAX_SIZE,
      "--newline", "--progress",
      "-o", path.join(dir, "video.%(ext)s"),
      "--print", "after_move:filepath",
      url,
    ];
    const dl = await run(ytdlp, args, {
      signal: ctx.signal,
      onStdout: (s) => {
        const pct = s.match(/\[download\]\s+([\d.]+)%.*?of\s+~?\s*([\d.]+\w+)/);
        if (pct) ctx.progress(`Downloading: ${pct[1]}% of ${pct[2]}`, +pct[1] / 100);
      },
    });
    const out = dl.stdout.toString();
    if (dl.code !== 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw classifyYtdlpError(dl.stderr + "\n" + out);
    }
    const file = out.trim().split(/\r?\n/).filter((l) => l && fs.existsSync(l.trim())).pop()?.trim();
    if (!file) throw new ReelError("download_failed", "The download finished but no file was produced.");
    return { file, meta, id };
  };

  let got;
  try {
    got = await attempt();
  } catch (e) {
    const retryable = e instanceof ReelError && ["download_failed", "not_found", "unsupported_site"].includes(e.code);
    if (retryable && ownsYtdlp() && !ctx.signal.aborted) {
      ctx.progress("Updating yt-dlp and retrying");
      if (await updateYtdlp()) got = await attempt();
      else throw e;
    } else throw e;
  }
  ctx.progress("Reading the downloaded file");
  const info = await probe(got.file);
  const meta = got.meta;
  const m: Media = {
    id: got.id,
    path: got.file,
    source: url,
    key,
    ...info,
    title: meta.title,
    uploader: meta.uploader || meta.channel,
    description: meta.description,
    chapters: (meta.chapters || []).map((c: { start_time: number; end_time: number; title: string }) => ({ start: c.start_time, end: c.end_time, title: c.title })),
  };
  store[m.id] = m;
  save();
  return m;
}
