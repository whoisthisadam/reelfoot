/** On-screen text helpers: styles, colours, font choice by glyph coverage, and line wrapping. */
import fs from "node:fs";
import path from "node:path";
import { FONT_DIR } from "./components.js";
import { ReelError } from "./util.js";

export type TextStyle = "hook" | "label" | "big" | "caption" | "cta";

export const STYLES: Record<TextStyle, { size: number; color: string }> = {
  hook: { size: 92, color: "white" },
  label: { size: 58, color: "white" },
  big: { size: 150, color: "yellow" },
  caption: { size: 66, color: "white" },
  cta: { size: 96, color: "yellow" },
};

export const MAX_TEXT_CHARS = 200;

const NAMED: Record<string, string> = { white: "0xFFFFFF", yellow: "0xFFD400", black: "0x000000", red: "0xFF3B30", green: "0x34C759", blue: "0x0A84FF" };

export function textColor(c: string | undefined, fallback: string): string {
  const v = (c ?? fallback).trim().toLowerCase();
  if (NAMED[v]) return NAMED[v];
  const hex = v.match(/^(?:#|0x)?([0-9a-f]{6})$/);
  if (!hex) throw new ReelError("bad_color", `Unknown colour "${c}".`, `Use ${Object.keys(NAMED).join(", ")} or a hex value like #FFD400.`);
  return "0x" + hex[1].toUpperCase();
}

// ---------- fonts ----------

/** Bundled fonts, tried in order. `em` is the average width of a capital letter as a fraction of the font size. */
const FONTS = [
  { name: "Anton", file: "Anton-Regular.ttf", em: 0.45 },
  { name: "Fira Sans Extra Condensed Black", file: "FiraSansExtraCondensed-Black.ttf", em: 0.5 },
];

export interface FontChoice { name: string; path: string; em: number }

/** Reads the Unicode code points a TrueType font has glyphs for (cmap formats 4 and 12). */
export function fontCoverage(file: string): Set<number> {
  const b = fs.readFileSync(file);
  const numTables = b.readUInt16BE(4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (b.toString("latin1", rec, rec + 4) === "cmap") cmap = b.readUInt32BE(rec + 8);
  }
  if (cmap < 0) throw new Error(`${file} has no cmap table`);
  const out = new Set<number>();
  const n = b.readUInt16BE(cmap + 2);
  for (let i = 0; i < n; i++) {
    const platform = b.readUInt16BE(cmap + 4 + i * 8);
    const encoding = b.readUInt16BE(cmap + 6 + i * 8);
    if (!(platform === 3 && (encoding === 1 || encoding === 10)) && platform !== 0) continue;
    const st = cmap + b.readUInt32BE(cmap + 8 + i * 8);
    const format = b.readUInt16BE(st);
    if (format === 4) {
      const segX2 = b.readUInt16BE(st + 6);
      const ends = st + 14, starts = ends + segX2 + 2, deltas = starts + segX2, offsets = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = b.readUInt16BE(ends + s * 2), start = b.readUInt16BE(starts + s * 2);
        const delta = b.readInt16BE(deltas + s * 2), ro = b.readUInt16BE(offsets + s * 2);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let g: number;
          if (ro === 0) g = (c + delta) & 0xffff;
          else {
            const gi = offsets + s * 2 + ro + (c - start) * 2;
            g = b.readUInt16BE(gi);
            if (g) g = (g + delta) & 0xffff;
          }
          if (g) out.add(c);
        }
      }
    } else if (format === 12) {
      const groups = b.readUInt32BE(st + 12);
      for (let g = 0; g < groups; g++) {
        const o = st + 16 + g * 12;
        const start = b.readUInt32BE(o), end = b.readUInt32BE(o + 4), gid = b.readUInt32BE(o + 8);
        for (let c = start; c <= end; c++) if (gid + (c - start)) out.add(c);
      }
    }
  }
  return out;
}

const coverage = new Map<string, Set<number>>();
function covers(file: string, text: string): string[] {
  if (!coverage.has(file)) coverage.set(file, fontCoverage(file));
  const set = coverage.get(file)!;
  const missing = new Set<string>();
  for (const ch of text) if (!/\s/.test(ch) && !set.has(ch.codePointAt(0)!)) missing.add(ch);
  return [...missing];
}

/** The first bundled font that can draw every character of the (upper-cased) text. */
export function pickFont(text: string): FontChoice {
  let missing: string[] = [];
  for (const f of FONTS) {
    const p = path.join(FONT_DIR, f.file);
    const m = covers(p, text);
    if (!m.length) return { name: f.name, path: p, em: f.em };
    if (!missing.length || m.length < missing.length) missing = m;
  }
  throw new ReelError(
    "unsupported_characters",
    `The bundled fonts can't draw: ${missing.map((c) => `"${c}" (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")})`).join(", ")}.`,
    "Text can use Latin, Cyrillic and Greek letters, digits and common punctuation. Emoji and Chinese, Japanese, Korean, Arabic or Hebrew script can't be drawn; remove those characters.",
  );
}

// ---------- layout ----------

export type TextPos = "top" | "center" | "lower" | "bottom" | { x: number; y: number };

/** y of the first line for each named position, in reel pixels. */
export const PRESETS = { "9:16": { top: 260, lower: 1300, bottom: 1520 }, "1:1": { top: 70, lower: 700, bottom: 860 } };

export interface TextLayout { font: FontChoice; lines: string[]; size: number; lineH: number; y0: number; cx: number | null; fits: boolean }

/** Where and how a text item is drawn on a reel of the given aspect (the same maths for checks and rendering). */
export function layoutText(aspect: "9:16" | "1:1", width: number, height: number, t: { text: string; style: TextStyle; position: TextPos }): TextLayout {
  const upper = t.text.toUpperCase();
  const font = pickFont(upper);
  const st = STYLES[t.style];
  const base = aspect === "1:1" ? st.size * 0.8 : st.size;
  const { lines, size, fits } = wrap(upper, base, width - 160, font.em);
  const lineH = size * 1.15;
  let y0: number, cx: number | null = null;
  if (typeof t.position === "object") { y0 = t.position.y; cx = t.position.x; }
  else y0 = t.position === "center" ? (height - lines.length * lineH) / 2 : PRESETS[aspect][t.position];
  return { font, lines, size, lineH, y0, cx, fits };
}

// ---------- wrapping ----------

const MAX_LINES = 6;

/**
 * Splits text into lines that fit the frame width, shrinking the size (to 55% at most) only when needed.
 * Words longer than a line are broken. `fits` is false when even the smallest size needs more than MAX_LINES lines.
 */
export function wrap(text: string, size: number, maxW: number, em = 0.45): { lines: string[]; size: number; fits: boolean } {
  const layout = (s: number) => {
    const maxChars = Math.max(1, Math.floor(maxW / (em * s)));
    const lines: string[] = [];
    for (const para of text.split(/\n/)) {
      let line = "";
      for (let word of para.split(/\s+/).filter(Boolean)) {
        while (word.length > maxChars) {
          if (line) { lines.push(line); line = ""; }
          lines.push(word.slice(0, maxChars));
          word = word.slice(maxChars);
        }
        if (!line) line = word;
        else if ((line + " " + word).length <= maxChars) line += " " + word;
        else { lines.push(line); line = word; }
      }
      if (line) lines.push(line);
    }
    return lines;
  };
  const min = size * 0.55;
  for (let s = size; s >= min; s -= 2) {
    const lines = layout(s);
    if (lines.length <= 4) return { lines, size: s, fits: true };
  }
  const s = Math.round(min);
  const lines = layout(s);
  return { lines, size: s, fits: lines.length <= MAX_LINES };
}
