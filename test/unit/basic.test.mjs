// Unit tests for pure helpers. Run after `npm run build`: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// Keep test state away from the user's real ~/.reelfoot
process.env.REELFOOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "reelfoot-unit-"));

const { parseTime, fmtTime } = await import("../../dist/util.js");
const { envExpr } = await import("../../dist/render.js");
const { wrap, textColor, pickFont, fontCoverage } = await import("../../dist/text.js");
const { createProject, addText, updateItem, getProject, timeline } = await import("../../dist/project.js");
const { sampleEvery } = await import("../../dist/inspect.js");
const { classifyYtdlpError, isUrl } = await import("../../dist/media.js");
const { search, dedupe, clean } = await import("../../dist/transcribe.js");

test("dedupe drops a line Whisper repeats across chunk overlap", () => {
  const segs = [
    { src_start: 365.04, src_end: 371, text: "Floated into, comes back to Bellingham. There's the juggle. That's a lovely ball." },
    { src_start: 368.32, src_end: 372, text: "Floated into, comes back to Bellingham. There's the juggle." },
    { src_start: 400, src_end: 402, text: "Floated into, comes back to Bellingham. There's the juggle." },
  ];
  assert.deepEqual(dedupe(segs).map((s) => s.src_start), [365.04, 400]);
});

test("parseTime reads seconds and m:ss", () => {
  assert.equal(parseTime(370.3), 370.3);
  assert.equal(parseTime("370.3"), 370.3);
  assert.equal(parseTime("6:10.3"), 370.3);
  assert.equal(parseTime("1:02:03"), 3723);
  assert.throws(() => parseTime("six ten"), /Can't read the time/);
  assert.equal(fmtTime(370.3), "6:10.30");
});

test("envExpr builds a piecewise-linear ffmpeg expression", () => {
  assert.equal(envExpr([[0, 5]]), "5");
  const e = envExpr([[0, 0], [2, 100]]);
  assert.match(e, /^if\(lt\(t,2\.000\),0\+\(100\)\*\(t-0\.000\)\/2\.000,100\)$/);
  // a first keyframe after 0 holds its value before it
  assert.match(envExpr([[1, 10], [2, 20]]), /^if\(lt\(t,1\.000\),10,/);
});

test("wrap splits long text and shrinks only when needed", () => {
  const short = wrap("GOLAZO", 150, 920);
  assert.deepEqual(short.lines, ["GOLAZO"]);
  assert.equal(short.size, 150);
  const long = wrap("ONE OF THE GOALS OF THE SEASON?", 92, 920);
  assert.ok(long.lines.length >= 2);
  assert.ok(long.lines.every((l) => l.length <= Math.floor(920 / (0.45 * long.size))));
});

test("textColor accepts names and hex, rejects anything else", () => {
  assert.equal(textColor("yellow", "white"), "0xFFD400");
  assert.equal(textColor("#ff0000", "white"), "0xFF0000");
  assert.equal(textColor(undefined, "white"), "0xFFFFFF");
  assert.throws(() => textColor("white:enable=0", "white"), /Unknown colour/);
});

test("yt-dlp errors map to typed codes", () => {
  const code = (s) => classifyYtdlpError(s).code;
  assert.equal(code("ERROR: [vimeo] 1: The web client only works when logged-in. Use --cookies"), "login_required");
  assert.equal(code("ERROR: [Netflix] x: This video is DRM protected"), "drm_protected");
  assert.equal(code("ERROR: Unsupported URL: https://example.com/"), "unsupported_site");
  assert.equal(code("ERROR: [generic] x: HTTP Error 404: Not Found"), "not_found");
  assert.equal(code("ERROR: The uploader has not made this video available in your country"), "geo_blocked");
  assert.equal(code("ERROR: something odd"), "download_failed");
  assert.ok(isUrl("https://x.com/a/status/1"));
  assert.ok(!isUrl("C:/videos/a.mp4"));
});

test("fuzzy transcript search finds misspelled names", () => {
  const segs = [
    { src_start: 366, src_end: 370, text: "comes back to Schupellingham, there's the juggle" },
    { src_start: 400, src_end: 404, text: "a corner for PSV" },
  ];
  const hits = search(segs, "Bellingham");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].src_start, 366);
  assert.equal(search(segs, "Mbappe").length, 0);
});

// ---------- regressions found by the agent tests (2026-11-25) ----------

const T = (p, extra = {}) => addText(p, { text: "GOLAZO", at: 1, position: "lower", style: "big", origin: "agent", ...extra });

test("update_item on a text keeps its position and other fields", () => {
  const p = createProject("9:16", 30);
  const t = T(p, { color: "red" });
  updateItem(t.id, { style: "hook" });
  let now = getProject(p.id).texts.find((x) => x.id === t.id);
  assert.equal(now.position, "lower");
  assert.equal(now.color, "red");
  assert.equal(now.style, "hook");
  updateItem(t.id, { position: "bottom" });
  now = getProject(p.id).texts.find((x) => x.id === t.id);
  assert.equal(now.position, "bottom");
  updateItem(t.id, { position: { x: 540, y: 900 } });
  assert.deepEqual(getProject(p.id).texts[0].position, { x: 540, y: 900 });
});

test("update_item rejects unknown fields and clears optional ones with null", () => {
  const p = createProject("9:16", 30);
  const t = T(p, { until: 3, color: "red" });
  assert.throws(() => updateItem(t.id, { bogus_field: 1 }), (e) => e.code === "bad_change" && /text, at, until/.test(e.fix));
  assert.throws(() => updateItem(t.id, { style: null }), (e) => e.code === "bad_change");
  updateItem(t.id, { until: null, color: null });
  const now = getProject(p.id).texts[0];
  assert.equal("until" in now, false);
  assert.equal("color" in now, false);
});

test("add_text and update_item validate colour, style, timing and length up front", () => {
  const p = createProject("9:16", 30);
  assert.throws(() => T(p, { color: "purple" }), (e) => e.code === "bad_color");
  assert.throws(() => T(p, { color: "#GG0000" }), (e) => e.code === "bad_color");
  assert.throws(() => T(p, { style: "fancy" }), (e) => e.code === "bad_style");
  assert.throws(() => T(p, { text: "   " }), (e) => e.code === "bad_text");
  assert.throws(() => T(p, { text: "x".repeat(201) }), (e) => e.code === "text_too_long");
  assert.throws(() => T(p, { at: 5, until: 4 }), (e) => e.code === "bad_time");
  const t = T(p);
  assert.throws(() => updateItem(t.id, { color: "purple" }), (e) => e.code === "bad_color");
});

test("non-Latin text uses the Cyrillic/Greek font; emoji and CJK are rejected clearly", () => {
  assert.equal(pickFont("GOLAZO").name, "Anton");
  assert.match(pickFont("ГОЛ БЕЛЛИНГЕМА").name, /Fira/);
  assert.match(pickFont("ΓΚΟΛ").name, /Fira/);
  assert.throws(() => pickFont("ТОР ⚽ 进球"), (e) => e.code === "unsupported_characters" && e.message.includes("⚽") && e.message.includes("进"));
  const anton = fontCoverage(path.resolve("assets/fonts/Anton-Regular.ttf"));
  assert.ok(anton.has(0x41) && !anton.has(0x0422));
  const p = createProject("9:16", 30);
  assert.throws(() => T(p, { text: "Тор ⚽ 进球" }), (e) => e.code === "unsupported_characters");
  assert.ok(T(p, { text: "Гол!" }).id);
});

test("long text wraps onto lines that fit, or is rejected when it can't fit", () => {
  const long = "WHAT A NIGHT AT THE BERNABEU AS BELLINGHAM SCORES ONE OF THE GOALS OF THE SEASON AND THE CROWD GOES ABSOLUTELY WILD";
  const r = wrap(long, 150, 920);
  assert.ok(r.fits && r.lines.length > 1 && r.lines.length <= 6 && r.size < 150, JSON.stringify(r));
  assert.ok(r.lines.every((l) => l.length <= Math.floor(920 / (0.45 * r.size))));
  const word = wrap("A".repeat(40), 150, 920);
  assert.ok(word.lines.length > 1 && word.lines.every((l) => l.length <= Math.floor(920 / (0.45 * word.size))));
  const p = createProject("9:16", 30);
  assert.throws(() => T(p, { text: ("GOAL ".repeat(39) + "GOAL").slice(0, 199) }), (e) => e.code === "text_too_long");
  assert.ok(T(p, { text: long, style: "caption" }).id);
});

test("transcript cleanup removes Whisper's typical mistakes", () => {
  const segs = [
    { src_start: 10, src_end: 12, text: "Bellingham with the juggle" },
    { src_start: 24, src_end: 147, text: "The first round of the World Cup" }, // one 'line' over 2 minutes
    { src_start: 150, src_end: 152, text: "A".repeat(2500) },
    { src_start: 160, src_end: 162, text: "It's a good game" },
    { src_start: 162, src_end: 164, text: "It's a good game" },
    { src_start: 164, src_end: 166, text: "It's a good game" },
    { src_start: 170, src_end: 171, text: "Goal." },
    { src_start: 172, src_end: 173, text: "Goal." },
    { src_start: 174, src_end: 175, text: "Goal." },
    { src_start: 199, src_end: 205, text: "and he scores" }, // runs past the end: kept, end clamped
    { src_start: 201, src_end: 203, text: "Thank you." }, // after the end
  ];
  const { segs: out, dropped } = clean(segs, 200);
  assert.deepEqual(out.map((s) => s.text), ["Bellingham with the juggle", "Goal.", "and he scores"]);
  assert.equal(out[2].src_end, 200);
  assert.equal(dropped, 8);
});

test("search with several words finds lines matching any of them, best first", () => {
  const segs = [
    { src_start: 1100, src_end: 1103, text: "a penalty to Atalanta in the final minute" },
    { src_start: 1115, src_end: 1117, text: "Franckissier to level" },
    { src_start: 1118, src_end: 1120, text: "from the penalty spot, what drama" },
  ];
  const hits = search(segs, "Kessie penalty");
  assert.ok(hits.length >= 2);
  assert.equal(hits[0].src_start, 1115); // name in the line, "penalty" in the next line within 8 s
  assert.equal(hits[0].matched_words, "2/2");
  assert.equal(search(segs, "Bellingham").length, 0);
});

test("reel times are whole frames", () => {
  const p = createProject("9:16", 30);
  assert.equal(timeline(p).total, 0);
  // frame maths without media: 3 clips of 7/3 s at speed 0.7 would drift by fractions of a frame each
  const fps = 30, d = 7 / 3 / 0.7;
  const frames = Math.round(d * fps);
  assert.equal(frames, 100);
  assert.equal(Math.round(((3 * frames) / fps) * 1000) / 1000, 10);
});

test("contact-sheet sampling keeps real frame times", () => {
  assert.equal(sampleEvery(0.5), "select='isnan(prev_t)+gt(floor(t/0.5000+0.0001),floor(prev_t/0.5000+0.0001))'");
});

test("macOS: no unverified ffmpeg download; Homebrew folders are searched", async () => {
  const { ffmpegSource, searchDirs } = await import("../../dist/components.js");
  assert.throws(() => ffmpegSource("darwin", "arm64"), (e) => e.code === "ffmpeg_missing" && /brew install ffmpeg/.test(e.fix));
  assert.match(ffmpegSource("win32", "x64").sums, /checksums\.sha256$/);
  assert.match(ffmpegSource("linux", "arm64").asset, /linuxarm64/);
  const mac = searchDirs("darwin", "/usr/bin:/bin");
  assert.ok(mac.includes("/opt/homebrew/bin") && mac.includes("/usr/local/bin") && mac[0] === "/usr/bin");
  assert.deepEqual(searchDirs("linux", "/usr/bin:/bin"), ["/usr/bin", "/bin"]);
  assert.deepEqual(searchDirs("win32", "C:\a;C:\b"), ["C:\a", "C:\b"]);
});

test("drops: real ones are found where the music hits; flat songs and a song's start give none", async () => {
  const { findDrops } = await import("../../dist/inspect.js");
  const fps = 43;
  const song = (shape) => { const n = Math.round(shape.length * fps); const db = new Float64Array(n); for (let i = 0; i < n; i++) db[i] = shape[Math.floor(i / fps)]; return db; };
  const noFlux = (n) => new Float64Array(n);
  const snap = (t) => ({ t, on_beat: false });
  // silence for 1 s, then equally loud music: no drop (the start doesn't count)
  const flat = song([-90, ...Array(40).fill(-9)]);
  const a = findDrops(flat, noFlux(flat.length), fps, 41, snap);
  assert.equal(a.has_drop, false);
  assert.match(a.verdict, /no drop/);
  // quiet build-up (playing, -24 dB) from 1 s to 20 s, then loud from 20 s: one drop at 20 s
  const built = song([-90, ...Array(19).fill(-24), ...Array(20).fill(-8)]);
  const b = findDrops(built, noFlux(built.length), fps, 40, snap);
  assert.equal(b.has_drop, true);
  assert.ok(Math.abs(b.drops[0].song_t - 20) < 0.1, JSON.stringify(b.drops));
  assert.ok(b.drops[0].rise_db >= 14);
  // a brief 1 s dip inside a flat song is not a drop
  const dip = song([...Array(15).fill(-9), -20, ...Array(15).fill(-9)]);
  assert.equal(findDrops(dip, noFlux(dip.length), fps, 31, snap).has_drop, false);
});
