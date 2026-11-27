/**
 * Finds or downloads the external programs reelfoot needs (ffmpeg, yt-dlp).
 * Lookup order per program: env override -> reelfoot's own copy -> system PATH -> download on first use.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { DIRS, ReelError, run, runOk, sha256File } from "./util.js";

const EXE = process.platform === "win32" ? ".exe" : "";
const NO_SYSTEM = process.env.REELFOOT_NO_SYSTEM_BINARIES === "1";
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const FONT_DIR = path.join(PKG_ROOT, "assets", "fonts");
export const FONT_PATH = path.join(FONT_DIR, "Anton-Regular.ttf");

type Progress = (msg: string, fraction?: number) => void;

/**
 * Folders searched for system programs. Apps started from the macOS Dock or Finder (such as Claude Desktop) don't get
 * the shell's PATH, so Homebrew's and MacPorts' folders are added there explicitly.
 */
export function searchDirs(platform: NodeJS.Platform = process.platform, envPath = process.env.PATH || ""): string[] {
  const dirs = envPath.split(platform === "win32" ? ";" : ":").filter(Boolean);
  if (platform === "darwin") for (const d of ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]) if (!dirs.includes(d)) dirs.push(d);
  return dirs;
}

function onPath(name: string): string | null {
  if (NO_SYSTEM) return null;
  const dirs = searchDirs();
  for (const d of dirs) {
    const p = path.join(d, name + EXE);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* next */
    }
  }
  return null;
}

async function download(url: string, dest: string, progress?: Progress, label = "download"): Promise<void> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new ReelError("download_failed", `Downloading ${label} failed: HTTP ${res.status}.`, "Check the internet connection and try again.");
  const total = Number(res.headers.get("content-length")) || 0;
  const tmp = dest + ".part";
  const out = fs.createWriteStream(tmp);
  let got = 0;
  let lastReport = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    if (progress && Date.now() - lastReport > 500) {
      lastReport = Date.now();
      progress(`Downloading ${label}: ${(got / 1e6).toFixed(0)} MB${total ? ` of ${(total / 1e6).toFixed(0)} MB` : ""}`, total ? got / total : undefined);
    }
  }
  await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
  fs.renameSync(tmp, dest);
}

async function expectedSha(sumsUrl: string, assetName: string): Promise<string | null> {
  try {
    const txt = await (await fetch(sumsUrl, { redirect: "follow" })).text();
    for (const line of txt.split(/\r?\n/)) {
      const [hash, name] = line.trim().split(/\s+\*?/);
      if (name === assetName) return hash.toLowerCase();
    }
  } catch {
    /* no checksum available */
  }
  return null;
}

async function verify(file: string, sumsUrl: string | null, assetName: string): Promise<void> {
  if (!sumsUrl) return;
  const want = await expectedSha(sumsUrl, assetName);
  if (!want) throw new ReelError("checksum_missing", `No published checksum found for ${assetName}.`, "Try again later or install the program yourself.");
  const got = await sha256File(file);
  if (got !== want) {
    fs.rmSync(file, { force: true });
    throw new ReelError("checksum_mismatch", `Checksum mismatch for ${assetName}; the download was deleted.`, "Try again; if it keeps failing, install the program yourself.");
  }
}

// ---------- ffmpeg ----------

/**
 * Where to download ffmpeg from. Only builds with published checksums are used (BtbN for Windows and Linux).
 * There is no such build for macOS, so on a Mac reelfoot never downloads ffmpeg and asks for Homebrew's instead.
 */
export function ffmpegSource(platform: NodeJS.Platform = process.platform, arch = os.arch()): { url: string; asset: string; sums: string; kind: "zip" | "tarxz" } {
  const btbn = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/";
  if (platform === "win32") {
    const asset = `ffmpeg-master-latest-${arch === "arm64" ? "winarm64" : "win64"}-gpl.zip`;
    return { url: btbn + asset, asset, sums: btbn + "checksums.sha256", kind: "zip" };
  }
  if (platform === "linux") {
    const asset = `ffmpeg-master-latest-${arch === "arm64" ? "linuxarm64" : "linux64"}-gpl.tar.xz`;
    return { url: btbn + asset, asset, sums: btbn + "checksums.sha256", kind: "tarxz" };
  }
  if (platform === "darwin")
    throw new ReelError(
      "ffmpeg_missing",
      "ffmpeg isn't installed. On macOS reelfoot doesn't download it, because there is no macOS build with published checksums.",
      "Install it with Homebrew: run `brew install ffmpeg` in Terminal, then restart the assistant app. Or set REELFOOT_FFMPEG to the path of an ffmpeg binary.",
    );
  throw new ReelError("unsupported_platform", `No ffmpeg download for ${platform}.`, "Install ffmpeg yourself and set REELFOOT_FFMPEG to its path.");
}

function findFile(dir: string, name: string): string | null {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const f = findFile(p, name);
      if (f) return f;
    } else if (e.name === name) return p;
  }
  return null;
}

async function installFfmpeg(progress?: Progress): Promise<string> {
  const src = ffmpegSource();
  const target = path.join(DIRS.bin, "ffmpeg" + EXE);
  const tmpDir = fs.mkdtempSync(path.join(DIRS.cache, "ffmpeg-"));
  try {
    const archive = path.join(tmpDir, src.asset);
    await download(src.url, archive, progress, "ffmpeg");
    await verify(archive, src.sums, src.asset);
    progress?.("Unpacking ffmpeg");
    const unpack = path.join(tmpDir, "x");
    fs.mkdirSync(unpack);
    // On Windows use the built-in bsdtar (handles zip); a GNU tar from Git may be first on PATH and reads "C:" as a host.
    const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    await runOk(tar, [src.kind === "zip" ? "-xf" : "-xJf", archive, "-C", unpack]);
    const bin = findFile(unpack, "ffmpeg" + EXE);
    if (!bin) throw new ReelError("install_failed", "ffmpeg was not found inside the downloaded archive.");
    fs.copyFileSync(bin, target);
    if (process.platform !== "win32") fs.chmodSync(target, 0o755);
    return target;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------- yt-dlp ----------

function ytdlpAsset(): string {
  if (process.platform === "win32") return "yt-dlp.exe";
  if (process.platform === "darwin") return "yt-dlp_macos";
  if (process.platform === "linux") return os.arch() === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
  throw new ReelError("unsupported_platform", `No yt-dlp download for ${process.platform}.`);
}

async function installYtdlp(progress?: Progress): Promise<string> {
  const asset = ytdlpAsset();
  const base = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
  const target = path.join(DIRS.bin, "yt-dlp" + EXE);
  const tmp = path.join(DIRS.cache, asset);
  await download(base + asset, tmp, progress, "yt-dlp");
  await verify(tmp, base + "SHA2-256SUMS", asset);
  fs.renameSync(tmp, target);
  if (process.platform !== "win32") fs.chmodSync(target, 0o755);
  return target;
}

// ---------- resolution ----------

type Name = "ffmpeg" | "yt-dlp";
const ENV: Record<Name, string> = { ffmpeg: "REELFOOT_FFMPEG", "yt-dlp": "REELFOOT_YTDLP" };
const resolved: Partial<Record<Name, string>> = {};
const installing: Partial<Record<Name, Promise<string>>> = {};

function locate(name: Name): { path: string; source: "env" | "reelfoot" | "system" } | null {
  const env = process.env[ENV[name]];
  if (env && fs.existsSync(env)) return { path: env, source: "env" };
  const own = path.join(DIRS.bin, name + EXE);
  if (fs.existsSync(own)) return { path: own, source: "reelfoot" };
  const sys = onPath(name);
  if (sys) return { path: sys, source: "system" };
  return null;
}

/** Returns the program's path, downloading it on first use. */
export async function need(name: Name, progress?: Progress): Promise<string> {
  if (resolved[name]) return resolved[name]!;
  const found = locate(name);
  if (found) return (resolved[name] = found.path);
  if (!installing[name]) {
    installing[name] = (name === "ffmpeg" ? installFfmpeg(progress) : installYtdlp(progress)).finally(() => {
      delete installing[name];
    });
  }
  return (resolved[name] = await installing[name]!);
}

/** True when reelfoot manages this yt-dlp copy and may update it itself. */
export function ownsYtdlp(): boolean {
  return resolved["yt-dlp"] === path.join(DIRS.bin, "yt-dlp" + EXE);
}

export async function updateYtdlp(): Promise<boolean> {
  if (!ownsYtdlp()) return false;
  const r = await run(resolved["yt-dlp"]!, ["-U"]);
  return r.code === 0;
}

async function version(bin: string, args: string[]): Promise<string> {
  try {
    const r = await run(bin, args);
    return (r.stdout.toString() + r.stderr).trim().split(/\r?\n/)[0].slice(0, 80);
  } catch {
    return "not runnable";
  }
}

export async function status(): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const name of ["ffmpeg", "yt-dlp"] as Name[]) {
    const f = locate(name);
    out.push({
      component: name,
      installed: !!f,
      source: f?.source ?? null,
      path: f?.path ?? null,
      version: f ? await version(f.path, name === "ffmpeg" ? ["-version"] : ["--version"]) : null,
      note: f
        ? undefined
        : name === "ffmpeg" && process.platform === "darwin"
          ? "Not installed. On macOS install it with `brew install ffmpeg` (reelfoot doesn't download ffmpeg on a Mac), then restart the assistant app."
          : "Downloads automatically the first time it's needed.",
    });
  }
  out.push({ component: "font (Anton, OFL)", installed: fs.existsSync(FONT_PATH), path: FONT_PATH });
  const fallback = path.join(FONT_DIR, "FiraSansExtraCondensed-Black.ttf");
  out.push({ component: "font for Cyrillic and Greek text (Fira Sans Extra Condensed Black, OFL)", installed: fs.existsSync(fallback), path: fallback });
  const whisperDir = path.join(DIRS.models, "onnx-community");
  out.push({
    component: "speech-to-text model (Whisper)",
    installed: fs.existsSync(whisperDir) && fs.readdirSync(whisperDir).length > 0,
    path: whisperDir,
    note: "Downloads automatically the first time transcribe runs.",
  });
  return out;
}

export async function installAll(progress?: Progress): Promise<void> {
  await need("ffmpeg", progress);
  await need("yt-dlp", progress);
}
