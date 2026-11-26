// Smoke test for a brand-new machine: an empty REELFOOT_HOME and system ffmpeg/yt-dlp ignored,
// so reelfoot must download its own tools. Then adds a video from a link and previews a 1:1 reel.
// Downloads ~200 MB (ffmpeg) plus the video. Usage: npm run build && node test/smoke-fresh-install.mjs [url]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "test", "output");
fs.mkdirSync(OUT, { recursive: true });
const URL_ = process.argv[2] || process.env.REELFOOT_TEST_URL || "https://www.youtube.com/watch?v=pRjhCwf_LLs";
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "reelfoot-fresh-"));

const client = new Client({ name: "reelfoot-smoke", version: "0.0.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "dist", "index.js")],
  env: { ...process.env, REELFOOT_HOME: HOME, REELFOOT_NO_SYSTEM_BINARIES: "1", REELFOOT_ALLOWED_DIRS: ROOT },
  stderr: "inherit",
}));

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`); if (!ok) failures++; };
async function call(name, args) {
  let r = await client.callTool({ name, arguments: args }, undefined, { timeout: 900_000 });
  const parse = (res) => ({ json: JSON.parse(res.content.find((c) => c.type === "text")?.text ?? "{}"), image: res.content.find((c) => c.type === "image"), isError: !!res.isError });
  let p = parse(r);
  while (!p.isError && p.json.job_id && p.json.state === "running") {
    console.log(`   … ${name}: ${p.json.message} ${p.json.progress ?? ""}`);
    r = await client.callTool({ name: "job_status", arguments: { job_id: p.json.job_id, wait_s: 30 } }, undefined, { timeout: 900_000 });
    p = parse(r);
  }
  return p;
}

const before = await call("setup_status", {});
check(before.json.components.filter((c) => c.component === "ffmpeg" || c.component === "yt-dlp").every((c) => !c.installed), "fresh home: ffmpeg and yt-dlp not installed yet");
const inst = await call("setup_status", { install: true });
check(!inst.isError && inst.json.components.filter((c) => ["ffmpeg", "yt-dlp"].includes(c.component)).every((c) => c.installed && c.source === "reelfoot"),
  `downloaded tools: ${JSON.stringify(inst.json.components?.map((c) => `${c.component}: ${c.version ?? c.installed}`) ?? inst.json)}`);

const v = await call("add_media", { source: URL_, max_height: 360 });
check(!v.isError && v.json.video, `link downloaded: ${v.json.title ?? JSON.stringify(v.json)} (${v.json.video?.width}x${v.json.video?.height}, ${v.json.duration_s}s)`);

const bad = await call("add_media", { source: "https://example.com/" });
check(bad.isError && ["unsupported_site", "not_found", "download_failed"].includes(bad.json.error?.code), `non-video page gives a typed error: ${bad.json.error?.code}`);

if (!v.isError) {
  const p = (await call("create_project", { aspect: "1:1", max_seconds: 15 })).json;
  check(p.size === "1080x1080", "1:1 project is 1080x1080");
  await call("add_clip", { project_id: p.project_id, media_id: v.json.media_id, src_in: "6:04", src_out: "6:12.5", layout: "square_blur" });
  await call("add_clip", { project_id: p.project_id, media_id: v.json.media_id, src_in: "6:39.6", src_out: "6:43", speed: 0.5, layout: "fit_blur" });
  await call("add_text", { project_id: p.project_id, text: "What a goal", at: 0, position: "top", style: "hook", origin: "user" });
  const pv = await call("preview", { project_id: p.project_id, every_s: 1 });
  if (pv.image) fs.writeFileSync(path.join(OUT, "smoke_preview_1x1.jpg"), Buffer.from(pv.image.data, "base64"));
  check(!!pv.image, "1:1 preview rendered with the downloaded ffmpeg -> test/output/smoke_preview_1x1.jpg");
}

await client.close();
fs.rmSync(HOME, { recursive: true, force: true });
console.log(failures ? `${failures} check(s) FAILED` : "All checks passed");
process.exit(failures ? 1 : 0);
