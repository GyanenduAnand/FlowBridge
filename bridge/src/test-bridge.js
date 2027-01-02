import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JobQueue } from "./queue.js";
import { StateStore, sha256File } from "./state.js";
import { validateJobInput } from "./validator.js";

function tmpFile(name, content = "abc") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ffb-test-"));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return { dir, p };
}

test("validator handles model aliases, wide aspect ratios, and caps", () => {
  const okImg = validateJobInput({
    mode: "flow-text-to-image",
    prompt: "product hero shot",
    model: "nano-banana-pro",
    aspect_ratio: "21:9",
  });
  assert.equal(okImg.ok, true);
  assert.equal(okImg.normalized.model, "nano-banana-3");
  assert.equal(okImg.normalized.aspectRatio, "21:9");

  const badCap = validateJobInput({
    mode: "flow-ingredients-to-video",
    prompt: "product pan",
    model: "veo-3.1-fast",
    asset_names: ["a", "b", "c", "d"],
  });
  assert.equal(badCap.ok, false);
  assert.match(badCap.errors[0], /at most 3/);

  const okOmni = validateJobInput({
    mode: "flow-ingredients-to-video",
    prompt: "product pan",
    model: "omni-flash",
    duration: "10",
    asset_names: ["a", "b", "c", "d", "e", "f", "g"],
  });
  assert.equal(okOmni.ok, true);
  assert.equal(okOmni.normalized.duration, "10");

  const badQuality = validateJobInput({
    mode: "flow-ingredients-to-video",
    prompt: "x",
    model: "veo-3.1-quality",
    asset_names: ["a"],
  });
  assert.equal(badQuality.ok, false);
});

test("validator enforces frame-to-video refs and existing files", () => {
  const { dir, p } = tmpFile("start.png", "pngdata");
  try {
    const ok = validateJobInput({
      mode: "flow-frame-to-video",
      prompt: "slow dolly in",
      model: "veo-3.1-fast",
      image_paths: [p],
      aspect_ratio: "4:3",
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.normalized.aspectRatio, "16:9");
    assert.equal(ok.normalized.duration, "8");

    const missing = validateJobInput({
      mode: "flow-image-to-image",
      prompt: "relight",
      image_paths: [path.join(dir, "nope.png")],
    });
    assert.equal(missing.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("queue progressive backoff on unusual_activity and reset on clean success", () => {
  const { dir, p } = tmpFile("state.json", "{}");
  try {
    const store = new StateStore(p);
    const q = new JobQueue(store);
    const j1 = q.enqueue({
      mode: "flow-text-to-image",
      kind: "image",
      prompt: "shot 1",
      model: "nano-banana-3",
      aspectRatio: "16:9",
      outputs: 1,
      imagePaths: [],
      assetNames: [],
    });
    j1.status = "running";
    j1.attempts = 1;
    q.inFlight.add(j1.id);

    // 1st unusual activity flag -> 2-3 min backoff, queued at front, reload enabled
    q.failJob(j1.id, { error: "Unusual activity", errorCode: "unusual_activity" });
    assert.equal(q.consecutiveFlags, 1);
    assert.equal(q.reloadBeforeResume, true);
    assert.equal(q.warmupRemaining, 2);
    assert.equal(j1.status, "queued");
    assert.equal(j1.attempts, 1); // not incremented
    const wait1 = q.cooldownUntil - Date.now();
    assert.ok(wait1 >= 115_000 && wait1 <= 185_000);

    // 2nd flag -> 4-6 min
    q.failJob(j1.id, { error: "Unusual activity again", errorCode: "unusual_activity" });
    assert.equal(q.consecutiveFlags, 2);
    const wait2 = q.cooldownUntil - Date.now();
    assert.ok(wait2 >= 235_000 && wait2 <= 365_000);

    // 3rd flag -> 8-10 min
    q.failJob(j1.id, { error: "Unusual activity third", errorCode: "unusual_activity" });
    assert.equal(q.consecutiveFlags, 3);
    const wait3 = q.cooldownUntil - Date.now();
    assert.ok(wait3 >= 475_000 && wait3 <= 605_000);

    // 1 clean success resets backoff tier
    q.completeJob(j1.id, { files: ["C:/out/1.png"] });
    assert.equal(q.consecutiveFlags, 0);
    assert.equal(j1.status, "done");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("queue never retries policy_block or selector_miss", () => {
  const { dir, p } = tmpFile("state.json", "{}");
  try {
    const store = new StateStore(p);
    const q = new JobQueue(store);
    const j = q.enqueue({
      mode: "flow-text-to-image",
      kind: "image",
      prompt: "blocked prompt",
      model: "nano-banana-3",
      aspectRatio: "16:9",
      outputs: 1,
      imagePaths: [],
      assetNames: [],
    });
    q.failJob(j.id, { error: "violates policy", errorCode: "policy_block" });
    assert.equal(j.status, "failed");
    assert.equal(j.errorCode, "policy_block");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("state store deduplicates uploaded asset hashes per project", () => {
  const { dir, p } = tmpFile("state.json", "{}");
  const img = path.join(dir, "ref.png");
  fs.writeFileSync(img, "same-bytes-123");
  try {
    const store = new StateStore(p);
    const hash = sha256File(img);
    store.rememberUploadedAsset("proj_abc", hash, "ref.png", img);
    const hit = store.lookupUploadedAsset("proj_abc", hash);
    assert.equal(hit.assetName, "ref.png");
    assert.equal(store.lookupUploadedAsset("proj_other", hash), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handleTabClosed pauses queue, re-queues unsubmitted jobs, and flags submitted jobs as needs_check", () => {
  const { dir, p } = tmpFile("state.json", "{}");
  try {
    const store = new StateStore(p);
    const q = new JobQueue(store);

    const beforeSubmit = q.enqueue({
      mode: "flow-text-to-image",
      kind: "image",
      prompt: "shot before submit",
      model: "nano-banana-3",
      aspectRatio: "16:9",
      outputs: 1,
      imagePaths: [],
      assetNames: [],
    });
    beforeSubmit.status = "running";
    beforeSubmit.attempts = 1;
    q.inFlight.add(beforeSubmit.id);

    const afterSubmit = q.enqueue({
      mode: "flow-text-to-image",
      kind: "image",
      prompt: "shot after submit",
      model: "nano-banana-3",
      aspectRatio: "16:9",
      outputs: 1,
      imagePaths: [],
      assetNames: [],
    });
    afterSubmit.status = "running";
    afterSubmit.attempts = 1;
    q.inFlight.add(afterSubmit.id);
    q.markSubmitted(afterSubmit.id);

    q.handleTabClosed("Flow tab closed");

    assert.equal(q.paused, true);
    assert.equal(q.extensionState.tabFound, false);
    assert.equal(q.inFlight.size, 0);

    assert.equal(beforeSubmit.status, "queued");
    assert.equal(beforeSubmit.errorCode, "tab_closed");

    assert.equal(afterSubmit.status, "failed");
    assert.equal(afterSubmit.errorCode, "needs_check");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transient failure after submit refuses blind retry and daemon restart honors submitted flag", () => {
  const { dir, p } = tmpFile("state.json", "{}");
  try {
    const store = new StateStore(p);
    const q = new JobQueue(store);

    const j = q.enqueue({
      mode: "flow-text-to-image",
      kind: "image",
      prompt: "already submitted shot",
      model: "nano-banana-3",
      aspectRatio: "16:9",
      outputs: 1,
      imagePaths: [],
      assetNames: [],
    });
    j.status = "running";
    j.attempts = 1;
    q.inFlight.add(j.id);
    q.markSubmitted(j.id);

    q.failJob(j.id, { error: "Content script disconnected", errorCode: "transient" });
    assert.equal(j.status, "failed");
    assert.equal(j.errorCode, "needs_check");

    // Simulate daemon restart with one unsubmitted and one submitted running job
    const store2 = new StateStore(p);
    store2.data.jobs = [
      { id: "j_unsub", status: "running", submitted: false, attempts: 1, runName: "r1" },
      { id: "j_sub", status: "downloading", submitted: true, attempts: 1, runName: "r1" },
    ];
    const q2 = new JobQueue(store2);
    assert.equal(q2.getJob("j_unsub").status, "queued");
    assert.equal(q2.getJob("j_sub").status, "failed");
    assert.equal(q2.getJob("j_sub").errorCode, "needs_check");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
