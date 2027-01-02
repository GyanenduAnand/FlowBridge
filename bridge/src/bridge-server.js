import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import {
  BRIDGE_HOST,
  BRIDGE_LOG_FILE,
  BRIDGE_PORT,
  BRIDGE_VERSION,
  DUMPS_DIR,
  EXTENSION_DIR,
  LOGS_DIR,
  SELECTORS_PATH,
} from "./config.js";
import { JobQueue } from "./queue.js";
import { StateStore, sha256File } from "./state.js";
import { validateJobInput } from "./validator.js";

fs.mkdirSync(DUMPS_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(BRIDGE_LOG_FILE, line, "utf8");
  } catch {
    // ignore log write errors
  }
  console.error(line.trimEnd());
}

function guessMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  return "application/octet-stream";
}

function safeSlug(text, max = 36) {
  return String(text || "output")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, max) || "output";
}

function loadSelectorsJson() {
  try {
    return JSON.parse(fs.readFileSync(SELECTORS_PATH, "utf8"));
  } catch (err) {
    logLine(`Failed to read selectors.json: ${err.message}`);
    return null;
  }
}

function saveSelectorDump(label, payload) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safe = safeSlug(label || "dump", 40);
  const filePath = path.join(DUMPS_DIR, `${stamp}_${safe}.json`);
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
  logLine(`Saved selector dump: ${filePath}`);
  return filePath;
}

function detectFileExtByMagic(filePath, fallbackExt) {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return ".webp";
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return ".png";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
    if (buf.subarray(4, 8).toString("ascii") === "ftyp") return ".mp4";
  } catch {
    // ignore
  }
  return fallbackExt;
}

function relocateOutputFile(srcPath, job, partIndex, totalParts) {
  if (!job.outputDir) return srcPath;
  if (!srcPath || !fs.existsSync(srcPath)) return srcPath;
  fs.mkdirSync(job.outputDir, { recursive: true });
  const realExt = detectFileExtByMagic(srcPath, path.extname(srcPath) || (job.kind === "video" ? ".mp4" : ".png"));
  let targetName;
  if (job.filename) {
    const parsed = path.parse(job.filename);
    const baseExt = parsed.ext || realExt;
    targetName = totalParts > 1 ? `${parsed.name}_${partIndex + 1}${baseExt}` : `${parsed.name}${baseExt}`;
  } else if (job.index != null) {
    const idx = String(job.index).padStart(2, "0");
    const suffix = totalParts > 1 ? `_${partIndex + 1}` : "";
    targetName = `${idx}_${safeSlug(job.prompt)}${suffix}${realExt}`;
  } else {
    targetName = `${path.parse(srcPath).name}${realExt}`;
  }
  const destPath = path.join(job.outputDir, targetName);
  const wantExt = path.extname(destPath).toLowerCase();
  // Convert via ffmpeg when user requested .png/.jpg but Flow served .webp
  if (job.kind === "image" && realExt !== wantExt && (wantExt === ".png" || wantExt === ".jpg" || wantExt === ".jpeg")) {
    try {
      execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", srcPath, destPath]);
      return destPath;
    } catch {
      // Fallback: save with actual extension so file is never mislabeled
      const fixed = destPath.slice(0, -wantExt.length) + realExt;
      fs.copyFileSync(srcPath, fixed);
      return fixed;
    }
  }
  fs.copyFileSync(srcPath, destPath);
  return destPath;
}

const store = new StateStore();
let extSocket = null;
const pendingDoctor = new Map(); // reqId -> { resolve, timer }

function sendToExtension(message) {
  if (!extSocket || extSocket.readyState !== 1) return false;
  extSocket.send(JSON.stringify(message));
  return true;
}

function buildDispatchPayload(job, projectId) {
  const refs = [];

  for (const name of job.assetNames || []) {
    refs.push({ kind: "asset", assetName: name });
  }

  for (const imgPath of job.imagePaths || []) {
    const hash = sha256File(imgPath);
    const cached = job.mode === "flow-upload-assets"
      ? null
      : store.lookupUploadedAsset(projectId, hash);
    if (cached) {
      refs.push({
        kind: "asset",
        assetName: cached.assetName,
        hash,
        originalPath: imgPath,
        reusedFromCache: true,
      });
    } else {
      const buf = fs.readFileSync(imgPath);
      refs.push({
        kind: "file",
        filename: path.basename(imgPath),
        mimeType: guessMime(imgPath),
        base64: buf.toString("base64"),
        hash,
        originalPath: imgPath,
      });
    }
  }

  let videoRef = null;
  if (job.videoPath) {
    const buf = fs.readFileSync(job.videoPath);
    videoRef = {
      kind: "file",
      filename: path.basename(job.videoPath),
      mimeType: guessMime(job.videoPath),
      base64: buf.toString("base64"),
      hash: sha256File(job.videoPath),
      originalPath: job.videoPath,
    };
  }

  return {
    type: "job.dispatch",
    job: {
      id: job.id,
      mode: job.mode,
      kind: job.kind,
      prompt: job.prompt,
      model: job.model,
      aspectRatio: job.aspectRatio,
      duration: job.duration,
      outputs: job.outputs,
      refs,
      videoRef,
      newName: job.newName,
      newProject: job.newProject,
      folder: job.folder,
      index: job.index,
      filename: job.filename,
      voice: job.voice,
      voiceStyle: job.voiceStyle,
      voiceName: job.voiceName,
      bodyPrompt: job.bodyPrompt,
      characterName: job.characterName,
      settings: store.getSettings(),
    },
  };
}

const queue = new JobQueue(store, {
  onLog: logLine,
  onReloadTab: async () => {
    sendToExtension({ type: "tab.reload" });
  },
  onDispatch: async (job) => {
    const payload = buildDispatchPayload(job, queue.extensionState.projectId);
    const ok = sendToExtension(payload);
    if (!ok) {
      throw new Error("Extension socket not connected");
    }
    logLine(`Dispatched ${job.id} (${job.mode}, model=${job.model || "n/a"})`);
  },
});

// Watch selectors.json for live hot-reload into the extension
let watchTimer = null;
try {
  fs.watch(SELECTORS_PATH, () => {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      const selectors = loadSelectorsJson();
      if (selectors && sendToExtension({ type: "selectors.update", selectors })) {
        logLine("Hot-pushed updated selectors.json to extension.");
      }
    }, 250);
  });
} catch {
  // Ignore watch errors
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
  const method = req.method || "GET";

  try {
    if (method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, version: BRIDGE_VERSION, pid: process.pid });
    }

    if (method === "GET" && url.pathname === "/status") {
      return sendJson(res, 200, {
        bridge: "up",
        bridgeVersion: BRIDGE_VERSION,
        selectorsVersion: loadSelectorsJson()?.version || null,
        ...queue.getStatusSnapshot(),
      });
    }

    if (method === "GET" && url.pathname === "/selectors") {
      const selectors = loadSelectorsJson();
      return sendJson(res, selectors ? 200 : 500, selectors || { error: "Could not read selectors.json" });
    }

    if (method === "POST" && url.pathname === "/jobs") {
      const body = await readJsonBody(req);
      const check = validateJobInput(body);
      if (!check.ok) {
        return sendJson(res, 400, { ok: false, errors: check.errors, warnings: check.warnings });
      }
      const job = queue.enqueue(check.normalized);
      return sendJson(res, 201, { ok: true, job, warnings: check.warnings });
    }

    if (method === "GET" && url.pathname === "/jobs") {
      const status = url.searchParams.get("status") || undefined;
      const runName = url.searchParams.get("run") || undefined;
      const limit = Number(url.searchParams.get("limit") || 50);
      return sendJson(res, 200, { ok: true, jobs: queue.listJobs({ status, runName, limit }) });
    }

    if (method === "POST" && url.pathname === "/runs/failed") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, failed: queue.getFailedForRun(body.run || undefined) });
    }

    const waitMatch = url.pathname.match(/^\/jobs\/([^/]+)\/wait$/);
    if (method === "GET" && waitMatch) {
      const timeoutMs = Math.min(60_000, Math.max(1000, Number(url.searchParams.get("timeoutMs") || 40_000)));
      const job = await queue.waitForJob(waitMatch[1], timeoutMs);
      if (!job) return sendJson(res, 404, { ok: false, error: "Job not found" });
      return sendJson(res, 200, { ok: true, job });
    }

    const jobMatch = url.pathname.match(/^\/jobs\/([^/]+)$/);
    if (method === "GET" && jobMatch) {
      const job = queue.getJob(jobMatch[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: "Job not found" });
      return sendJson(res, 200, { ok: true, job });
    }

    if (method === "POST" && url.pathname === "/queue/pause") {
      const body = await readJsonBody(req).catch(() => ({}));
      queue.pause(body.reason || "Paused by user");
      return sendJson(res, 200, { ok: true, ...queue.getStatusSnapshot() });
    }

    if (method === "POST" && url.pathname === "/queue/resume") {
      queue.resume();
      return sendJson(res, 200, { ok: true, ...queue.getStatusSnapshot() });
    }

    if (method === "POST" && url.pathname === "/queue/stop") {
      const body = await readJsonBody(req).catch(() => ({}));
      const cancelled = queue.stopAll(body.reason || "Stopped by user");
      sendToExtension({ type: "queue.stop" });
      return sendJson(res, 200, { ok: true, cancelled, ...queue.getStatusSnapshot() });
    }

    if (method === "POST" && url.pathname === "/settings") {
      const body = await readJsonBody(req);
      const settings = store.updateSettings(body);
      sendToExtension({ type: "settings.update", settings });
      queue.scheduleTick(100);
      return sendJson(res, 200, { ok: true, settings });
    }

    if (method === "POST" && url.pathname === "/download-2k-latest") {
      const body = await readJsonBody(req).catch(() => ({}));
      if (!extSocket || extSocket.readyState !== 1) {
        return sendJson(res, 200, { ok: false, error: "Extension not connected" });
      }
      const reqId = `dl2k_${Date.now()}`;
      const report = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingDoctor.delete(reqId);
          resolve({ ok: false, error: "2K download timed out (95s)" });
        }, 95_000);
        pendingDoctor.set(reqId, { resolve, timer });
        sendToExtension({ type: "download.latest2k", reqId, labelMatch: body.labelMatch || "" });
      });
      if (report?.ok && report.file && body.output_dir) {
        const fakeJob = {
          kind: "image",
          outputDir: body.output_dir,
          filename: body.filename || null,
          index: null,
          prompt: body.labelMatch || "upscaled_2k",
        };
        report.savedPath = relocateOutputFile(report.file, fakeJob, 0, 1);
      }
      return sendJson(res, 200, report);
    }

    if (method === "POST" && url.pathname === "/probe") {
      const selectors = loadSelectorsJson();
      if (!extSocket || extSocket.readyState !== 1) {
        return sendJson(res, 200, { ok: false, error: "Extension not connected" });
      }
      const reqId = `probe_${Date.now()}`;
      const report = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingDoctor.delete(reqId);
          resolve({ ok: false, error: "Probe timed out (25s)" });
        }, 25_000);
        pendingDoctor.set(reqId, { resolve, timer });
        sendToExtension({ type: "probe.ui", reqId, selectors });
      });
      return sendJson(res, 200, report);
    }

    if (method === "POST" && url.pathname === "/doctor") {
      const selectors = loadSelectorsJson();
      if (!extSocket || extSocket.readyState !== 1) {
        return sendJson(res, 200, {
          ok: false,
          bridge: "up",
          extensionConnected: false,
          selectorsVersion: selectors?.version || null,
          advice: `Load ${EXTENSION_DIR} in chrome://extensions and open https://flow.google.com/.`,
        });
      }
      const reqId = `doc_${Date.now()}`;
      const report = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingDoctor.delete(reqId);
          resolve({ ok: false, error: "Healthcheck timed out (20s)" });
        }, 20_000);
        pendingDoctor.set(reqId, { resolve, timer });
        sendToExtension({ type: "doctor.run", reqId, selectors });
      });
      return sendJson(res, 200, {
        bridge: "up",
        extensionConnected: true,
        selectorsVersion: selectors?.version || null,
        ...report,
      });
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    logLine(`HTTP error on ${method} ${url.pathname}: ${err.message}`);
    return sendJson(res, 500, { ok: false, error: err.message });
  }
});

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const origin = req.headers.origin || "";
  // Only accept local extension or non-browser local clients
  if (origin && !origin.startsWith("chrome-extension://") && !origin.startsWith("http://127.0.0.1")) {
    logLine(`Rejected WS connection from origin: ${origin}`);
    ws.close(1008, "Forbidden origin");
    return;
  }

  if (extSocket && extSocket !== ws && extSocket.readyState === 1) {
    extSocket.close(4000, "Replaced by newer connection");
  }
  extSocket = ws;
  queue.updateExtensionState({ connected: true });
  logLine("Chrome extension connected via WebSocket.");

  // Send current settings + latest selectors.json immediately
  sendToExtension({
    type: "bridge.hello",
    bridgeVersion: BRIDGE_VERSION,
    settings: store.getSettings(),
    selectors: loadSelectorsJson(),
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    switch (msg.type) {
      case "ext.status":
        queue.updateExtensionState({
          connected: true,
          loggedIn: msg.loggedIn ?? queue.extensionState.loggedIn,
          visible: msg.visible ?? queue.extensionState.visible,
          layout: msg.layout ?? queue.extensionState.layout,
          url: msg.url ?? queue.extensionState.url,
          projectId: msg.projectId ?? queue.extensionState.projectId,
          userActive: Boolean(msg.userActive),
        });
        // Reply with live queue summary for the popup
        sendToExtension({ type: "bridge.status", status: queue.getStatusSnapshot() });
        break;

      case "job.submitted":
        queue.markSubmitted(msg.jobId);
        sendToExtension({ type: "bridge.status", status: queue.getStatusSnapshot() });
        break;

      case "tab.closed":
        queue.handleTabClosed(msg.reason);
        sendToExtension({ type: "bridge.status", status: queue.getStatusSnapshot() });
        break;

      case "job.downloading":
        queue.markDownloading(msg.jobId);
        break;

      case "job.asset_uploaded":
        if (msg.hash && msg.assetName) {
          store.rememberUploadedAsset(
            msg.projectId || queue.extensionState.projectId,
            msg.hash,
            msg.assetName,
            msg.originalPath || ""
          );
        }
        break;

      case "job.complete": {
        const job = queue.getJob(msg.jobId);
        const rawFiles = Array.isArray(msg.files) ? msg.files : [];
        const finalFiles = job
          ? rawFiles.map((f, i) => relocateOutputFile(f, job, i, rawFiles.length))
          : rawFiles;
        queue.completeJob(msg.jobId, { files: finalFiles, meta: msg.meta || {} });
        logLine(`Completed ${msg.jobId} -> ${finalFiles.length} file(s)`);
        sendToExtension({ type: "bridge.status", status: queue.getStatusSnapshot() });
        break;
      }

      case "job.failed": {
        let dumpFile = null;
        if (msg.dump) {
          dumpFile = saveSelectorDump(msg.dumpLabel || msg.errorCode || "failure", msg.dump);
        }
        queue.failJob(msg.jobId, {
          error: msg.error,
          errorCode: msg.errorCode || "unknown",
          dumpFile,
        });
        logLine(`Failed ${msg.jobId} [${msg.errorCode || "unknown"}]: ${msg.error}`);
        sendToExtension({ type: "bridge.status", status: queue.getStatusSnapshot() });
        break;
      }

      case "doctor.result": {
        let dumpFile = null;
        if (msg.dump) {
          dumpFile = saveSelectorDump("healthcheck", msg.dump);
        }
        const entry = pendingDoctor.get(msg.reqId);
        if (entry) {
          clearTimeout(entry.timer);
          pendingDoctor.delete(msg.reqId);
          entry.resolve({ ...msg.report, dumpFile });
        }
        break;
      }

      case "popup.action": {
        if (msg.action === "pause") queue.pause("Paused from extension popup");
        if (msg.action === "resume") queue.resume();
        if (msg.action === "stop") {
          queue.stopAll("Stopped from extension popup");
          sendToExtension({ type: "queue.stop" });
        }
        if (msg.action === "settings" && msg.settings) {
          store.updateSettings(msg.settings);
          sendToExtension({ type: "settings.update", settings: store.getSettings() });
          queue.scheduleTick(100);
        }
        sendToExtension({ type: "bridge.status", status: queue.getStatusSnapshot() });
        break;
      }

      default:
        break;
    }
  });

  ws.on("close", () => {
    if (extSocket === ws) {
      extSocket = null;
      queue.updateExtensionState({ connected: false });
      logLine("Chrome extension disconnected.");
    }
  });
});

server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
  logLine(`free-flow-bridge daemon listening on http://${BRIDGE_HOST}:${BRIDGE_PORT} (ws://.../ws)`);
});
