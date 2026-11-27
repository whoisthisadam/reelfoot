# reelfoot: MCP tool design

reelfoot is an open-source, local MCP server that turns any video plus a music file into a short reel.
The **agent is the editor** and makes the judgment calls: finding the moment, choosing shots and crops, and writing text if wanted.
The **server is the toolkit**: it lets the agent inspect media, build a timeline step by step, preview the result, and render it.

Built from a hand-made test reel of a football goal: the same ffmpeg pipeline, broken into tools an agent can call.

---

## Decisions

| # | Question | Decision |
|---|---|---|
| 1 | Name | **reelfoot** |
| 2 | Text style | Keep the test's look: heavy condensed capitals, black outline, yellow accent. Impact can't be redistributed, so the package bundles **Anton** (OFL), which looks close to it. |
| 3 | Aspect ratio | Set per project. **9:16 by default**; the user or agent can choose **1:1** instead. |
| 4 | Tool count | **Cut from 32 to 18** by merging overlapping tools (see "What was merged"). |
| 5 | Auto-crop quality bar | Open. See "Auto-crop testing" below. |

---

## Principles

1. **Small tools, one project in progress.** The server keeps the timeline between calls, and the agent builds it up clip by clip. `get_project` reads the whole thing back.
2. **The agent decides, the server executes.** The server never picks a moment, writes text, or chooses a song section on its own. It reports facts (transcript, frames, beats) and does exactly what it's told.
3. **Everything is optional except clips.** A reel can be clips plus music and nothing else. Text, effects and extra audio are each a separate call.
4. **No progress bar or timeline tracker in renders.** It isn't an option.
5. **Times say which clock they use.**
   - `src_*` means a time in the source video.
   - `reel_*` means a time in the finished reel.
   - `song_*` means a time in the music file.
   - Times are seconds (`370.3`) or `"m:ss.s"` strings (`"6:10.3"`).
6. **Anchor to the source, not the reel.** Music, audio, effects and text can be placed at a source moment (`{media_id, src_t}`). The server works out the reel time from the clips, so a moment like the goal stays in sync when clips are added, trimmed or reordered. This replaces separate markers.
7. **Images back to the agent.** `look` and `preview` return images with timestamps drawn on, so a model that can see images can check its own work.
8. **Long work runs as jobs.** Downloads, transcription and renders return a `job_id` right away and are checked with `job_status`.
9. **Safe by construction.**
   - Nothing accepts raw ffmpeg arguments or shell commands.
   - Reads and writes stay inside folders the user allows.
   - Inputs are checked before work starts, and errors say how to fix them.
10. **Out of the box.** The server is Node/TypeScript, packaged as a Claude Desktop extension (`.mcpb`). ffmpeg, yt-dlp and Whisper download automatically on first use.

---

## The 18 tools

### Setup and media (2)

| Tool | Purpose |
|---|---|
| `setup_status(install?)` | Lists components (ffmpeg, yt-dlp, Whisper model, fonts) and whether each is installed. `install: true` downloads missing ones as a job. Other tools install what they need automatically, so this is mostly for diagnosis. |
| `add_media(source, max_height=1080, cookies_from_browser?, cookies_file?)` | Takes a local path or a link to a video on **any site**, not just YouTube (see "Video links"). Links are downloaded with yt-dlp as a job. Returns `media_id`, duration, resolution, fps and audio, plus the title, description and chapters for links. |

### Finding the moment (4, read-only)

| Tool | Purpose |
|---|---|
| `transcribe(media_id, query?, src_start?, src_end?)` | Speech to text with timestamps. Cached, and runs as a job the first time. With `query`, returns only the matching lines and tolerates misspelled names ("Schupellingham" still matches Bellingham). |
| `look(media_id, src_start, src_end?, every_s?, region?, grid?)` | **One frame:** omit `src_end`. **Contact sheet:** pass `src_end` and `every_s`. `region` zooms into part of the frame, e.g. to read a shirt name. `grid` draws guide lines for choosing crops. Returns an image. |
| `detect_shots(media_id, src_start, src_end)` | Camera-cut times, so clips start on clean cuts and replays are easy to find. |
| `analyze_music(media_id)` | Tempo, beat times, loudness by second, and likely drops (`song_t`). |

### Building the reel (9)

| Tool | Purpose |
|---|---|
| `create_project(aspect="9:16", max_seconds=30)` | `aspect` is `"9:16"` (1080×1920) or `"1:1"` (1080×1080). Returns `project_id`. |
| `add_clip(project_id, media_id, src_in, src_out, speed=1, layout, crop?, keep_audio=false, audio_gain=1, blur?, position?)` | Adds a shot. Returns `clip_id` and its reel times. |
| `set_music(project_id, media_id, align, volume=1, ducking=true)` | Sets the background track. `align` is either `{song_t, at: {media_id, src_t}}` (a song moment, such as the drop, lands on a source moment, such as the goal) or `{song_start}`. With `ducking` on, the music dips automatically under commentary and kept clip audio. |
| `add_audio(project_id, media_id, src_in, src_out, at, gain=1)` | Places a sound clip, such as a commentary line. `at` is a reel time or a source moment. |
| `add_effect(project_id, type, at, duration?, strength?)` | `type`: `flash` or `zoom_punch` in v1; `shake`, `speed_ramp` and `freeze` later. |
| `add_text(project_id, text, at, until?, position, style, origin)` | Optional on-screen text. Details under "Text". |
| `update_item(id, changes)` | Changes any clip, audio, effect, text or music. Moving a clip means changing its `position`. Later reel times update automatically. |
| `remove_item(id)` | Removes any of those items. |
| `get_project(project_id)` | The whole edit: every item with source and reel times, the media list, total length, and warnings. |

**`add_clip` options:**
- **`layout`:**
  - `fill`: crop to fill the frame, like the celebration close-ups.
  - `square_blur`: a 1:1 window over a blurred copy, like the wide shots. On a 1:1 project this is the same as `fill`.
  - `fit_blur`: the whole 16:9 frame over a blurred copy.
- **`crop`:** a fixed x position, keyframes `[[t, x], …]`, or `{auto: "ball" | "person", near?: {src_t, x, y}}`.
- **`blur`:** a list of source rectangles to hide, such as a broadcast scoreboard the crop cuts in half.

**`get_project` warnings:** over `max_seconds`, a crop that leaves the source frame, an anchor that no clip covers, and text under the TikTok or Instagram buttons.

### Output (3)

| Tool | Purpose |
|---|---|
| `preview(project_id, every_s=1)` | Quick low-res frames of the current edit, returned as one image with reel timestamps. This is the agent's check before a full render. |
| `render(project_id, output_path)` | Full render as a job: H.264, AAC, −14 LUFS, `+faststart`. |
| `job_status(job_id, cancel?)` | Progress, result or error. `cancel: true` stops the job. |

---

## Text (optional)

`add_text(project_id, text, at, until?, position, style, origin)`
- **`position`:** `top`, `center`, `lower`, `bottom`, or `{x, y}`. Presets stay clear of the app's buttons.
- **`style`:** `hook`, `label`, `big`, `caption` or `cta`, all in the test's look.
- **`origin`:** `"user"` or `"agent"`. It's recorded for transparency and never shown on screen.
- **Scripts:** Latin text uses Anton. Text with Cyrillic or Greek letters uses the bundled Fira Sans Extra Condensed Black, chosen by checking each font's character map. Emoji and scripts neither font covers are rejected with `unsupported_characters` instead of rendering as boxes.
- **Length:** up to 200 characters. Long text wraps onto up to 4 lines and shrinks if needed; text that still doesn't fit is rejected with `text_too_long`.

The three text options are three ways of using one tool. The server never writes text itself.

| The user wants | What the agent does |
|---|---|
| **No text** | Never calls `add_text`. |
| **Their own text** | Calls `add_text` with the user's exact words and `origin: "user"`. |
| **Generated text** | Writes the lines itself from the transcript, the score and what happens in the clip, shows them to the user if needed, then calls `add_text` with `origin: "agent"`. |

---

## What was merged (32 → 18)

| Removed | Now handled by |
|---|---|
| `install_components` | `setup_status(install: true)`, plus automatic installs |
| `import_media`, `fetch_url`, `get_media_info` | `add_media`, which accepts a path or a URL and returns the info |
| `search_transcript` | `transcribe(query)` |
| `contact_sheet`, `get_frame` | `look` |
| `suggest_crop` | `add_clip(crop: {auto})`; `preview` shows the result |
| `add_marker` | source anchors `{media_id, src_t}` |
| `set_clip_audio` | `add_clip(keep_audio, audio_gain)` |
| `set_ducking` | `set_music(ducking)` |
| `blur_region` | `add_clip(blur)` |
| `update_clip`, `move_clip`, `update_text` | `update_item` |
| `remove_clip`, `remove_text` | `remove_item` |
| `get_timeline` | `get_project` |
| `cancel_job` | `job_status(cancel: true)` |

---

## The Bellingham reel as tool calls

```text
add_media("https://www.youtube.com/watch?v=pRjhCwf_LLs")                 → v1
add_media("song.mp3")                                                     → m1
transcribe(v1, query="Bellingham")                                        → hits at 6:06, 6:19
look(v1, 0, 706, every_s=4)                                               → goal around 6:10
look(v1, "6:13.3")                                                        → "BELLINGHAM 5" + GOAL graphic
analyze_music(m1)                                                         → drop at song 156.2

create_project(aspect="9:16", max_seconds=30)                             → p1
add_clip(p1, v1, "6:30.4", "6:32.4", speed=0.7, layout="square_blur", crop=[[0,360],[2,620]])
add_clip(p1, v1, "6:04.0", "6:12.5", layout="square_blur", crop=…, keep_audio=true,
         blur=[{x:60, y:46, w:570, h:58}])
add_clip(p1, v1, "6:12.9", "6:14.6", layout="fill", crop=[[0,700],[1.7,802]])
add_clip(p1, v1, "6:39.6", "6:43.0", speed=0.5, layout="square_blur", crop=…)
add_clip(p1, v1, "6:48.0", "6:51.0", speed=0.75, layout="square_blur", crop=…)
add_clip(p1, v1, "6:53.0", "6:58.3", layout="fill", crop=…)
set_music(p1, m1, align={song_t: 156.2, at: {media_id: v1, src_t: "6:10.3"}})
add_audio(p1, v1, "6:29.0", "6:32.8", at=0)                               # "two juggles… outside of the boot"
add_audio(p1, v1, "6:37.0", "6:41.6", at={media_id: v1, src_t: "6:39.8"}) # "one of the best goals…"
add_effect(p1, "flash", at={media_id: v1, src_t: "6:10.3"})
add_effect(p1, "zoom_punch", at={media_id: v1, src_t: "6:10.3"})
# no add_text calls for the no-text version
preview(p1)                                                               → check framing
render(p1, "reel.mp4")                                                    → job → done
```

---

## Video links (in v1)

`add_media` accepts any link. yt-dlp, which handles the download, has about 1,750 site extractors plus a generic one for plain file links. Supporting other sites therefore costs almost nothing extra in v1. The work is in how failures are explained.

| Tier | Examples | v1 behaviour |
|---|---|---|
| **Tested** | YouTube, direct file links (`.mp4`, `.mov`, `.webm`), Google Drive and Dropbox share links, X, Reddit, Twitch clips | Must work, with an automated check per site before each release. |
| **Best effort** | Any other site yt-dlp supports | Tried automatically. Breakages are fixed by yt-dlp updating itself. |
| **Needs a login** | Instagram, Vimeo (now requires a login even for public videos), sometimes TikTok and Facebook | Pass `cookies_from_browser: "firefox"` or a `cookies_file`. Cookies are used for that one download and never stored. Chrome on Windows can't be read by outside tools, because of app-bound encryption since Chrome 127. |
| **Not possible** | DRM-protected streaming (Netflix, the DAZN app, most paid broadcaster players) | yt-dlp won't decrypt DRM. The server says so and asks for a local file instead. |

**Errors are typed**, so the agent can tell the user what to do: `login_required`, `drm_protected`, `geo_blocked`, `not_found`, `unsupported_site`, `too_large`. Each comes with a one-line fix.

**Always available:** if a link can't be downloaded, the user downloads the video themselves (or records it) and passes the file path.

**Limits:** downloads are capped at 2 GB and 3 hours by default. If the link is a playlist, only the first video is used.

**Rights:** the user is responsible for having the right to use the footage. The README says so, and the server adds nothing that gets around a site's access controls.

---

## Auto-crop testing (decision 5)

**What the question means:**
- `crop: {auto: "ball"}` or `{auto: "person"}` makes the server move the vertical window by itself to follow the ball or a player.
- In the test, every crop was tuned by hand from contact sheets, which an agent can also do with `look` and `preview`.
- Automatic tracking will sometimes lose the subject, for example when the ball is tiny in a wide shot, during fast camera pans, or across cuts and replays.
- So the question is: before calling auto-crop ready, which videos do we test it on, and how good must it be?

**Proposed default:**
- **Test set:** 10 clips.
  - 4 broadcast football highlights.
  - 2 other sports, such as basketball and tennis.
  - 2 phone videos.
  - 2 non-sport videos of a person talking or moving.
- **Pass bar:**
  - The subject is inside the crop on at least 95% of frames.
  - There are no sudden jumps between consecutive frames.
- **When tracking is unsure:** the server falls back to a smooth centre crop and adds a warning to `get_project`, so the agent checks it with `preview`.

**Build order:** auto-crop is not in the first build. Fixed and keyframed crops come first, and they're enough to reproduce the Bellingham reel.

---

## Packaging (out of the box)

- **Runtime:** Node/TypeScript. Claude Desktop bundles Node, so a `.mcpb` extension needs nothing else installed. Other clients run it with `npx reelfoot`.
- **Downloaded on first use** to a per-user cache, with checksums verified and progress reported:
  - ffmpeg: a ready-built binary for Windows and Linux, checked against its published checksum. macOS has no build with published checksums, so there the user installs it with Homebrew (`brew install ffmpeg`), and reelfoot also searches Homebrew's folders.
  - yt-dlp: the standalone binary, kept up to date.
  - Speech to text: whisper.cpp plus a model (~75–500 MB).
  - Tracking: a YOLO-nano ONNX model (~6 MB), only when auto-crop is used.
- **Bundled:** the Anton font and Fira Sans Extra Condensed Black for Cyrillic and Greek (both OFL).
- **Not covered:** ChatGPT, which only connects to remote MCP servers. The docs will explain how to self-host for it.
- **Licensing:** MIT for the server, with ffmpeg's GPL notice and a pointer to its source.
