# reelfoot

**Turn any video and a song into a short vertical reel by asking your AI assistant.**

Share a link to a match, tell the assistant which moment you want ("Bellingham's goal"), give it a song, and get back a 9:16 reel ready for TikTok, Instagram Reels or YouTube Shorts. The reel has the key moment, slow motion, the music drop landing on the goal, and commentary over the top. On-screen text is optional.

reelfoot is an [MCP](https://modelcontextprotocol.io) server. It gives an assistant such as Claude a set of video-editing tools that run on your own computer. The assistant does the creative work: it finds the moment, picks the shots and writes any text. reelfoot does the technical work: downloading, frames, transcripts, music analysis and rendering.

> **Status:** early (v0.1). It works end to end on Windows and is tested there. macOS and Linux should work but haven't been tested yet (on macOS, install ffmpeg with Homebrew first). Automatic tracking (letting the crop follow the ball) isn't available yet. The assistant sets crops itself by looking at frames.

---

## What you can ask for

> "Here's the highlights video: https://www.youtube.com/watch?v=… Make a 30-second reel of Bellingham's goal with this song: C:\Music\song.mp3. No text."

> "Same reel, but add the text *WAIT FOR IT…* before the goal."

> "Write a hook and a call to action yourself, then render a 1:1 version too."

What it can do:

- **Videos from almost anywhere.** Use a local file, or a link to YouTube, X, Reddit, Twitch, Google Drive, Dropbox, a direct `.mp4` link, or about 1,700 other sites (via [yt-dlp](https://github.com/yt-dlp/yt-dlp)).
- **Finds the moment.** It reads the video's description and chapters, transcribes the commentary (even misspelled names match), shows frames and contact sheets, and finds camera cuts and replays.
- **Edits to the beat.** It measures the song's tempo and drops, and lines a drop up with the key moment.
- **Several looks per reel.** Full-screen close-ups, a square window over a blurred background for wide shots, slow motion, a flash and zoom punch on the goal, and blur to hide things like a half-cropped scoreboard.
- **Optional text, three ways.**
  - None.
  - Your exact words.
  - Lines the assistant writes.
- **Ready to post.** Output is 1080×1920 (or 1080×1080), H.264/AAC, with loudness normalised to −14 LUFS. There's no watermark and no progress bar.

---

## Install

You need **Node.js 20 or newer** ([download](https://nodejs.org)). Everything else downloads automatically the first time it's needed: ffmpeg, yt-dlp and the speech-to-text model. The fonts are included.

**On macOS**, also install ffmpeg with [Homebrew](https://brew.sh): `brew install ffmpeg`. reelfoot only downloads ffmpeg builds with published checksums, and there is no such build for macOS. It finds Homebrew's copy even when the assistant app is started from the Dock.

### From source (for now)

```bash
git clone https://github.com/whoisthisadam/reelfoot.git
cd reelfoot
npm install
npm run build
```

Then connect it to your assistant:

**Claude Desktop.** Open *Settings → Developer → Edit Config* and add:

```json
{
  "mcpServers": {
    "reelfoot": {
      "command": "node",
      "args": ["C:/path/to/reelfoot/dist/index.js"],
      "env": { "REELFOOT_ALLOWED_DIRS": "C:/Users/you/Videos;C:/Users/you/Music" }
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add reelfoot -- node /path/to/reelfoot/dist/index.js
```

**Other MCP clients** (Cursor, VS Code, and others) use the same command, `node /path/to/reelfoot/dist/index.js`, over stdio.

Coming soon: a one-click Claude Desktop extension (`.mcpb`) and `npx reelfoot`.

> **ChatGPT** only connects to remote MCP servers, and reelfoot runs locally. It doesn't work with ChatGPT yet.

---

## Settings

All settings are optional environment variables.

| Variable | Default | What it does |
|---|---|---|
| `REELFOOT_ALLOWED_DIRS` | your home folder | Folders reelfoot may read media from and save reels to. Separate them with `;` on Windows and `:` elsewhere. |
| `REELFOOT_HOME` | `~/.reelfoot` | Where downloads, tools, models and project state are kept. |
| `REELFOOT_FFMPEG`, `REELFOOT_YTDLP` | – | Use your own copies of these programs instead of the downloaded ones. |
| `REELFOOT_MAX_DOWNLOAD_S` | `10800` (3 h) | Longest video a link may point to. |
| `REELFOOT_MAX_DOWNLOAD_SIZE` | `2G` | Largest download allowed. |
| `REELFOOT_WAIT_S` | `50` | How long a tool waits for slow work before returning a job id to check later. |

---

## Links that need a login, and links that can't work

| Link | What happens |
|---|---|
| YouTube, X, Reddit, Twitch, Drive, Dropbox, direct files | Should just work. |
| Instagram, Vimeo, sometimes TikTok and Facebook | Need you to be signed in. The assistant can retry using your **Firefox** cookies (`cookies_from_browser: "firefox"`) or a `cookies.txt` file. Cookies are used for that download only and never stored. Chrome on Windows can't be read by other programs. |
| Netflix, the DAZN app, most paid sports players | DRM-protected, so they can't be downloaded. Use a file you have the rights to. |

You can always pass a local file instead of a link.

---

## The tools

These are the 18 tools reelfoot gives your assistant.

| Group | Tools |
|---|---|
| Setup and media | `setup_status`, `add_media` |
| Finding the moment | `transcribe`, `look`, `detect_shots`, `analyze_music` |
| Building the reel | `create_project`, `add_clip`, `set_music`, `add_audio`, `add_effect`, `add_text`, `update_item`, `remove_item`, `get_project` |
| Output | `preview`, `render`, `job_status` |

The design and the reasoning behind each tool are in [docs/DESIGN.md](docs/DESIGN.md). Guidance for AI agents is in [AGENTS.md](AGENTS.md).

---

## Privacy and rights

- **Runs on your computer.** Videos, songs and transcripts stay on your machine. Network access is only used to download what you ask for, plus the tools and models on first use.
- **Limited file access.** reelfoot only reads and writes inside the folders you allow. It never runs shell commands or raw ffmpeg arguments supplied by the assistant.
- **Your responsibility.** Make sure you have the right to use the footage and music. Match footage and commercial songs are usually copyrighted, and platforms may mute or remove reels that use them.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "outside the allowed folders" | Add the folder to `REELFOOT_ALLOWED_DIRS` and restart your assistant. |
| A link fails with `login_required` | Sign in to the site in Firefox, then ask the assistant to retry with Firefox cookies. |
| A site that used to work fails | reelfoot updates its own yt-dlp copy and retries once. If you set `REELFOOT_YTDLP`, update that copy yourself. |
| The first transcription is slow | The first run downloads the speech model (about 250 MB). After that, a 10-minute video takes a few minutes on a laptop CPU. |
| Something else | Ask the assistant to run `setup_status` and share its output in an issue. |

---

## Development

```bash
npm install
npm run build            # compile TypeScript to dist/
npm test                 # unit + regression (the everyday check)
npm run test:unit        # seconds: pure logic, no media needed
npm run test:regression  # ~2 min: one scripted check per known bug, over the MCP protocol (needs your own test video and song)
npm run test:e2e         # ~2 min: rebuilds a sample reel through the MCP protocol (same media)
npm run test:smoke       # ~3 min: a brand-new install (downloads ffmpeg and yt-dlp, a YouTube link, 1:1)
npm run test:scenarios   # ~5 min: replays three saved real edits, each with its own match video and song (needs that media locally)
```

The test video and song aren't in the repo. Point `REELFOOT_TEST_VIDEO` and `REELFOOT_TEST_SONG` at your own files, or put `highlights.mp4` and `song.mp3` next to the repo folder. None of these tests use an AI model, so they cost nothing to run.

See [AGENTS.md](AGENTS.md) for the code layout and conventions.

---

## Licence and credits

reelfoot is released under the [MIT licence](LICENSE). It uses:

- **[FFmpeg](https://ffmpeg.org)**, downloaded on first use on Windows and Linux (on macOS you install it with Homebrew). The builds come from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) under the GPL; their source is linked from there.
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** (Unlicense), downloaded on first use.
- **[Whisper](https://github.com/openai/whisper)** speech models (MIT), run with [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0).
- **[Anton](https://github.com/googlefonts/AntonFont)** font (SIL Open Font License), included in `assets/fonts`.
- **[Fira Sans Extra Condensed](https://github.com/mozilla/Fira)** Black (SIL Open Font License), included in `assets/fonts` for Cyrillic and Greek text.
