<p align="center">
  <img src="assets/logo.png" alt="FlowBridge Logo" width="128" height="128" />
</p>

<h1 align="center">FlowBridge</h1>

<p align="center">
  <strong>Free, open-source Chrome MV3 extension + local MCP bridge for Google Flow (Nano Banana &amp; Veo).</strong><br/>
  Zero extension daily caps · Zero side-panel lock · Works behind other apps · Manual 2K Upscaled downloads · MIT Licensed
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-22c55e.svg" />
  <img alt="Chrome MV3" src="https://img.shields.io/badge/Chrome-Manifest%20V3-38bdf8.svg" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-10b981.svg" />
  <img alt="MCP Ready" src="https://img.shields.io/badge/MCP-Ready-a855f7.svg" />
</p>

---

## Why FlowBridge? (How It Helps You)

Generating images and videos inside **Google Flow** (`flow.google.com`) manually takes endless clicking, waiting, renaming, and downloading — and paid third-party connector extensions add daily limits or force you to keep a side panel open.

**FlowBridge turns your own logged-in Google Flow browser session into a fast, hands-free local automation pipeline** for AI agents (Antigravity, Claude Code, Cursor, or any MCP client):

- **Save hours of manual work** — describe a shot (or a whole list of shots) to your AI agent; FlowBridge configures Flow, submits prompts, waits for completion, and saves files straight into your project folder with exact filenames.
- **No artificial extension limits** — unlimited local queue with no daily caps, no subscriptions, and no side-panel lock.
- **Keep working while it generates** — unlike tools that freeze whenever you switch apps, FlowBridge keeps running behind Antigravity, VS Code, or your browser-free workspace (just keep the Flow tab active inside a non-minimized Chrome window).
- **Sharper 2K images automatically** — clicks Flow's real **`⋮` → `Download` → `2K Upscaled`** menu button (`2688×1512`, ~6.9 MB PNGs) instead of saving compressed previews.
- **Safe & respectful pacing** — randomized delays, real debugger input events, automatic manual-activity pausing, and progressive anti-bot cooldowns (`2–3m → 4–6m → 8–10m`).
- **Easy maintenance when Google updates Flow** — every UI selector lives in one external `extension/selectors.json` file that **hot-reloads live** with no restart, plus automatic DOM/ARIA dumps whenever a button moves.

> **Important:** FlowBridge removes *only* third-party extension limits. Your own Google Flow account credits, quotas, and anti-bot checks still apply.

---

## Verified Live Output

Every image below was generated, detected, downloaded, converted, and saved automatically by FlowBridge on Google Flow:

![FlowBridge Verified Live Output](assets/live-showcase.png)

---

## How It Works

![How FlowBridge Works](assets/how-it-works.png)

1. **AI Agent (MCP):** Calls tools like `flow_generate`, `flow_status`, `flow_get_job`, `flow_list_jobs`, `flow_control`, and `flow_doctor`.
2. **Local Bridge Daemon (`127.0.0.1:41777`):** Auto-starts locally, validates every request before touching the browser (files exist, aspect ratio rules, ingredient caps), manages the queue + anti-bot backoff, deduplicates uploaded references by SHA-256 hash per project, and converts WebP downloads to valid PNG/JPG when requested.
3. **Chrome Extension (MV3):** Connects over local WebSocket, uses unthrottled service-worker timers + `MutationObserver` so it never stalls behind other apps, sends trusted pointer/keyboard input via `chrome.debugger`, and captures Chrome's real `2K Upscaled` download.
4. **Google Flow (`flow.google.com`):** Runs entirely inside your own signed-in session — zero API keys, zero external servers, 100% local.
5. **Project Folder:** Files land right where you want them (`output_dir` + `filename`), ready for editing or video pipelines.

---

## 3-Step Setup on Any Computer

![FlowBridge 3-Step Setup](assets/quick-setup.png)

There are **zero hardcoded paths** anywhere in this repository — copy or clone the **entire `FlowBridge` folder** onto any Windows, macOS, or Linux machine:

### Requirements
- **Google Chrome** (or Edge / Brave)
- **Node.js 20+** ([nodejs.org](https://nodejs.org))
- *(Optional)* **ffmpeg** on `PATH` to auto-convert WebP outputs into valid `.png` / `.jpg` files

### Step 1 — Run Setup
- **Windows (PowerShell):**
  ```powershell
  .\setup.ps1
  ```
- **macOS / Linux:**
  ```bash
  chmod +x setup.sh && ./setup.sh
  ```

This installs bridge dependencies, runs the unit test suite (`5/5`), and prints the exact MCP JSON snippet for your computer.

### Step 2 — Load the Chrome Extension
1. Open `chrome://extensions`
2. Turn **ON** **Developer mode** (top-right toggle)
3. Click **Load unpacked** → select the **`extension/`** folder inside this repo
4. Open `https://flow.google.com/`, log in, and open any project

### Step 3 — Connect Your AI Agent (MCP)
Paste the snippet printed by `setup.ps1` / `setup.sh` into your agent's MCP config (for Antigravity: `~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "free-flow-bridge": {
      "command": "node",
      "args": ["/path/to/free-flow-bridge/bridge/src/mcp-server.js"]
    }
  }
}
```

Reload your AI agent and ask it to run `flow_doctor` (or click **Run Selector Healthcheck** in the Chrome extension popup).

---

## Supported Features & Modes

### All 14 Native Image Aspect Ratios (Nano Banana 3)
`8:1` · `4:1` · `21:9` · `16:9` · `3:2` · `4:3` · `5:4` · `1:8` · `1:4` · `9:16` · `2:3` · `3:4` · `4:5` · `1:1`

### Generation Modes
| Status | Modes |
|---|---|
| **Phase 1 (Core)** | `flow-text-to-image`, `flow-image-to-image`, `flow-frame-to-video`, `flow-ingredients-to-video`, `flow-upload-assets`, `flow-rename-asset` |
| **Phase 2 (Schema ready)** | `flow-text-to-video`, `flow-video-to-video`, `flow-extend-video`, `flow-create-character`, `flow-set-voice` |

### Anti-Bot & Reliability Safeguards
- Randomized item & batch delays (`safe` / `normal` / `fast` presets)
- Real pointer movement before clicking `Start generation`
- Passive manual-activity detector (ignores FlowBridge's own clicks via `isSelfActing`)
- On *"We noticed some unusual activity..."*: re-queues at the front **without duplicate submits**, pauses **2–3 min → 4–6 min → 8–10 min**, reloads the tab, runs 2 single-item warm-ups, and resets after 1 clean success
- Never retries `policy_block` or `selector_miss`
- Automatic DOM/ARIA snapshots saved to `logs/selector-dumps/` on any selector miss

### Updating Selectors When Google Changes the UI
All selectors live in [`extension/selectors.json`](extension/selectors.json). Edit the file and save — the bridge daemon **hot-pushes** the update to Chrome immediately with zero extension reload needed.

---

## Running Tests
```bash
cd bridge
npm test
```

## Repository Structure
```text
free-flow-bridge/
├── assets/          # Logo, architecture diagram, setup guide & live showcase
├── bridge/          # Local Node.js daemon, queue, validator, MCP server & tests
├── extension/       # Unpacked Chrome MV3 extension + hot-reloadable selectors.json
├── setup.ps1        # One-command Windows setup
├── setup.sh         # One-command macOS/Linux setup
├── LICENSE          # MIT License
└── README.md
```

## License
Released under the [MIT License](LICENSE). Clean-room independent project — not affiliated with Google or any third-party Flow extension.
