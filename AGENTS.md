# AGENTS.md

This file is for AI agents. It has two parts:

- **Part 1, using reelfoot:** for agents connected to reelfoot as an MCP server and editing a reel for a user.
- **Part 2, working on this repository:** for coding agents changing reelfoot itself.

---

## Part 1: Using reelfoot to make a reel

You are the editor. reelfoot reports facts (frames, transcripts, beats, cuts) and does exactly what you ask. It never picks a moment or writes text on its own.

### Before you start, settle with the user

1. **The video:** a local path or a link to any site.
2. **The moment:** for example "Bellingham's goal" or "the last-minute save".
3. **The music:** a local file.
4. **Text:** none, their exact words, or lines you write. If they didn't say, ask. Never add text they didn't ask for.
5. **Shape:** 9:16 (default) or 1:1, and a maximum length (default 30 s).

### Workflow

1. **Add the media.** Call `add_media` for the video and the song.
   - For links, read the returned `title`, `description` and `chapters` first. They often give the minute of the moment.
2. **Find the moment.** Work from the cheapest clue to the most expensive:
   - **Description and chapters:** free.
   - **`transcribe(query="<name or phrase>")`:** commentary usually names the player within a few seconds of the action. Fuzzy matching finds misspellings such as "Schupellingham" for Bellingham. The first run takes minutes, so expect a `job_id`.
   - **`look(src_start, src_end, every_s)`:** a contact sheet around each candidate. Then `look(src_start)` on single frames to confirm details such as a shirt name, a "GOAL" graphic or the scoreboard.
   - **`detect_shots`:** separates the live action from the replays. Replays are good for slow motion and close-ups.
     - Start clips at a shot's `clean_in`, not exactly on the cut.
     - Short dissolves at replay boundaries can be missed, so check them with `look(every_s=0.1)`.
   - If the video has no commentary, `transcribe` says so in its `note`. Read the scoreboard with `look(region=…)` instead.
3. **Confirm with the user** before editing if there's any doubt. Show them the frame and its timestamp.
4. **Analyse the music.** Call `analyze_music(song)` and read `has_drop` and `verdict`.
   - **The song has a drop:** pick one from `drops[].song_t`. The biggest `rise_db` is usually the best one.
   - **The song has no drop:** many songs are equally loud throughout. Tell the user before editing: landing the moment on an `accents[].song_t` hit is in time with the beat but gives no lift in energy. Let them choose between keeping the song and picking one with a quiet build-up or a breakdown before a loud section.
5. **Build the reel.**
   - Call `create_project`, then `add_clip` for each shot in order. A proven structure:
     - **Hook (≈2 s):** the most striking image, often a replay of the skill, in slow motion.
     - **Build-up and moment (≈8 s):** the live play, ending a beat after the key action.
     - **Reaction (≈2 s):** a close-up of the player, `layout: "fill"`.
     - **Replays (2–4 shots):** slow motion of the key action (`speed` 0.5–0.75) from different angles.
     - **Ending (≈5 s):** the celebration close-up.
   - Choose `crop` from `look(..., grid=true)`. The grid lines give x in source pixels.
     - Crop x is the left edge of the crop window.
     - For a 1920×1080 source, the window is 1080 px wide for `square_blur` and 608 px wide for `fill` in 9:16. In 1:1 it is 1080 px for every layout. `get_project` shows each clip's `crop_window`.
     - Use keyframes `[[t, x], …]`, with t in seconds after `src_in` (source time), to follow the action.
   - If a crop cuts a scoreboard or logo in half, hide it with `blur: [{x, y, w, h}]`.
6. **Set the audio.**
   - Call `set_music(align={song_t: <drop>, at: {media_id, src_t: <moment>}})` so the drop lands on the moment.
   - Add the best commentary lines with `add_audio`, or keep a clip's own sound with `keep_audio`. Ducking lowers the music under them automatically.
   - Add `add_effect("flash")` and `add_effect("zoom_punch")` at the moment.
7. **Add text, only if wanted.** Call `add_text`.
   - Use the user's words with `origin: "user"`, or your own lines with `origin: "agent"`.
   - Keep lines short: a hook at the start, labels on replays, a call to action at the end.
   - Text is drawn in capitals. Latin, Cyrillic and Greek work; emoji are rejected.
   - In 9:16 `square_blur` clips, use `bottom` rather than `lower` to keep text off the picture.
   - `update_item` changes only the fields you name.
8. **Check.**
   - Call `get_project` and fix every warning.
   - Call `preview` and look at the image: is the action inside the frame in every tile? Is the text readable and clear of the edges?
9. **Render.** Call `render(output_path=...)` into a folder the user can open, then tell them where the file is.
   - To replace an earlier render, pass `overwrite: true`.

### Rules

- **Times.** Name which clock a time is on.
  - `src_*` is a time in the source video.
  - `song_*` is a time in the music file.
  - `reel_*` is a time in the finished reel.
  - Use seconds or `"m:ss.s"`.
- **Anchors.** Prefer source anchors (`{media_id, src_t}`) over reel times for anything tied to a moment. They stay correct when clips move.
  - If the same source moment is in two clips, such as a slow-motion repeat, add `clip_id`.
  - Reel times are whole frames and match the rendered file.
- **Long work.** Long tools, including `look` over long ranges, return a `job_id` after about 50 s. Call `job_status(job_id, wait_s=55)` until `state` is `done`. Don't start the same job twice.
- **Errors.** Errors come back as `{error: {code, message, fix}}`. Follow `fix`, or tell the user what it says.
  - `login_required`: offer to retry with `cookies_from_browser: "firefox"` once the user is signed in there.
  - `drm_protected`: ask the user for a local file.
  - `ffmpeg_missing` (macOS): ask the user to run `brew install ffmpeg` and restart the assistant app.
- **No progress bar.** Never add a progress bar or timeline tracker, and don't imitate one with text.
- **Rights.** Remind the user, once, that they need the rights to the footage and music they post.

---

## Part 2: Working on this repository

### Layout

```
src/
  index.ts        MCP server: tool definitions (names, descriptions, zod schemas) and the error wrapper
  util.ts         paths, allowed-folder checks, process runner (never uses a shell), time parsing
  components.ts   finds or downloads ffmpeg and yt-dlp (checksums verified); the font path
  jobs.ts         background jobs: progress, wait-or-return-job_id, cancel
  media.ts        add_media: local files, links via yt-dlp, typed download errors, probing
  inspect.ts      look (frames, contact sheets), detect_shots, analyze_music (FFT and tempo in pure TS)
  transcribe.ts   Whisper via transformers.js, transcript cache, fuzzy search
  project.ts      the project model, frame-exact timeline maths, anchors, validation, warnings
  text.ts         text styles, colours, font choice by glyph coverage (cmap), wrapping and layout
  render.ts       ffmpeg graphs: one run per clip (cached, exact frame count), then a final pass for effects, text and the audio mix
assets/fonts/     Anton, plus Fira Sans Extra Condensed Black for Cyrillic/Greek (both OFL); the only bundled assets
test/unit/        node:test checks of pure logic (run against dist/)
test/regression.mjs       one scripted check per bug found by the agent tests, over MCP stdio, in a throwaway home
test/e2e-bellingham.mjs   drives the real server over stdio and rebuilds a reference reel
test/smoke-fresh-install.mjs   first-run downloads + link download + 1:1, in a throwaway home folder
test/scenarios.mjs        replays saved real edits (test/scenarios/*.json), each with its own video and song, then renders and checks them
docs/DESIGN.md    tool design and the reasons behind it
```

### Commands

```bash
npm install
npm run build            # tsc -> dist/
npm test                 # unit + regression: the everyday check
npm run test:unit        # fast, no media needed
npm run test:regression  # ~2 min, needs the same media as e2e: one check per known bug
npm run test:e2e         # needs REELFOOT_TEST_VIDEO and REELFOOT_TEST_SONG (or ../highlights.mp4, ../song.mp3); add -- --skip-transcribe to skip Whisper
npm run test:smoke       # empty REELFOOT_HOME, system binaries ignored: checks first-run downloads, a link download and a 1:1 preview
npm run test:scenarios   # needs the match videos (REELFOOT_SCENARIO_VIDEOS, default ../videos) and songs (REELFOOT_SCENARIO_MUSIC, default ../music)
```

`test:scenarios` replays three saved edits that agents made from the tool descriptions alone. It runs no AI, so it costs no tokens. It checks that real edits still build and render: size, length, loudness, and that the drop is audible at the moment. It doesn't show whether an agent can work out how to use reelfoot. For that, run a native test: give an agent connected to reelfoot a video, a moment and a song, and nothing else.

Always run `npm run build && npm run test:unit` before you finish. Run the e2e test when you change `render.ts`, `project.ts` or `media.ts`.

### Conventions

- **stdout belongs to MCP.** Log only with `console.error`, never `console.log`, in `src/`.
- **No shells, no raw arguments.**
  - Run binaries with `run`/`runOk` from `util.ts`, passing an argument array.
  - Never pass agent-supplied strings into an ffmpeg filter without validating them. See `textColor`, and text going through `textfile` with `expansion=none`.
- **Every file path from a tool argument goes through `checkAllowed`.**
- **Errors.**
  - Throw `ReelError(code, message, fix)` with a stable `code` and a `fix` the agent can act on.
  - Add new codes to the list in AGENTS.md Part 1 and in the `add_media` description if they're user-facing.
- **Tool descriptions are the agent's manual.** When behaviour changes, update the description in `index.ts`, Part 1 of this file, and `docs/DESIGN.md`.
- **Keep the tool count small.** Prefer a new option on an existing tool over a new tool. The design deliberately went from 32 tools to 18.
- **Product rules:**
  - Renders never include a progress bar or timeline tracker.
  - Text is never generated by the server.
- **Never commit media, cookies, downloaded binaries or models.** `.gitignore` covers them, so keep it that way.
- **Style:** TypeScript strict mode, ES modules, Node ≥ 20, no new runtime dependencies without a good reason.
