import { buildScopeRootsJs } from "./download-scope.js";

export const id = "gemini";
export const url = "https://gemini.google.com/app";
export const editorSelector = 'rich-textarea div[contenteditable="true"], div.ql-editor[contenteditable="true"]';
export const stopSelector = [
  // 真机核实（2026-11-24）：生成中的停止按钮不在 <main> 内，
  // 旧选择器的 main 前缀导致 stopVisible 恒为 false，长回答被提前判定完成。
  'button[aria-label="Stop response"]',
  'button[aria-label="停止回答"]',
  'button[aria-label="Stop generating"]',
  'button[aria-label="停止生成"]',
  'button[aria-label="Stop"]',
  'button[aria-label="停止"]',
  'conversation-container button[aria-label*="Stop"]',
  'conversation-container button[aria-label*="停止"]',
  '.stop-button',
].join(', ');
// 真机核实（2026-11-24）：Gemini 改版后发送按钮为 aria-label="Send message"（中文 UI 为「发送消息」），
// 旧的 gem-icon-button.send-button.submit 已不存在，导致点击不生效、send_unconfirmed。
// F12（2026-11-27，真机 D3-VERIFY-2026-11-27-muse-4f6577c.md §2）：当前中文 UI 的发送按钮实际是
// aria-label="发送"（「发送消息」已消失），旧选择器导致 sendReady=false → ATTACH_UPLOAD_FAILED。
// 三个变体都保留：旧版 UI 仍可能用 "Send message" / "发送消息"。
export const sendSelector = 'button[aria-label="Send message"], button[aria-label="发送消息"], button[aria-label="发送"]';
export const challengeTitlePattern = /请稍候|just a moment|verifying|security check|cloudflare|人机验证|sign in|log in|登录/i;
export const turnChallengeTitlePattern = /please wait|just a moment|checking your browser|verify you are human|security check|unusual traffic|cloudflare|请稍候|正在确认您是真人|人机验证/i;

// D15 (2026-11-30, round-52 live): Gemini's usage-limits page title. Observed
// live as "查看服务使用限制" (Gemini Task turn, R52_CODE_TASK): the page has no
// composer editor, so waitForEditor must fail fast on it instead of burning
// the whole turn timeout. The English form below is unobserved — it only
// widens the match, never narrows it.
export const limitsTitlePattern = /查看服务使用限制|service usage limit/i;

// Round 71 (neon patches 35–39): provider-native Temporary Chat for
// one-shot turns — a Gemini turn that leaves no conversation behind.
// The button is located first (rect probe, so the driver can deliver a
// trusted click); the in-page click below is only the fallback when no
// rect is available. Selectors are bilingual (EN/ZH) + data-test-id,
// same shape as the other bilingual selectors in this file.
export const tempChatButtonSelector = [
  'button[aria-label*="Temporary chat" i]',
  'button[aria-label*="临时对话"]',
  'button[aria-label*="臨時對話"]',
  'button[data-test-id*="temp-chat"]',
  'button[data-test-id*="temporary-chat"]',
].join(", ");

export function buildLocateTempChatButtonJs() {
  return `(() => {
  const btn = document.querySelector(${JSON.stringify(tempChatButtonSelector)});
  if (!btn) return { found: false, active: false };
  const active = btn.getAttribute("aria-pressed") === "true" || /temporary/i.test(String(location.href || ""));
  const rect = typeof btn.getBoundingClientRect === "function" ? btn.getBoundingClientRect() : null;
  const x = rect && rect.width > 0 && rect.height > 0 ? Math.round(rect.left + rect.width / 2) : null;
  const y = rect && rect.width > 0 && rect.height > 0 ? Math.round(rect.top + rect.height / 2) : null;
  return { found: true, active, x, y };
})()`;
}

export function buildEnableTempChatJs() {
  return `(() => {
  const btn = document.querySelector(${JSON.stringify(tempChatButtonSelector)});
  if (!btn) return { applied: false, reason: "temp_chat_button_not_found" };
  const wasActive = btn.getAttribute("aria-pressed") === "true";
  if (!wasActive && typeof btn.click === "function") btn.click();
  return { applied: true, alreadyActive: wasActive };
})()`;
}

// ---------------------------------------------------------------------------
// F1 — Gemini Chat/Task mode (2026-11-26).
// Selectors carried over verbatim from the removed src/gemini-mode.js
// (ask-bridge era; measured on Windows then: a gem-segmented-button with
// data-value="40", labels Task / 任务, aria-pressed state). UNVERIFIED
// against the current Gemini DOM on the CDP path — the segment value, the
// label fallback and the aria-pressed flip must all be checked live before
// a Task turn is trusted (see the F1 manual verification in the report).
// Mode is page state, not URL or localStorage: a reload returns to Chat,
// so the toggle must run after the editor is ready and before typing.
// ---------------------------------------------------------------------------
export const GEMINI_MODES = Object.freeze(["chat", "task"]);
// Round 15: the engine default is Task (was Chat); "chat" is the opt-out.
export const GEMINI_DEFAULT_MODE = "task";
// Segment value from the removed gemini-mode.js (TASK_SEGMENT_VALUE = "40").
export const taskModeSegmentValue = "40";
export const taskModeSelector = 'gem-segmented-button[data-value="40"] button[aria-pressed]';
export const taskModeLabelSelector = "gem-segmented-button button";
// F1 (2026-11-26 live verification): the Task control renders AFTER
// waitForEditor returns, so a single find fails with
// task_mode_control_not_found even though the selector is correct. The
// button itself carries this class (see the DOM probe in
// REPORT-02360b8c.md: gem-segmented-button-row exists, Chat pressed /
// Task unpressed); it is a second lookup for the same Task button, not a
// replacement for the proven segment selector above.
export const taskModeActionSelector = "button.gem-segmented-button-action";
export const taskModeLabels = Object.freeze(["Task", "任务"]);
// Placeholder the composer shows once Task mode is active. Quill renders
// it as data-placeholder on the editor. Round 20: the placeholder is
// SECONDARY evidence only — the aria-pressed flip is the primary proof of
// the mode. Round-19 live evidence (task_mode_placeholder_not_confirmed):
// the toggle had flipped aria-pressed to Task, but the composer never
// rendered a placeholder at all (data-placeholder null, background/hidden
// tab), so demanding the placeholder text failed a turn that was already
// in Task mode. A success with placeholderVerified:false therefore means
// "mode switched, placeholder unseen", strictly distinct from "mode not
// switched" (success:false). Chinese UI shows the localized equivalent.
export const taskModePlaceholderTexts = Object.freeze(["Describe a task", "描述任务"]);
// Bounded poll for the late-rendering Task control (3–5 s per the live
// report's fix direction) and for the placeholder flip after the click.
// Short interval, no fixed sleep: the in-page poll re-checks every
// 100 ms until the deadline. The builder accepts overrides so tests can
// use a short bound without weakening the production one.
// F1 (2026-11-26 live verification, REPORT-8ead8b4b.md §4): the click
// succeeds — aria-pressed flips at ~2.09 s — but the composer shows the
// intermediate text "Type @ for connectors, skills and more" from
// 2.4–5.0 s and only settles to "Describe a task" later, so the old 2 s
// placeholder bound failed 3/3 with task_mode_placeholder_not_confirmed.
// The bound is now 5 s. The intermediate text is generic connector UI,
// not mode evidence, and is deliberately NOT accepted as proof of Task
// mode — only the two target texts in taskModePlaceholderTexts count
// for placeholderVerified:true. Round 20: the placeholder poll still
// runs the full bound (no shortening — a late-settling placeholder must
// still be caught), but a timeout no longer fails the toggle when
// aria-pressed is correct; the caller falls back to the flip.
export const taskModeControlTimeoutMs = 5000;
export const taskModeControlPollIntervalMs = 100;
export const taskModePlaceholderTimeoutMs = 5000;

// Find the Task switch, click it only when the requested mode differs from
// the current one, and confirm aria-pressed flipped. Never throws in-page:
// every outcome is a plain object so the engine can fail closed with a
// distinct reason instead of guessing whether the click landed.
// mode "chat" clicks back from Task; "task" clicks into Task.
// Round 61 (D17): rect probe for the Task switch — the trusted-click
// path (see applyGeminiMode in src/engines/cdp-engine.js). Returns the
// switch's viewport centre plus its aria-pressed state WITHOUT clicking,
// so the engine can deliver a real Input.dispatchMouseEvent
// (isTrusted: true) instead of the in-page button.click() below
// (isTrusted: false). Null when the control is absent or invisible.
// The find logic mirrors buildTaskModeJs exactly (same selectors, same
// label fallback) so the probe and the fallback click the same button.
export function buildTaskModeRectJs() {
  return `(async () => {
  const labels = ${JSON.stringify(taskModeLabels)};
  const findButton = () => {
    const direct = document.querySelector(${JSON.stringify(taskModeSelector)});
    if (direct) return direct;
    const action = [...document.querySelectorAll(${JSON.stringify(taskModeActionSelector)})]
      .find((el) => labels.includes((el.innerText || el.textContent || "").trim()));
    if (action) return action;
    return [...document.querySelectorAll(${JSON.stringify(taskModeLabelSelector)})]
      .find((el) => labels.includes((el.innerText || el.textContent || "").trim())) || null;
  };
  const button = findButton();
  if (!button || !button.isConnected) return null;
  const style = window.getComputedStyle(button);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return null;
  const rect = button.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const pressed = button.getAttribute("aria-pressed");
  return {
    center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    width: rect.width,
    height: rect.height,
    pressed: pressed === "true" ? true : (pressed === "false" ? false : null),
  };
})()`;
}

export function buildTaskModeJs(mode, options = {}) {
  const wanted = mode === "task" ? "task" : "chat";
  const controlTimeoutMs = Number.isFinite(options.controlTimeoutMs)
    ? options.controlTimeoutMs
    : taskModeControlTimeoutMs;
  const pollIntervalMs = Number.isFinite(options.controlPollIntervalMs)
    ? options.controlPollIntervalMs
    : taskModeControlPollIntervalMs;
  const placeholderTimeoutMs = Number.isFinite(options.placeholderTimeoutMs)
    ? options.placeholderTimeoutMs
    : taskModePlaceholderTimeoutMs;
  return `(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const labels = ${JSON.stringify(taskModeLabels)};
  const placeholderTexts = ${JSON.stringify(taskModePlaceholderTexts)};
  const findButton = () => {
    const direct = document.querySelector(${JSON.stringify(taskModeSelector)});
    if (direct) return direct;
    const action = [...document.querySelectorAll(${JSON.stringify(taskModeActionSelector)})]
      .find((el) => labels.includes((el.innerText || el.textContent || "").trim()));
    if (action) return action;
    return [...document.querySelectorAll(${JSON.stringify(taskModeLabelSelector)})]
      .find((el) => labels.includes((el.innerText || el.textContent || "").trim())) || null;
  };
  const pressedOf = (el) => {
    if (!el || typeof el.getAttribute !== "function") return null;
    const v = el.getAttribute("aria-pressed");
    return v === "true" ? true : (v === "false" ? false : null);
  };
  // Read the composer's current placeholder: Quill keeps it in
  // data-placeholder on the editor; fall back to placeholder/aria-label
  // attrs and to a rendered overlay text inside rich-textarea. Returns
  // the Task placeholder when present, else the first placeholder-ish
  // text seen (so a failure can report what the page actually showed),
  // else null.
  const readPlaceholder = () => {
    const seen = [];
    const fromAttrs = (el) => {
      if (!el || typeof el.getAttribute !== "function") return;
      for (const name of ["data-placeholder", "placeholder", "aria-label"]) {
        const v = el.getAttribute(name);
        if (typeof v === "string" && v.trim()) seen.push(v.trim());
      }
    };
    fromAttrs(document.querySelector('[contenteditable="true"]'));
    fromAttrs(document.querySelector("rich-textarea"));
    for (const el of document.querySelectorAll("[data-placeholder], [placeholder]")) {
      fromAttrs(el);
    }
    for (const text of seen) {
      if (placeholderTexts.some((want) => text.includes(want))) return text;
    }
    const composer = document.querySelector("rich-textarea");
    if (composer && typeof composer.querySelectorAll === "function") {
      for (const el of composer.querySelectorAll("*")) {
        const t = (el.innerText || el.textContent || "").trim();
        if (t && placeholderTexts.includes(t)) return t;
      }
    }
    return seen[0] || null;
  };
  const isTaskPlaceholder = (text) =>
    typeof text === "string" && placeholderTexts.some((want) => text.includes(want));
  const confirmTaskPlaceholder = async () => {
    // Waits for the placeholder to SETTLE to a target text. The
    // intermediate "Type @ for connectors, skills and more" shown right
    // after the click is generic connector UI, not mode evidence, so it
    // never satisfies isTaskPlaceholder — the poll keeps waiting for the
    // real Task prompt until the deadline, then returns whatever was
    // last seen. Round 20: the caller treats that timeout as "placeholder
    // unseen", not as a failure — it falls back to the aria-pressed flip
    // as the primary evidence, so a placeholder the page never renders
    // (data-placeholder null in a background/hidden tab) no longer fails
    // a toggle that already flipped the mode.
    const deadline = Date.now() + ${JSON.stringify(placeholderTimeoutMs)};
    let placeholder = readPlaceholder();
    while (!isTaskPlaceholder(placeholder) && Date.now() < deadline) {
      await sleep(${JSON.stringify(pollIntervalMs)});
      placeholder = readPlaceholder();
    }
    return placeholder;
  };
  const editor = document.querySelector('[contenteditable="true"]');
  const typedBeforeClick = editor ? (editor.innerText || editor.textContent || "").trim().length : 0;
  // F1: bounded poll — the control renders later than waitForEditor, so
  // the first find is usually too early. Keep polling at a short
  // interval until the deadline; only then report it missing.
  const controlDeadline = Date.now() + ${JSON.stringify(controlTimeoutMs)};
  let button = findButton();
  while (!button && Date.now() < controlDeadline) {
    await sleep(${JSON.stringify(pollIntervalMs)});
    button = findButton();
  }
  if (!button) {
    return { success: false, reason: "task_mode_control_not_found", mode: "unknown", typedBeforeClick };
  }
  const wantPressed = ${JSON.stringify(wanted)} === "task";
  const current = pressedOf(button);
  if (current === wantPressed) {
    if (${JSON.stringify(wanted)} === "task") {
      const placeholder = await confirmTaskPlaceholder();
      if (isTaskPlaceholder(placeholder)) {
        return { success: true, step: "already", mode: "task", typedBeforeClick, placeholderVerified: true, placeholder };
      }
      // Round 20: placeholder is secondary evidence. The page may never
      // render one (data-placeholder null in a background/hidden tab),
      // so a timeout here does not overturn the aria-pressed state just
      // observed. Re-check the flip: still on Task means "mode switched,
      // placeholder unseen" (success, placeholderVerified false); flipped
      // away means the mode really did not hold.
      const stillPressed = pressedOf(findButton() || button);
      if (stillPressed === wantPressed) {
        return { success: true, step: "already", mode: "task", typedBeforeClick, placeholderVerified: false, placeholder: placeholder || null };
      }
      return { success: false, reason: "task_mode_not_confirmed", mode: "unknown", typedBeforeClick };
    }
    return { success: true, step: "already", mode: ${JSON.stringify(wanted)}, typedBeforeClick };
  }
  button.click();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const nowPressed = pressedOf(findButton() || button);
    if (nowPressed === wantPressed) {
      if (${JSON.stringify(wanted)} !== "task") {
        return { success: true, step: "clicked", mode: "chat", typedBeforeClick };
      }
      const placeholder = await confirmTaskPlaceholder();
      if (isTaskPlaceholder(placeholder)) {
        return { success: true, step: "clicked", mode: ${JSON.stringify(wanted)}, typedBeforeClick, placeholderVerified: true, placeholder };
      }
      // Round 20: placeholder is secondary evidence — see the "already"
      // branch above. Accept the observed aria-pressed flip when it still
      // holds; only a flip that did not hold fails the toggle.
      const stillPressed = pressedOf(findButton() || button);
      if (stillPressed === wantPressed) {
        return { success: true, step: "clicked", mode: ${JSON.stringify(wanted)}, typedBeforeClick, placeholderVerified: false, placeholder: placeholder || null };
      }
      return { success: false, reason: "task_mode_not_confirmed", mode: "unknown", typedBeforeClick };
    }
    await sleep(100);
  }
  return { success: false, reason: "task_mode_not_confirmed", mode: "unknown", typedBeforeClick };
})()`;
}

// Read back which mode the page is currently in, for the turn record.
// "unknown" when the control is absent: the caller must not claim a mode
// it could not observe. `placeholder` is the composer's current
// placeholder text when one is advertised, else null.
export function buildGeminiModeStateJs() {
  return `(() => {
  const labels = ${JSON.stringify(taskModeLabels)};
  let button = document.querySelector(${JSON.stringify(taskModeSelector)});
  if (!button) {
    button = [...document.querySelectorAll(${JSON.stringify(taskModeLabelSelector)})]
      .find((el) => labels.includes((el.innerText || el.textContent || "").trim())) || null;
  }
  let placeholder = null;
  const fromAttrs = (el) => {
    if (placeholder || !el || typeof el.getAttribute !== "function") return;
    for (const name of ["data-placeholder", "placeholder", "aria-label"]) {
      const v = el.getAttribute(name);
      if (typeof v === "string" && v.trim()) { placeholder = v.trim(); return; }
    }
  };
  fromAttrs(document.querySelector('[contenteditable="true"]'));
  fromAttrs(document.querySelector("rich-textarea"));
  if (!button || typeof button.getAttribute !== "function") {
    return { mode: "unknown", pressed: null, controlFound: false, placeholder };
  }
  const pressed = button.getAttribute("aria-pressed") === "true";
  return { mode: pressed ? "task" : "chat", pressed, controlFound: true, placeholder };
})()`;
}

// 批次 D 附件上传契约：Gemini 需点击 trigger 展开菜单，并点击 menuitem 后由 DOM 插入 input
// F12（2026-11-27，真机 D3-VERIFY-2026-11-27-muse-4f6577c.md §2）：中文 UI 的 trigger 是
// 「上传和工具」，英文原值保留。
export const uploadTriggerSelector = 'button[aria-label="Upload & tools"], button[aria-label="上传和工具"]';
export const uploadMenuItemSelector = '[role="menuitem"][aria-label^="Upload files"]';
export const fileInputSelector = 'input[type="file"].hidden-file-input[accept^=".txt"]';

// Round 61 (D17): rect probe for the upload trigger — the trusted-click
// path (see attachFiles in src/browser/driver.js). Returns the trigger's
// viewport centre WITHOUT clicking, so the driver can deliver a real
// Input.dispatchMouseEvent (isTrusted: true) instead of the in-page
// trigger.click() below (isTrusted: false). Null when the trigger is
// absent or invisible. Same selector + visibility rule as buildUploadJs.
export function buildUploadRectJs() {
  return `(() => {
  const el = document.querySelector(${JSON.stringify(uploadTriggerSelector)});
  if (!el || !el.isConnected) return null;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return null;
  const rect = el.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return { center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }, width: rect.width, height: rect.height };
})()`;
}

export function buildUploadJs({ skipTriggerClick = false } = {}) {
  return `(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const waitFor = async (fn, timeoutMs = 8000, intervalMs = 150) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { const v = fn(); if (v) return v; } catch (e) {}
      await sleep(intervalMs);
    }
    return null;
  };

  const trigger = await waitFor(() => {
    const el = document.querySelector(${JSON.stringify(uploadTriggerSelector)});
    return isVisible(el) ? el : null;
  }, 8000);
  if (!trigger) {
    return { success: false, reason: "upload_trigger_not_found" };
  }
  // Round 61 (D17): skipTriggerClick means the driver already delivered
  // a trusted click on this trigger (see buildUploadRectJs); clicking
  // again would toggle the menu closed. Wait for the menu item the
  // trusted click should have opened instead.
  if (!${JSON.stringify(Boolean(skipTriggerClick))}) {
    trigger.click();
  }

  const menuItem = await waitFor(() => {
    const direct = document.querySelector(${JSON.stringify(uploadMenuItemSelector)});
    if (isVisible(direct)) return direct;
    // F12（2026-11-27）：中文菜单项的 aria-label 未经真机核实（验证报告只确认了
    // trigger「上传和工具」），因此不硬编一个未经证实的中文 aria-label 字面值。
    // 兜底按可见菜单项文本匹配：英文 "Upload files"，或任意含「上传」的项（「上传」
    // 由已确认的 trigger 文案佐证）。命中多项时取首个；若点错，下一段等 file input
    // 仍会失败收敛（file_input_not_found），不继续发 prompt。
    const labelOf = (el) => [
      el.innerText,
      el.textContent,
      typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null,
    ].filter(Boolean).join(" ");
    return [...document.querySelectorAll('[role="menuitem"]')]
      .filter(isVisible)
      .find((el) => {
        const t = labelOf(el);
        return t.includes("Upload files") || t.includes("上传");
      }) || null;
  }, 6000);
  if (!menuItem) {
    return { success: false, reason: "upload_menu_item_not_found" };
  }
  menuItem.click();

  const inputReady = await waitFor(() => {
    const input = document.querySelector(${JSON.stringify(fileInputSelector)});
    return Boolean(input);
  }, 6000);
  if (!inputReady) {
    return { success: false, reason: "file_input_not_found" };
  }

  return { success: true };
})()`;
}


// 附件名匹配（D3，2026-11-26，真机 REPORT-c7ec2e6f.md）：Gemini 的 chip
// 渲染文件名时不带扩展名，文件类型另以徽章显示。真机 chip 文本：
// "TXT\nd3-attachment TXTd3-attachment close d3-attachment"，对应文件
// d3-attachment.txt。旧的 `text.includes(全名)` 恒为 false（matched=[false]），
// 附件明明已上传却被判失败。匹配规则：全名出现即中；否则去掉扩展名后的
// stem 出现、且同一文本里另有扩展名标签（不区分大小写）才算中——
// 否则同 stem 不同扩展名的文件（foo.md 与 foo.txt）会互相冒充。无扩展名
// 的文件只走全名分支。长文件名另有中间省略分支（R13 item 3，见
// `nameMatches` 内注释）：chip 里的「前缀...后缀」须前后缀同时命中 stem
// 的头尾、且扩展名标签仍在同一文本里。两处校验（上传前 chip、提交后
// user turn）共用此段，各自以字符串内联进返回的 JS（页面内无共享作用域）。
const attachmentNameMatchJs = `
  const stemOf = (b) => {
    const i = b.lastIndexOf(".");
    return i > 0 ? b.slice(0, i) : b;
  };
  const extOf = (b) => {
    const i = b.lastIndexOf(".");
    return i > 0 ? b.slice(i + 1) : "";
  };
  // R38/item 3 — dedup suffix (live 2026-11-29, six-file turn
  // 6b0bd8f5, ChatGPT rendering; kept in sync with chatgpt.js):
  // a multi-file attachment renders with "(n)" before the extension
  // ("cdp-cli(1).js" for "cdp-cli.js"); the exact name occurs zero
  // times in innerText/outerHTML, so exact matching can never match.
  // Strip every "(n)" and try again — deliberately NOT limited to the
  // pre-extension position (a suffix-only strip is a no-op: the old
  // stem branch already matches "X(n).ext" for base "X.ext"). The raw
  // text is always tried first, so a file genuinely named
  // "report (1).pdf" still matches exactly.
  const dedupOf = (t) => String(t).replace(/\\(\\d+\\)/g, "");
  const matchName = (t, b) => {
    if (t.includes(b)) return true;
    const stem = stemOf(b);
    const ext = extOf(b);
    if (!stem || stem === b) return false;
    if (t.includes(stem)) {
      return !ext || t.toLowerCase().includes(ext.toLowerCase());
    }
    // 中间省略（R13 item 3，2026-11-27，REPORT-98994776 §3 R2）：Gemini 把长
    // 文件名在 chip 里截成「前缀...后缀」，如 d3-attachment-chat-r2.txt →
    // d3-attachm...nt-chat-r2。含 "..."（或单字省略号 "…"）的 token 里，前后缀
    // 同时命中 stem 的头尾、且中间确实省掉一段，才算中；扩展名标签仍须在同
    // 一文本里，同 stem 不同扩展不能冒充。短文件名走上面两条分支，不变。
    if (!t.toLowerCase().includes(ext.toLowerCase())) return false;
    const tokens = String(t).split(/\\s+/);
    for (const raw of tokens) {
      const token = raw.split("…").join("...");
      const dots = token.indexOf("...");
      if (dots < 0) continue;
      const pre = token.slice(0, dots);
      let post = token.slice(dots + 3);
      if (post.toLowerCase().endsWith("." + ext.toLowerCase())) {
        post = post.slice(0, post.length - ext.length - 1);
      }
      if (pre.length < 3 || post.length < 3) continue;
      if (pre.length + post.length >= stem.length) continue;
      if (stem.startsWith(pre) && stem.endsWith(post)) return true;
    }
    return false;
  };
  const nameMatches = (t, b) => {
    if (matchName(t, b)) return true;
    const deduped = dedupOf(t);
    return deduped !== t && matchName(deduped, b);
  };
`;

// 附件成功判据（D3，2026-11-26）：按文件名逐个验证。
// 旧实现有两个缺陷：(1) `sendReady` 与 `bases` 在页面作用域内未定义，
// 求值恒抛 ReferenceError，driver 永远拿不到返回值、超时后一律报
// ATTACH_UPLOAD_FAILED；(2) `matched` 只是 `chips.length > 0` 的复写，
// 任意 chip（含 attach 按钮本身）都算匹配。现要求每个待传文件名都出现在
// 某 chip 的文本中（子结构文本、aria-label/title 均计入，因 Gemini 的
// 文件名常在子结构/异步加载中），且发送按钮可用；缺失任一文件名即判失败。
// input.files 仅诊断，不作判据。
// 注意：旧选择器 `[data-testid*="attachment"]` 会命中 attach 按钮本身，已移除。
// D3（2026-11-26，fix round 7，真机 REPORT-c7ec2e6f.md）：chip 文本含文件名
// 但不含扩展名（"TXT\nd3-attachment TXTd3-attachment close d3-attachment"），
// 所以 `text.includes("d3-attachment.txt")` 恒为 false、matched=[false]。
// 见 `attachmentNameMatchJs`：全名不中时退到 stem + 扩展名标签，长文件名
// 再退到中间省略（前缀...后缀同时命中）。
export const attachmentChipSelector = '.attachment-preview-wrapper, [class*="attachment-preview"], gem-attachment-chip, [class*="file-chip"]';
export function buildAttachmentVerifyJs(fileNames) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  return `(() => {
  const bases = ${JSON.stringify(bases)};
  const chips = [...document.querySelectorAll(${JSON.stringify(attachmentChipSelector)})];
  const chipText = (el) => {
    const parts = [
      el.innerText,
      el.textContent,
      typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null,
      typeof el.getAttribute === "function" ? el.getAttribute("title") : null,
    ];
    if (el.querySelectorAll) {
      for (const d of el.querySelectorAll("[aria-label], [title]")) {
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("aria-label") : null);
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("title") : null);
      }
    }
    return parts.filter(Boolean).join(" ");
  };
  const texts = chips.map((el) => String(chipText(el) || "").trim());
${attachmentNameMatchJs}
  const matched = bases.map((b) => texts.some((t) => nameMatches(t, b)));
  // R27 item 1 — same unified visibility predicate as chatgpt.js: a
  // chip counts as visible only with a non-zero rect AND computed style
  // not display:none / visibility:hidden|collapse / opacity:0. Before
  // this the verdict counted any chip in the DOM, so a matched-but-
  // invisible chip could pass (when sendReady was true) and a
  // matched chip with sendReady=false was misreported as "chip not
  // visible". inViewport is diagnostic only, never part of present.
  const describeChipVisibility = (el) => {
    let rect = null;
    try {
      const r = (typeof el.getBoundingClientRect === "function") ? el.getBoundingClientRect() : null;
      if (r) rect = { x: Math.round(r.x != null ? r.x : (r.left || 0)), y: Math.round(r.y != null ? r.y : (r.top || 0)), width: Math.round(r.width || 0), height: Math.round(r.height || 0) };
    } catch (e) {}
    let display = null;
    let visibility = null;
    let opacity = null;
    try {
      const cs = (typeof window !== "undefined" && typeof window.getComputedStyle === "function") ? window.getComputedStyle(el) : null;
      if (cs) { display = (cs.display != null ? String(cs.display) : null); visibility = (cs.visibility != null ? String(cs.visibility) : null); opacity = (cs.opacity != null ? String(cs.opacity) : null); }
    } catch (e) {}
    const rectOk = Boolean(rect && rect.width > 0 && rect.height > 0);
    const styleOk = (display === null || display !== "none") && (visibility === null || (visibility !== "hidden" && visibility !== "collapse")) && (opacity === null || (opacity !== "0" && opacity !== "0.0"));
    let inViewport = null;
    try {
      if (rect && typeof window !== "undefined" && Number.isFinite(window.innerWidth) && Number.isFinite(window.innerHeight)) {
        inViewport = rect.x < window.innerWidth && (rect.x + rect.width) > 0 && rect.y < window.innerHeight && (rect.y + rect.height) > 0;
      }
    } catch (e) {}
    return { rect, display, visibility, opacity, inViewport, visible: rectOk && styleOk };
  };
  const chipVisibility = chips.map((el) => describeChipVisibility(el));
  const chipVisibleCount = chipVisibility.filter((v) => v.visible).length;
  const visibleMatched = bases.map((b) => texts.some((t, i) => chipVisibility[i] && chipVisibility[i].visible && nameMatches(t, b)));
  const input = document.querySelector(${JSON.stringify(fileInputSelector)});
  const sendBtns = [...document.querySelectorAll(${JSON.stringify(sendSelector)})];
  const isVisible = (el) => {
    if (!el) return false;
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !r || (r.width > 0 && r.height > 0);
  };
  const sendReady = sendBtns.some((b) => isVisible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true");
  return {
    present: chips.length > 0 && visibleMatched.every(Boolean) && sendReady,
    matched,
    visibleMatched,
    chipCount: chips.length,
    chipVisibleCount,
    chipTexts: texts.slice(0, 8),
    chipVisibility: chipVisibility.slice(0, 8),
    sendReady,
    inputFiles: input && input.files ? [...input.files].map((f) => f.name) : [],
  };
})()`;
}

// R27 item 3 — remove this attach's leftover chips only (same scope and
// matcher as the verify: chipText + nameMatches, so a stem-only /
// ellipsis-truncated chip is still recognised). Uses the chip's own
// remove/close control when found, else removes the chip node. Best
// effort; the driver never lets a cleanup failure change the outcome.
export function buildRemoveAttachmentChipsJs(fileNames) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  return `(() => {
  // __wfaRemoveAttachmentChips__
  const bases = ${JSON.stringify(bases)};
  const chipText = (el) => {
    const parts = [
      el.innerText,
      el.textContent,
      typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null,
      typeof el.getAttribute === "function" ? el.getAttribute("title") : null,
    ];
    if (el.querySelectorAll) {
      for (const d of el.querySelectorAll("[aria-label], [title]")) {
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("aria-label") : null);
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("title") : null);
      }
    }
    return parts.filter(Boolean).join(" ");
  };
  const textOf = (el) => String(chipText(el) || "").trim();
${attachmentNameMatchJs}
  const labelOf = (el) => {
    const attr = (name) => (typeof el.getAttribute === "function" ? el.getAttribute(name) : null);
    return [el.innerText, el.textContent, attr("aria-label"), attr("title")].filter(Boolean).join(" ");
  };
  const isRemoveControl = (el) => /移除|Remove|remove|close|Close|关闭|删除|Delete/i.test(labelOf(el));
  let removed = 0;
  const removedFileNames = [];
  for (const chip of [...document.querySelectorAll(${JSON.stringify(attachmentChipSelector)})]) {
    const text = textOf(chip);
    const hit = bases.find((b) => nameMatches(text, b));
    if (!hit) continue;
    let clicked = false;
    try {
      const controls = (typeof chip.querySelectorAll === "function") ? [...chip.querySelectorAll("button, [role=\\"button\\"]")] : [];
      const btn = controls.find(isRemoveControl) || null;
      if (btn && typeof btn.click === "function") { btn.click(); clicked = true; }
    } catch (e) {}
    if (!clicked) {
      try { if (typeof chip.remove === "function") chip.remove(); } catch (e) {}
    }
    removed += 1;
    if (removedFileNames.indexOf(hit) === -1) removedFileNames.push(hit);
  }
  let remainingMatched = 0;
  try {
    const still = [...document.querySelectorAll(${JSON.stringify(attachmentChipSelector)})];
    for (const el of still) {
      const t = textOf(el);
      if (bases.some((b) => nameMatches(t, b))) remainingMatched += 1;
    }
  } catch (e) {}
  return { removed, removedFileNames, remainingMatched };
})()`;
}

// D3 提交后确认（2026-11-26 真机复现）：提交后 composer 的 chip 已按设计消失，
// 文件名必须在会话本身——最新一条 user turn——里复核。提交前一刻 chip 还在、
// 提交后 Gemini 把附件丢掉，正是 d3b-probe.zip 的失败形态：prompt 已发出，
// 回答却是 "No attachment or zip file was provided"。本函数只报最新 user turn
// 的文本是否含每个文件名；userTurns 供调用方与提交前基线比较，确认新 turn
// 确实已渲染，而不是拿旧 turn 冒充。
export function buildAttachmentPostSubmitVerifyJs(fileNames, baselineUserTurns = 0) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  const baseline = Math.max(0, Number.isInteger(baselineUserTurns) ? baselineUserTurns : 0);
  return `(() => {
  const bases = ${JSON.stringify(bases)};
  const baseline = ${JSON.stringify(baseline)};
  // R39/item 1 — baseline-aware selection (same rule as ChatGPT): only
  // turns beyond the pre-submit count are candidates, so a continued
  // session never judges (or false-positives on) a stale turn while the
  // new one is still rendering.
  const turns = [...document.querySelectorAll("user-query")];
  const candidates = turns.slice(baseline);
  const latest = candidates[candidates.length - 1] || null;
  const turnIndex = latest ? turns.indexOf(latest) : null;
  const newTurns = Math.max(0, turns.length - baseline);
  const textOf = (el) => {
    if (!el) return "";
    const parts = [el.innerText, el.textContent];
    if (el.querySelectorAll) {
      for (const d of el.querySelectorAll("[aria-label], [title]")) {
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("aria-label") : null);
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("title") : null);
      }
    }
    return parts.filter(Boolean).join(" ");
  };
  // R41/item 1 — aggregate across ALL candidate turns, not just the
  // latest: R40 live proved the cards can live in an earlier new turn
  // (candidateTurnTexts listed all 6 (1)-suffixed names while the latest
  // turn held only the 42-char prompt; the card-wait then watched the
  // wrong turn for 120 s and misdiagnosed resource_cards_not_rendered).
  // resourceCards / matching / link sources are the UNION over
  // candidates. A union match can combine cards from two turns of one
  // ask — that is the live shape (one ask, two turns) — never from a
  // stale turn: candidates start past the baseline. Per-turn evidence
  // (turnCardCounts, matchedTurnIndex) lets the next round tell which
  // turn carried the cards; the preview/length below still describe
  // the latest turn only.
  const perTurn = candidates.map((el) => {
    const text = textOf(el);
    const cards = [];
    if (el.querySelectorAll) {
      for (const d of el.querySelectorAll('[class*="resource-card"]')) {
        const get = (name) => (typeof d.getAttribute === "function" ? d.getAttribute(name) : null);
        const name = String(get("aria-label") || get("title") || d.innerText || d.textContent || "").trim();
        if (name && cards.indexOf(name) === -1) cards.push(name);
        if (cards.length >= 20) break;
      }
    }
    const links = { download: [], href: [], alt: [] };
    if (el.querySelectorAll) {
      for (const d of el.querySelectorAll("[download], [href], [alt]")) {
        const get = (name) => (typeof d.getAttribute === "function" ? d.getAttribute(name) : null);
        const download = get("download");
        if (download) links.download.push(download);
        const href = get("href");
        if (href) links.href.push(href);
        const alt = get("alt");
        if (alt) links.alt.push(alt);
      }
    }
    return { text, cards, links };
  });
  const resourceCards = [];
  for (const p of perTurn) {
    for (const name of p.cards) {
      if (resourceCards.indexOf(name) === -1) resourceCards.push(name);
      if (resourceCards.length >= 20) break;
    }
    if (resourceCards.length >= 20) break;
  }
  const turnCardCounts = perTurn.map((p) => p.cards.length);
  const allText = perTurn.map((p) => p.text).filter(Boolean).join(" ");
  const linkSources = { download: [], href: [], alt: [] };
  for (const p of perTurn) {
    linkSources.download.push(...p.links.download);
    linkSources.href.push(...p.links.href);
    linkSources.alt.push(...p.links.alt);
  }
  // R40/item 1b — the preview/length must show the turn as the user
  // sees it, not the matcher text: textOf joins innerText +
  // textContent (both carry the same text, so the R39 live preview
  // showed the prompt twice and turnTextLength was doubled). Preview
  // and length now come from innerText only (falling back to
  // textContent); matching still uses the joined text. candidateTurnTexts
  // lists every candidate turn's opening text (max 5, 120 chars each)
  // so a later round can tell identical duplicate turns from different
  // ones (R39 live: userTurns=2 after one retry submit).
  const previewText = latest ? String(latest.innerText || latest.textContent || "") : "";
  const candidateTurnTexts = candidates.slice(0, 5).map((el) => String(el.innerText || el.textContent || "").slice(0, 120));
  // R39/item 1 — failure evidence: the resource cards that carry the
  // filenames (BUTTON aria-label + SPAN title, live 6b0bd8f5 shape) and
  // the full turn text length. turnTextPreview is truncated to 300
  // chars, so a card rendering late in the turn would not move the
  // preview at all — the driver snapshots turnTextLength +
  // resourceCards to tell "still rendering" from "settled without the
  // names". Names are deduped (the outer card div and its button both
  // match the class query) and capped at 20.
  const turnTextLength = previewText.length;
  // R37/item 5: a multi-file turn does not list every filename in its
  // visible text — ChatGPT renders attachments as file chips / download
  // links whose names live in download/href/alt attributes, not in
  // innerText, so text-only matching reported all-false for 6 files in
  // R36 live. Collect those attribute values as separate evidence
  // sources and report, per file, WHICH source matched (matchedVia:
  // "text" | "download" | "href" | "alt" | null) plus how many link
  // candidates the turn carried (linkCount). A count is never
  // confirmation: a file counts only when its own name (or its
  // ellipsis-tolerant stem+ext) appears in one of the sources.
  const linkText = (parts) => parts.filter(Boolean).join(" ");
${attachmentNameMatchJs}
  const matchSource = (b) => {
    if (nameMatches(allText, b)) return "text";
    if (nameMatches(linkText(linkSources.download), b)) return "download";
    if (nameMatches(linkText(linkSources.href), b)) return "href";
    if (nameMatches(linkText(linkSources.alt), b)) return "alt";
    return null;
  };
  const matchedVia = bases.map(matchSource);
  const matched = matchedVia.map((v) => v !== null);
  const linkCount = linkSources.download.length + linkSources.href.length + linkSources.alt.length;
  // R41/item 1 — first candidate turn that matches every file on its
  // own (null when only the union across turns matches, or nothing
  // does): the live R40 shape has all 6 cards in turn 0 and the prompt
  // alone in turn 1, so matchedTurnIndex 0 + turnCardCounts [6, 0]
  // proves the cards sat in the earlier turn.
  const perTurnMatched = perTurn.map((p) => bases.map((b) => {
    if (nameMatches(p.text, b)) return "text";
    if (nameMatches(linkText(p.links.download), b)) return "download";
    if (nameMatches(linkText(p.links.href), b)) return "href";
    if (nameMatches(linkText(p.links.alt), b)) return "alt";
    return null;
  }));
  let matchedTurnIndex = null;
  for (let i = 0; i < perTurnMatched.length; i += 1) {
    if (perTurnMatched[i].every((v) => v !== null)) { matchedTurnIndex = turns.indexOf(candidates[i]); break; }
  }
  return { userTurns: turns.length, newTurns, turnIndex, matched, matchedVia, linkCount, fileNames: bases, turnTextPreview: previewText.slice(0, 300), turnTextLength, resourceCards, candidateTurnTexts, turnCardCounts, matchedTurnIndex };
})()`;
}

// F4：provider 产物的下载入口。Round 77 起点击钩子只作用于当前轮次
// （Round 79 改为共享外层轮容器：最后一条 user-query 与最后可见下载控件的
// 最低公共祖先；Round 81 修正守卫：每条用户消息是两层嵌套 marker，守卫
// 用包含折叠判定——见 download-scope.js；无 user-marker 时回退整页并以
// scoped:false 标明）。
// 选择器仍是 best-effort，尚未在真机 DOM 上核实（ChatGPT 的同类取证见
// 第 78 轮；Gemini 的轮容器形态未经核实）；无匹配控件时返回 clicked:false，
// 调用方不伪造下载记录。
export const downloadTriggerSelector = 'button[aria-label*="Download"], button[aria-label*="下载"], a[download], [data-testid*="download"]';
// Round 77, item 1: the current-turn marker — the same selector
// buildAnswerTextJs uses for user turns.
export const downloadTurnMarkerSelector = "user-query";
export function buildDownloadClickJs(fileName) {
  const wanted = typeof fileName === "string" && fileName.trim()
    ? String(fileName).split(/[\\/]/).pop()
    : "";
  return `(() => {
  const wanted = ${JSON.stringify(wanted)};
  const labelOf = (el) => {
    const attr = (name) => (typeof el.getAttribute === "function" ? el.getAttribute(name) : null);
    return [el.innerText, el.textContent, attr("aria-label"), attr("title"), attr("download")].filter(Boolean).join(" ");
  };
  const isVisible = (el) => {
    if (!el) return false;
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !r || (r.width > 0 && r.height > 0);
  };
  // Round 79 (F4): scope to the CURRENT turn — the shared outer turn
  // container, i.e. the lowest common ancestor of the last user message
  // and the last visible download control (round 77's "marker + following
  // siblings" was wrong on the live DOM: the marker's nextElementSibling
  // is null and the cards are a different branch under the same turn
  // container). Historical cards are never clicked, so clickedCount (and
  // how many files the caller waits for) no longer varies with the number
  // of cards on the page. No markers: document-wide fallback (scoped:false).
  // Round 81 (F4): the round-79 guard was wrong too — each user message
  // is TWO NESTED markers (outer wrapper + inner content), so "another
  // marker inside the LCA" is the message itself. The guard now uses
  // containment collapse (see download-scope.js): only a marker NOT
  // contained in the last marker's outermost marker ancestor counts as
  // another turn. Historical cards are still never clicked.
  const scope = ${buildScopeRootsJs(downloadTurnMarkerSelector, downloadTriggerSelector)};
  const triggerSel = ${JSON.stringify(downloadTriggerSelector)};
  const collect = (root) => {
    const found = [];
    if (root !== document && typeof root.matches === "function" && root.matches(triggerSel)) found.push(root);
    if (typeof root.querySelectorAll === "function") found.push(...root.querySelectorAll(triggerSel));
    return found;
  };
  const controls = scope.roots.flatMap(collect).filter(isVisible);
  // excludedCount: visible controls outside the current turn (0 when the
  // fallback ran) — the live probe's evidence that history was skipped.
  const excludedCount = scope.scoped
    ? [...document.querySelectorAll(triggerSel)].filter(isVisible).length - controls.length
    : 0;
  const named = wanted ? controls.filter((el) => labelOf(el).includes(wanted)) : [];
  // R45/item 3 (F4): click EVERY match WITHIN THE CURRENT TURN, not
  // only the first — one answer can produce several files, and the
  // caller waits for one landed file per clicked control. Named: every
  // control whose label matches the wanted name; unnamed: every visible
  // control in the turn.
  const targets = wanted ? named : controls;
  if (!targets.length) {
    return { clicked: false, reason: "download_control_not_found", matchedCount: controls.length, scoped: scope.scoped, excludedCount, fileName: wanted || null };
  }
  targets.forEach((el) => el.click());
  return { clicked: true, clickedCount: targets.length, matchedCount: controls.length, scoped: scope.scoped, excludedCount, fileName: wanted || null, label: labelOf(targets[0]).slice(0, 120), labels: targets.map((el) => labelOf(el).slice(0, 120)) };
})()`;
}

export function buildLoginProbeJs() {
  return `(() => {
  const host = location.hostname;
  const onProduct = host === "gemini.google.com";
  if (!onProduct) {
    return { loggedIn: false, user: null, title: document.title || "", origin: location.origin, offOrigin: true };
  }
  const title = document.title || "";
  // F12（2026-11-27）：登录识别需双语。旧版只有中文「Google 账号」「个人资料」，
  // 英文 UI 仅靠 SignOutOptions 链接兜底；英文变体与 buildReadStateJs 内的
  // signedInEl 选择器保持一致（同文件已核实）。
  const signedInSelectors = [
    'button[aria-label*="Google 账号"]',
    'button[aria-label*="Google Account"]',
    'img[aria-label*="个人资料"]',
    'img[aria-label*="Profile"]',
    'a[href*="accounts.google.com/SignOutOptions"]'
  ];
  const signedOutSelectors = [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/AccountChooser"]'
  ];
  const matchedSignedIn = signedInSelectors.filter(s => Boolean(document.querySelector(s)));
  const matchedSignedOut = signedOutSelectors.filter(s => Boolean(document.querySelector(s)));
  const signedIn = matchedSignedIn.length > 0;
  const signedOut = matchedSignedOut.length > 0;
  const loggedIn = signedIn && !signedOut;
  return {
    loggedIn,
    user: null,
    title,
    origin: location.origin,
    signedIn,
    signedOut,
    matchedSignedIn,
    matchedSignedOut
  };
})()`;
}

export function buildAnswerTextJs() {
  return `(() => {
  const n = document.querySelectorAll("model-response");
  const last = n[n.length - 1];
  if (!last) return "";
  const body = last.querySelector("message-content, .markdown") ?? last;
  return ((body.innerText || body.textContent || "").trim()).replace(/^(Gemini|Bard)\\s*(said|说)\\s*[:：]?\\s*/i, "").trim();
})()`;
}

export function buildReadStateJs() {
  return `(() => {
  const userTurns = document.querySelectorAll("user-query").length;
  const modelResponses = document.querySelectorAll("model-response");
  const answerTurns = modelResponses.length;

  // 真机核实（2026-11-24）：DOM innerText 不包含代码围栏, native CDP 的回答
  // 因此无法被 parseFileBlocks 解析。这里按 pre/code-block 重建围栏。
  const FENCE = String.fromCharCode(96, 96, 96);
  const LF = String.fromCharCode(10);
  const CODE_SEL = "pre, code-block, code[class*=block]";
  const LABEL_RE = /^(代码|CODE|Code|code|[A-Za-z0-9+#._-]{1,20})$/;
  const withCodeFences = (root) => {
    let text = String((root && (root.innerText || root.textContent)) || "").trim();
    const blocks = root && typeof root.querySelectorAll === "function"
      ? [...root.querySelectorAll(CODE_SEL)].filter((el) => !el.parentElement || !el.parentElement.closest(CODE_SEL))
      : [];
    let searchFrom = 0;
    for (const el of blocks) {
      const code = String((el.innerText || el.textContent) || "").trim();
      if (!code) continue;
      const idx = text.indexOf(code, searchFrom);
      if (idx === -1) continue;
      let head = text.slice(0, idx);
      const headBody = head.endsWith(LF) ? head.slice(0, head.length - 1) : head;
      const nl = headBody.lastIndexOf(LF);
      if (LABEL_RE.test(headBody.slice(nl + 1).trim())) head = headBody.slice(0, nl + 1);
      text = head + FENCE + LF + code + LF + FENCE + text.slice(idx + code.length);
      searchFrom = head.length + code.length + 8;
    }
    return text;
  };
  let answerText = "";
  const last = modelResponses[modelResponses.length - 1];
  if (last) {
    const body = last.querySelector("message-content, .markdown") ?? last;
    answerText = withCodeFences(body).replace(/^(Gemini|Bard)\\s*(said|说)\\s*[:：]?\\s*/i, "").trim();
  }

  // D5 fix (2026-11-26, REPORT-02360b8c run1): the engine's view of a
  // background tab can go stale while the page holds the full answer —
  // run1 showed innerText stuck at 43 chars, pendingCount stuck at 666 and
  // no stop button, while the same tab's textContent held 29,970 chars,
  // until the 900 s hard timeout. innerText needs layout, which a
  // throttled background tab may not run; textContent does not. These two
  // fields are the page-level "full answer text present" signal the wait
  // loop uses for its stale-pending completion path. Additive only:
  // answerText / pendingCount / answerActionsVisible keep their existing
  // meanings, and the D4 read path (src/engines/cdp-read.js) ignores the
  // new fields. answerTextFull is raw trimmed textContent, without the
  // code-fence reconstruction of answerText — it is the rescue text for a
  // turn that completes through the stale-pending path, not the primary
  // extraction.
  let modelTextChars = 0;
  let answerTextFull = "";
  if (last) {
    modelTextChars = String(last.textContent || "").trim().length;
    const fullBody = last.querySelector("message-content, .markdown") ?? last;
    answerTextFull = String(fullBody.textContent || "").trim();
  }

  // 真机核实（2026-11-24）：生成中与思考暂停期间都读不到 message-actions，
  // 回答完整结束后才出现操作栏（copy/thumb/regenerate）。这是比停止按钮可靠的完成信号。
  let answerActionsVisible = null;
  const pendingCount = last && typeof last.querySelectorAll === "function"
    ? last.querySelectorAll("span.pending, p.pending").length
    : 0;
  if (last) {
    const actions = last.querySelector("message-actions");
    if (actions) {
      const ar = typeof actions.getBoundingClientRect === "function" ? actions.getBoundingClientRect() : null;
      answerActionsVisible = ar ? ar.width > 0 && ar.height > 0 : true;
    } else if (pendingCount > 0) {
      answerActionsVisible = false;
    }
  }

  const editor = document.querySelector('rich-textarea div[contenteditable="true"], div.ql-editor[contenteditable="true"]');
  const editorEmpty = editor ? ((editor.innerText || editor.textContent || "").trim() === "") : null;

  const stopEl = document.querySelector(${JSON.stringify(stopSelector)});
  let stopVisible = false;
  if (stopEl) {
    if (typeof stopEl.getBoundingClientRect === "function") {
      const r = stopEl.getBoundingClientRect();
      stopVisible = r.width > 0 && r.height > 0 && !stopEl.disabled;
    } else {
      stopVisible = !stopEl.disabled;
    }
  }

  // Round 71 (neon patch 39): a Gemini still thinking — model thoughts
  // open, or a tool call in progress — shows no stop button, so the
  // stop check above reports idle while generation continues. The busy
  // elements below are the same signal neon reads: a busy model-thoughts
  // block, a thinking indicator, or a tool-call card/status. Each match
  // must be genuinely busy (aria-busy="true", the thinking class, or a
  // spinner child) AND visible (non-zero rect); a stale hidden node
  // never counts. busySignals names the kinds that matched, so the
  // engine evidence can say WHY the turn was still busy. D5/D6 area:
  // a still-thinking Gemini must not be mistaken for done.
  const busySignals = [];
  if (!stopVisible) {
    const busyScope = last || document;
    if (busyScope && typeof busyScope.querySelectorAll === "function") {
      const busyEls = busyScope.querySelectorAll('model-thoughts[aria-busy="true"], .thinking-indicator, tool-call-card, .tool-call-status');
      for (const b of busyEls) {
        const isThoughtsBusy = typeof b.getAttribute === "function" && b.getAttribute("aria-busy") === "true";
        const isThinkingClass = typeof b.className === "string" && /thinking-indicator/.test(b.className);
        const hasSpinner = typeof b.querySelector === "function" && Boolean(b.querySelector('mat-progress-spinner, .spinner, [class*="spin"], [class*="pulse"]'));
        if (!isThoughtsBusy && !isThinkingClass && !hasSpinner) continue;
        const br = typeof b.getBoundingClientRect === "function" ? b.getBoundingClientRect() : null;
        if (!br || (br.width > 0 && br.height > 0)) {
          stopVisible = true;
          const kind = isThoughtsBusy ? "model-thoughts" : (isThinkingClass ? "thinking-indicator" : "tool-call");
          if (busySignals.indexOf(kind) === -1) busySignals.push(kind);
        }
      }
    }
  }

  const title = document.title || "";
  const hasChallenge = Boolean(
    document.querySelector('input[type="password"]') ||
    ${turnChallengeTitlePattern.toString()}.test(title)
  );

  const signedInEl = document.querySelector(
    'button[aria-label*="Google 账号"], button[aria-label*="Google Account"], ' +
    'img[aria-label*="个人资料"], img[aria-label*="Profile"], ' +
    'a[href*="accounts.google.com/SignOutOptions"]'
  );
  const signedOutEl = document.querySelector(
    'button[aria-label*="登录"], button[aria-label*="Sign in"], button[aria-label*="Sign In"], ' +
    'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/AccountChooser"]'
  );
  const signedIn = Boolean(signedInEl);
  const signedOut = Boolean(signedOutEl);
  const loggedOut = userTurns === 0 && !signedIn && signedOut;

  const alertEls = document.querySelectorAll('[role="alert"], [data-testid*="error"], div[class*="text-red-"]');
  let pageError = null;
  for (const el of alertEls) {
    let visible = false;
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      visible = r.width > 0 && r.height > 0;
    } else {
      visible = true;
    }
    if (!visible) continue;
    const txt = (el.innerText || el.textContent || "").trim();
    if (txt.length > 0) {
      const isRateLimit = /limit|too many requests|rate limit|try again later|429|达到限制|请求过于频繁|请稍后重试|次数过多/i.test(txt);
      const isInvalidated = /conversation not found|chat not found|context length|maximum context|对话不存在|上下文过长|会话已失效/i.test(txt);
      pageError = {
        reason: isInvalidated ? "conversation_invalidated" : (isRateLimit ? "provider_rate_limited" : "provider_error"),
        message: txt.slice(0, 300),
      };
      break;
    }
  }

  return JSON.stringify({
    userTurns,
    answerTurns,
    answerText,
    answerActionsVisible,
    pendingCount,
    modelTextChars,
    answerTextFull,
    stopVisible,
    busySignals,
    editorEmpty,
    title,
    hasChallenge,
    loggedOut,
    signedIn,
    signedOut,
    pageError,
  });
})()`;
}

// R45/items 4+5 — Gemini delete, two-phase + hardened legacy.
//
// The sidebar-scroll fragment below is a port of chatgpt.js
// deleteSidebarScrollJs (R30/R32/R33/R34/R36, kept in sync in shape):
// settle-aware sequential scrolling of the sidebar container until the
// target link loads or the list is exhausted, then restore-to-top, with
// the same diagnostics keys (scrolledSteps / scrollerFound / linksSeen /
// noGrowthAfterSettle / scrollTopStuck / targetSeenDuringScroll /
// restoredToTop). Two adaptations only: the link selector is
// a[href*="/app/"] (Gemini conversations live under /app/<id>, not
// /c/<id>), and the target-in-DOM check compares /u/<n>-normalized
// paths (see normalizeGeminiPath). Do not invent a second scrolling
// mechanism here — a change to the scroll behaviour belongs in both
// adapters. The fragment assumes the caller defined findSidebarLink /
// beforePath (see geminiDeleteLookupHeadJs) and normalizeGeminiPath
// (see geminiDeleteHelpersJs).
function geminiDeleteSidebarScrollJs({ maxScrolls = 5, throttleMs = 500, graceMs = 300, restoreSettleMs = 2000 } = {}) {
  return `    // R30 sidebar scroll — begin
    const sidebarScroll = { start: Date.now(), lastScroll: 0, scrolls: 0, maxScrolls: ${maxScrolls}, throttleMs: ${throttleMs}, graceMs: ${graceMs}, restoreSettleMs: ${restoreSettleMs}, restored: false, containerFound: null, targetSeen: false, linksAtLastScroll: null, heightAtLastScroll: 0, exhausted: false, maxLinks: 0, scrollTopStuck: false, stuckContainers: [], exhaustedContainers: [] };
    const countSidebarLinks = () => {
      try { return [...document.querySelectorAll('a[href*="/app/"]')].length; } catch (e) { return 0; }
    };
    // R33: did the last effective scroll's batch render yet — more /app/
    // links, or a taller scroll container? Either growth means there is
    // a new bottom worth scrolling to; neither means the loader has
    // (for now) stopped responding.
    const grewSinceLastScroll = (container) => {
      if (sidebarScroll.linksAtLastScroll === null) return true;
      try { if (countSidebarLinks() > sidebarScroll.linksAtLastScroll) return true; } catch (e) {}
      try { if (container.scrollHeight > sidebarScroll.heightAtLastScroll) return true; } catch (e) {}
      return false;
    };
    // R34: sh > ch alone does not mean scrollable — an overflow:visible
    // element overflows the same way but setting scrollTop on it does
    // nothing (read back stays 0), which is exactly the R33 live
    // symptom. Only accept a container whose computed overflow-y can
    // actually scroll. When the computed style says nothing about
    // overflow-y (mock DOMs), treat it as unknown and keep the old
    // sh > ch acceptance.
    const isScrollableContainer = (node) => {
      try {
        const sh = node.scrollHeight;
        const ch = node.clientHeight;
        if (typeof sh !== "number" || typeof ch !== "number" || !(sh > ch)) return false;
        try {
          const style = window.getComputedStyle(node);
          const oy = style && style.overflowY;
          if (typeof oy === "string" && oy !== "") {
            if (oy === "visible" || oy === "clip") return false;
          }
        } catch (e) {}
        return true;
      } catch (e) { return false; }
    };
    const findSidebarScrollContainer = () => {
      try {
        const links = [...document.querySelectorAll('a[href*="/app/"]')];
        // R34: do not anchor on the first link only — its ancestors may
        // be a stuck wrapper or the main-content scroller. Try the
        // first three links' ancestors in turn, skipping any container
        // a previous scroll attempt proved stuck.
        const anchors = links.length > 0 ? links.slice(0, 3) : [];
        if (anchors.length === 0 && typeof document.querySelector === "function") {
          const nav = document.querySelector("nav");
          if (nav) anchors.push(nav);
        }
        for (const anchor of anchors) {
          let node = anchor;
          while (node) {
            // R36/item 2 (shape C): skip stuck containers (R34) and
            // containers a previous scroll attempt proved exhausted
            // (bottomed out without loading the target) — the next
            // anchor's container gets its turn instead of failing the
            // whole wait on the first exhausted one.
            if (isScrollableContainer(node) && sidebarScroll.stuckContainers.indexOf(node) === -1 && sidebarScroll.exhaustedContainers.indexOf(node) === -1) return node;
            node = node.parentElement;
          }
        }
        // R34: last resort — a fixed sidebar whose list is driven by
        // the window scroll. Guarded: mock DOMs have no
        // scrollingElement, and it must never throw.
        try {
          const se = document.scrollingElement;
          if (se && isScrollableContainer(se) && sidebarScroll.stuckContainers.indexOf(se) === -1 && sidebarScroll.exhaustedContainers.indexOf(se) === -1) return se;
        } catch (e) {}
      } catch (e) {}
      return null;
    };
    const scrollSidebarForLink = () => {
      try {
        if (sidebarScroll.restored) return;
        if (Date.now() - sidebarScroll.start < sidebarScroll.graceMs) return;
        if (Date.now() - sidebarScroll.lastScroll < sidebarScroll.throttleMs) return;
        const container = findSidebarScrollContainer();
        // R34: sticky-true once any container was found during this
        // wait — a later lookup finding nothing (e.g. every candidate
        // proved stuck) must not rewrite that history to false; but a
        // wait that never found any container still reports false
        // (the old R32 signal), not silence.
        if (container) sidebarScroll.containerFound = true;
        else if (sidebarScroll.containerFound === null) sidebarScroll.containerFound = false;
        if (!container) {
          // R36/item 2 (shape C): no container left to try — but only
          // treat it as all-exhausted when at least one container was
          // exhausted first. With an empty exhausted list this is the
          // old "no scrollable container at all" shape: return and let
          // the wait keep polling (a late-rendered list may still
          // appear), exactly as before.
          if (sidebarScroll.exhaustedContainers.length > 0) {
            sidebarScroll.exhausted = true;
            // Restore via the last exhausted container — the only
            // scroll position this wait ever moved (or tried to move).
            const restoreTarget = sidebarScroll.exhaustedContainers[sidebarScroll.exhaustedContainers.length - 1];
            if (Date.now() - sidebarScroll.lastScroll < sidebarScroll.restoreSettleMs) return;
            try { restoreTarget.scrollTop = 0; } catch (e) {}
            sidebarScroll.restored = true;
          }
          return;
        }
        // R33: high-water mark of loaded links (diagnostics only).
        try {
          const seen = countSidebarLinks();
          if (seen > sidebarScroll.maxLinks) sidebarScroll.maxLinks = seen;
        } catch (e) {}
        // R33: a full render window (restoreSettleMs) with no growth
        // since the last effective scroll means the loader has stopped
        // responding — mark it exhausted and fall through to the
        // restore below (the settle has already elapsed, so the restore
        // fires on this same call). Growth, when it comes, re-arms the
        // next scroll instead.
        if (sidebarScroll.scrolls > 0 && !grewSinceLastScroll(container)) {
          if (Date.now() - sidebarScroll.lastScroll < sidebarScroll.restoreSettleMs) return;
          sidebarScroll.exhausted = true;
        }
        if (sidebarScroll.scrolls >= sidebarScroll.maxScrolls || sidebarScroll.exhausted) {
          // R32: restore only after the last scroll's render window has
          // passed — restoring one throttle interval after the last
          // scroll yanks the viewport away before the lazy loader
          // renders (R31: 1.2 s to appear, once >1.6 s), and a
          // virtualised list then unmounts the just-loaded rows.
          if (Date.now() - sidebarScroll.lastScroll < sidebarScroll.restoreSettleMs) return;
          try { container.scrollTop = 0; } catch (e) {}
          sidebarScroll.restored = true;
          return;
        }
        // R33: settle-aware sequential scrolling. The baselines are
        // read BEFORE the scroll: a synchronous loader appends its
        // batch inside the setter, so a post-scroll count would already
        // include the new batch and the next poll would wrongly read
        // "no growth". Only an actual move of scrollTop consumes
        // budget — re-assigning the same scrollTop fires no scroll
        // event in a real browser, and spending the cap on such no-ops
        // is exactly what stranded batch 2 in R32 (E6/E7).
        const linksBefore = countSidebarLinks();
        let heightBefore = 0;
        try { heightBefore = container.scrollHeight; } catch (e) {}
        const topBefore = container.scrollTop;
        try { container.scrollTop = container.scrollHeight; } catch (e) {}
        let topAfter = topBefore;
        try { topAfter = container.scrollTop; } catch (e) {}
        if (topAfter > topBefore) {
          sidebarScroll.scrolls += 1;
          sidebarScroll.lastScroll = Date.now();
          sidebarScroll.linksAtLastScroll = linksBefore;
          sidebarScroll.heightAtLastScroll = heightBefore;
        } else {
          // R34: the setter did not move scrollTop. Two shapes, two
          // very different meanings — do not conflate them. Already at
          // the bottom: the container is right, the list is just
          // exhausted under it — R36/shape C records it as exhausted
          // and tries the next anchor's container instead of failing
          // the whole wait (only when no container is left does the
          // wait end exhausted, with noGrowthAfterSettle). Anywhere
          // else: the container cannot
          // scroll at all (it passed the overflow check but the page
          // resets scrollTop, or it is a stuck wrapper) — record it as
          // stuck so the next lookup skips it and tries the next
          // candidate, and raise scrollTopStuck for the diagnostics.
          let atBottom = false;
          try { atBottom = topBefore >= container.scrollHeight - container.clientHeight; } catch (e) {}
          if (atBottom) {
            // R36/item 2 (shape C): the container is right but the
            // list is exhausted under it — do NOT fail the whole wait
            // here. Record this container as exhausted so the next
            // lookup skips it and tries the next anchor's container;
            // only when no container is left does the wait end
            // exhausted (see the null-container branch above).
            if (sidebarScroll.exhaustedContainers.indexOf(container) === -1) sidebarScroll.exhaustedContainers.push(container);
          } else {
            if (sidebarScroll.stuckContainers.indexOf(container) === -1) sidebarScroll.stuckContainers.push(container);
            sidebarScroll.scrollTopStuck = true;
          }
        }
      } catch (e) {}
    };
    // R32: snapshot of the scroll state, for the link wait's
    // current_session_link_not_found return and for the phase-1 /
    // probe success returns (see the callers). R38: also attached to
    // session_menu_button_not_found and to the legacy success return,
    // so a lookup that scrolled to find the link is visible on every
    // outcome, not only on a link-wait failure. Only real values mint
    // keys (r18/r21 rule); null means "no scroll signal at all" and
    // the caller omits diagnostics entirely.
    // findSidebarLink / beforePath are the caller's own bindings in the
    // same evaluate scope (head fragment / legacy inline head).
    const describeSidebarScrollFailure = () => {
      const scroll = {};
      if (sidebarScroll.scrolls > 0) scroll.scrolledSteps = sidebarScroll.scrolls;
      if (sidebarScroll.containerFound !== null) scroll.scrollerFound = sidebarScroll.containerFound;
      // R33: only when scrolling actually happened — a no-scroll failure
      // keeps its previous shape.
      if (sidebarScroll.scrolls > 0 && sidebarScroll.maxLinks > 0) scroll.linksSeen = sidebarScroll.maxLinks;
      // R38: how many links were loaded at the last effective scroll —
      // the loading position, as opposed to linksSeen (the high-water
      // mark). Only when a scroll actually moved scrollTop.
      if (sidebarScroll.linksAtLastScroll !== null) scroll.linksAtLastScroll = sidebarScroll.linksAtLastScroll;
      if (sidebarScroll.exhausted) scroll.noGrowthAfterSettle = true;
      // R34: a container was found and the setter was tried, but
      // scrollTop never moved (and it was not the at-bottom shape) —
      // distinct from "scrolled but the target never loaded"
      // (linksSeen / noGrowthAfterSettle) and from "no scrollable
      // container at all" (scrollerFound: false).
      if (sidebarScroll.scrollTopStuck) scroll.scrollTopStuck = true;
      // R36/item 2 (shape C): how many containers bottomed out before
      // the wait ended — only when at least one did (no key otherwise).
      if (sidebarScroll.exhaustedContainers.length > 0) scroll.containersExhausted = sidebarScroll.exhaustedContainers.length;
      if (sidebarScroll.targetSeen) scroll.targetSeenDuringScroll = true;
      if (sidebarScroll.restored) {
        scroll.restoredToTop = true;
        try { scroll.targetVisibleAfterRestore = Boolean(findSidebarLink()); } catch (e) {}
        try { scroll.targetInDomAfterRestore = [...document.querySelectorAll('a[href*="/app/"]')].some((a) => normalizeGeminiPath(a.getAttribute("href")) === normalizeGeminiPath(beforePath)); } catch (e) {}
      }
      return Object.keys(scroll).length ? { scroll } : null;
    };
    // R30 sidebar scroll — end
`;
}

// R45/items 4+5 — shared delete fragments. Phase 1, phase 2a/2b and
// the legacy single-evaluate build from these, so the three paths
// cannot drift apart again (same shape as Claude's R40/R41 split, and
// the ChatGPT adapter's delete fragments).
const geminiDeleteMenuContainersSelector = 'gem-menu, [role="menu"], .mat-mdc-menu-panel';

// R45/item 5 — the confirm-dialog finder must also match class-only /
// aria-modal="true" dialogs, not only role="dialog": the old selector
// (mat-dialog-container[role="dialog"], [role="dialog"]) missed a
// dialog that did open when it carried no role. The text gate in
// findConfirmDialog still applies, so a wrong match needs the live
// dialog wording too.
const geminiDeleteDialogSelector = 'mat-dialog-container[role="dialog"], [role="dialog"], [aria-modal="true"], [class*="mat-dialog-container"], [class*="dialog-container"]';

const geminiDeleteHelpersJs = `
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
      await sleep(intervalMs || 150);
    }
    return null;
  };
  const label = (el) => String((el && (el.innerText || el.textContent)) || "").trim();
  const firstLine = (el) => label(el).split(String.fromCharCode(10))[0].trim();
  const describeBtn = (btn) => ({
    tag: btn ? btn.tagName : null,
    ariaLabel: btn && typeof btn.getAttribute === "function" ? btn.getAttribute("aria-label") : null,
    text: firstLine(btn),
  });
  // R45/item 4 — /u/<n> prefix normalization: Gemini serves the same
  // conversation at /app/<id> and /u/<n>/app/<id>; the delete binding
  // compared raw pathnames, so either direction failed closed with
  // target_url_mismatch. Strip one leading /u/<digits> segment from
  // both sides before comparing (and before matching sidebar hrefs).
  // Written without a regex so the fragment needs no backslash
  // escaping inside its template literal.
  const normalizeGeminiPath = (p) => {
    let s = String(p || "");
    if (s.startsWith("/u/")) {
      const rest = s.slice(3);
      const slash = rest.indexOf("/");
      const head = slash === -1 ? rest : rest.slice(0, slash);
      let digits = head.length > 0;
      for (let i = 0; i < head.length; i += 1) {
        if (head[i] < "0" || head[i] > "9") { digits = false; break; }
      }
      if (digits && slash !== -1) s = rest.slice(slash);
    }
    return s || "/";
  };
`;

// R45/item 5 — menu/dialog/button snapshot for failure evidence (same
// shape as Claude's deleteState): what was open, what it held, what
// the dialog said. Only real values are reported.
const geminiDeleteStateJs = `
  const deleteState = () => {
    const menus = [...document.querySelectorAll('${geminiDeleteMenuContainersSelector}')].filter(isVisible);
    const items = [];
    for (const m of menus) {
      for (const it of m.querySelectorAll('[role="menuitem"]')) {
        if (isVisible(it)) items.push(firstLine(it));
      }
    }
    const dialogs = [...document.querySelectorAll('${geminiDeleteDialogSelector}')].filter(isVisible);
    const dialogButtons = [];
    for (const d of dialogs) {
      for (const b of d.querySelectorAll("button")) {
        if (isVisible(b)) dialogButtons.push(label(b));
      }
    }
    return {
      menuOpen: menus.length > 0,
      menuCount: menus.length,
      menuItemCount: items.length,
      menuItemTexts: items.slice(0, 8),
      dialogCount: dialogs.length,
      dialogTexts: dialogs.map((d) => String(d.innerText || "").slice(0, 120)),
      dialogButtonLabels: dialogButtons.slice(0, 8),
    };
  };
`;

const geminiDeleteConfirmDialogJs = `
  const findConfirmDialog = () => {
    const dialogs = [...document.querySelectorAll('${geminiDeleteDialogSelector}')].filter(isVisible);
    return dialogs.find((d) => {
      const aria = String(d.getAttribute("aria-label") || "").trim().toLowerCase();
      const text = String(d.innerText || "");
      return aria === "delete chat" || text.indexOf("Delete chat") !== -1 || text.indexOf("删除聊天") !== -1 || text.indexOf("删除对话") !== -1;
    }) || null;
  };
`;

// R45/item 5 — stamp menus visible BEFORE the click, so the menu poll
// can tell a stale (pre-click) menu from the one the click opens.
// Same shape as Claude's claudeDeleteStampJs.
const geminiDeleteStampJs = `
  for (const m of [...document.querySelectorAll('${geminiDeleteMenuContainersSelector}')].filter(isVisible)) {
    m.__wfaPreClickMenuToken = preClickMenuToken;
  }
`;

// R45/item 4 — target binding + beforePath/beforeTitle + sidebar
// link lookup. The binding compares /u/<n>-normalized paths (see
// normalizeGeminiPath), and the sidebar href match is normalized the
// same way: a sidebar link at /app/<id> is the same session as a page
// at /u/0/app/<id>. findEntry (convId substring) is kept for callers
// that used it; the lookup itself uses the normalized href equality.
function geminiDeleteLookupHeadJs(targetUrl, scrollOpts) {
  return `    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    const normalizedExpected = normalizeGeminiPath(expectedPath);
    if (normalizeGeminiPath(location.pathname).indexOf(normalizedExpected) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname };
    }
    const beforePath = location.pathname;
    const beforeTitle = document.title;
    const convId = normalizedExpected.split("/").pop();
    const findSidebarLink = () => {
      const links = [...document.querySelectorAll('a[href*="/app/"]')];
      return links.find((a) => normalizeGeminiPath(a.getAttribute("href")) === normalizeGeminiPath(beforePath) && isVisible(a)) || null;
    };
    const findEntry = () => {
      const links = [...document.querySelectorAll('a[href*="/app/"]')];
      return links.find((a) => (a.getAttribute("href") || "").indexOf(convId) !== -1 && isVisible(a)) || null;
    };
${geminiDeleteSidebarScrollJs(scrollOpts)}
`;
}

// R45/item 4 — sidebar link wait (with the R30 scroll: the sidebar
// lazy-loads, so a deep session is not in the DOM until scrolled) +
// menu-button lookup (exact aria-label, loose bilingual labels, then
// the row-menu fallback for the target session) + scrollIntoView.
// The loose document-wide match still excludes the nav (as before);
// the row fallback is what reaches a button inside the sidebar row.
// The two waits' timeouts can be narrowed by the caller (tests); the
// del never passes them.
function geminiDeleteLookupBodyJs({ linkTimeoutMs = 10000, buttonTimeoutMs = 4000 } = {}) {
  return `    const link = await waitFor(() => {
      const active = [...document.querySelectorAll('a[aria-current="page"][href*="/app/"]')].filter(isVisible);
      if (active.length === 1) return active[0];
      const found = findSidebarLink();
      if (found) return found;
      if (!sidebarScroll.targetSeen) {
        try {
          sidebarScroll.targetSeen = [...document.querySelectorAll('a[href*="/app/"]')].some((a) => normalizeGeminiPath(a.getAttribute("href")) === normalizeGeminiPath(beforePath));
        } catch (e) {}
      }
      // R45/item 4 — the sidebar lazy-loads: a session below the first
      // screen is not in the DOM yet, so scroll the sidebar to load
      // more entries and let the next poll re-check. Scrolling never
      // picks a link: the href + visibility check above still decides.
      scrollSidebarForLink();
      return null;
    }, ${linkTimeoutMs});
    if (!link) {
      const scrollDiagnostics = describeSidebarScrollFailure();
      return { success: false, reason: "current_session_link_not_found", ...(scrollDiagnostics ? { diagnostics: scrollDiagnostics } : {}) };
    }
    const menuBtn = await waitFor(() => {
      const exact = [...document.querySelectorAll('button[aria-label="Open menu for conversation actions."]')].filter(isVisible);
      if (exact.length === 1) return exact[0];
      if (exact.length > 1) return null;
      // R45/item 4 — the loose set gains the uncovered Chinese label
      // "对话选项". "打开对话操作菜单" is NOT added: it already matches
      // via the existing "对话操作" substring.
      const loose = [...document.querySelectorAll('button[aria-label*="conversation actions"], button[aria-label*="会话操作"], button[aria-label*="对话操作"], button[aria-label*="对话选项"]')]
        .filter((el) => isVisible(el) && !el.closest("nav, aside, [role=navigation]"));
      if (loose.length === 1) return loose[0];
      if (loose.length > 1) return null;
      // R45/item 4 — row-menu fallback: the loose match above excludes
      // the sidebar nav, so a row button inside it is invisible to
      // the document-wide search. Walk the target link's ancestors
      // (same shape as Claude's findMenuButton) and take a lone
      // visible menu button inside the row; more than one fails
      // closed instead of risking another session's menu.
      const rowLabels = 'button[aria-label="Open menu for conversation actions."], button[aria-label*="conversation actions"], button[aria-label*="会话操作"], button[aria-label*="对话操作"], button[aria-label*="对话选项"]';
      let node = link.parentElement;
      for (let depth = 0; depth < 6 && node; depth += 1) {
        if (node.tagName === "NAV" || node.tagName === "BODY") break;
        const btns = [...node.querySelectorAll(rowLabels)].filter(isVisible);
        if (btns.length === 1) return btns[0];
        if (btns.length > 1) return null;
        node = node.parentElement;
      }
      return null;
    }, ${buttonTimeoutMs});
    // R45/item 4 — scroll the button itself into view once (same
    // shape as ChatGPT's R35): the lookup may have scrolled the
    // sidebar to the bottom, so a deep session's button can sit
    // outside the viewport, where a CDP mouse event never lands.
    // Only when out of view; a mock DOM without innerHeight or
    // scrollIntoView keeps the old behaviour.
    let buttonScrolledIntoView = false;
    if (menuBtn) {
      try {
        const vh = (typeof window !== "undefined" && typeof window.innerHeight === "number")
          ? window.innerHeight : null;
        if (vh !== null && typeof menuBtn.getBoundingClientRect === "function" &&
            typeof menuBtn.scrollIntoView === "function") {
          const r = menuBtn.getBoundingClientRect();
          const bottom = (r && typeof r.bottom === "number") ? r.bottom
            : (r ? r.top + (typeof r.height === "number" ? r.height : 0) : null);
          if (r && bottom !== null && (r.top < 0 || bottom > vh)) {
            menuBtn.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
            buttonScrolledIntoView = true;
          }
        }
      } catch (e) {}
    }
    if (!menuBtn) {
      const scrollDiagnostics = describeSidebarScrollFailure();
      return { success: false, reason: "session_menu_button_not_found", ...(scrollDiagnostics ? { diagnostics: scrollDiagnostics } : {}) };
    }
`;
}

// R45/items 4+5 — menu poll + confirm + verify, shared by phase 2
// and the legacy single-evaluate. Needs in scope: preClickMenuToken,
// beforePath, beforeTitle, deleteState, findConfirmDialog,
// findSidebarLink. menuButtonExpr is the JS expression for the
// menu-button description in the menu-open diagnostics. Items are
// searched ONLY inside a visible menu container that is not stamped
// with the run token — never document-wide, so a Delete item from
// another session's menu can never be picked up. Unlike the old code,
// a menu that never opens is delete_menu_not_opened (not
// delete_menu_item_not_found), and a dialog that never opens is
// confirm_dialog_not_opened (not confirm_button_not_found).
function geminiDeleteMenuPollAndConfirmJs(menuButtonExpr) {
  return `
    // R45/item 4 — the scroll snapshot rides on every outcome of
    // this fragment as top-level scroll (the del's runLegacy captures
    // it; phase 2 has no scroll fragment in scope, so the snapshot is
    // null there and no key is minted).
    const scrollSnapshot = (() => {
      try {
        return (typeof describeSidebarScrollFailure === "function") ? describeSidebarScrollFailure() : null;
      } catch (e) { return null; }
    })();
    const withScroll = (result) => (scrollSnapshot ? { ...result, scroll: scrollSnapshot.scroll } : result);
    let menuSeen = false;
    let menuSeenAt = null;
    let seenMenuItems = [];
    const deleteItem = await waitFor(() => {
      const menus = [...document.querySelectorAll('${geminiDeleteMenuContainersSelector}')].filter(isVisible)
        .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
      if (menus.length > 0) {
        menuSeen = true;
        if (menuSeenAt === null) menuSeenAt = Date.now();
        seenMenuItems = menus.map((m) =>
          [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible).map((it) => firstLine(it))
        );
      }
      for (let i = menus.length - 1; i >= 0; i -= 1) {
        const items = [...menus[i].querySelectorAll('[role="menuitem"]')].filter(isVisible);
        const hit = items.find((el) => {
          const t = firstLine(el);
          return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
        });
        if (hit) return hit;
      }
      return null;
    }, 5000, 250);
    if (!deleteItem) {
      if (!menuSeen) {
        return withScroll({ success: false, reason: "delete_menu_not_opened", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${menuButtonExpr}, waitedMs: 5000 } });
      }
      return withScroll({ success: false, reason: "delete_menu_item_not_found", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${menuButtonExpr}, seenMenuItems } });
    }
    deleteItem.click();
    const dialog = await waitFor(findConfirmDialog, 5000);
    if (!dialog) {
      return withScroll({ success: false, reason: "confirm_dialog_not_opened", menuSeenAt, diagnostics: { deleteState: deleteState() } });
    }
    const confirmBtn = await waitFor(() => {
      const dlg = findConfirmDialog();
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll("button")].filter(isVisible);
      return btns.find((b) => {
        const t = label(b);
        return t === "删除聊天" || t === "Delete chat" || t === "删除" || t === "Delete";
      }) || null;
    }, 5000);
    if (!confirmBtn) {
      return withScroll({ success: false, reason: "confirm_button_not_found", menuSeenAt, diagnostics: { deleteState: deleteState() } });
    }
    confirmBtn.click();
    const verified = await waitFor(() => {
      if (location.pathname !== beforePath) return "route_changed";
      if (!findSidebarLink()) return "sidebar_entry_removed";
      if (document.title !== beforeTitle) return "title_changed";
      const body = String(document.body.innerText || "");
      if (body.indexOf("not found") !== -1 || body.indexOf("找不到") !== -1 || body.indexOf("不存在") !== -1) return "state_changed";
      return null;
    }, 8000);
    if (!verified) {
      return withScroll({ success: false, reason: "delete_unverified", menuSeenAt, diagnostics: { deleteState: deleteState() } });
    }
    return withScroll({ success: true, verified, menuSeenAt });
  `;
}

// R45/item 5 — phase 1 of the two-phase delete (same contract as the
// ChatGPT adapter, r20, and Claude, R40): locate the menu button,
// report its rect and info, stamp menus visible before the click, and
// NEVER click. The del dispatches the trusted CDP click at the rect
// centre between the two phases; phase 2a then polls for the
// just-opened menu. The optional second parameter only tunes the R30
// scroll bounds / lookup waits (tests); the del never passes it.
export function buildDeleteMenuButtonJs(targetUrl, { scroll, linkTimeoutMs, buttonTimeoutMs } = {}) {
  return `(async () => {
${geminiDeleteHelpersJs}
  const tabVisibilityState = (typeof document !== "undefined" && typeof document.visibilityState === "string")
    ? document.visibilityState
    : null;
  let tabHasFocus = null;
  try {
    tabHasFocus = (typeof document !== "undefined" && typeof document.hasFocus === "function")
      ? document.hasFocus()
      : null;
  } catch (e) {
    tabHasFocus = null;
  }
  const docReadyState = (typeof document !== "undefined" && typeof document.readyState === "string")
    ? document.readyState
    : null;
  const preClickMenuToken = String(Date.now()) + "-" + Math.floor(Math.random() * 1000000);
  try {
${geminiDeleteLookupHeadJs(targetUrl, scroll)}
${geminiDeleteLookupBodyJs({ linkTimeoutMs, buttonTimeoutMs })}
${geminiDeleteStampJs}
    const rect = typeof menuBtn.getBoundingClientRect === "function" ? menuBtn.getBoundingClientRect() : null;
    const x = rect ? (rect.x != null ? rect.x : rect.left || 0) : 0;
    const y = rect ? (rect.y != null ? rect.y : rect.top || 0) : 0;
    let buttonHovered = null;
    try {
      buttonHovered = (typeof menuBtn.matches === "function") ? menuBtn.matches(":hover") : null;
    } catch (e) {
      buttonHovered = null;
    }
    const scrollSnapshot = describeSidebarScrollFailure();
    return {
      success: true,
      rect: { x, y, width: rect ? rect.width || 0 : 0, height: rect ? rect.height || 0 : 0 },
      menuButton: describeBtn(menuBtn),
      ...(scrollSnapshot ? { scroll: scrollSnapshot.scroll } : {}),
      ...(buttonScrolledIntoView ? { scrolledIntoView: true } : {}),
      preClickMenuToken,
      visibilityState: tabVisibilityState,
      hasFocus: tabHasFocus,
      readyState: docReadyState,
      hovered: buttonHovered,
    };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), visibilityState: tabVisibilityState, hasFocus: tabHasFocus, readyState: docReadyState, hovered: null };
  }
})()`;
}

// R45/item 5 — phase 2 of the two-phase delete (same contract as
// Claude's buildDeleteMenuPollJs): poll for the menu the trusted click
// opened (excluding pre-click-stamped menus), click the Delete item,
// confirm and verify. Only used when the adapter does NOT offer the
// item-click pair (buildDeleteMenuItemJs + buildDeleteConfirmJs) or
// when the item rect is degenerate — Gemini offers the pair, so the
// del normally takes that path and this stays the fallback.
export function buildDeleteMenuPollJs(targetUrl, preClickMenuToken, menuButton = null) {
  return `(async () => {
${geminiDeleteHelpersJs}
${geminiDeleteStateJs}
${geminiDeleteConfirmDialogJs}
  const preClickMenuToken = ${JSON.stringify(preClickMenuToken || null)};
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (normalizeGeminiPath(location.pathname).indexOf(normalizeGeminiPath(expectedPath)) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname, menuSeenAt: null };
    }
    const beforePath = location.pathname;
    const beforeTitle = document.title;
    const findSidebarLink = () => {
      const links = [...document.querySelectorAll('a[href*="/app/"]')];
      return links.find((a) => normalizeGeminiPath(a.getAttribute("href")) === normalizeGeminiPath(beforePath) && isVisible(a)) || null;
    };
    if (!preClickMenuToken) {
      return { success: false, reason: "delete_token_missing", menuSeenAt: null, diagnostics: { deleteState: deleteState() } };
    }
${geminiDeleteMenuPollAndConfirmJs(JSON.stringify(menuButton ?? null))}
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), menuSeenAt: null };
  }
})()`;
}

// R45/item 5 — phase 2a: locate the Delete item in the just-opened
// menu and report its rect — and NEVER click. The del dispatches a
// trusted CDP click at the rect centre between this and phase 2b
// (same contract as Claude's buildDeleteMenuItemJs, R41): a synthetic
// deleteItem.click() closes the menu without opening the dialog on
// Claude live, and Gemini's menu is the same Material-menu shape —
// the trusted click is the only interaction the ChatGPT/Claude delete
// paths verify against such menus.
export function buildDeleteMenuItemJs(targetUrl, preClickMenuToken, menuButton = null) {
  return `(async () => {
${geminiDeleteHelpersJs}
${geminiDeleteStateJs}
  const preClickMenuToken = ${JSON.stringify(preClickMenuToken || null)};
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (normalizeGeminiPath(location.pathname).indexOf(normalizeGeminiPath(expectedPath)) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname, menuSeenAt: null };
    }
    if (!preClickMenuToken) {
      return { success: false, reason: "delete_token_missing", menuSeenAt: null, diagnostics: { deleteState: deleteState() } };
    }
    const isDeleteText = (el) => {
      const t = firstLine(el);
      return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
    };
    const itemRect = (el) => {
      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      return { x: r ? (r.x != null ? r.x : r.left || 0) : 0, y: r ? (r.y != null ? r.y : r.top || 0) : 0, width: r ? r.width || 0 : 0, height: r ? r.height || 0 : 0 };
    };
    const describeItem = (el) => ({ text: firstLine(el), rect: itemRect(el) });
    let menuSeen = false;
    let menuSeenAt = null;
    let seenMenuItems = [];
    const found = await waitFor(() => {
      const menus = [...document.querySelectorAll('${geminiDeleteMenuContainersSelector}')].filter(isVisible)
        .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
      if (menus.length > 0) {
        menuSeen = true;
        if (menuSeenAt === null) menuSeenAt = Date.now();
        seenMenuItems = menus.map((m) =>
          [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible).map((it) => firstLine(it))
        );
      }
      const seen = new Set();
      const hits = [];
      for (const m of menus) {
        for (const it of [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible)) {
          if (isDeleteText(it) && !seen.has(it)) { seen.add(it); hits.push(it); }
        }
      }
      if (hits.length === 0) return null;
      return { hits };
    }, 5000, 250);
    if (!found) {
      if (!menuSeen) {
        return { success: false, reason: "delete_menu_not_opened", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${JSON.stringify(menuButton ?? null)}, waitedMs: 5000 } };
      }
      return { success: false, reason: "delete_menu_item_not_found", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${JSON.stringify(menuButton ?? null)}, seenMenuItems } };
    }
    if (found.hits.length > 1) {
      return { success: false, reason: "delete_item_ambiguous", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${JSON.stringify(menuButton ?? null)}, seenMenuItems, matchedItems: found.hits.map(describeItem) } };
    }
    const deleteItem = found.hits[0];
    const rect = itemRect(deleteItem);
    let itemHovered = null;
    try {
      itemHovered = (typeof deleteItem.matches === "function") ? deleteItem.matches(":hover") : null;
    } catch (e) {
      itemHovered = null;
    }
    return {
      success: true,
      rect,
      menuItem: describeBtn(deleteItem),
      menuSeenAt,
      hovered: itemHovered,
      matchedItems: [describeItem(deleteItem)],
    };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), menuSeenAt: null };
  }
})()`;
}

// R45/item 5 — phase 2b: after the del's trusted click on the Delete
// item, wait for the confirm dialog, confirm and verify. The confirm
// button keeps its synthetic click: the dialog's buttons respond to it
// on both adapters live (ChatGPT delete passes that way), and the
// failure mode was the dialog never appearing, not the button —
// there is no del-side trusted-click phase for the confirm (the del
// has no confirm-rect step), so a third trusted click would need a
// del change outside this adapter.
export function buildDeleteConfirmJs(targetUrl, menuButton = null) {
  return `(async () => {
${geminiDeleteHelpersJs}
${geminiDeleteStateJs}
${geminiDeleteConfirmDialogJs}
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (normalizeGeminiPath(location.pathname).indexOf(normalizeGeminiPath(expectedPath)) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname };
    }
    const beforePath = location.pathname;
    const beforeTitle = document.title;
    const findSidebarLink = () => {
      const links = [...document.querySelectorAll('a[href*="/app/"]')];
      return links.find((a) => normalizeGeminiPath(a.getAttribute("href")) === normalizeGeminiPath(beforePath) && isVisible(a)) || null;
    };
    const dialog = await waitFor(findConfirmDialog, 5000);
    if (!dialog) {
      return { success: false, reason: "confirm_dialog_not_opened", diagnostics: { deleteState: deleteState() } };
    }
    const confirmBtn = await waitFor(() => {
      const dlg = findConfirmDialog();
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll("button")].filter(isVisible);
      return btns.find((b) => {
        const t = label(b);
        return t === "删除聊天" || t === "Delete chat" || t === "删除" || t === "Delete";
      }) || null;
    }, 5000);
    if (!confirmBtn) {
      return { success: false, reason: "confirm_button_not_found", diagnostics: { deleteState: deleteState() } };
    }
    confirmBtn.click();
    const verified = await waitFor(() => {
      if (location.pathname !== beforePath) return "route_changed";
      if (!findSidebarLink()) return "sidebar_entry_removed";
      if (document.title !== beforeTitle) return "title_changed";
      const body = String(document.body.innerText || "");
      if (body.indexOf("not found") !== -1 || body.indexOf("找不到") !== -1 || body.indexOf("不存在") !== -1) return "state_changed";
      return null;
    }, 8000);
    if (!verified) {
      return { success: false, reason: "delete_unverified", diagnostics: { deleteState: deleteState() } };
    }
    return { success: true, verified };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

// R45/items 4+5 — legacy single-evaluate delete (the del's fallback
// when the trusted click throws, and the path for callers without the
// two-phase functions). Built from the same fragments as phase 1/2, so
// it inherits the /u/<n> normalization, the sidebar scroll, the
// row-menu fallback, scrollIntoView, the menu-open verification and
// the class/aria-modal dialog finder. Its own clicks stay synthetic:
// a single evaluate cannot receive a trusted CDP click from the del —
// that is what the two-phase path is for. Hardening kept from the
// 2026-11-24 review: (1) target binding (now /u/<n>-normalized);
// (2) entry uniqueness: exact aria-label, exactly one visible;
// loose fallback excludes nav containers and must be unique, plus the
// row-menu fallback for the target session; (3) menu items only inside
// the just-opened menu container, and a menu that never opens fails
// as delete_menu_not_opened; (4) the confirm dialog must carry the
// Delete-chat wording (aria-label or text, role- / class- /
// aria-modal-matched) and the button must sit inside it; (5)
// verification: route / title / sidebar-entry / not-found state. The
// optional second parameter only tunes the R30 scroll bounds / lookup
// waits (tests); the del never passes it.
export function buildDeleteConversationJs(targetUrl, { scroll, linkTimeoutMs, buttonTimeoutMs } = {}) {
  return `(async () => {
${geminiDeleteHelpersJs}
${geminiDeleteStateJs}
${geminiDeleteConfirmDialogJs}
  const preClickMenuToken = String(Date.now()) + "-" + Math.floor(Math.random() * 1000000);
  try {
${geminiDeleteLookupHeadJs(targetUrl, scroll)}
${geminiDeleteLookupBodyJs({ linkTimeoutMs, buttonTimeoutMs })}
${geminiDeleteStampJs}
    menuBtn.click();
${geminiDeleteMenuPollAndConfirmJs("describeBtn(menuBtn)")}
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}
