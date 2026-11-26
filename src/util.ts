import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

/** Error with a machine-readable code and a one-line fix the agent can relay to the user. */
export class ReelError extends Error {
  constructor(public code: string, message: string, public fix?: string) {
    super(message);
  }
}

export const HOME = process.env.REELFOOT_HOME || path.join(os.homedir(), ".reelfoot");
export const DIRS = {
  bin: path.join(HOME, "bin"),
  models: path.join(HOME, "models"),
  fonts: path.join(HOME, "fonts"),
  media: path.join(HOME, "media"),
  cache: path.join(HOME, "cache"),
  state: path.join(HOME, "state"),
  work: path.join(HOME, "work"),
};
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

/** Folders the server may read from and write to (besides its own HOME). */
export function allowedDirs(): string[] {
  const env = process.env.REELFOOT_ALLOWED_DIRS;
  const list = env ? env.split(path.delimiter).filter(Boolean) : [os.homedir()];
  return [...list, HOME].map((p) => path.resolve(p));
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function checkAllowed(p: string, purpose: "read" | "write"): string {
  const abs = path.resolve(p);
  let real = abs;
  try {
    real = fs.realpathSync(purpose === "read" ? abs : path.dirname(abs));
    if (purpose === "write") real = path.join(real, path.basename(abs));
  } catch {
    /* not existing yet: checked below */
  }
  if (!allowedDirs().some((d) => isInside(real, d))) {
    throw new ReelError(
      "path_not_allowed",
      `${purpose === "read" ? "Reading" : "Writing"} ${abs} is outside the allowed folders.`,
      `Allowed folders: ${allowedDirs().join(", ")}. Set REELFOOT_ALLOWED_DIRS to add more.`,
    );
  }
  return abs;
}

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface RunOptions {
  onStderr?: (chunk: string) => void;
  onStdout?: (chunk: string) => void;
  signal?: AbortSignal;
  maxStdout?: number;
}

/** Runs a binary with an argument list (never through a shell). */
export function run(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, signal: opts.signal });
    const out: Buffer[] = [];
    let outLen = 0;
    let err = "";
    child.stdout.on("data", (b: Buffer) => {
      outLen += b.length;
      if (opts.maxStdout && outLen > opts.maxStdout) {
        child.kill();
        reject(new ReelError("too_large", "Output was larger than expected."));
        return;
      }
      out.push(b);
      opts.onStdout?.(b.toString());
    });
    child.stderr.on("data", (b: Buffer) => {
      const s = b.toString();
      err += s;
      if (err.length > 200_000) err = err.slice(-100_000);
      opts.onStderr?.(s);
    });
    child.on("error", (e) => reject(e));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err }));
  });
}

export async function runOk(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const r = await run(bin, args, opts);
  if (r.code !== 0) {
    const tail = r.stderr.trim().split(/\r?\n/).slice(-6).join("\n");
    throw new ReelError("process_failed", `${path.basename(bin)} failed (exit ${r.code}):\n${tail}`);
  }
  return r;
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, data: unknown): void {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

export async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash("sha256");
  await new Promise<void>((res, rej) => {
    fs.createReadStream(file).on("data", (d) => h.update(d)).on("end", () => res()).on("error", rej);
  });
  return h.digest("hex");
}

/** Parses 370.3, "370.3", "6:10.3" or "1:02:03" into seconds. */
export function parseTime(t: number | string): number {
  if (typeof t === "number") return t;
  const s = t.trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const parts = s.split(":");
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) {
    throw new ReelError("bad_time", `Can't read the time "${t}".`, `Use seconds (370.3) or "m:ss.s" ("6:10.3").`);
  }
  return parts.reduce((acc, p) => acc * 60 + parseFloat(p), 0);
}

export function fmtTime(sec: number): string {
  const sign = sec < 0 ? "-" : "";
  sec = Math.abs(sec);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${sign}${m}:${s.toFixed(2).padStart(5, "0")}`;
}

export const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
