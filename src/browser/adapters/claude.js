export const id = "claude";
export const url = "https://claude.ai/new";
export const editorSelector = 'div.ProseMirror[contenteditable="true"], [data-testid="chat-input"][contenteditable="true"]';
export const stopSelector = [
  'button[aria-label="Stop Response"]',
  'button[aria-label="Stop response"]',
  'button[aria-label="Stop generating"]',
  'button[aria-label="停止回复"]',
  'button[aria-label="停止生成"]',
].join(", ");
export const sendSelector = [
  'button[aria-label="Send Message"]',
  'button[aria-label="Send message"]',
  'button[aria-label="发送消息"]',
].join(", ");
export const challengeTitlePattern = /just a moment|please wait|checking your browser|cloudflare|verify you are human|人机验证|sign in|log in|登录/i;
export const turnChallengeTitlePattern = /just a moment|please wait|checking your browser|cloudflare|verify you are human|security check|unusual traffic|unusual activity|review service restriction|service usage limit|account restricted|请稍候|人机验证|查看服务使用限制|异常流量|异常活动|账号受限/i;
export const uploadTriggerSelector = 'button[aria-label*="Upload" i], button[aria-label*="Attach" i], button[aria-label*="添加"], button[aria-label*="上传"], button[data-testid="file-upload-button"]';
export const fileInputSelector = 'input[type="file"][data-testid="file-upload"], input[type="file"]';
export const attachmentChipSelector = '[data-testid="file-thumbnail"], [data-testid*="attachment"], [class*="attachment-chip"], [class*="file-preview"]';

export function buildUploadJs() {
  return `(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isVisible = (el) => {
    if (!el || el.isConnected === false) return false;
    const style = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) return false;
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !rect || (rect.width > 0 && rect.height > 0);
  };
  let input = document.querySelector(${JSON.stringify(fileInputSelector)});
  let triggered = false;
  if (!input || input.disabled) {
    const trigger = [...document.querySelectorAll(${JSON.stringify(uploadTriggerSelector)})].find(isVisible) || null;
    if (trigger && typeof trigger.click === "function") {
      trigger.click();
      triggered = true;
      await sleep(250);
    }
  }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const candidate = document.querySelector(${JSON.stringify(fileInputSelector)});
    if (candidate) {
      input = candidate;
      if (!candidate.disabled) break;
    }
    await sleep(100);
  }
  if (!input) return { success: false, triggered, reason: "file_input_not_found" };
  return {
    success: !input.disabled,
    ...(input.disabled ? { reason: "file_input_disabled" } : {}),
    triggered,
    inputDesc: {
      ariaLabel: typeof input.getAttribute === "function" ? input.getAttribute("aria-label") : null,
      accept: typeof input.getAttribute === "function" ? input.getAttribute("accept") : null,
      multiple: Boolean(input.multiple),
      disabled: Boolean(input.disabled),
      id: input.id || null,
    },
  };
})()`;
}

export function buildAttachmentVerifyJs(fileNames) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  return `(() => {
  const bases = ${JSON.stringify(bases)};
  const isVisible = (el) => {
    if (!el || el.isConnected === false) return false;
    try {
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const st = window.getComputedStyle(el);
        if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
      }
    } catch (e) {}
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !r || (r.width > 0 && r.height > 0);
  };
  const chips = [...document.querySelectorAll(${JSON.stringify(attachmentChipSelector)})].filter(isVisible);
  const dedupRe = new RegExp(${JSON.stringify("\\s*\\(\\d+\\)(?=\\.[^.\\s/\\\\]+$|$)")}, "g");
  const stripDedup = (str) => String(str || "")
    .split(String.fromCharCode(10))
    .map((line) => line.split(String.fromCharCode(13)).join("").trim().replace(dedupRe, ""))
    .join(String.fromCharCode(10))
    .toLowerCase();
  const texts = chips.map((el) => String((el && (el.innerText || el.textContent)) || "").trim());
  const normTexts = texts.map(stripDedup);
  const matched = bases.map((b) => {
    const nb = stripDedup(b);
    return normTexts.some((t) => t.includes(nb));
  });
  const sendBtns = [...document.querySelectorAll(${JSON.stringify(sendSelector)})];
  const sendReady = sendBtns.some((b) => isVisible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true");
  return {
    present: chips.length > 0 && matched.every(Boolean),
    matched,
    chipCount: chips.length,
    chipTexts: texts.slice(0, 10),
    sendReady,
  };
})()`;
}

export function buildLoginProbeJs() {
  return `(() => {
  const host = location.hostname;
  const onProduct = host === "claude.ai" || host.endsWith(".claude.ai");
  if (!onProduct) {
    return { loggedIn: false, user: null, title: document.title || "", origin: location.origin, offOrigin: true };
  }
  const editor = document.querySelector(${JSON.stringify(editorSelector)});
  const loginForm = document.querySelector('input[type="email"], input[type="password"], button[data-testid="login-button"]');
  const signedIn = Boolean(editor) && !loginForm;
  return {
    loggedIn: signedIn,
    user: null,
    title: document.title || "",
    origin: location.origin,
    offOrigin: false,
  };
})()`;
}

export function buildReadStateJs() {
  return `(() => {
  const userNodes = [...document.querySelectorAll('[data-testid="user-message"], .font-user-message')];
  const assistantNodes = [...document.querySelectorAll('[data-is-streaming], .font-claude-message, [data-testid="assistant-message"]')];
  const userTurns = userNodes.length;
  const answerTurns = assistantNodes.length;

  const FENCE = String.fromCharCode(96, 96, 96);
  const LF = String.fromCharCode(10);
  const CODE_SEL = "pre";
  const extractVisibleText = (root) => {
    if (!root) return "";
    if (typeof root.cloneNode === "function") {
      try {
        const clone = root.cloneNode(true);
        if (typeof clone.querySelectorAll === "function") {
          for (const sr of clone.querySelectorAll('.sr-only, [class*="sr-only"], [data-testid="message-actions"], time[datetime]')) {
            if (typeof sr.remove === "function") sr.remove();
            else if (sr.parentElement && typeof sr.parentElement.removeChild === "function") sr.parentElement.removeChild(sr);
          }
        }
        return String(clone.innerText || clone.textContent || "").trim();
      } catch (e) {}
    }
    let raw = String(root.innerText || root.textContent || "").trim();
    const lines = raw.split(LF);
    if (lines.length > 1 && lines[0].indexOf("Claude") === 0 && (lines[0].indexOf("已回复") !== -1 || lines[0].toLowerCase().indexOf("said") !== -1 || lines[0].toLowerCase().indexOf("replied") !== -1)) {
      raw = lines.slice(1).join(LF).trim();
    }
    return raw;
  };
  const withCodeFences = (root) => {
    let text = extractVisibleText(root);
    const blocks = root && typeof root.querySelectorAll === "function"
      ? [...root.querySelectorAll(CODE_SEL)].filter((el) => !el.parentElement || !el.parentElement.closest(CODE_SEL))
      : [];
    let searchFrom = 0;
    for (const el of blocks) {
      const code = String((el.innerText || el.textContent) || "").trim();
      if (!code) continue;
      const idx = text.indexOf(code, searchFrom);
      if (idx === -1) continue;
      const head = text.slice(0, idx);
      text = head + FENCE + LF + code + LF + FENCE + text.slice(idx + code.length);
      searchFrom = head.length + code.length + 8;
    }
    return text;
  };

  let answerText = "";
  let answerActionsVisible = null;
  let streaming = false;
  const last = assistantNodes[assistantNodes.length - 1];
  if (last) {
    answerText = withCodeFences(last);
    if (typeof last.getAttribute === "function" && last.getAttribute("data-is-streaming") === "true") {
      streaming = true;
      answerActionsVisible = false;
    } else if (typeof last.getAttribute === "function" && last.getAttribute("data-is-streaming") === "false") {
      answerActionsVisible = true;
    }
  }

  const editor = document.querySelector(${JSON.stringify(editorSelector)});
  const editorEmpty = editor ? ((editor.innerText || editor.textContent || "").trim() === "") : null;
  const stopEl = document.querySelector(${JSON.stringify(stopSelector)});
  let stopVisible = streaming;
  if (stopEl && !stopVisible) {
    const r = typeof stopEl.getBoundingClientRect === "function" ? stopEl.getBoundingClientRect() : null;
    stopVisible = (!r || (r.width > 0 && r.height > 0)) && !stopEl.disabled;
  }

  const title = document.title || "";
  const hasChallenge = Boolean(
    document.querySelector('input[type="password"]') ||
    ${turnChallengeTitlePattern.toString()}.test(title)
  );
  const signedIn = Boolean(editor);
  const signedOut = Boolean(document.querySelector('input[type="email"], button[data-testid="login-button"]'));

  return JSON.stringify({
    userTurns,
    answerTurns,
    answerText,
    answerActionsVisible,
    pendingCount: 0,
    collapsed: false,
    stopVisible,
    editorEmpty,
    title,
    hasChallenge,
    loggedOut: !signedIn && signedOut,
    hasProseMirror: Boolean(editor),
    hasMobileComposer: false,
    signedIn,
    signedOut,
    activeModel: (() => {
      const el = document.querySelector('[data-testid="model-selector-dropdown"], button[data-testid*="model-selector"]');
      const t = el ? String(el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ") : "";
      return t || null;
    })(),
    pageError: (() => {
      const alertEls = [...document.querySelectorAll('[role="alert"], [data-testid*="error"], [data-testid*="limit"], div[class*="text-danger"], div[class*="text-red-"]')];
      for (const el of alertEls) {
        const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
        if (r && (r.width <= 0 || r.height <= 0)) continue;
        const txt = String(el.innerText || el.textContent || "").trim();
        if (!txt) continue;
        const isRateLimit = /limit|usage limit|review service restriction|service usage limit|reached (?:your|the) limit|too many requests|rate limit|try again later|429|达到限制|使用限制|查看服务使用限制|配额|额度已用尽|请求过于频繁|请稍后重试|次数过多/i.test(txt);
        const isInvalidated = /conversation not found|chat not found|context length|maximum context|对话不存在|上下文过长|会话已失效/i.test(txt);
        return {
          reason: isInvalidated ? "conversation_invalidated" : (isRateLimit ? "provider_rate_limited" : "provider_error"),
          message: txt.slice(0, 300),
        };
      }
      return null;
    })(),
  });
})()`;
}

export function buildDeleteConversationJs(targetUrl, opts = {}) {
  // 基于 2026-11-28 真机 DOM 采样实现：
  // 1) 目标绑定：location.pathname 必须匹配 /chat/<id>，否则 target_url_mismatch。
  // 2) 入口按钮：严格唯一匹配标题行 button[data-testid="session-title-menu"]（排除 nav/aside，避免误点侧边栏分区按钮）。
  // 3) 删除项：在可见 [role="menu"] 内优先 [data-testid="delete-session-trigger"]，回退精确文本 "删除"/"Delete"。
  // 4) 确认框：可见 [role="alertdialog"]/[role="dialog"] 内点击精确文本 "删除"/"Delete" 按钮。
  // 5) 验证：route_changed / title_changed / sidebar_entry_removed。
  const cfg = {
    entryWaitMs: Number.isFinite(opts.entryWaitMs) ? opts.entryWaitMs : 4000,
    menuWaitMs: Number.isFinite(opts.menuWaitMs) ? opts.menuWaitMs : 4000,
    menuRetryMs: Number.isFinite(opts.menuRetryMs) ? opts.menuRetryMs : 1500,
    pollIntervalMs: Number.isFinite(opts.pollIntervalMs) ? opts.pollIntervalMs : 150,
  };
  return `(async () => {
  const cfg = ${JSON.stringify(cfg)};
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const waitFor = async (fn, timeoutMs, intervalMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { const v = fn(); if (v) return v; } catch (e) {}
      await sleep(intervalMs || cfg.pollIntervalMs);
    }
    try { const v = fn(); if (v) return v; } catch (e) {}
    return null;
  };
  const normPath = (p) => {
    let s = String(p || "").split("?")[0].split("#")[0];
    while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
    return s;
  };
  const label = (el) => String((el && (el.innerText || el.textContent)) || "").trim();
  const isInNav = (el) => Boolean(el && typeof el.closest === "function" && el.closest('nav, aside, [role="navigation"]'));
  const triggerMenu = (btn, withPointer) => {
    if (withPointer) {
      try { if (typeof btn.focus === "function") btn.focus(); } catch (e) {}
      try {
        if (typeof btn.dispatchEvent === "function") {
          btn.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
          btn.dispatchEvent(new Event("mouseup", { bubbles: true, cancelable: true }));
        }
      } catch (e) {}
    }
    btn.click();
  };
  try {
    const expectedPath = normPath(new URL(${JSON.stringify(targetUrl)}).pathname);
    const beforePath = normPath(location.pathname);
    if (beforePath !== expectedPath && beforePath.indexOf(expectedPath + "/") !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname };
    }
    const beforeTitle = document.title;
    const findSidebarEntry = () => {
      const links = [...document.querySelectorAll('a[href^="/chat/"]')];
      return links.find((a) => normPath(a.getAttribute("href") || "") === beforePath && isVisible(a)) || null;
    };
    const hadEntry = Boolean(findSidebarEntry());
    const menuBtn = await waitFor(() => {
      const exact = [...document.querySelectorAll('button[data-testid="session-title-menu"]')]
        .filter((el) => isVisible(el) && !isInNav(el));
      return exact.length === 1 ? exact[0] : null;
    }, cfg.entryWaitMs, cfg.pollIntervalMs);
    if (!menuBtn) return { success: false, reason: "menu_button_not_found" };

    const findDeleteItem = () => {
      const menus = [...document.querySelectorAll('[role="menu"]')].filter(isVisible);
      for (const m of menus) {
        const byTestId = [...m.querySelectorAll('[data-testid="delete-session-trigger"]')].filter(isVisible);
        if (byTestId.length === 1) return byTestId[0];
        const byRole = [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible);
        const matched = byRole.find((el) => { const t = label(el); return t === "删除" || t === "Delete"; });
        if (matched) return matched;
      }
      return null;
    };

    let menuRetried = false;
    let deleteItem = findDeleteItem();
    if (!deleteItem) {
      triggerMenu(menuBtn, false);
      deleteItem = await waitFor(findDeleteItem, Math.min(cfg.menuRetryMs, cfg.menuWaitMs), cfg.pollIntervalMs);
      if (!deleteItem && cfg.menuWaitMs > cfg.menuRetryMs) {
        menuRetried = true;
        triggerMenu(menuBtn, true);
        deleteItem = await waitFor(findDeleteItem, cfg.menuWaitMs - cfg.menuRetryMs, cfg.pollIntervalMs);
      }
    }
    if (!deleteItem) return { success: false, reason: "delete_menu_item_not_found", menuRetried };
    deleteItem.click();

    const confirmBtn = await waitFor(() => {
      const dialogs = [...document.querySelectorAll('[role="alertdialog"], [role="dialog"]')].filter(isVisible);
      const dlg = dialogs.find((d) => {
        const text = String(d.innerText || d.textContent || "");
        return text.indexOf("删除") !== -1 || text.indexOf("Delete") !== -1 || text.indexOf("permanently") !== -1 || text.indexOf("永久删除") !== -1;
      });
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll("button")].filter(isVisible);
      return btns.find((b) => { const t = label(b); return t === "删除" || t === "Delete"; }) || null;
    }, 4000, cfg.pollIntervalMs);
    if (!confirmBtn) return { success: false, reason: "confirm_button_not_found", menuRetried };
    confirmBtn.click();

    const verified = await waitFor(() => {
      if (normPath(location.pathname) !== beforePath) return "route_changed";
      if (document.title !== beforeTitle) return "title_changed";
      if (hadEntry && !findSidebarEntry()) return "sidebar_entry_removed";
      return null;
    }, 8000, cfg.pollIntervalMs);
    if (!verified) return { success: false, reason: "delete_unverified", menuRetried };
    return { success: true, verified, menuRetried };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

export const userMessageMarkerSelector = '[data-testid="user-message"], .font-user-message';
