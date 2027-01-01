const $ = (id) => document.getElementById(id);

let isPaused = false;

async function sendMsg(msg) {
  try {
    return await chrome.runtime.sendMessage(msg);
  } catch {
    return null;
  }
}

async function refresh() {
  const data = await sendMsg({ type: "popup.getStatus" });
  if (!data) return;

  const badge = $("bridgeBadge");
  badge.textContent = data.wsConnected ? "Connected" : "Offline";
  badge.className = `badge ${data.wsConnected ? "on" : "off"}`;

  const ts = data.tabStatus || {};
  if (!ts.tabFound) {
    $("tabState").textContent = "Not open";
  } else if (ts.loggedIn === false) {
    $("tabState").textContent = "Sign in required";
  } else if (!ts.visible) {
    $("tabState").textContent = "Hidden";
  } else {
    $("tabState").textContent = "Ready";
  }
  $("layoutState").textContent = ts.layout || "—";

  const bs = data.bridgeStatus;
  if (bs) {
    isPaused = Boolean(bs.paused);
    $("togglePauseBtn").textContent = isPaused ? "Resume" : "Pause";
    $("queueState").textContent = `${bs.queuedJobs} queued / ${bs.activeJobs} active`;
    $("todayState").textContent = `${bs.stats?.todayImages || 0} img / ${bs.stats?.todayVideos || 0} vid`;

    if (bs.cooldownRemainingSec > 0) {
      $("cooldownRow").classList.remove("hidden");
      $("cooldownState").textContent = `${bs.cooldownRemainingSec}s (flag #${bs.consecutiveFlags})`;
    } else {
      $("cooldownRow").classList.add("hidden");
    }

    if (bs.pauseReason || bs.lastWarning) {
      $("notice").classList.remove("hidden");
      $("notice").textContent = bs.pauseReason || bs.lastWarning;
    } else {
      $("notice").classList.add("hidden");
    }
  }

  const s = data.settings || {};
  $("pacingSelect").value = s.pacing || "normal";
  $("chk2k").checked = Boolean(s.download2k);
  $("chk1080").checked = Boolean(s.download1080p);
  $("chkDbg").checked = s.useDebugger !== false;
}

$("togglePauseBtn").addEventListener("click", async () => {
  await sendMsg({ type: "popup.action", action: isPaused ? "resume" : "pause" });
  refresh();
});

$("stopBtn").addEventListener("click", async () => {
  await sendMsg({ type: "popup.action", action: "stop" });
  refresh();
});

function pushSettings() {
  const settings = {
    pacing: $("pacingSelect").value,
    download2k: $("chk2k").checked,
    download1080p: $("chk1080").checked,
    useDebugger: $("chkDbg").checked,
  };
  sendMsg({ type: "popup.action", action: "settings", settings });
}

$("pacingSelect").addEventListener("change", pushSettings);
$("chk2k").addEventListener("change", pushSettings);
$("chk1080").addEventListener("change", pushSettings);
$("chkDbg").addEventListener("change", pushSettings);

$("doctorBtn").addEventListener("click", async () => {
  const out = $("doctorOut");
  out.classList.remove("hidden");
  out.textContent = "Checking selectors on Flow tab...";
  const resp = await sendMsg({ type: "popup.action", action: "doctor" });
  if (!resp?.ok) {
    out.textContent = `Error: ${resp?.error || "Healthcheck failed"}`;
    return;
  }
  const r = resp.report;
  const missing = Object.entries(r.results || {})
    .filter(([, v]) => !v.ok)
    .map(([k]) => k);
  out.textContent =
    `Core ready: ${r.ok ? "YES" : "NO"} (${r.passed}/${r.total} matched)\n` +
    `Logged in: ${r.loggedIn ? "yes" : "NO"} | Layout: ${r.layout}\n` +
    (missing.length ? `Missing: ${missing.join(", ")}\n(Dump saved to logs/selector-dumps/)` : "All selectors matched!");
});

refresh();
setInterval(refresh, 2000);
