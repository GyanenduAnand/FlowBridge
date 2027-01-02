const BRIDGE_WS_URL = "ws://127.0.0.1:41777/ws";
const KEEPALIVE_ALARM = "ffb_keepalive";

let ws = null;
let reconnectTimer = null;
let reconnectDelayMs = 3000;
let cachedSelectors = null;
let bridgeStatus = null;
let activeSettings = {
  pacing: "normal",
  batchSize: 4,
  download2k: false,
  download1080p: false,
  useDebugger: true,
};
let debuggerAttachedTabId = null;
let activeFlowTabId = null;
const activeJobsByTab = new Map(); // jobId -> tabId
const pendingDownloads = new Map(); // downloadId -> { resolve, reject, timer }
const downloadCaptureQueue = []; // array of { resolve, reject, timer, startedId }
let pendingFileChooser = null; // { tabId, files, resolve, timer }

async function disarmFileChooser(tabId) {
  try {
    await chrome.debugger.sendCommand({ tabId }, "Page.setInterceptFileChooserDialog", { enabled: false });
  } catch {
    // ignore if detached
  }
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (method !== "Page.fileChooserOpened") return;
  if (!pendingFileChooser || source.tabId !== pendingFileChooser.tabId) return;
  const entry = pendingFileChooser;
  pendingFileChooser = null;
  clearTimeout(entry.timer);
  try {
    if (params?.backendNodeId) {
      await chrome.debugger.sendCommand({ tabId: source.tabId }, "DOM.setFileInputFiles", {
        files: entry.files,
        backendNodeId: params.backendNodeId,
      });
      entry.resolve({ ok: true, count: entry.files.length, mode: "cdp_file_chooser" });
    } else {
      entry.resolve({ ok: false, error: "File chooser opened without backendNodeId" });
    }
  } catch (err) {
    entry.resolve({ ok: false, error: err?.message || String(err) });
  } finally {
    await disarmFileChooser(source.tabId);
  }
});

function armBrowserDownloadCapture(timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, startedId: null, timer: null };
    entry.timer = setTimeout(() => {
      const idx = downloadCaptureQueue.indexOf(entry);
      if (idx >= 0) downloadCaptureQueue.splice(idx, 1);
      reject(new Error(`Timed out waiting for Flow 2K download (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
    downloadCaptureQueue.push(entry);
  });
}

chrome.downloads.onCreated.addListener((item) => {
  const waiter = downloadCaptureQueue.find((w) => w.startedId == null);
  if (!waiter) return;
  waiter.startedId = item.id;
});

function resolveCapturedDownload(downloadId, state, errMsg) {
  const idx = downloadCaptureQueue.findIndex((w) => w.startedId === downloadId);
  if (idx < 0) return false;
  const waiter = downloadCaptureQueue[idx];
  downloadCaptureQueue.splice(idx, 1);
  clearTimeout(waiter.timer);
  if (state === "complete") {
    chrome.downloads.search({ id: downloadId }, (items) => {
      if (chrome.runtime.lastError) {
        waiter.resolve("");
        return;
      }
      waiter.resolve(items?.[0]?.filename || "");
    });
  } else {
    waiter.reject(new Error(errMsg || "2K download interrupted"));
  }
  return true;
}

async function loadLocalSelectors() {
  try {
    const res = await fetch(chrome.runtime.getURL("selectors.json"));
    cachedSelectors = await res.json();
  } catch {
    cachedSelectors = { controls: {}, errorPhrases: {} };
  }
  return cachedSelectors;
}

function sendWs(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

async function findFlowTab() {
  const tabs = await chrome.tabs.query({
    url: ["https://flow.google.com/*", "https://labs.google/fx/*"],
  });
  if (!tabs.length) return null;
  // Prefer an active visible tab if multiple exist
  const active = tabs.find((t) => t.active);
  const chosen = active || tabs[0];
  activeFlowTabId = chosen.id;
  return chosen;
}

function extractProjectId(url) {
  if (!url) return null;
  const m = url.match(/\/project\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : null;
}

async function sendToTabWithInject(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const text = err?.message || String(err);
    if (!text.includes("Receiving end does not exist") && !text.includes("Could not establish connection")) {
      throw err;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
    await new Promise((r) => setTimeout(r, 150));
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

async function getTabStatus(tab) {
  if (!tab) {
    return {
      tabFound: false,
      loggedIn: null,
      visible: false,
      layout: null,
      url: null,
      projectId: null,
      userActive: false,
    };
  }
  let winNotMinimized = false;
  let winWidth = 0;
  try {
    const win = await chrome.windows.get(tab.windowId);
    winNotMinimized = win.state !== "minimized";
    winWidth = win.width || 0;
  } catch {
    // ignore
  }
  let pageState = { loggedIn: null, visible: false, userActive: false, layout: winWidth >= 1024 ? "wide" : "narrow" };
  try {
    const resp = await sendToTabWithInject(tab.id, { type: "page.status" });
    if (resp) pageState = { ...pageState, ...resp };
  } catch {
    // content script may not be injectable on restricted page
  }
  return {
    tabFound: true,
    tabId: tab.id,
    url: tab.url,
    projectId: extractProjectId(tab.url),
    loggedIn: pageState.loggedIn,
    // Ready whenever Flow is the active tab in a non-minimized Chrome window, even if another app is on top
    visible: Boolean(tab.active && winNotMinimized),
    docVisible: Boolean(pageState.visible),
    layout: pageState.layout || (winWidth >= 1024 ? "wide" : "narrow"),
    userActive: Boolean(pageState.userActive),
  };
}

async function reportStatus() {
  const tab = await findFlowTab();
  const status = await getTabStatus(tab);
  sendWs({ type: "ext.status", ...status });
  return status;
}

async function ensureDebugger(tabId) {
  if (!activeSettings.useDebugger) return false;
  if (debuggerAttachedTabId === tabId) return true;
  if (debuggerAttachedTabId != null) {
    try {
      await chrome.debugger.detach({ tabId: debuggerAttachedTabId });
    } catch {
      // ignore
    }
    debuggerAttachedTabId = null;
  }
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    debuggerAttachedTabId = tabId;
    return true;
  } catch {
    return false;
  }
}

async function detachDebugger() {
  if (debuggerAttachedTabId == null) return;
  const id = debuggerAttachedTabId;
  debuggerAttachedTabId = null;
  try {
    await chrome.debugger.detach({ tabId: id });
  } catch {
    // ignore
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId === debuggerAttachedTabId) {
    debuggerAttachedTabId = null;
  }
});

async function trustedClickAt(tabId, x, y) {
  const attached = await ensureDebugger(tabId);
  if (!attached) return { ok: false, fallback: true };
  // Real pointer move wakes up greyed-out Create button where aria-disabled stays "false"
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: Math.round(x),
    y: Math.round(y),
  });
  await new Promise((r) => setTimeout(r, 80 + Math.random() * 80));
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: Math.round(x),
    y: Math.round(y),
    button: "left",
    clickCount: 1,
  });
  await new Promise((r) => setTimeout(r, 40 + Math.random() * 40));
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: Math.round(x),
    y: Math.round(y),
    button: "left",
    clickCount: 1,
  });
  return { ok: true };
}

async function trustedInsertText(tabId, text) {
  const attached = await ensureDebugger(tabId);
  if (!attached) return { ok: false, fallback: true };
  await chrome.debugger.sendCommand({ tabId }, "Input.insertText", { text });
  return { ok: true };
}

async function trustedKey(tabId, key, code, keyCode) {
  const attached = await ensureDebugger(tabId);
  if (!attached) return { ok: false, fallback: true };
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code,
    windowsVirtualKeyCode: keyCode,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode: keyCode,
  });
  return { ok: true };
}

function downloadUrlToLocal(url, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, conflictAction: "uniquify", saveAs: false },
      (downloadId) => {
        if (chrome.runtime.lastError || !downloadId) {
          reject(new Error(chrome.runtime.lastError?.message || "Download failed to start"));
          return;
        }
        const timer = setTimeout(() => {
          pendingDownloads.delete(downloadId);
          reject(new Error("Download timed out (90s)"));
        }, 90_000);
        pendingDownloads.set(downloadId, { resolve, reject, timer });
      }
    );
  });
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state?.current === "complete" || delta.state?.current === "interrupted") {
    if (resolveCapturedDownload(delta.id, delta.state.current, delta.error?.current)) {
      return;
    }
  }
  const entry = pendingDownloads.get(delta.id);
  if (!entry) return;
  if (delta.state?.current === "complete") {
    clearTimeout(entry.timer);
    pendingDownloads.delete(delta.id);
    chrome.downloads.search({ id: delta.id }, (items) => {
      if (chrome.runtime.lastError) {
        entry.resolve("");
        return;
      }
      const item = items?.[0];
      entry.resolve(item?.filename || "");
    });
  } else if (delta.state?.current === "interrupted") {
    clearTimeout(entry.timer);
    pendingDownloads.delete(delta.id);
    entry.reject(new Error(delta.error?.current || "Download interrupted"));
  }
});

async function handleJobDispatch(job) {
  const tab = await findFlowTab();
  if (!tab) {
    sendWs({
      type: "job.failed",
      jobId: job.id,
      errorCode: "transient",
      error: "No Google Flow tab open. Open https://flow.google.com/ in Chrome.",
    });
    return;
  }

  const selectors = cachedSelectors || (await loadLocalSelectors());
  activeJobsByTab.set(job.id, tab.id);
  try {
    const resp = await sendToTabWithInject(tab.id, {
      type: "job.run",
      job,
      selectors,
    });
    if (!resp) {
      sendWs({
        type: "job.failed",
        jobId: job.id,
        errorCode: "transient",
        error: "Content script did not respond. Reload the Flow tab.",
      });
      return;
    }
    if (!resp.ok) {
      sendWs({
        type: "job.failed",
        jobId: job.id,
        errorCode: resp.errorCode || "unknown",
        error: resp.error || "Unknown failure",
        dump: resp.dump || null,
        dumpLabel: resp.dumpLabel || resp.errorCode || "failure",
      });
      return;
    }

    // Record newly uploaded asset hashes for deduplication
    if (Array.isArray(resp.uploadedAssets)) {
      for (const a of resp.uploadedAssets) {
        sendWs({
          type: "job.asset_uploaded",
          projectId: extractProjectId(tab.url),
          hash: a.hash,
          assetName: a.assetName,
          originalPath: a.originalPath,
        });
      }
    }

    const urls = Array.isArray(resp.mediaUrls) ? resp.mediaUrls : [];
    const directFiles = Array.isArray(resp.downloadedFiles) ? resp.downloadedFiles.filter(Boolean) : [];
    if (directFiles.length > 0) {
      sendWs({ type: "job.complete", jobId: job.id, files: directFiles, meta: resp.meta || {} });
      return;
    }
    if (urls.length === 0) {
      // Utility jobs (upload / rename) complete with 0 downloads
      sendWs({ type: "job.complete", jobId: job.id, files: [], meta: resp.meta || {} });
      return;
    }

    sendWs({ type: "job.downloading", jobId: job.id });
    const folder = (job.folder || "free-flow-bridge").replace(/[^a-zA-Z0-9._-]+/g, "_");
    const files = [];
    for (let i = 0; i < urls.length; i += 1) {
      const m = urls[i];
      const ext = m.kind === "video" ? "mp4" : "png";
      const idx = job.index != null ? String(job.index).padStart(2, "0") : job.id;
      const suffix = urls.length > 1 ? `_${i + 1}` : "";
      const target = `${folder}/${idx}${suffix}.${ext}`;
      const localPath = await downloadUrlToLocal(m.url, target);
      files.push(localPath);
    }

    sendWs({ type: "job.complete", jobId: job.id, files, meta: resp.meta || {} });
  } catch (err) {
    if (activeJobsByTab.has(job.id)) {
      sendWs({
        type: "job.failed",
        jobId: job.id,
        errorCode: "transient",
        error: err?.message || String(err),
      });
    }
  } finally {
    activeJobsByTab.delete(job.id);
  }
}

function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(BRIDGE_WS_URL);
  } catch {
    scheduleReconnect();
    return;
  }

  ws.addEventListener("open", async () => {
    reconnectDelayMs = 3000;
    await loadLocalSelectors();
    await reportStatus().catch(() => {});
  });

  ws.addEventListener("message", async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    switch (msg.type) {
      case "bridge.hello":
        if (msg.settings) activeSettings = { ...activeSettings, ...msg.settings };
        if (msg.selectors) cachedSelectors = msg.selectors;
        await reportStatus();
        break;
      case "bridge.status":
        bridgeStatus = msg.status;
        break;
      case "settings.update":
        if (msg.settings) activeSettings = { ...activeSettings, ...msg.settings };
        if (!activeSettings.useDebugger) await detachDebugger();
        break;
      case "selectors.update":
        if (msg.selectors) cachedSelectors = msg.selectors;
        break;
      case "tab.reload": {
        const tab = await findFlowTab();
        if (tab) await chrome.tabs.reload(tab.id);
        break;
      }
      case "queue.stop": {
        const tab = await findFlowTab();
        if (tab) chrome.tabs.sendMessage(tab.id, { type: "job.abort" }).catch(() => {});
        await detachDebugger();
        break;
      }
      case "doctor.run": {
        const tab = await findFlowTab();
        const selectors = msg.selectors || cachedSelectors || (await loadLocalSelectors());
        if (!tab) {
          sendWs({
            type: "doctor.result",
            reqId: msg.reqId,
            report: { ok: false, error: "No Google Flow tab open" },
          });
          break;
        }
        try {
          const resp = await sendToTabWithInject(tab.id, { type: "doctor.run", selectors });
          sendWs({
            type: "doctor.result",
            reqId: msg.reqId,
            report: resp?.report || { ok: false, error: "No healthcheck response" },
            dump: resp?.dump || null,
          });
        } catch (err) {
          sendWs({
            type: "doctor.result",
            reqId: msg.reqId,
            report: { ok: false, error: `Could not inject into Flow tab: ${err.message}` },
          });
        }
        break;
      }
      case "probe.ui": {
        const tab = await findFlowTab();
        const selectors = msg.selectors || cachedSelectors || (await loadLocalSelectors());
        if (!tab) {
          sendWs({ type: "doctor.result", reqId: msg.reqId, report: { ok: false, error: "No Google Flow tab open" } });
          break;
        }
        try {
          const resp = await sendToTabWithInject(tab.id, { type: "probe.ui", selectors });
          sendWs({ type: "doctor.result", reqId: msg.reqId, report: resp || { ok: false, error: "No probe response" } });
        } catch (err) {
          sendWs({ type: "doctor.result", reqId: msg.reqId, report: { ok: false, error: err.message } });
        }
        break;
      }
      case "download.latest2k": {
        const tab = await findFlowTab();
        if (!tab) {
          sendWs({ type: "doctor.result", reqId: msg.reqId, report: { ok: false, error: "No Google Flow tab open" } });
          break;
        }
        try {
          const capPromise = armBrowserDownloadCapture(90_000);
          const triggerResp = await sendToTabWithInject(tab.id, { type: "download.latest2k", labelMatch: msg.labelMatch || "" });
          if (!triggerResp?.ok) {
            // Drain pending waiter cleanly on failure
            capPromise.catch(() => {});
            const idx = downloadCaptureQueue.length - 1;
            if (idx >= 0) { clearTimeout(downloadCaptureQueue[idx].timer); downloadCaptureQueue.splice(idx, 1); }
            sendWs({ type: "doctor.result", reqId: msg.reqId, report: triggerResp });
            break;
          }
          const localPath = await capPromise;
          sendWs({ type: "doctor.result", reqId: msg.reqId, report: { ok: true, file: localPath, debug: triggerResp.debug || [] } });
        } catch (err) {
          sendWs({ type: "doctor.result", reqId: msg.reqId, report: { ok: false, error: err.message } });
        }
        break;
      }
      case "job.dispatch":
        handleJobDispatch(msg.job);
        break;
      default:
        break;
    }
  });

  ws.addEventListener("close", () => {
    ws = null;
    scheduleReconnect();
  });

  ws.addEventListener("error", () => {
    try {
      ws?.close();
    } catch {
      // ignore
    }
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(30_000, Math.round(reconnectDelayMs * 1.8));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, delay);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "bg.sleep") {
        const ms = Math.max(0, Math.min(15_000, Number(msg.ms || 0)));
        setTimeout(() => sendResponse({ ok: true }), ms);
        return;
      }
      if (msg.type === "dl.arm") {
        const timeoutMs = Math.min(120_000, Math.max(10_000, Number(msg.timeoutMs || 90_000)));
        armBrowserDownloadCapture(timeoutMs)
          .then((filename) => sendResponse({ ok: true, filename }))
          .catch((err) => sendResponse({ ok: false, error: err.message }));
        return;
      }
      if (msg.type === "dbg.hover" && sender.tab) {
        const attached = await ensureDebugger(sender.tab.id);
        if (!attached) {
          sendResponse({ ok: false, fallback: true });
          return;
        }
        await chrome.debugger.sendCommand({ tabId: sender.tab.id }, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: Math.round(msg.x),
          y: Math.round(msg.y),
        });
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "dbg.armFileChooser" && sender.tab) {
        const files = Array.isArray(msg.files) ? msg.files.filter(Boolean) : [];
        if (!files.length) {
          sendResponse({ ok: false, error: "No local file paths provided" });
          return;
        }
        const attached = await ensureDebugger(sender.tab.id);
        if (!attached) {
          sendResponse({ ok: false, fallback: true, error: "Debugger not attached" });
          return;
        }
        try {
          await chrome.debugger.sendCommand({ tabId: sender.tab.id }, "Page.enable");
          await chrome.debugger.sendCommand({ tabId: sender.tab.id }, "DOM.enable");
          await chrome.debugger.sendCommand({ tabId: sender.tab.id }, "Page.setInterceptFileChooserDialog", { enabled: true });
        } catch (err) {
          sendResponse({ ok: false, fallback: true, error: err?.message || String(err) });
          return;
        }
        if (pendingFileChooser) {
          clearTimeout(pendingFileChooser.timer);
          pendingFileChooser.resolve({ ok: false, error: "Replaced by newer file chooser arm" });
          pendingFileChooser = null;
        }
        const timeoutMs = Math.min(20_000, Math.max(4_000, Number(msg.timeoutMs || 12_000)));
        const promise = new Promise((resolve) => {
          const timer = setTimeout(async () => {
            if (pendingFileChooser?.resolve === resolve) pendingFileChooser = null;
            await disarmFileChooser(sender.tab.id);
            resolve({ ok: false, timeout: true, error: "Timed out waiting for Flow file chooser dialog" });
          }, timeoutMs);
          pendingFileChooser = { tabId: sender.tab.id, files, resolve, timer };
        });
        pendingFileChooser.promise = promise;
        sendResponse({ ok: true, armed: true });
        return;
      }
      if (msg.type === "dbg.waitFileChooser" && sender.tab) {
        if (!pendingFileChooser || pendingFileChooser.tabId !== sender.tab.id) {
          sendResponse({ ok: false, error: "No armed file chooser" });
          return;
        }
        const result = await pendingFileChooser.promise;
        sendResponse(result);
        return;
      }
      if (msg.type === "dbg.disarmFileChooser" && sender.tab) {
        if (pendingFileChooser?.tabId === sender.tab.id) {
          clearTimeout(pendingFileChooser.timer);
          const entry = pendingFileChooser;
          pendingFileChooser = null;
          entry.resolve({ ok: false, cancelled: true });
        }
        await disarmFileChooser(sender.tab.id);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "dbg.click" && sender.tab) {
        sendResponse(await trustedClickAt(sender.tab.id, msg.x, msg.y));
        return;
      }
      if (msg.type === "dbg.insertText" && sender.tab) {
        sendResponse(await trustedInsertText(sender.tab.id, msg.text));
        return;
      }
      if (msg.type === "dbg.key" && sender.tab) {
        sendResponse(await trustedKey(sender.tab.id, msg.key, msg.code, msg.keyCode));
        return;
      }
      if (msg.type === "popup.getStatus") {
        const tab = await findFlowTab();
        const tabStatus = await getTabStatus(tab);
        sendResponse({
          wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN),
          tabStatus,
          bridgeStatus,
          settings: activeSettings,
        });
        return;
      }
      if (msg.type === "popup.action") {
        if (msg.action === "doctor") {
          const tab = await findFlowTab();
          const selectors = cachedSelectors || (await loadLocalSelectors());
          if (!tab) {
            sendResponse({ ok: false, error: "No Google Flow tab open" });
            return;
          }
          try {
            const resp = await sendToTabWithInject(tab.id, { type: "doctor.run", selectors });
            if (resp?.dump) {
              sendWs({ type: "doctor.result", reqId: `popup_${Date.now()}`, report: resp.report, dump: resp.dump });
            }
            sendResponse({ ok: true, report: resp?.report });
          } catch (err) {
            sendResponse({ ok: false, error: err.message });
          }
          return;
        }
        sendWs({ type: "popup.action", action: msg.action, settings: msg.settings });
        if (msg.settings) activeSettings = { ...activeSettings, ...msg.settings };
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "job.submitted" && msg.jobId) {
        sendWs({ type: "job.submitted", jobId: msg.jobId });
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "content.userActive") {
        await reportStatus().catch(() => {});
        sendResponse({ ok: true });
        return;
      }
      sendResponse({ ok: false });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  const hadActiveJob = [...activeJobsByTab.values()].includes(closedTabId);
  const wasFlowTab = closedTabId === activeFlowTabId;
  if (!hadActiveJob && !wasFlowTab) return;

  if (debuggerAttachedTabId === closedTabId) {
    debuggerAttachedTabId = null;
  }
  if (pendingFileChooser?.tabId === closedTabId) {
    clearTimeout(pendingFileChooser.timer);
    const entry = pendingFileChooser;
    pendingFileChooser = null;
    entry.resolve({ ok: false, error: "Flow tab closed during file upload" });
  }
  if (activeFlowTabId === closedTabId) {
    activeFlowTabId = null;
  }
  for (const [jobId, tid] of activeJobsByTab.entries()) {
    if (tid === closedTabId) activeJobsByTab.delete(jobId);
  }

  sendWs({
    type: "tab.closed",
    tabId: closedTabId,
    reason: "Flow tab closed — reopen https://flow.google.com/ and resume",
  });
});

chrome.tabs.onActivated.addListener(() => { reportStatus().catch(() => {}); });
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && tab?.url && /flow\.google\.com|labs\.google\/fx/.test(tab.url)) {
    reportStatus().catch(() => {});
  }
});
chrome.windows.onFocusChanged.addListener(() => { reportStatus().catch(() => {}); });

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    connectWs();
    reportStatus().catch(() => {});
  }
});

connectWs();
