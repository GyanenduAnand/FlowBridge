import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, STATE_FILE } from "./config.js";

function defaultState() {
  return {
    version: 1,
    settings: {
      pacing: "normal", // safe | normal | fast
      batchSize: 4,
      download2k: false,
      download1080p: false,
      useDebugger: true,
    },
    jobs: [],
    runs: {},
    // projectId -> { sha256 -> { assetName, originalPath, uploadedAt } }
    uploadedAssets: {},
    stats: {
      totalCompleted: 0,
      totalFailed: 0,
      todayDate: todayKey(),
      todayImages: 0,
      todayVideos: 0,
    },
  };
}

export function todayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest("hex");
}

export class StateStore {
  constructor(filePath = STATE_FILE) {
    this.filePath = filePath;
    this.data = this._load();
    this._saveTimer = null;
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        const base = defaultState();
        return {
          ...base,
          ...raw,
          settings: { ...base.settings, ...(raw.settings || {}) },
          stats: { ...base.stats, ...(raw.stats || {}) },
          runs: raw.runs || {},
          uploadedAssets: raw.uploadedAssets || {},
          jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
        };
      }
    } catch {
      // Corrupt file fallback — start clean while preserving nothing broken
    }
    return defaultState();
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  saveSoon() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.save();
    }, 150);
    this._saveTimer.unref?.();
  }

  _rollToday() {
    const today = todayKey();
    if (this.data.stats.todayDate !== today) {
      this.data.stats.todayDate = today;
      this.data.stats.todayImages = 0;
      this.data.stats.todayVideos = 0;
    }
  }

  recordCompleted(kind) {
    this._rollToday();
    this.data.stats.totalCompleted += 1;
    if (kind === "image") this.data.stats.todayImages += 1;
    if (kind === "video") this.data.stats.todayVideos += 1;
    this.saveSoon();
  }

  recordFailed() {
    this._rollToday();
    this.data.stats.totalFailed += 1;
    this.saveSoon();
  }

  getStats() {
    this._rollToday();
    return { ...this.data.stats };
  }

  getSettings() {
    return { ...this.data.settings };
  }

  updateSettings(patch) {
    const allowed = ["pacing", "batchSize", "download2k", "download1080p", "useDebugger"];
    for (const k of allowed) {
      if (patch[k] !== undefined) this.data.settings[k] = patch[k];
    }
    this.save();
    return this.getSettings();
  }

  rememberUploadedAsset(projectId, hash, assetName, originalPath) {
    const key = projectId || "__default__";
    if (!this.data.uploadedAssets[key]) this.data.uploadedAssets[key] = {};
    this.data.uploadedAssets[key][hash] = {
      assetName,
      originalPath,
      uploadedAt: new Date().toISOString(),
    };
    this.saveSoon();
  }

  lookupUploadedAsset(projectId, hash) {
    const key = projectId || "__default__";
    return this.data.uploadedAssets[key]?.[hash] || null;
  }

  recordRunJob(runName, job) {
    if (!runName) return;
    if (!this.data.runs[runName]) {
      this.data.runs[runName] = {
        name: runName,
        createdAt: new Date().toISOString(),
        jobs: [],
      };
    }
    const existing = this.data.runs[runName].jobs.find((j) => j.id === job.id);
    if (!existing) {
      this.data.runs[runName].jobs.push({
        id: job.id,
        index: job.index ?? null,
        mode: job.mode,
        prompt: job.prompt,
        status: job.status,
      });
    } else {
      existing.status = job.status;
    }
    this.saveSoon();
  }

  pruneJobs(maxJobs = 500) {
    if (this.data.jobs.length <= maxJobs) return;
    const active = this.data.jobs.filter((j) => j.status === "queued" || j.status === "running" || j.status === "downloading");
    const done = this.data.jobs.filter((j) => j.status !== "queued" && j.status !== "running" && j.status !== "downloading");
    const keepDone = Math.max(0, maxJobs - active.length);
    this.data.jobs = [...done.slice(-keepDone), ...active];
  }
}

export { STATE_DIR };
