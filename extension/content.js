(() => {
  if (window.__FREE_FLOW_BRIDGE_LOADED__) return;
  window.__FREE_FLOW_BRIDGE_LOADED__ = true;

  let abortRequested = false;
  let lastUserActionAt = 0;
  let isSelfActing = false;

  // Passively detect manual user clicks/typing so queue pauses instead of typing over them
  function markUserActivity(ev) {
    if (!ev.isTrusted || isSelfActing) return;
    if (!chrome.runtime?.id) return;
    lastUserActionAt = Date.now();
    try {
      chrome.runtime.sendMessage({ type: "content.userActive" }).catch(() => {});
    } catch {
      // Extension reloaded while tab stayed open — ignore safely
    }
  }
  window.addEventListener("pointerdown", markUserActivity, { capture: true, passive: true });
  window.addEventListener("keydown", markUserActivity, { capture: true, passive: true });

  // Use service worker timer when Chrome is covered by another app so setTimeout is never throttled
  const sleep = (ms) => {
    if (document.visibilityState === "visible" || ms < 200) {
      return new Promise((r) => setTimeout(r, ms));
    }
    return chrome.runtime
      .sendMessage({ type: "bg.sleep", ms })
      .catch(() => new Promise((r) => setTimeout(r, ms)));
  };
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function matchStrategy(strategy, root = document) {
    if (strategy.css) {
      const nodes = [...root.querySelectorAll(strategy.css)];
      const vis = nodes.find(isVisible);
      return vis || nodes[0] || null;
    }
    if (strategy.role) {
      const sel = strategy.role === "button"
        ? "button, [role='button']"
        : strategy.role === "link"
          ? "a, [role='link']"
          : `[role='${strategy.role}']`;
      const target = norm(strategy.name);
      const nodes = [...root.querySelectorAll(sel)].filter(isVisible);
      return (
        nodes.find((el) => {
          const label = norm(el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent);
          return strategy.exact ? label === target : label.includes(target);
        }) || null
      );
    }
    if (strategy.text) {
      const target = norm(strategy.text);
      const candidates = [...root.querySelectorAll("button, a, [role='button'], [role='menuitem'], [role='option'], label, span, div")].filter(isVisible);
      return (
        candidates.find((el) => {
          if (el.children.length > 3) return false;
          const t = norm(el.innerText || el.textContent);
          return strategy.exact ? t === target : t.includes(target);
        }) || null
      );
    }
    return null;
  }

  function findControl(selectors, key, root = document) {
    const strategies = selectors?.controls?.[key] || [];
    for (let i = 0; i < strategies.length; i += 1) {
      const el = matchStrategy(strategies[i], root);
      if (el) return { el, strategyIndex: i, strategy: strategies[i] };
    }
    return null;
  }

  async function waitForControl(selectors, key, timeoutMs = 15_000, root = document) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (abortRequested) throw new Error("ABORTED");
      const hit = findControl(selectors, key, root);
      if (hit && isVisible(hit.el)) return hit;
      await sleep(300);
    }
    return null;
  }

  function buildDomDump(reason, selectors) {
    const items = [];
    const seenGallery = new Set();
    const skipRepeated = new Set(["Favorite", "Reuse prompt", "Download", "More options", "Animate"]);
    const nodes = [...document.querySelectorAll("button, a, input, textarea, [contenteditable='true'], [role='button'], [role='combobox'], [role='menuitem'], [role='option']")];
    // Prioritize bottom composer & dialogs first so gallery tiles never crowd them out
    nodes.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const pa = a.closest("[role='dialog'], form") || ra.y > window.innerHeight * 0.6 ? 0 : 1;
      const pb = b.closest("[role='dialog'], form") || rb.y > window.innerHeight * 0.6 ? 0 : 1;
      return pa - pb || rb.y - ra.y;
    });
    for (const el of nodes) {
      if (items.length >= 160) break;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0 && el.tagName !== "INPUT") continue;
      const ariaLabel = el.getAttribute("aria-label") || null;
      if (ariaLabel && skipRepeated.has(ariaLabel)) {
        if (seenGallery.has(ariaLabel)) continue;
        seenGallery.add(ariaLabel);
      }
      items.push({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || null,
        type: el.getAttribute("type") || null,
        ariaLabel,
        placeholder: el.getAttribute("placeholder") || null,
        text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) || null,
        disabled: el.disabled || el.getAttribute("aria-disabled") === "true" || false,
        inDialog: Boolean(el.closest("[role='dialog']")),
        inForm: Boolean(el.closest("form")),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
      });
    }
    return {
      capturedAt: new Date().toISOString(),
      reason,
      url: location.href,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      selectorsVersion: selectors?.version || null,
      interactiveCount: items.length,
      elements: items,
    };
  }

  function detectErrorBanner(selectors) {
    const bodyText = norm(document.body?.innerText || "");
    const phrases = selectors?.errorPhrases || {};
    for (const p of phrases.unusual_activity || []) {
      if (bodyText.includes(norm(p))) {
        return { errorCode: "unusual_activity", error: `Flow flagged unusual activity: "${p}"` };
      }
    }
    for (const p of phrases.policy_block || []) {
      if (bodyText.includes(norm(p))) {
        return { errorCode: "policy_block", error: `Flow blocked prompt on policy: "${p}"` };
      }
    }
    return null;
  }

  async function realClick(el, debug) {
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    await sleep(120);
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    isSelfActing = true;
    try {
      const resp = await chrome.runtime.sendMessage({ type: "dbg.click", x, y }).catch(() => null);
      if (debug) debug.push(`click(${el.getAttribute("aria-label") || el.tagName}): dbg=${Boolean(resp?.ok)}`);
      if (!resp?.ok) {
        el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: y }));
        el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }));
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: x, clientY: y }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x, clientY: y }));
        el.click();
      }
      await sleep(60);
    } finally {
      isSelfActing = false;
    }
  }

  function readPromptText(el) {
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return String(el.value || "").trim();
    return String(el.innerText || el.textContent || "").trim();
  }

  async function fillPrompt(el, text, debug) {
    await realClick(el, debug);
    await sleep(120);
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(
        el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
        "value"
      )?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return readPromptText(el);
    }

    // contenteditable / ProseMirror / Slate editor
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    await sleep(60);

    // Try CDP InsertText first (best for React/Slate/Lexical)
    isSelfActing = true;
    let inserted;
    try {
      inserted = await chrome.runtime.sendMessage({ type: "dbg.insertText", text }).catch(() => null);
      await sleep(180);
    } finally {
      isSelfActing = false;
    }
    if (debug) debug.push(`fill.dbg=${Boolean(inserted?.ok)} len=${readPromptText(el).length}`);

    if (readPromptText(el).length < Math.min(5, text.length)) {
      // Fallback 1: execCommand insertText
      el.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("insertText", false, text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      await sleep(150);
      if (debug) debug.push(`fill.exec len=${readPromptText(el).length}`);
    }

    if (readPromptText(el).length < Math.min(5, text.length)) {
      // Fallback 2: synthetic paste event
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      await sleep(150);
      if (debug) debug.push(`fill.paste len=${readPromptText(el).length}`);
    }
    return readPromptText(el);
  }

  function base64ToFile(base64, filename, mimeType) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], filename, { type: mimeType || "application/octet-stream" });
  }

  async function attachFilesToInput(selectors, refs, debug) {
    const fileRefs = refs.filter((r) => r.kind === "file");
    if (!fileRefs.length) return [];

    const uploadedAssets = fileRefs.map((r) => ({
      hash: r.hash,
      assetName: r.filename,
      originalPath: r.originalPath,
    }));

    const fillInputDirectly = async (inputEl) => {
      const dt = new DataTransfer();
      for (const r of fileRefs) {
        dt.items.add(base64ToFile(r.base64, r.filename, r.mimeType));
      }
      inputEl.files = dt.files;
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      if (debug) debug.push(`upload.directInput files=${fileRefs.length}`);
      await sleep(3000);
      return uploadedAssets;
    };

    // Fast path: if an <input type="file"> is already mounted in DOM
    let inputHit = findControl(selectors, "fileInput");
    if (inputHit) return await fillInputDirectly(inputHit.el);

    // Step 1: Click the header "+" ("Add media menu") button
    const addHit = await waitForControl(selectors, "addMediaHeaderBtn", 6000);
    if (!addHit) {
      return { errorCode: "selector_miss", error: "Could not locate addMediaHeaderBtn or fileInput", dumpLabel: "addMediaHeaderBtn" };
    }
    await realClick(addHit.el, debug);
    await sleep(400);

    // Step 2: Check for Flow's "upload Upload" menuitem (new two-step upload flow!)
    let uploadItem = await waitForControl(selectors, "uploadMenuItem", 2500);
    if (!uploadItem) {
      // Fallback: synthetic .click() opens Radix/Material menus reliably even behind another app
      addHit.el.click();
      if (debug) debug.push("upload: used direct .click() fallback on Add media menu");
      uploadItem = await waitForControl(selectors, "uploadMenuItem", 2500);
    }

    if (uploadItem) {
      if (debug) debug.push(`upload.menuItem="${norm(uploadItem.el.innerText)}"`);
      const localPaths = fileRefs.map((r) => r.originalPath).filter(Boolean);

      // Preferred: intercept native file chooser via CDP (zero OS dialog, works even when <input> is created on click!)
      if (localPaths.length === fileRefs.length) {
        const armed = await chrome.runtime.sendMessage({
          type: "dbg.armFileChooser",
          files: localPaths,
          timeoutMs: 12_000,
        }).catch(() => null);

        if (armed?.ok) {
          if (debug) debug.push(`upload.cdpArmed files=${localPaths.length}`);
          uploadItem.el.click();
          const waited = await chrome.runtime.sendMessage({ type: "dbg.waitFileChooser" }).catch(() => null);
          if (waited?.ok) {
            if (debug) debug.push(`upload.cdpSuccess count=${waited.count}`);
            await sleep(3500);
            return uploadedAssets;
          }
          if (debug) debug.push(`upload.cdpFallback=${waited?.error || "failed"}`);
          await chrome.runtime.sendMessage({ type: "dbg.disarmFileChooser" }).catch(() => {});
        } else {
          if (debug) debug.push(`upload.cdpUnavailable=${armed?.error || "no debugger"}`);
          uploadItem.el.click();
        }
      } else {
        uploadItem.el.click();
      }
      await sleep(500);
    }

    // Fallback: look for mounted <input type="file"> (including hidden) after clicking Upload menu item
    inputHit = await waitForControl(selectors, "fileInput", 5000);
    if (!inputHit) {
      const anyFileInput = document.querySelector("input[type='file']");
      if (anyFileInput) inputHit = { el: anyFileInput };
    }
    if (!inputHit) {
      return {
        errorCode: "selector_miss",
        error: "Could not locate fileInput after clicking + -> Upload menu item",
        dumpLabel: "fileInput",
      };
    }
    return await fillInputDirectly(inputHit.el);
  }

  async function configureComposerSettings(selectors, job, debug) {
    const trigger = findControl(selectors, "settingsTriggerBtn");
    if (!trigger) {
      if (debug) debug.push("settings: trigger not found");
      return;
    }
    const beforeTrigger = norm(trigger.el.innerText || "");
    const isPopoverOpen = () =>
      Boolean(
        document.querySelector("button[aria-label^='Aspect ratio:']") ||
        document.querySelector("button[aria-label='Select model family']") ||
        [...document.querySelectorAll("button[role='radio']")].some((b) => norm(b.innerText) === "x1" && isVisible(b))
      );

    if (!isPopoverOpen()) {
      await realClick(trigger.el, debug);
      for (let i = 0; i < 4 && !isPopoverOpen(); i += 1) {
        await sleep(150);
      }
      // Fallback: synthetic click opens Radix/Material popovers cleanly even when Chrome is unfocused
      if (!isPopoverOpen()) {
        trigger.el.click();
        if (debug) debug.push("settings: used direct .click() fallback on trigger");
        for (let i = 0; i < 6 && !isPopoverOpen(); i += 1) {
          await sleep(150);
        }
      }
    }

    if (!isPopoverOpen()) {
      if (debug) debug.push(`settings: popover did not open (before="${beforeTrigger}")`);
      return;
    }
    if (debug) debug.push(`settings: popover open (before="${beforeTrigger}")`);

    const clickRadio = async (matchFn, tag) => {
      const radios = [...document.querySelectorAll("button[role='radio'], [role='radio']")].filter(isVisible);
      const hit = radios.find(matchFn);
      if (!hit) {
        if (debug) debug.push(`settings.${tag}: radio not found`);
        return false;
      }
      const checked = hit.getAttribute("aria-checked") === "true" || hit.getAttribute("data-state") === "checked";
      if (!checked) {
        await realClick(hit, debug);
        await sleep(220);
        if (hit.getAttribute("aria-checked") !== "true" && hit.getAttribute("data-state") !== "checked") {
          hit.click();
          await sleep(200);
        }
      }
      if (debug) debug.push(`settings.${tag}: "${norm(hit.innerText)}" (${checked ? "already" : "clicked"})`);
      return true;
    };

    const pickFromNestedDropdown = async (btnEl, targetLabels, tag) => {
      if (!btnEl || !targetLabels?.length) return false;
      const curText = norm(btnEl.innerText || btnEl.getAttribute("aria-label") || "");
      if (targetLabels.some((l) => curText.includes(norm(l)))) {
        if (debug) debug.push(`settings.${tag}: already "${curText}"`);
        return true;
      }
      const beforeItems = new Set([...document.querySelectorAll("[role='option'], [role='menuitem'], [role='menuitemradio'], button, li")].filter(isVisible));
      await realClick(btnEl, debug);
      await sleep(350);
      const fresh = [...document.querySelectorAll("[role='option'], [role='menuitem'], [role='menuitemradio'], button, li")]
        .filter((el) => isVisible(el) && !beforeItems.has(el));
      const pool = fresh.length ? fresh : [...document.querySelectorAll("[role='option'], [role='menuitem'], [role='menuitemradio']")].filter(isVisible);
      if (debug) {
        debug.push(`settings.${tag}.opts=[${pool.slice(0, 16).map((e) => (e.innerText || e.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 28)).join(" | ")}]`);
      }
      for (const label of targetLabels) {
        const target = norm(label);
        const match = pool.find((el) => {
          const t = norm(el.innerText || el.getAttribute("aria-label") || "");
          return t === target || (t.length < 48 && t.includes(target));
        });
        if (match) {
          await realClick(match, debug);
          await sleep(260);
          if (debug) debug.push(`settings.${tag}: selected "${label}"`);
          return true;
        }
      }
      await chrome.runtime.sendMessage({ type: "dbg.key", key: "Escape", code: "Escape", keyCode: 27 }).catch(() => {});
      await sleep(200);
      if (debug) debug.push(`settings.${tag}: no match for [${targetLabels.join(",")}]`);
      return false;
    };

    // 1. Image vs Video radio
    if (job.kind === "image") {
      await clickRadio((r) => norm(r.innerText).includes("image"), "kind");
    } else if (job.kind === "video") {
      await clickRadio((r) => norm(r.innerText).includes("video"), "kind");
    }

    // 2. Aspect ratio nested dropdown (e.g. button[aria-label^="Aspect ratio:"])
    if (job.aspectRatio) {
      const ratioBtn = document.querySelector("button[aria-label^='Aspect ratio:']") ||
        findControl(selectors, "aspectRatioBtn")?.el;
      if (ratioBtn && ratioBtn !== trigger.el) {
        await pickFromNestedDropdown(ratioBtn, [job.aspectRatio], "ratio");
      }
    }

    // 3. Model family nested dropdown (button[aria-label="Select model family"])
    const modelLabels = selectors.modelLabels?.[job.model];
    if (modelLabels) {
      const modelBtn = document.querySelector("button[aria-label='Select model family']") ||
        findControl(selectors, "modelDropdown")?.el;
      if (modelBtn && modelBtn !== trigger.el) {
        await pickFromNestedDropdown(modelBtn, modelLabels, "model");
      }
    }

    // 4. Keep generation on fast 1k radio — 2K is downloaded via the manual card menu ("⋮ -> Download -> 2K Upscaled")
    if (job.kind === "image") {
      await clickRadio((r) => norm(r.innerText) === "1k", "res");
    }

    // 5. Outputs count radio (x1 / x2 / x3 / x4)
    if (job.outputs) {
      const wantOut = `x${job.outputs}`;
      await clickRadio((r) => norm(r.innerText) === wantOut, "outputs");
    }

    // 6. Duration (video only, if present)
    if (job.kind === "video" && job.duration) {
      await clickRadio((r) => norm(r.innerText).includes(`${job.duration}s`), "duration");
    }

    // Close Settings popover cleanly
    await chrome.runtime.sendMessage({ type: "dbg.key", key: "Escape", code: "Escape", keyCode: 27 }).catch(() => {});
    await sleep(250);
    if (debug) debug.push(`settings.after="${norm(trigger.el.innerText || "")}"`);
  }

  async function selectAssetByName(selectors, name) {
    const searchHit = await waitForControl(selectors, "assetPickerSearch", 4000);
    if (searchHit) {
      await fillPrompt(searchHit.el, name);
      await sleep(600);
    }
    const target = norm(name);
    const stem = norm(name.replace(/\.[^.]+$/, ""));
    const scope = document.querySelector("[role='dialog'], [role='listbox'], [role='menu']") || document;
    const matchIn = (root, sel) =>
      [...root.querySelectorAll(sel)].filter((el) => {
        if (!isVisible(el) || el.children.length > 4) return false;
        const t = norm(el.getAttribute("aria-label") || el.innerText || el.textContent);
        return t.includes(target) || (stem.length >= 4 && t.includes(stem));
      });
    const rows =
      matchIn(scope, "[role='option'], [role='listitem'], button, li").length
        ? matchIn(scope, "[role='option'], [role='listitem'], button, li")
        : matchIn(document, "[role='option'], [role='listitem'], button, li");
    if (!rows.length) return false;
    await realClick(rows[0]);
    await sleep(450);
    return true;
  }

  function scrollGalleryTop() {
    window.scrollTo({ top: 0, behavior: "instant" });
    for (const el of document.querySelectorAll("main, [role='main'], [style*='overflow']")) {
      if (el.scrollTop > 0) el.scrollTop = 0;
    }
  }

  const GENERIC_CARD_LABELS = new Set([
    "favorite",
    "reuse prompt",
    "download",
    "more options",
    "animate",
    "add to prompt",
    "delete",
    "edit",
  ]);

  function getCardTitleLabel(card) {
    if (!card) return "";
    for (const btn of card.querySelectorAll("button[aria-label]")) {
      const a = btn.getAttribute("aria-label") || "";
      if (a && !GENERIC_CARD_LABELS.has(norm(a))) return a;
    }
    return "";
  }

  function snapshotGalleryState(kind) {
    const srcs = new Set();
    const sel = kind === "video" ? "video[src], video source[src]" : "img[src]";
    for (const el of document.querySelectorAll(sel)) {
      const src = el.currentSrc || el.getAttribute("src");
      if (src) srcs.add(src);
    }
    const labels = new Set();
    for (const b of document.querySelectorAll("button[aria-label]")) {
      const a = b.getAttribute("aria-label") || "";
      if (a && a.length > 6 && !GENERIC_CARD_LABELS.has(norm(a))) labels.add(a);
    }
    return { srcs, labels };
  }

  async function hoverEl(el, debug) {
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    await sleep(120);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    isSelfActing = true;
    try {
      const resp = await chrome.runtime.sendMessage({ type: "dbg.hover", x, y }).catch(() => null);
      if (debug) debug.push(`hover(${el.getAttribute("aria-label") || el.tagName}): dbg=${Boolean(resp?.ok)}`);
      el.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, clientX: x, clientY: y }));
      el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: x, clientY: y }));
      el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX: x, clientY: y }));
      el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: x, clientY: y }));
      el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }));
      await sleep(250);
    } finally {
      isSelfActing = false;
    }
  }

  function findCardContainerForLabelOrTop(labelMatch = "") {
    scrollGalleryTop();
    if (labelMatch) {
      const target = norm(labelMatch);
      const btn = [...document.querySelectorAll("button[aria-label]")].find((b) => norm(b.getAttribute("aria-label")).includes(target));
      if (btn) return btn.closest("[role='listitem'], article, figure") || btn.parentElement?.parentElement?.parentElement || btn.parentElement;
    }
    const topImg = [...document.querySelectorAll("img[src]")].find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 120 && r.height > 100 && r.y >= 60 && r.y <= 820;
    });
    if (!topImg) return null;
    // Walk up until we find a container that holds the card's "More options" button
    let node = topImg;
    for (let i = 0; i < 8 && node && node !== document.body; i += 1) {
      if (node.querySelector("button[aria-label='More options']")) return node;
      node = node.parentElement;
    }
    return topImg.parentElement?.parentElement || null;
  }

  async function triggerMenuDownload(card, quality = "2K", debug = []) {
    if (!card) return { ok: false, error: "Could not locate media card for menu download." };

    const img = card.querySelector("img[src]") || card;
    await hoverEl(img, debug);
    await sleep(300);

    let moreBtn = card.querySelector("button[aria-label='More options']");
    if (!moreBtn) {
      await hoverEl(card, debug);
      await sleep(350);
      moreBtn = card.querySelector("button[aria-label='More options']");
    }
    if (!moreBtn) {
      return { ok: false, error: "Could not find More options (⋮) button on card.", debug };
    }

    const beforeMenu = new Set([...document.querySelectorAll("[role='menuitem'], [role='option'], button")].filter(isVisible));
    moreBtn.click();
    await sleep(450);

    const pickDownloadMenuItem = () => {
      const items = [...document.querySelectorAll("[role='menuitem'], [role='option'], [role='menu'] button, [role='menu'] [role='menuitem']")].filter(
        (el) => isVisible(el) && !beforeMenu.has(el)
      );
      return (
        items.find((el) => {
          const t = norm(el.innerText || "");
          return t.includes("download") && !t.includes("favorite") && !t.includes("more_vert") && t.length < 36;
        }) ||
        [...document.querySelectorAll("[role='menuitem']")].find((el) => isVisible(el) && norm(el.innerText || "").includes("download"))
      );
    };

    let dlItem = pickDownloadMenuItem();
    if (!dlItem) {
      await realClick(moreBtn, debug);
      await sleep(450);
      dlItem = pickDownloadMenuItem();
    }
    if (!dlItem) {
      await chrome.runtime.sendMessage({ type: "dbg.key", key: "Escape", code: "Escape", keyCode: 27 }).catch(() => {});
      return { ok: false, error: "Could not find Download item inside More options menu.", debug };
    }
    debug.push(`menu.dlItem="${norm(dlItem.innerText)}"`);

    const beforeSub = new Set([...document.querySelectorAll("[role='menuitem'], [role='option'], button")].filter(isVisible));
    await hoverEl(dlItem, debug);
    await sleep(500);

    const findQualityItem = () => {
      const target = norm(quality); // "2k" or "1k"
      const items = [...document.querySelectorAll("[role='menuitem'], [role='option'], button")].filter(
        (el) => isVisible(el) && !beforeSub.has(el)
      );
      return items.find((el) => {
        const t = norm(el.innerText || "");
        if (target === "2k") return (t.includes("2k") && !t.includes("1k") && !t.includes("4k")) && t.length < 48;
        return (t.includes("1k") && !t.includes("2k") && !t.includes("4k")) && t.length < 48;
      });
    };

    let qItem = findQualityItem();
    if (!qItem) {
      dlItem.click();
      await sleep(450);
      qItem = findQualityItem();
    }
    if (!qItem) {
      const subLabels = [...document.querySelectorAll("[role='menuitem'], [role='option'], button")]
        .filter((el) => isVisible(el) && !beforeSub.has(el))
        .map((el) => norm(el.innerText).slice(0, 30));
      debug.push(`menu.subLabels=[${subLabels.join(" | ")}]`);
      await chrome.runtime.sendMessage({ type: "dbg.key", key: "Escape", code: "Escape", keyCode: 27 }).catch(() => {});
      return { ok: false, error: `Could not find ${quality} option inside Download submenu.`, debug };
    }

    debug.push(`menu.clicked="${norm(qItem.innerText)}"`);
    qItem.click();
    return { ok: true, debug };
  }

  async function waitForNewMedia(selectors, kind, beforeState, expectedCount, timeoutMs, debug, skipLabels = new Set()) {
    await sleep(4000);
    const end = Date.now() + timeoutMs;
    const found = new Map();
    let wake = null;
    const observer = new MutationObserver(() => {
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });

    try {
      while (Date.now() < end) {
        if (abortRequested) throw new Error("ABORTED");
        const errBanner = detectErrorBanner(selectors);
        if (errBanner) return { ok: false, ...errBanner };

        const sel = kind === "video" ? "video[src], video source[src]" : "img[src]";
        for (const el of document.querySelectorAll(sel)) {
          const src = el.currentSrc || el.getAttribute("src");
          if (!src || beforeState.srcs.has(src)) continue;
          if (!src.startsWith("https://") && !src.startsWith("blob:")) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 100 || rect.height < 100) continue;
          // Accept top tiles even if slightly scrolled so rect.top < 80 (just check vertical overlap)
          if (rect.bottom < 80 || rect.top > 820) continue;
          if (kind === "image" && el.tagName === "IMG" && el.naturalWidth > 0 && el.naturalWidth < 256) continue;
          const card = el.closest("[role='listitem'], article, figure") || el.parentElement?.parentElement?.parentElement;
          const cardLabel = getCardTitleLabel(card);
          // Only skip exact uploaded ref filenames — never skip a brand-new URL just because Flow reused a similar AI caption
          if (cardLabel && skipLabels.has(norm(cardLabel))) continue;
          found.set(src, { url: src, kind, y: Math.round(rect.y), x: Math.round(rect.x), w: el.naturalWidth || 0, h: el.naturalHeight || 0, label: cardLabel });
        }
        if (found.size >= expectedCount) {
          const picked = [...found.values()].sort((a, b) => a.y - b.y || a.x - b.x).slice(0, expectedCount);
          if (debug) debug.push(`media.picked=${JSON.stringify(picked.map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h, label: p.label })))}`);
          return { ok: true, urls: picked.map((p) => ({ url: p.url, kind: p.kind })) };
        }
        // Wait for either MutationObserver wakeup or unthrottled service-worker sleep
        await Promise.race([
          sleep(1500),
          new Promise((r) => { wake = r; }),
        ]);
        wake = null;
      }
    } finally {
      observer.disconnect();
    }
    if (found.size > 0) {
      const picked = [...found.values()].sort((a, b) => a.y - b.y || a.x - b.x);
      return { ok: true, urls: picked.map((p) => ({ url: p.url, kind: p.kind })) };
    }
    return {
      ok: false,
      errorCode: "timeout",
      error: `Timed out waiting for NEW ${kind} at top of gallery (${Math.round(timeoutMs / 1000)}s).`,
    };
  }

  function runHealthcheck(selectors) {
    const controls = selectors?.controls || {};
    const results = {};
    let passed = 0;
    let total = 0;
    for (const key of Object.keys(controls)) {
      total += 1;
      const hit = findControl(selectors, key);
      if (hit) {
        passed += 1;
        results[key] = {
          ok: true,
          strategyIndex: hit.strategyIndex,
          strategy: hit.strategy,
          tag: hit.el.tagName.toLowerCase(),
          text: String(hit.el.innerText || hit.el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 60),
        };
      } else {
        results[key] = { ok: false };
      }
    }
    const report = {
      ok: Boolean(results.promptInput?.ok && results.submitBtn?.ok),
      url: location.href,
      passed,
      total,
      layout: window.innerWidth >= 1024 ? "wide" : "narrow",
      loggedIn: !results.signInIndicator?.ok,
      results,
    };
    const dump = buildDomDump("healthcheck_snapshot", selectors);
    return { report, dump };
  }

  async function runJob(job, selectors) {
    abortRequested = false;

    const signIn = findControl(selectors, "signInIndicator");
    if (signIn && isVisible(signIn.el)) {
      return { ok: false, errorCode: "not_logged_in", error: "Please log in to Google Flow first." };
    }

    if (job.newProject) {
      const np = await waitForControl(selectors, "newProjectBtn", 4000);
      if (np) {
        await realClick(np.el);
        await sleep(2500);
      }
    }

    // Utility: bulk upload assets
    if (job.mode === "flow-upload-assets") {
      const debug = [];
      const uploaded = await attachFilesToInput(selectors, job.refs || [], debug);
      if (!Array.isArray(uploaded)) {
        return { ok: false, ...uploaded, dump: { ...buildDomDump(uploaded.dumpLabel || "upload", selectors), debug } };
      }
      return { ok: true, mediaUrls: [], uploadedAssets: uploaded, meta: { uploadedCount: uploaded.length, debug } };
    }

    // Utility: rename existing asset
    if (job.mode === "flow-rename-asset") {
      const targetName = job.refs?.[0]?.assetName || "";
      const ok = await selectAssetByName(selectors, targetName);
      if (!ok) {
        return {
          ok: false,
          errorCode: "selector_miss",
          error: `Could not find asset "${targetName}" to rename.`,
          dump: buildDomDump("rename_asset_not_found", selectors),
          dumpLabel: "rename_asset",
        };
      }
      const renameItem = await waitForControl(selectors, "renameMenuItem", 3000);
      if (!renameItem) {
        return {
          ok: false,
          errorCode: "selector_miss",
          error: "Could not locate Rename menu item.",
          dump: buildDomDump("renameMenuItem", selectors),
          dumpLabel: "renameMenuItem",
        };
      }
      await realClick(renameItem.el);
      const renameInput = await waitForControl(selectors, "renameInput", 3000);
      if (!renameInput) {
        return {
          ok: false,
          errorCode: "selector_miss",
          error: "Could not locate rename input field.",
          dump: buildDomDump("renameInput", selectors),
          dumpLabel: "renameInput",
        };
      }
      await fillPrompt(renameInput.el, job.newName);
      await chrome.runtime.sendMessage({ type: "dbg.key", key: "Enter", code: "Enter", keyCode: 13 }).catch(() => {});
      await sleep(500);
      return { ok: true, mediaUrls: [], meta: { renamedFrom: targetName, renamedTo: job.newName } };
    }

    // Standard generation flow (images & videos)
    let promptHit = await waitForControl(selectors, "promptInput", 10_000);
    if (!promptHit) {
      return {
        ok: false,
        errorCode: "selector_miss",
        error: "Could not locate promptInput in Google Flow composer.",
        dump: buildDomDump("promptInput", selectors),
        dumpLabel: "promptInput",
      };
    }

    const debug = [];
    // Configure mode, model, aspect ratio, outputs, duration via Flow's Settings trigger popover
    await configureComposerSettings(selectors, job, debug);

    // Upload new file references & attach existing assets
    let uploadedAssets = [];
    const fileRefs = (job.refs || []).filter((r) => r.kind === "file");
    const assetRefs = (job.refs || []).filter((r) => r.kind === "asset");

    if (job.mode === "flow-frame-to-video") {
      const startSlot = await waitForControl(selectors, "startFrameSlot", 4000);
      if (!startSlot) {
        return {
          ok: false,
          errorCode: "selector_miss",
          error: "Could not locate Start Frame slot.",
          dump: buildDomDump("startFrameSlot", selectors),
          dumpLabel: "startFrameSlot",
        };
      }
      if (fileRefs.length) {
        const res = await attachFilesToInput(selectors, fileRefs, debug);
        if (!Array.isArray(res)) {
          return { ok: false, ...res, dump: { ...buildDomDump(res.dumpLabel || "frame_upload", selectors), debug } };
        }
        uploadedAssets = res;
      }
      const frameTargets = [
        ...assetRefs.map((a) => a.assetName),
        ...uploadedAssets.map((u) => u.assetName),
      ];
      if (frameTargets[0]) {
        await realClick(startSlot.el, debug);
        await sleep(350);
        const okStart = await selectAssetByName(selectors, frameTargets[0]);
        debug.push(`frame.start("${frameTargets[0]}")=${okStart}`);
      }
      if (frameTargets[1]) {
        const endSlot = await waitForControl(selectors, "endFrameSlot", 3000);
        if (endSlot) {
          await realClick(endSlot.el, debug);
          await sleep(350);
          const okEnd = await selectAssetByName(selectors, frameTargets[1]);
          debug.push(`frame.end("${frameTargets[1]}")=${okEnd}`);
        }
      }
    } else if (job.refs?.length) {
      if (fileRefs.length) {
        const res = await attachFilesToInput(selectors, fileRefs, debug);
        if (!Array.isArray(res)) {
          return { ok: false, ...res, dump: { ...buildDomDump(res.dumpLabel || "ref_upload", selectors), debug } };
        }
        uploadedAssets = res;
      }
      // Header Upload adds files to the project library — attach BOTH existing & newly uploaded refs into the prompt box
      const allToAttach = [
        ...assetRefs.map((a) => a.assetName),
        ...uploadedAssets.map((u) => u.assetName),
      ];
      for (const name of allToAttach) {
        const addBtn = findControl(selectors, "addIngredientsBtn") || findControl(selectors, "addMediaHeaderBtn");
        if (addBtn) {
          await realClick(addBtn.el, debug);
          await sleep(400);
        }
        const attached = await selectAssetByName(selectors, name);
        debug.push(`attach("${name}")=${attached}`);
        if (!attached) {
          addBtn?.el?.click?.();
          await sleep(400);
          const retry = await selectAssetByName(selectors, name);
          debug.push(`attach.retry("${name}")=${retry}`);
        }
      }
    }

    // Give Flow a beat to finish rendering newly uploaded ref tiles before snapshotting gallery state
    if (uploadedAssets.length > 0 || assetRefs.length > 0) {
      await sleep(1200);
    }
    scrollGalleryTop();
    await sleep(400);
    const beforeMedia = snapshotGalleryState(job.kind);
    debug.push(`before.srcs=${beforeMedia.srcs.size} labels=${beforeMedia.labels.size}`);

    // Re-query promptInput AFTER attaching ingredients — Flow re-mounts/resizes the textbox when chips appear!
    promptHit = await waitForControl(selectors, "promptInput", 8000);
    if (!promptHit) {
      return {
        ok: false,
        errorCode: "selector_miss",
        error: "Could not re-locate promptInput after attaching references.",
        dump: { ...buildDomDump("prompt_refocus_failed", selectors), debug },
        dumpLabel: "prompt_refocus_failed",
      };
    }

    let filledText = await fillPrompt(promptHit.el, job.prompt, debug);
    if (filledText.length < Math.min(5, job.prompt.length)) {
      // Extra retry: focus fresh textbox, click near left edge, and retry insertText
      await sleep(300);
      promptHit = findControl(selectors, "promptInput") || promptHit;
      const r = promptHit.el.getBoundingClientRect();
      isSelfActing = true;
      try {
        await chrome.runtime.sendMessage({ type: "dbg.click", x: r.left + 28, y: r.top + r.height / 2 }).catch(() => {});
        await sleep(150);
        promptHit.el.focus();
        await chrome.runtime.sendMessage({ type: "dbg.insertText", text: job.prompt }).catch(() => {});
        await sleep(220);
      } finally {
        isSelfActing = false;
      }
      filledText = readPromptText(findControl(selectors, "promptInput")?.el || promptHit.el);
      debug.push(`fill.retry len=${filledText.length}`);
    }
    await sleep(350);
    if (filledText.length < Math.min(5, job.prompt.length)) {
      return {
        ok: false,
        errorCode: "selector_miss",
        error: `Prompt box did not accept text (length=${filledText.length}).`,
        dump: { ...buildDomDump("prompt_fill_failed", selectors), debug },
        dumpLabel: "prompt_fill_failed",
      };
    }

    const submitHit = await waitForControl(selectors, "submitBtn", 8000);
    if (!submitHit) {
      return {
        ok: false,
        errorCode: "selector_miss",
        error: "Could not locate submit/Create button.",
        dump: { ...buildDomDump("submitBtn", selectors), debug },
        dumpLabel: "submitBtn",
      };
    }

    // Wake up composer pointer state & wait up to 3s for submitBtn to enable
    const sRect = submitHit.el.getBoundingClientRect();
    let enabled = !submitHit.el.disabled && submitHit.el.getAttribute("aria-disabled") !== "true";
    for (let i = 0; i < 6 && !enabled; i += 1) {
      await chrome.runtime.sendMessage({ type: "dbg.click", x: sRect.left - 80, y: sRect.top }).catch(() => {});
      await sleep(500);
      enabled = !submitHit.el.disabled && submitHit.el.getAttribute("aria-disabled") !== "true";
    }
    debug.push(`submit.enabled=${enabled} textBeforeClear=${readPromptText(findControl(selectors, "promptInput")?.el || promptHit.el).length}`);
    if (!enabled) {
      return {
        ok: false,
        errorCode: "transient",
        error: "Start generation button stayed disabled after typing prompt.",
        dump: { ...buildDomDump("submit_disabled", selectors), debug },
        dumpLabel: "submit_disabled",
      };
    }

    // Write-ahead marker before clicking submit so a tab close/crash never causes blind double-submits
    chrome.runtime.sendMessage({ type: "job.submitted", jobId: job.id }).catch(() => {});
    await realClick(submitHit.el, debug);

    // Wait briefly to confirm submission took effect (prompt cleared or banner appeared)
    let cleared = false;
    for (let i = 0; i < 8; i += 1) {
      await sleep(300);
      const errBanner = detectErrorBanner(selectors);
      if (errBanner) return { ok: false, ...errBanner };
      const livePrompt = findControl(selectors, "promptInput")?.el || promptHit.el;
      if (readPromptText(livePrompt).length === 0) {
        cleared = true;
        break;
      }
    }
    debug.push(`submit.cleared=${cleared}`);
    scrollGalleryTop();

    const skipLabels = new Set(
      [...uploadedAssets.map((u) => u.assetName), ...assetRefs.map((a) => a.assetName)].map((s) => norm(s))
    );
    const timeoutMs = job.kind === "video" ? 540_000 : 180_000;
    const waited = await waitForNewMedia(selectors, job.kind, beforeMedia, job.outputs || 1, timeoutMs, debug, skipLabels);
    if (!waited.ok) {
      return {
        ok: false,
        errorCode: waited.errorCode,
        error: waited.error,
        dump: waited.errorCode === "timeout" ? { ...buildDomDump("generation_timeout", selectors), debug } : null,
        dumpLabel: waited.errorCode,
      };
    }

    // For images when download2k is ON, use the manual "⋮ -> Download -> 2K Upscaled" menu button ONLY
    const downloadedFiles = [];
    let upscaled2k = false;
    if (job.kind === "image" && job.settings?.download2k) {
      const card = findCardContainerForLabelOrTop("");
      const dlPromise = chrome.runtime.sendMessage({ type: "dl.arm", timeoutMs: 90_000 }).catch((e) => ({ ok: false, error: e.message }));
      const trig = await triggerMenuDownload(card, "2K", debug);
      if (trig.ok) {
        const dlRes = await dlPromise;
        if (dlRes?.ok && dlRes.filename) {
          downloadedFiles.push(dlRes.filename);
          upscaled2k = true;
          debug.push(`dl.2k.saved=${dlRes.filename}`);
        } else {
          debug.push(`dl.2k.failed=${dlRes?.error || "unknown"}`);
        }
      } else {
        debug.push(`dl.2k.menuFailed=${trig.error}`);
      }
    }

    return {
      ok: true,
      mediaUrls: downloadedFiles.length ? [] : waited.urls,
      downloadedFiles,
      uploadedAssets,
      meta: { model: job.model, aspectRatio: job.aspectRatio, mode: job.mode, upscaled2k, debug },
    };
  }

  async function probeUiMenus(selectors) {
    const out = { settings: null, download: null, url: location.href };
    const snapInteractive = (root = document) =>
      [...root.querySelectorAll("button, [role='option'], [role='menuitem'], [role='menuitemradio'], [role='radio'], [role='tab'], [role='combobox'], li, a")]
        .filter(isVisible)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") || null,
            ariaLabel: el.getAttribute("aria-label") || null,
            ariaChecked: el.getAttribute("aria-checked") || null,
            ariaSelected: el.getAttribute("aria-selected") || null,
            dataState: el.getAttribute("data-state") || null,
            text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) || null,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          };
        });

    // 1. Probe Settings trigger popover
    const trigger = findControl(selectors, "settingsTriggerBtn");
    if (trigger) {
      const beforeText = new Set([...document.querySelectorAll("button, [role='tab'], [role='radio'], [role='option'], [role='menuitem']")].filter(isVisible));
      await realClick(trigger.el);
      await sleep(700);
      const portals = [...document.querySelectorAll("[data-radix-popper-content-wrapper], [role='dialog'], [role='menu'], [role='listbox'], [popover]:popover-open")].filter(isVisible);
      const freshEls = [...document.querySelectorAll("button, [role='tab'], [role='radio'], [role='option'], [role='menuitem'], [role='menuitemradio'], [role='combobox']")]
        .filter((el) => isVisible(el) && !beforeText.has(el))
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") || null,
            ariaLabel: el.getAttribute("aria-label") || null,
            text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) || null,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          };
        });
      out.settings = {
        triggerText: String(trigger.el.innerText || "").replace(/\s+/g, " ").trim(),
        triggerExpanded: trigger.el.getAttribute("aria-expanded"),
        triggerControls: trigger.el.getAttribute("aria-controls"),
        portalCount: portals.length,
        portalItems: portals.flatMap((p) => snapInteractive(p)).slice(0, 60),
        freshItems: freshEls.slice(0, 60),
      };
      await chrome.runtime.sendMessage({ type: "dbg.key", key: "Escape", code: "Escape", keyCode: 27 }).catch(() => {});
      await sleep(400);
    }

    // 2. Probe top card's Download / More options menu
    scrollGalleryTop();
    await sleep(300);
    const dlBtns = [...document.querySelectorAll("button[aria-label='Download'], button[aria-label='More options']")]
      .filter((el) => el.getBoundingClientRect().y > 80 && el.getBoundingClientRect().y < 700);
    const topImg = [...document.querySelectorAll("img[src]")].find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 120 && r.height > 120 && r.y > 80 && r.y < 700;
    });
    if (topImg) {
      const tr = topImg.getBoundingClientRect();
      await chrome.runtime.sendMessage({ type: "dbg.click", x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 }).catch(() => {});
      await sleep(600);
      const afterTileDl = [...document.querySelectorAll("button[aria-label*='Download' i], button[aria-label*='upscale' i], button[aria-label*='2K' i], [role='menuitem']")]
        .filter(isVisible)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || null,
          ariaLabel: el.getAttribute("aria-label") || null,
          text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) || null,
        }));
      out.download = {
        topImgSrc: (topImg.currentSrc || topImg.src || "").slice(0, 140),
        topImgNatural: `${topImg.naturalWidth}x${topImg.naturalHeight}`,
        afterOpenButtons: afterTileDl.slice(0, 40),
        galleryActionCount: dlBtns.length,
        urlAfterClick: location.href,
      };
      // If clicking the tile opened a modal/editor, close it back to project grid
      if (location.href !== out.url) {
        history.back();
        await sleep(500);
      } else {
        await chrome.runtime.sendMessage({ type: "dbg.key", key: "Escape", code: "Escape", keyCode: 27 }).catch(() => {});
      }
    }
    return out;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "page.status") {
      const signIn = matchStrategy({ css: "a[href*='accounts.google.com/ServiceLogin']" });
      sendResponse({
        loggedIn: !signIn,
        visible: document.visibilityState === "visible",
        layout: window.innerWidth >= 1024 ? "wide" : "narrow",
        userActive: Date.now() - lastUserActionAt < 10_000,
      });
      return true;
    }
    if (msg.type === "job.abort") {
      abortRequested = true;
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === "doctor.run") {
      sendResponse(runHealthcheck(msg.selectors));
      return true;
    }
    if (msg.type === "download.latest2k") {
      (async () => {
        const debug = [];
        const card = findCardContainerForLabelOrTop(msg.labelMatch || "");
        const res = await triggerMenuDownload(card, "2K", debug);
        sendResponse({ ...res, debug });
      })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    if (msg.type === "probe.ui") {
      probeUiMenus(msg.selectors)
        .then((probe) => sendResponse({ ok: true, probe }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    if (msg.type === "job.run") {
      runJob(msg.job, msg.selectors)
        .then(sendResponse)
        .catch((err) => {
          const message = err?.message || String(err);
          const isAbort = message === "ABORTED";
          sendResponse({
            ok: false,
            errorCode: isAbort ? "cancelled" : "transient",
            error: isAbort ? "Stopped by user" : message,
          });
        });
      return true;
    }
    return false;
  });
})();
