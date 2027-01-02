import crypto from "node:crypto";
import { ANTI_BOT, PACING_PRESETS } from "./config.js";

function randBetween(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

export class JobQueue {
  constructor(stateStore, { onDispatch, onReloadTab, onLog } = {}) {
    this.store = stateStore;
    this.onDispatch = onDispatch || (async () => {});
    this.onReloadTab = onReloadTab || (async () => {});
    this.onLog = onLog || (() => {});

    this.paused = false;
    this.pauseReason = null;
    this.cooldownUntil = null;
    this.consecutiveFlags = 0;
    this.warmupRemaining = 0;
    this.reloadBeforeResume = false;
    this.nextDispatchAt = 0;
    this.inFlight = new Set(); // job ids currently running in extension
    this.batchCountSinceDelay = 0;
    this.lastWarning = null;
    this.waiters = new Map(); // jobId -> Set<resolve>
    this._tickTimer = null;
    this._userActiveUntil = null;
    this._dispatching = false;
    this.extensionState = {
      connected: false,
      loggedIn: null,
      visible: null,
      layout: null,
      url: null,
      projectId: null,
      userActive: false,
    };

    // Recover any jobs left "running" or "downloading" across daemon restart.
    // Never blindly re-queue a job that was already submitted to Google Flow.
    for (const job of this.store.data.jobs) {
      if (job.status === "running" || job.status === "downloading") {
        if (job.submitted) {
          job.status = "failed";
          job.errorCode = "needs_check";
          job.error = "Daemon restarted after prompt was submitted. Check the Flow tab before retrying to avoid duplicate generation.";
        } else {
          job.status = "queued";
        }
        job.updatedAt = new Date().toISOString();
      }
    }
  }

  getPacing() {
    const settings = this.store.getSettings();
    const preset = PACING_PRESETS[settings.pacing] || PACING_PRESETS.normal;
    return {
      presetName: settings.pacing in PACING_PRESETS ? settings.pacing : "normal",
      batchSize: Math.max(1, Math.min(8, Number(settings.batchSize || preset.batchSize))),
      itemDelayMs: preset.itemDelayMs,
      batchDelayMs: preset.batchDelayMs,
    };
  }

  enqueue(normalized) {
    const id = `job_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const job = {
      id,
      status: "queued",
      attempts: 0,
      submitted: false,
      submittedAt: null,
      files: [],
      error: null,
      errorCode: null,
      dumpFile: null,
      createdAt: now,
      updatedAt: now,
      ...normalized,
    };
    this.store.data.jobs.push(job);
    this.store.pruneJobs(500);
    this.store.recordRunJob(job.runName, job);
    this.store.saveSoon();
    this.scheduleTick(50);
    return job;
  }

  getJob(id) {
    return this.store.data.jobs.find((j) => j.id === id) || null;
  }

  listJobs({ status, runName, limit = 50 } = {}) {
    let list = this.store.data.jobs;
    if (status) list = list.filter((j) => j.status === status);
    if (runName) list = list.filter((j) => j.runName === runName);
    return list.slice(-limit);
  }

  getFailedForRun(runName) {
    const failed = this.store.data.jobs.filter(
      (j) => j.status === "failed" && (!runName || j.runName === runName)
    );
    // Drop a failure if a later succeeded job replaced the same run+index
    return failed.filter((f) => {
      if (f.index == null) return true;
      return !this.store.data.jobs.some(
        (s) => s.status === "done" && s.runName === f.runName && s.index === f.index && s.createdAt > f.createdAt
      );
    });
  }

  pause(reason = "Paused by user") {
    this.paused = true;
    this.pauseReason = reason;
    this.onLog(`Queue paused: ${reason}`);
  }

  resume() {
    this.paused = false;
    this.pauseReason = null;
    this.cooldownUntil = null;
    this._userActiveUntil = null;
    this.onLog("Queue resumed");
    this.scheduleTick(50);
  }

  stopAll(reason = "Stopped by user") {
    let cancelled = 0;
    for (const job of this.store.data.jobs) {
      if (job.status === "queued") {
        job.status = "cancelled";
        job.error = reason;
        job.errorCode = "cancelled";
        job.updatedAt = new Date().toISOString();
        this.store.recordRunJob(job.runName, job);
        this._resolveWaiters(job);
        cancelled += 1;
      }
    }
    this.store.save();
    this.onLog(`Stopped queue: cancelled ${cancelled} queued job(s).`);
    return cancelled;
  }

  updateExtensionState(patch) {
    this.extensionState = { ...this.extensionState, ...patch };
    if (patch.userActive) {
      if (!this._userActiveUntil) {
        this._userActiveUntil = Date.now() + ANTI_BOT.userActivePauseMs;
      } else {
        this._userActiveUntil = Math.min(
          this._userActiveUntil + 30_000,
          Date.now() + ANTI_BOT.userActiveMaxWaitMs
        );
      }
    }
    if (patch.connected && patch.visible !== false && !this.paused) {
      this.scheduleTick(250);
    }
  }

  computeBackoffMs() {
    const idx = Math.min(this.consecutiveFlags - 1, ANTI_BOT.backoffMs.length - 1);
    const [min, max] = ANTI_BOT.backoffMs[Math.max(0, idx)];
    return randBetween(min, max);
  }

  completeJob(jobId, { files = [], meta = {} } = {}) {
    const job = this.getJob(jobId);
    if (!job) return null;
    this.inFlight.delete(jobId);
    job.status = "done";
    job.files = files;
    job.meta = meta;
    job.error = null;
    job.errorCode = null;
    job.updatedAt = new Date().toISOString();

    // One clean generation resets the anti-bot backoff tier!
    this.consecutiveFlags = 0;
    if (this.warmupRemaining > 0) this.warmupRemaining -= 1;

    this.store.recordCompleted(job.kind);
    this.store.recordRunJob(job.runName, job);
    this._resolveWaiters(job);
    this.scheduleTick(200);
    return job;
  }

  failJob(jobId, { error, errorCode = "unknown", dumpFile = null } = {}) {
    const job = this.getJob(jobId);
    if (!job) return null;
    // If tab-close handler already paused/re-queued or flagged needs_check, ignore late duplicate errors
    if (job.status === "queued" && job.errorCode === "tab_closed") return job;
    if (job.status === "failed" && job.errorCode === "needs_check") return job;
    this.inFlight.delete(jobId);
    job.dumpFile = dumpFile || job.dumpFile || null;
    job.updatedAt = new Date().toISOString();

    // Anti-bot: "unusual activity" -> re-queue at front WITHOUT spending an attempt, progressive backoff
    if (errorCode === "unusual_activity") {
      this.consecutiveFlags += 1;
      const waitMs = this.computeBackoffMs();
      this.cooldownUntil = Date.now() + waitMs;
      this.reloadBeforeResume = true;
      this.warmupRemaining = ANTI_BOT.warmupCountAfterFlag;
      this.batchCountSinceDelay = 0;
      this.lastWarning = `Unusual activity detected (flag #${this.consecutiveFlags}). Pausing ${Math.round(waitMs / 60000)}m before retrying.`;
      this.onLog(this.lastWarning);

      // Put back at front of queue without incrementing attempts.
      // Flow rejected the submit explicitly, so it is safe to reset submitted.
      job.status = "queued";
      job.submitted = false;
      job.submittedAt = null;
      job.error = error || "Unusual activity — queued for automatic retry after cooldown";
      job.errorCode = "unusual_activity";
      const idx = this.store.data.jobs.indexOf(job);
      if (idx > 0) {
        this.store.data.jobs.splice(idx, 1);
        this.store.data.jobs.unshift(job);
      }
      this.store.recordRunJob(job.runName, job);
      this.store.saveSoon();
      this.scheduleTick(waitMs + 500);
      return job;
    }

    // Never retry content policy blocks, selector misses, cancelled, invalid inputs,
    // tab_closed, or needs_check. Also refuse to retry a transient failure if the
    // prompt may already have been submitted to Google Flow.
    const nonRetryable = new Set([
      "policy_block",
      "selector_miss",
      "cancelled",
      "not_logged_in",
      "narrow_layout",
      "validation_error",
      "tab_closed",
      "needs_check",
    ]);

    if (errorCode === "transient" && job.submitted) {
      job.status = "failed";
      job.errorCode = "needs_check";
      job.error = `Stopped auto-retry after prompt submission to avoid duplicate generation (${error || "transient error"}). Check the Flow tab before retrying.`;
      this.lastWarning = `Job ${job.id} needs manual check (interrupted after submit)`;
      this.store.recordFailed();
      this.store.recordRunJob(job.runName, job);
      this._resolveWaiters(job);
      this.scheduleTick(200);
      return job;
    }

    if (!nonRetryable.has(errorCode) && errorCode === "transient" && job.attempts < ANTI_BOT.maxTransientRetries) {
      job.status = "queued";
      job.error = `Retrying after transient error: ${error}`;
      job.errorCode = errorCode;
      this.nextDispatchAt = Math.max(this.nextDispatchAt, Date.now() + randBetween(4000, 8000));
      this.store.recordRunJob(job.runName, job);
      this.store.saveSoon();
      this.scheduleTick(4500);
      return job;
    }

    job.status = "failed";
    job.error = error || "Generation failed";
    job.errorCode = errorCode;
    if (errorCode === "selector_miss" && dumpFile) {
      this.lastWarning = `Selector miss saved to ${dumpFile}`;
    }
    this.store.recordFailed();
    this.store.recordRunJob(job.runName, job);
    this._resolveWaiters(job);
    this.scheduleTick(200);
    return job;
  }

  markSubmitted(jobId) {
    const job = this.getJob(jobId);
    if (!job) return null;
    if (!job.submitted) {
      job.submitted = true;
      job.submittedAt = new Date().toISOString();
      job.updatedAt = job.submittedAt;
      this.store.recordRunJob(job.runName, job);
      this.store.saveSoon();
      this.onLog(`Marked ${job.id} as submitted`);
    }
    return job;
  }

  handleTabClosed(reason = "Flow tab closed — reopen https://flow.google.com/ and resume") {
    this.pause(reason);
    this.extensionState = { ...this.extensionState, tabFound: false, visible: false };
    const affected = [];
    for (const job of this.store.data.jobs) {
      if (this.inFlight.has(job.id) || job.status === "running" || job.status === "downloading") {
        this.inFlight.delete(job.id);
        job.updatedAt = new Date().toISOString();
        if (job.submitted) {
          job.status = "failed";
          job.errorCode = "needs_check";
          job.error = "Flow tab closed after prompt was submitted. Check Flow before retrying to avoid duplicate generation.";
          this.lastWarning = `Job ${job.id} needs manual check (tab closed after submit)`;
          this.store.recordFailed();
          this._resolveWaiters(job);
        } else {
          job.status = "queued";
          job.errorCode = "tab_closed";
          job.error = "Flow tab closed before submit — safely re-queued until Flow tab reopens.";
        }
        this.store.recordRunJob(job.runName, job);
        affected.push(job);
      }
    }
    this.store.saveSoon();
    return affected;
  }

  markDownloading(jobId) {
    const job = this.getJob(jobId);
    if (!job) return;
    job.status = "downloading";
    job.updatedAt = new Date().toISOString();
    this.store.recordRunJob(job.runName, job);
  }

  waitForJob(jobId, timeoutMs = 40_000) {
    const existing = this.getJob(jobId);
    if (!existing) return Promise.resolve(null);
    if (["done", "failed", "cancelled"].includes(existing.status)) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
      const set = this.waiters.get(jobId) || new Set();
      let timer;
      const done = (job) => {
        clearTimeout(timer);
        set.delete(done);
        resolve(job);
      };
      set.add(done);
      this.waiters.set(jobId, set);
      timer = setTimeout(() => {
        set.delete(done);
        resolve(this.getJob(jobId));
      }, timeoutMs);
    });
  }

  _resolveWaiters(job) {
    const set = this.waiters.get(job.id);
    if (!set) return;
    for (const fn of set) fn(job);
    this.waiters.delete(job.id);
  }

  scheduleTick(delayMs = 500) {
    if (this._tickTimer) clearTimeout(this._tickTimer);
    this._tickTimer = setTimeout(() => {
      this._tickTimer = null;
      this.tick().catch((err) => this.onLog(`Queue tick error: ${err.message}`));
    }, Math.max(50, delayMs));
    this._tickTimer.unref?.();
  }

  _nextQueuedJob() {
    return this.store.data.jobs.find((j) => j.status === "queued") || null;
  }

  async tick() {
    if (this._dispatching) return;
    if (this.paused) return;

    const now = Date.now();
    if (this.cooldownUntil && now < this.cooldownUntil) {
      this.scheduleTick(Math.min(5000, this.cooldownUntil - now));
      return;
    }
    if (this.cooldownUntil && now >= this.cooldownUntil) {
      this.cooldownUntil = null;
    }

    if (this._userActiveUntil && now < this._userActiveUntil) {
      this.pauseReason = "Waiting for manual activity in Flow tab to finish";
      this.scheduleTick(Math.min(5000, this._userActiveUntil - now));
      return;
    } else if (this._userActiveUntil) {
      this._userActiveUntil = null;
      this.pauseReason = null;
    }

    const next = this._nextQueuedJob();
    if (!next) return;

    if (!this.extensionState.connected) {
      this.pauseReason = "Extension not connected";
      return;
    }
    if (this.extensionState.visible === false) {
      this.pauseReason = "Flow tab is hidden — bring Chrome window to front";
      this.scheduleTick(3000);
      return;
    }
    if (this.extensionState.loggedIn === false) {
      this.pauseReason = "Not logged in to Google Flow";
      return;
    }

    this.pauseReason = null;

    const pacing = this.getPacing();
    // Single-threaded modes & post-flag warm-up run strictly 1 at a time
    const effectiveBatch =
      this.warmupRemaining > 0 ||
      next.mode === "flow-upload-assets" ||
      next.mode === "flow-rename-asset" ||
      next.mode === "flow-create-character" ||
      next.mode === "flow-extend-video" ||
      next.newProject
        ? 1
        : pacing.batchSize;

    if (this.inFlight.size >= effectiveBatch) return;
    if (now < this.nextDispatchAt) {
      this.scheduleTick(this.nextDispatchAt - now);
      return;
    }

    // If resuming after anti-bot cooldown, reload tab once first
    if (this.reloadBeforeResume) {
      this.reloadBeforeResume = false;
      this.onLog("Reloading Flow tab after cooldown before warm-up...");
      try {
        await this.onReloadTab();
      } catch (err) {
        this.onLog(`Tab reload failed: ${err.message}`);
      }
      this.nextDispatchAt = Date.now() + 5000;
      this.scheduleTick(5200);
      return;
    }

    // Claim and dispatch
    this._dispatching = true;
    try {
      next.status = "running";
      next.attempts += 1;
      next.updatedAt = new Date().toISOString();
      this.inFlight.add(next.id);
      this.batchCountSinceDelay += 1;
      this.store.recordRunJob(next.runName, next);
      this.store.saveSoon();

      // Calculate randomized gap until next dispatch
      if (this.batchCountSinceDelay >= effectiveBatch) {
        this.batchCountSinceDelay = 0;
        this.nextDispatchAt = Date.now() + randBetween(...pacing.batchDelayMs);
      } else {
        this.nextDispatchAt = Date.now() + randBetween(...pacing.itemDelayMs);
      }

      await this.onDispatch(next);
    } catch (err) {
      this.failJob(next.id, { error: err.message, errorCode: "transient" });
    } finally {
      this._dispatching = false;
      if (this._nextQueuedJob()) {
        this.scheduleTick(Math.max(250, this.nextDispatchAt - Date.now()));
      }
    }
  }

  getStatusSnapshot() {
    const queued = this.store.data.jobs.filter((j) => j.status === "queued").length;
    const running = this.store.data.jobs.filter((j) => j.status === "running" || j.status === "downloading").length;
    return {
      paused: this.paused,
      pauseReason: this.pauseReason,
      cooldownUntil: this.cooldownUntil,
      cooldownRemainingSec: this.cooldownUntil ? Math.max(0, Math.ceil((this.cooldownUntil - Date.now()) / 1000)) : 0,
      consecutiveFlags: this.consecutiveFlags,
      warmupRemaining: this.warmupRemaining,
      queuedJobs: queued,
      activeJobs: running,
      pacing: this.getPacing(),
      extension: { ...this.extensionState },
      stats: this.store.getStats(),
      lastWarning: this.lastWarning,
      settings: this.store.getSettings(),
    };
  }
}
