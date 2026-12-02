import { isImageAttachment } from "../../attachments.js";

export const id = "chatgpt";
export const url = "https://chatgpt.com/";
export const editorSelector = '#prompt-textarea, div.ProseMirror[contenteditable="true"], textarea#mobile-composer-prompt, [role="textbox"][contenteditable="true"]';
// 真机核实（2026-11-24）：生成中的停止按钮 aria-label 是「停止」（中文 UI），
// 既没有 data-testid="stop-button" 也不在 <main> 内；旧选择器导致 stopVisible 恒为 false。
export const stopSelector = 'button[data-testid="stop-button"], button[aria-label="Stop generating"], button[aria-label="停止生成"], button[aria-label="Stop"], button[aria-label="停止"]';

// 三方裁决（2026-11-25，代码任务3 第七轮 3:0）：ChatGPT 的完成必须由正面信号判定。
// 停止按钮已退出完成判定（实测：生成期 getBoundingClientRect 为 0x0，且回答结束后 45 秒
// 仍未翻回发送箭头，既不能判完成也不能做活动否决）。
export const requiresCompletionActions = true;
export const sendSelector = 'form:has([contenteditable="true"], textarea) button[type="submit"], button[data-testid="send-button"], button[type="submit"][aria-label="发送"], button[type="submit"][aria-label="Send"]';
export const challengeTitlePattern = /请稍候|just a moment|verifying|security check|cloudflare|人机验证/i;
export const turnChallengeTitlePattern = /please wait|just a moment|checking your browser|verify you are human|security check|unusual traffic|cloudflare|verify (?:it's you|your identity|your account)|confirm your identity|identity verification|two[- ]step verification|two[- ]factor|2[- ]step verification|请稍候|正在确认您是真人|人机验证|身份验证|两步验证|双重验证|二次验证/i;

// 批次 D 附件上传契约（R19 item 1，2026-11-28 改写）：
// 旧前提“ChatGPT 真机 DOM 存在直接可用的文档通用入口 input，无需展开菜单”
// 已被第 18 轮真机证据推翻（目标 786bb5b）：目标 input 在 setter 时是
// disabled:true 且 visible:false（rect 0x0，filesCount 0），事后才变可用；
// React 不监听这个静态 input，直到用户点击附件触发器激活上传 UI。
// 因此 attach 前必须先执行 buildUploadJs 前置动作：点触发器，等 input
// 变可用；仍禁用时再点菜单里的「附加文件」项兜底。
export const fileInputSelector = 'input[type="file"][aria-label="附加文件"]';
// Group images separately from documents. This selector is only a grouping
// key; the active image input is resolved from the backendNodeId in Chrome's
// Page.fileChooserOpened event, not by selecting one of the duplicate hidden
// responsive-composer inputs by DOM order.
export const imageFileInputSelector = 'input[type="file"][aria-label="添加照片"]';
export function fileInputSelectorFor(filePath) {
  return isImageAttachment(filePath) ? imageFileInputSelector : fileInputSelector;
}
// 附件触发器（R19 item 1）：中文 aria-label「添加文件等内容」由第 18 轮
// 真机 DOM 探针确认；英文 "Add files" 未在真机核实，仅作候选——若错了，
// 找不到触发器时回退到静态 input（trigger_not_found），不破坏其他 UI 形态。
export const uploadTriggerSelector = 'button[aria-label="添加文件等内容"], button[aria-label="Add files"]';
export function buildUploadJs(filePaths = []) {
  // ChatGPT image uploads must be initiated through a trusted click and the
  // intercepted native file chooser. A hidden image input being enabled is
  // not proof that React has activated the corresponding upload path.
  if (filePaths.some(isImageAttachment)) return null;
  const selector = fileInputSelector;
  return `(async () => {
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
  const describeInput = () => {
    const input = document.querySelector(${JSON.stringify(selector)});
    const all = [...document.querySelectorAll('input[type="file"]')];
    if (!input) return { input: null, totalFileInputs: all.length };
    let rect = null;
    let visible = false;
    try {
      const r = input.getBoundingClientRect();
      rect = { width: r.width, height: r.height };
      visible = r.width > 0 && r.height > 0;
    } catch (e) {}
    return {
      input: {
        disabled: Boolean(input.disabled),
        visible,
        rect,
        filesCount: input.files ? input.files.length : 0,
      },
      totalFileInputs: all.length,
    };
  };
  const inputEnabled = () => {
    const input = document.querySelector(${JSON.stringify(selector)});
    return input && input.disabled === false ? input : null;
  };
  const trigger = await waitFor(() => {
    const el = document.querySelector(${JSON.stringify(uploadTriggerSelector)});
    return isVisible(el) ? el : null;
  }, 2000);
  if (!trigger) {
    return { success: true, step: "trigger_not_found" };
  }
  trigger.click();
  let menuItemClicked = false;
  const enabledAfterTrigger = await waitFor(inputEnabled, 2000);
  if (enabledAfterTrigger) {
    return { success: true, step: "trigger_enabled_input" };
  }
  const labelOf = (el) => [
    el.innerText,
    el.textContent,
    typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null,
  ].filter(Boolean).join(" ");
  const menuItem = [...document.querySelectorAll('[role="menuitem"], [role="button"], button')]
    .filter(isVisible)
    .find((el) => {
      const t = labelOf(el);
      return t.includes("附加文件") || t.includes("上传文件") || t.includes("Upload");
    }) || null;
  if (menuItem) {
    menuItem.click();
    menuItemClicked = true;
    const enabledAfterMenu = await waitFor(inputEnabled, 4000);
    if (enabledAfterMenu) {
      return { success: true, step: "menu_enabled_input" };
    }
  }
  const desc = describeInput();
  return {
    success: false,
    reason: "file_input_still_disabled",
    diagnostics: {
      input: desc.input,
      totalFileInputs: desc.totalFileInputs,
      triggerClicked: true,
      menuItemClicked,
    },
  };
})()`;
}


// 附件名匹配（D3/R13，与 gemini.js 的 `attachmentNameMatchJs` 同语义，
// 两处保持一致——改一处时另一处同步改）：全名出现即中；否则 stem 出现
// 且同一文本里另有扩展名标签（不区分大小写）才算中；长文件名另有中间
// 省略分支（R13 item 3）：「前缀...后缀」须前后缀同时命中 stem 的头尾、
// 且扩展名标签仍在同一文本里。ChatGPT 提交前 chip 校验与提交后 user
// turn 确认共用此段（R20 item 1）：第 19 轮验证（目标 a5fb416）里附件
// chip 已出现、prompt 已提交，但提交后确认用裸 `text.includes(全名)`
// 匹配渲染后被中间省略的文件名（`wt-m-3be9809993d360a.txt`，24 字符，
// 与第 13 轮 chip 省略同一类问题）恒为 false，报了
// SUBMITTED_WITH_UNVERIFIED_ATTACHMENT 假阴性。各自以字符串内联进返回
// 的 JS（页面内无共享作用域），不要各写一份会漂移的副本。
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
  // 6b0bd8f5): ChatGPT renders each multi-file attachment with "(n)"
  // before the extension ("cdp-cli(1).js" for "cdp-cli.js"); the exact
  // name occurs zero times in innerText/outerHTML, so exact matching
  // can never match. Strip every "(n)" and try again. The strip is
  // deliberately NOT limited to the pre-extension position: a
  // suffix-only strip is a no-op (the old stem branch already matches
  // "X(n).ext" for base "X.ext" — the stem is contiguous), so only the
  // broad strip changes behaviour, repairing a "(n)" that splits the
  // stem. The raw text is always tried first, so a file genuinely
  // named "report (1).pdf" still matches exactly, and a bare rendering
  // never matches a genuine "(1)" base. Honest caveat: the old stem
  // branch already matches the live suffix rendering, so the live
  // matched=false is not fully explained by the matcher — the turn
  // text at verify time most likely lacked the names (resource cards
  // render into the turn after the 10 s poll); r39 must capture
  // turnTextPreview to settle it.
  const dedupOf = (t) => String(t).replace(/\\(\\d+\\)/g, "");
  const matchName = (t, b) => {
    if (t.includes(b)) return true;
    const stem = stemOf(b);
    const ext = extOf(b);
    if (!stem || stem === b) return false;
    if (t.includes(stem)) {
      return !ext || t.toLowerCase().includes(ext.toLowerCase());
    }
    // 中间省略（R13 item 3，2026-11-27，REPORT-98994776 §3 R2）：长文件名
    // 被截成「前缀...后缀」，如 d3-attachment-chat-r2.txt →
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

// The 2026-12-02 live evidence identifies one labelled surface per file.
// Nested decorative surfaces and input.files are not attachment receipts.
export const attachmentChipSelector = '.composer-attachment-surface[aria-label]';

// D3 review diagnostic (2026-12-01): the v6 live report proved that the
// trusted chooser event and DOM.setFileInputFiles can both succeed while
// ChatGPT's image preview nodes contain no filename text. This census is
// deliberately read-only and is NOT an attachment-success predicate. It
// records the structure and the exact identity signals used by the current
// pre-submit gate, without asserting upload completion.
// Capture composer filename labels and thumbnail metadata; image URLs,
// prompt contents and conversation history are intentionally omitted.
export function buildAttachmentPreviewCensusJs() {
  const editorSelector = '#prompt-textarea, div.ProseMirror[contenteditable="true"], textarea#mobile-composer-prompt, [role="textbox"][contenteditable="true"]';
  const candidateSelector = '.composer-attachment-surface, [class~="group/composer-attachment"], button[aria-label]';
  const surfaceSelector = '.composer-attachment-surface';
  return `(() => {
  const editorSelector = ${JSON.stringify(editorSelector)};
  const candidateSelector = ${JSON.stringify(candidateSelector)};
  const surfaceSelector = ${JSON.stringify(surfaceSelector)};
  const rectOf = (el) => {
    try {
      const r = el && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      return r ? {
        x: Math.round(Number(r.x != null ? r.x : r.left || 0)),
        y: Math.round(Number(r.y != null ? r.y : r.top || 0)),
        width: Math.round(Number(r.width || 0)),
        height: Math.round(Number(r.height || 0)),
      } : null;
    } catch (e) { return null; }
  };
  const classOf = (el) => {
    const value = el && el.className;
    return String(typeof value === "string" ? value : (value && value.baseVal) || "").slice(0, 240);
  };
  const attr = (el, name) => {
    try { return typeof el.getAttribute === "function" ? el.getAttribute(name) : null; }
    catch (e) { return null; }
  };
  const styleOf = (el) => {
    try {
      const s = typeof window !== "undefined" && typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
      return s ? { display: s.display || null, visibility: s.visibility || null, opacity: s.opacity || null, backgroundImageKind: s.backgroundImage && s.backgroundImage !== "none" ? (s.backgroundImage.includes("url(") ? "url" : "other") : "none" } : null;
    } catch (e) { return null; }
  };
  const visibleOf = (el) => {
    const r = rectOf(el);
    const s = styleOf(el);
    const rectVisible = Boolean(r && r.width > 0 && r.height > 0);
    const styleVisible = !s || (s.display !== "none" && s.visibility !== "hidden" && s.visibility !== "collapse" && s.opacity !== "0" && s.opacity !== "0.0");
    let inViewport = null;
    try {
      if (r && Number.isFinite(window.innerWidth) && Number.isFinite(window.innerHeight)) {
        inViewport = r.x < window.innerWidth && r.x + r.width > 0 && r.y < window.innerHeight && r.y + r.height > 0;
      }
    } catch (e) {}
    return { visible: rectVisible && styleVisible, inViewport, rect: r, style: s };
  };
  const srcScheme = (value) => {
    const text = String(value || "");
    const match = /^([a-z][a-z0-9+.-]*):/i.exec(text);
    return match ? match[1].toLowerCase() : (text ? "relative-or-opaque" : null);
  };
  const describe = (el) => {
    const v = visibleOf(el);
    const imageElements = [];
    if (String(el && el.tagName || "").toLowerCase() === "img") imageElements.push(el);
    if (el && typeof el.querySelectorAll === "function") imageElements.push(...el.querySelectorAll("img"));
    const images = imageElements.slice(0, 6).map((img) => {
      const iv = visibleOf(img);
      return { rect: iv.rect, visible: iv.visible, srcScheme: srcScheme(img.currentSrc || img.src), naturalWidth: Number(img.naturalWidth || 0), naturalHeight: Number(img.naturalHeight || 0), hasAlt: Boolean(attr(img, "alt")), alt: attr(img, "alt") };
    });
    const children = el && el.children ? [...el.children].slice(0, 8).map((child) => ({ tag: String(child.tagName || "").toLowerCase(), className: classOf(child), rect: rectOf(child) })) : [];
    const ancestors = [];
    let parent = el && el.parentElement;
    while (parent && parent !== scope && ancestors.length < 6) {
      ancestors.push({ tag: String(parent.tagName || "").toLowerCase(), className: classOf(parent), rect: rectOf(parent) });
      parent = parent.parentElement;
    }
    return {
      tag: String(el && el.tagName || "").toLowerCase(),
      className: classOf(el),
      testId: attr(el, "data-testid"),
      role: attr(el, "role"),
      hasAriaLabel: Boolean(attr(el, "aria-label")),
      ariaLabelLength: String(attr(el, "aria-label") || "").length,
      ariaLabel: attr(el, "aria-label"),
      dataState: attr(el, "data-state"),
      ariaBusy: attr(el, "aria-busy"),
      thumbnailSource: attr(el, "data-attachment-thumbnail-source"),
      thumbnailState: attr(el, "data-attachment-thumbnail-state"),
      hasTitle: Boolean(attr(el, "title")),
      titleLength: String(attr(el, "title") || "").length,
      textLength: String((el && (el.innerText || el.textContent)) || "").trim().length,
      visible: v.visible,
      inViewport: v.inViewport,
      rect: v.rect,
      style: v.style,
      childCount: el && el.children ? el.children.length : 0,
      children,
      ancestors,
      images,
    };
  };
  const visibleEditors = [...document.querySelectorAll(editorSelector)].filter((el) => visibleOf(el).visible);
  const activeEditor = visibleEditors.length === 1 ? visibleEditors[0] : null;
  const editorAncestors = [];
  let editorParent = activeEditor && activeEditor.parentElement;
  while (editorParent && editorAncestors.length < 8) {
    editorAncestors.push({ tag: String(editorParent.tagName || "").toLowerCase(), className: classOf(editorParent), rect: rectOf(editorParent) });
    editorParent = editorParent.parentElement;
  }
  const form = activeEditor && typeof activeEditor.closest === "function" ? activeEditor.closest("form") : null;
  const scope = form || null;
  const candidates = scope ? [...scope.querySelectorAll(candidateSelector)].filter((el) => (el.matches(surfaceSelector) || el.classList.contains("group/composer-attachment")) || /^(移除|Remove)/.test(attr(el, "aria-label") || "")) : [];
  const surfaces = scope ? [...scope.querySelectorAll(surfaceSelector)] : [];
  const visibleSurfaces = surfaces.filter((el) => visibleOf(el).visible);
  const uniqueRects = [];
  for (const el of visibleSurfaces) {
    const r = rectOf(el);
    if (!r) continue;
    const key = [r.x, r.y, r.width, r.height].join(":");
    if (!uniqueRects.includes(key)) uniqueRects.push(key);
  }
  const fileInputs = scope ? [...scope.querySelectorAll('input[type="file"]')].slice(0, 16).map((input) => {
    const v = visibleOf(input);
    return { accept: attr(input, "accept"), ariaLabel: attr(input, "aria-label"), multiple: Boolean(input.multiple), disabled: Boolean(input.disabled), filesCount: input.files ? input.files.length : null, visible: v.visible, rect: v.rect };
  }) : [];
  return {
    readOnly: true,
    visibilityState: typeof document.visibilityState === "string" ? document.visibilityState : null,
    hidden: Boolean(document.hidden),
    visibleEditorCount: visibleEditors.length,
    activeComposerResolved: Boolean(activeEditor && form),
    editorAncestors,
    composer: {
      formPresent: Boolean(form),
      legacyAttachmentContainerCount: scope ? scope.querySelectorAll('[class*="ComposerLayoutAttachments"]').length : 0,
      candidateCount: candidates.length,
      surfaceCount: surfaces.length,
      visibleSurfaceCount: visibleSurfaces.length,
      uniqueVisibleSurfaceRectCount: uniqueRects.length,
      uniqueVisibleSurfaceRects: uniqueRects.slice(0, 20),
      candidates: candidates.slice(0, 40).map(describe),
    },
    fileInputs,
    identity: (${inspectAttachmentComposer.toString()})(${JSON.stringify(editorSelector)}, ${JSON.stringify(sendSelector)}).evidence,
  };
})()`;
}

// D3 (2026-12-02): inspect the active composer's actual per-file identity
// nodes, not the nested surfaces or text of the whole page. This function
// runs in the page; keep it self-contained so the same census is used by
// preflight, verification and the read-only diagnostic tool.
function inspectAttachmentComposer(editorSelector, sendSelector) {
  const surfaceSelector = '.composer-attachment-surface';
  const groupSelector = '[class~="group/composer-attachment"]';
  const pendingSelector = '[aria-busy="true"], [role="progressbar"], progress';
  const all = (node, selector) => [...node.querySelectorAll(selector)];
  const attr = (node, key) => node.getAttribute(key);
  const rectOf = (node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x, y, width, height };
  };
  const visibility = (node, allowTransparentSelf = false) => {
    const rect = rectOf(node);
    const style = window.getComputedStyle(node);
    let visible = rect.width > 0 && rect.height > 0;
    for (let el = node; el; el = el.parentElement) {
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' ||
          (Number(s.opacity) === 0 && !(el === node && allowTransparentSelf)) ||
          el.hidden || attr(el, 'aria-hidden') === 'true') visible = false;
    }
    return { rect, display: style.display, visibility: style.visibility, opacity: style.opacity,
      inViewport: rect.x < window.innerWidth && rect.x + rect.width > 0 &&
        rect.y < window.innerHeight && rect.y + rect.height > 0, visible };
  };
  const editors = all(document, editorSelector).filter((el) => visibility(el).visible);
  const scope = editors.length === 1 ? editors[0].closest('form') : null;
  const issues = [];
  const units = [];
  const surfaces = scope ? all(scope, surfaceSelector) : [];
  const candidates = scope ? all(scope, '[class*="composer-attachment"]') : [];
  const roots = surfaces.filter((el) => el.hasAttribute('aria-label'));
  const removeControls = scope ? all(scope, 'button[aria-label]').filter((el) =>
    /^(?:移除|Remove(?:\s|[“"]))/u.test(attr(el, 'aria-label') || '')) : [];
  if (!scope) issues.push('active_composer_not_unique');
  const pendingCount = scope ? all(scope, pendingSelector).length + Number(scope.matches(pendingSelector)) : 0;
  const names = new Set();
  const rects = new Set();
  for (const root of roots) {
    const label = attr(root, 'aria-label');
    const image = root.matches('[role="button"][aria-haspopup="dialog"]');
    const unit = image ? root : root.closest(groupSelector);
    const kind = image ? 'image' : 'document';
    if (!label || !unit || !scope.contains(unit) ||
        (!image && (!root.matches('button') || unit === root)) ||
        roots.some((other) => other !== root && (other.contains(root) || unit.contains(other)))) {
      issues.push('ambiguous_attachment_root');
      continue;
    }
    const vis = visibility(unit);
    if (!vis.visible || !visibility(root, !image).visible) issues.push('hidden_attachment');
    const rectKey = JSON.stringify(vis.rect);
    if (rects.has(rectKey) || units.some((other) => other.unit.contains(unit) || unit.contains(other.unit))) {
      issues.push('overlapping_attachment_identity');
    }
    rects.add(rectKey);
    if (names.has(label)) issues.push('duplicate_attachment_label');
    names.add(label);
    const images = all(unit, 'img');
    const textLabels = image ? [] : all(unit, 'span.truncate').map((el) => (el.textContent || '').trim());
    const previewImageReady = image ? images.length === 1 && visibility(images[0]).visible &&
      attr(images[0], 'alt') === label && images[0].complete &&
      images[0].naturalWidth > 0 && images[0].naturalHeight > 0 : null;
    if (image ? !previewImageReady : textLabels.length !== 1 || textLabels[0] !== label) {
      issues.push('attachment_identity_channels_disagree');
    }
    // The two observed remove-label formats differ. Match the complete
    // label within this unit; never identify a file by a substring.
    const removeLabels = image
      ? [`移除“${label}”`, `Remove “${label}”`, `Remove "${label}"`]
      : [`移除 ${label}`, `Remove ${label}`];
    const controls = removeControls.filter((el) => unit.contains(el));
    const remove = controls.length === 1 && removeLabels.includes(attr(controls[0], 'aria-label'))
      ? controls[0] : null;
    if (!remove) issues.push('attachment_remove_control_not_unique');
    const thumbnailStates = all(unit, '[data-attachment-thumbnail-state]').map((el) => ({
      source: attr(el, 'data-attachment-thumbnail-source'), state: attr(el, 'data-attachment-thumbnail-state'),
    }));
    units.push({ unit, root, remove, label, kind, visibility: vis, textLabels,
      imageAlts: images.map((img) => attr(img, 'alt')),
      previewImageReady, thumbnailStates, rootState: attr(root, 'data-state') });
  }
  // Nested decoration is allowed, but every surface/group and every remove
  // control must belong to exactly one recognized unit. Do not discard
  // hidden/extra roots to make the requested set match.
  for (const node of candidates) {
    if (units.filter(({ unit }) => unit.contains(node)).length !== 1) issues.push('unowned_attachment_surface');
  }
  for (const control of removeControls) {
    if (units.filter(({ remove }) => remove === control).length !== 1) issues.push('unowned_remove_control');
  }
  const thumbnailNotReady = units.some(({ thumbnailStates }) =>
    thumbnailStates.some(({ state }) => state !== 'ready'));
  const visibleSendButtons = scope ? all(scope, sendSelector).filter((el) => visibility(el).visible) : [];
  const sendReady = visibleSendButtons.length === 1 && !visibleSendButtons[0].disabled &&
    attr(visibleSendButtons[0], 'aria-disabled') !== 'true';
  const evidence = {
    activeComposerResolved: Boolean(scope), visibleEditorCount: editors.length,
    issues: [...new Set(issues)], surfaceCount: surfaces.length, rootCount: roots.length,
    removeControlCount: removeControls.length, pendingCount, thumbnailNotReady, sendReady,
    // Thumbnail readiness and a decoded local image are NOT upload receipts.
    // The captured page has no positive upload-completion signal.
    uploadCompletion: pendingCount > 0 ? 'pending' : 'unknown',
    attachments: units.map(({ unit, root, remove, ...record }) => ({
      ...record, removeLabel: remove ? attr(remove, 'aria-label') : null,
    })),
  };
  return { units, evidence };
}

function expectedAttachmentLabels(fileNames) {
  return fileNames.map((fp) => ({
    label: String(fp).split(/[\\/]/).pop(), kind: isImageAttachment(fp) ? 'image' : 'document',
  }));
}

function attachmentIdentityExpression(fileNames, operation) {
  const expected = expectedAttachmentLabels(fileNames);
  return `(() => {
    // __wfaChatgptAttachmentIdentity__
    const operation = ${JSON.stringify(operation)};
    const expected = ${JSON.stringify(expected)};
    const { units, evidence } = (${inspectAttachmentComposer.toString()})(${JSON.stringify(editorSelector)}, ${JSON.stringify(sendSelector)});
    const distinctExpected = expected.every(({ label }) => label) &&
      new Set(expected.map(({ label }) => label.toLowerCase())).size === expected.length;
    const hits = expected.map(({ label, kind }) => units.filter((u) => u.label === label && u.kind === kind));
    const matched = hits.map((items) => items.length === 1);
    const visibleMatched = hits.map((items) => items.length === 1 && items[0].visibility.visible);
    const identityConfirmed = distinctExpected && evidence.issues.length === 0 &&
      units.length === expected.length && visibleMatched.every(Boolean);
    const noObservedPending = evidence.pendingCount === 0 && !evidence.thumbnailNotReady;
    return {
      ...evidence, identityConfirmed, noObservedPending,
      // 'present' is the existing PRE-SUBMIT gate, not an upload-completion
      // assertion. Retain the positive send-button gate and veto observed
      // pending state; expose unknown upload completion separately.
      present: operation === 'verify' && expected.length > 0 && identityConfirmed && noObservedPending && evidence.sendReady,
      matched, visibleMatched, chipCount: evidence.rootCount,
      chipVisibleCount: units.filter((u) => u.visibility.visible).length,
      chipTexts: units.map((u) => u.label), chipVisibility: units.map((u) => u.visibility),
    };
  })()`;
}

export function buildAttachmentBaselineJs(fileNames = []) {
  return attachmentIdentityExpression(fileNames, 'baseline');
}

export function buildAttachmentVerifyJs(fileNames) {
  return attachmentIdentityExpression(fileNames, 'verify');
}

export function buildRemoveAttachmentChipsJs(fileNames) {
  const expected = expectedAttachmentLabels(fileNames);
  return `(() => {
    const expected = ${JSON.stringify(expected)};
    const inspect = () => (${inspectAttachmentComposer.toString()})(${JSON.stringify(editorSelector)}, ${JSON.stringify(sendSelector)});
    const { units, evidence } = inspect();
    const matches = (u) => expected.some((e) => e.label === u.label && e.kind === u.kind);
    const safe = expected.every(({ label }) => label) &&
      new Set(expected.map(({ label }) => label.toLowerCase())).size === expected.length &&
      evidence.issues.length === 0 && evidence.pendingCount === 0 && !evidence.thumbnailNotReady &&
      units.every(matches);
    const attemptedFileNames = [];
    if (safe) for (const u of units) {
      if (u.remove.isConnected) { u.remove.click(); attemptedFileNames.push(u.label); }
    }
    const after = inspect();
    const remainingMatched = after.units.filter(matches).length;
    const removedFileNames = after.evidence.issues.length === 0
      ? attemptedFileNames.filter((name) => !after.units.some((u) => u.label === name)) : [];
    return { removed: removedFileNames.length, removedFileNames, remainingMatched,
      attemptedFileNames, cleanupRefused: !safe, cleanupUnverified: after.evidence.issues.length > 0 };
  })()`;
}

// D3 提交后确认（2026-11-26）：与 gemini.js 同形——提交后 composer chip 已
// 消失，文件名必须在最新一条 user turn 里复核。提交前 verify 通过、提交后附件被丢的形态，在 ChatGPT 历史上同样
// 出现过（"No file is attached"），因此同一确认也适用于 ChatGPT。
// R21 item 1 — user turn 容器已变：第 20 轮真机（目标 a9fae08）探针证实 ChatGPT
// 会话 DOM 里用户消息是 `div.group/user-message`，页面 0 个 <article>；
// article-only 计数返回 userTurns=0，报 user_turn_not_rendered，R20 的省略
// 容忍匹配根本没机会跑。类名含斜杠，须用属性 token 选择器
// ([class~=...]) 而非 class 选择器；article 保留作旧 DOM 回退。
// R20 item 1：匹配改用与提交前 chip 校验共用的 `nameMatches`
// （`attachmentNameMatchJs`，省略容忍）——裸 `text.includes(全名)` 在渲染后
// 的 user turn 里对中间省略的长文件名恒为 false，是第 19 轮
// SUBMITTED_WITH_UNVERIFIED_ATTACHMENT 假阴性的直接原因。返回里加
// `turnTextPreview`（最新 user turn 文本前 300 字符）：driver
// confirmAttachmentsPostSubmit 把它透传进 attachmentPostSubmit 证据，
// 下轮验证能区分“截断”、“超时未渲染”与“真的丢了”。
export function buildAttachmentPostSubmitVerifyJs(fileNames, baselineUserTurns = 0) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  const baseline = Math.max(0, Number.isInteger(baselineUserTurns) ? baselineUserTurns : 0);
  return `(() => {
  const bases = ${JSON.stringify(bases)};
  const baseline = ${JSON.stringify(baseline)};
  // R21 item 1: new DOM first (div.group/user-message, R20 live target
  // a9fae08 — page had ZERO <article> elements), article kept as the
  // legacy-DOM fallback. Matching logic (R20 ellipsis-tolerant
  // nameMatches) and text reading (innerText/textContent + aria-label/
  // title) are unchanged; only turn counting / latest-turn selection moved.
  // R39/item 1 — baseline-aware selection: the driver passes the
  // pre-submit turn count, and only turns beyond it are candidates.
  // Without this the poll evaluates the STALE latest turn in a continued
  // session while the new turn is still rendering — and can even
  // false-positive when the old turn happens to carry the same
  // filenames (a re-ask). When no turn beyond the baseline exists yet,
  // latest is null and the poll keeps waiting instead of judging the
  // old turn.
  let turns = [...document.querySelectorAll('div[class~="group/user-message"]')];
  if (!turns.length) {
    turns = [...document.querySelectorAll('article[data-message-author-role="user"]')];
  }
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

// F4：provider 产物的下载入口（best-effort 选择器，尚未在真机 DOM 上核实，
// 仅作点击钩子；无匹配控件时返回 clicked:false，调用方不伪造下载记录）。
export const downloadTriggerSelector = 'button[aria-label*="Download"], button[aria-label*="下载"], a[download], [data-testid*="download"]';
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
  const controls = [...document.querySelectorAll(${JSON.stringify(downloadTriggerSelector)})].filter(isVisible);
  const named = wanted ? controls.filter((el) => labelOf(el).includes(wanted)) : [];
  // R45/item 3 (F4): click EVERY match, not only the first — one
  // answer can produce several files, and the caller waits for one
  // landed file per clicked control. Named: every control whose label
  // matches the wanted name; unnamed: every visible control.
  const targets = wanted ? named : controls;
  if (!targets.length) {
    return { clicked: false, reason: "download_control_not_found", matchedCount: controls.length, fileName: wanted || null };
  }
  targets.forEach((el) => el.click());
  return { clicked: true, clickedCount: targets.length, matchedCount: controls.length, fileName: wanted || null, label: labelOf(targets[0]).slice(0, 120), labels: targets.map((el) => labelOf(el).slice(0, 120)) };
})()`;
}

export function buildLoginProbeJs() {
  return `(() => (async () => {
  const host = location.hostname;
  const onProduct = host === "chatgpt.com" || host === "www.chatgpt.com";
  if (!onProduct) {
    return { loggedIn: false, user: null, title: document.title || "", origin: location.origin, offOrigin: true };
  }
  const title = document.title || "";
  let user = null, apiError = null;
  try {
    const res = await fetch("/api/auth/session", { credentials: "include" });
    const body = await res.json();
    user = body && body.user ? (body.user.email || body.user.id || "user") : null;
  } catch (error) { apiError = String(error); }
  const editor = Boolean(document.querySelector('div.ProseMirror[contenteditable="true"]'))
    && !document.querySelector('textarea#mobile-composer-prompt');
  return { loggedIn: Boolean(user), user, title, origin: location.origin, editor, apiError };
})())()`;
}

const ANSWER_BODY_READER_JS = String.raw`  const getAnswerBody = (container) => {
    if (!container) return null;
    const collect = (selector) => container && typeof container.querySelectorAll === "function"
      ? [...container.querySelectorAll(selector)]
      : [];
    const contentNodes = collect("[data-message-content]");
    const markdownNodes = contentNodes.length ? [] : collect(".markdown");
    const proseNodes = contentNodes.length || markdownNodes.length ? [] : collect(".prose");
    const bodyNodes = contentNodes.length ? contentNodes : (markdownNodes.length ? markdownNodes : proseNodes);
    const source = bodyNodes[bodyNodes.length - 1] || container;
    if (!source || typeof source.cloneNode !== "function") return source;
    const clone = source.cloneNode(true);
    clone.querySelectorAll("h4, header, button, [role='button'], .turn-action-controls, [data-testid*='action'], [data-testid*='thought'], [data-testid*='reasoning'], [class*='thought'], [class*='reasoning']").forEach((el) => el.remove());
    const helperPattern = /^(thought for \d+(?:\.\d+)? seconds?|思考了?\s*\d+\s*秒)$/i;
    [...clone.querySelectorAll("*")].forEach((el) => {
      const text = String((el.innerText || el.textContent) || "").trim();
      if (helperPattern.test(text)) el.remove();
    });
    return clone;
  };`;

// R21 item 1 — assistant 容器类名尚未经真机确认：第 20 轮探针（目标 a9fae08）
// 只捕获了用户容器 `div.group/user-message`，assistant 容器没有被捕获；
// 不要把猜测的 class（如 `div.group/assistant-message`）硬编进产品代码。
// 下面是 buildAnswerTextJs 与 buildReadStateJs 共用的最后兜底（不要各写一份
// 会漂移的副本）：当 h4 与 article 都没解析出任何 assistant 容器时，取最后
// 一条 user-message div 之后、最后一个非 user 且有文本的兄弟块作答案体。
// 它只能把日期分隔、横幅等非消息 chrome 误认成答案，所以只在没有真实容器
// 时运行；下一轮验证者抓到真实 assistant class 后，须用选择器替换这段启发式。
function assistantSiblingFallbackJs(target) {
  return `  if (!${target}) {
    const userBlocks = [...document.querySelectorAll('div[class~="group/user-message"]')];
    const lastUser = userBlocks[userBlocks.length - 1];
    const parent = lastUser && lastUser.parentElement;
    if (parent && parent.children) {
      const sibs = [...parent.children];
      const idx = sibs.indexOf(lastUser);
      if (idx >= 0) {
        const after = sibs.slice(idx + 1).filter((el) => {
          if (!el || userBlocks.includes(el)) return false;
          return String((el.innerText || el.textContent) || "").trim().length > 0;
        });
        const lastAfter = after[after.length - 1];
        if (lastAfter) ${target} = typeof lastAfter.cloneNode === "function" ? getAnswerBody(lastAfter) : lastAfter;
      }
    }
  }`;
}

export function buildAnswerTextJs() {
  return `(() => {
  const hs = [...document.querySelectorAll("h4")].filter((h) => {
    const t = (h.innerText || h.textContent || "").trim();
    return /(说\\s*[:：]|said\\s*[:：]?)\\s*$/i.test(t) && !/^(你|You)/i.test(t);
  });
  const lastH = hs[hs.length - 1];
  const articles = [...document.querySelectorAll('article[data-message-author-role="assistant"]')];
  const lastArticle = articles[articles.length - 1] || null;
  const closestAssistant = lastH && typeof lastH.closest === "function"
    ? lastH.closest('[data-message-author-role="assistant"]')
    : null;
  const verifiedClosestAssistant = closestAssistant && typeof closestAssistant.getAttribute === "function"
    && closestAssistant.getAttribute("data-message-author-role") === "assistant"
    ? closestAssistant
    : null;
${ANSWER_BODY_READER_JS}
  let body = getAnswerBody(lastArticle || verifiedClosestAssistant);
  // Locked design T1 safe fallback: only when NO assistant container can be resolved at all.
  // Never a mid-stream primary source; keeps legacy/unknown DOM shapes from returning "".
  if (!body && lastH && lastH.nextElementSibling) {
    const fb = lastH.nextElementSibling;
    body = typeof fb.cloneNode === "function" ? getAnswerBody(fb) : fb;
  }
  // R21 item 1: assistant class unconfirmed (see assistantSiblingFallbackJs
  // header) — last resort only, after the T1 fallback above.
${assistantSiblingFallbackJs("body")}
  return body ? String((body.innerText || body.textContent) || "").trim() : "";
})()`;
}

export function buildReadStateJs() {
  return `(() => {
  const allH4 = [...document.querySelectorAll("h4")];
  const userHs = allH4.filter((h) => {
    const t = (h.innerText || h.textContent || "").trim();
    return /(说\\s*[:：]|said\\s*[:：]?)\\s*$/i.test(t) && /^(你|You)/i.test(t);
  });
  let userTurns = userHs.length;
  // R21 item 1: h4 优先的顺序不变；h4 为 0 时先数新 DOM 的
  // div.group/user-message（R20 live, target a9fae08），再回退旧 DOM 的 article。
  if (userTurns === 0) {
    userTurns = document.querySelectorAll('div[class~="group/user-message"]').length;
  }
  if (userTurns === 0) {
    userTurns = document.querySelectorAll('article[data-message-author-role="user"]').length;
  }

  const assistantHs = allH4.filter((h) => {
    const t = (h.innerText || h.textContent || "").trim();
    return /(说\\s*[:：]|said\\s*[:：]?)\\s*$/i.test(t) && !/^(你|You)/i.test(t);
  });
  let answerTurns = assistantHs.length;
  if (answerTurns === 0) {
    answerTurns = document.querySelectorAll('article[data-message-author-role="assistant"]').length;
  }
  // R21 item 1: assistant 容器类名尚未经真机确认（见 assistantSiblingFallbackJs
  // 注释），h4 与 article 都为 0 时的最后兜底——统计每条 user-message div 之后
  // 的非 user、非空文本兄弟块（去重后计数）。它可能把日期分隔、横幅等非消息
  // chrome 多算成一轮，所以只在两路选择器都为 0 时运行；下一轮验证者抓到
  // 真实 assistant class 后须用选择器替换这段启发式。
  if (answerTurns === 0) {
    const userBlocks = [...document.querySelectorAll('div[class~="group/user-message"]')];
    const seen = new Set();
    for (const ub of userBlocks) {
      const parent = ub.parentElement;
      if (!parent || !parent.children) continue;
      const sibs = [...parent.children];
      const idx = sibs.indexOf(ub);
      if (idx < 0) continue;
      for (const sib of sibs.slice(idx + 1)) {
        if (userBlocks.includes(sib)) continue;
        if (!String((sib.innerText || sib.textContent) || "").trim()) continue;
        seen.add(sib);
      }
    }
    answerTurns = seen.size;
  }

  // 真机核实（2026-11-24）：DOM innerText 不包含代码围栏, 导致 native CDP
  // 拿到的回答无法被 parseFileBlocks 解析。这里按 pre/code-block 重建围栏。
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
  const lastH = assistantHs[assistantHs.length - 1];
  const articles = [...document.querySelectorAll('article[data-message-author-role="assistant"]')];
  const lastArticle = articles[articles.length - 1] || null;
  // The h4-to-article relationship is not assumed: use the role-scoped last article,
  // and only fall back to an explicitly assistant-marked ancestor when no article exists.
  const closestAssistant = lastH && typeof lastH.closest === "function"
    ? lastH.closest('[data-message-author-role="assistant"]')
    : null;
  const verifiedClosestAssistant = closestAssistant && typeof closestAssistant.getAttribute === "function"
    && closestAssistant.getAttribute("data-message-author-role") === "assistant"
    ? closestAssistant
    : null;
${ANSWER_BODY_READER_JS}
  let answerBody = getAnswerBody(lastArticle || verifiedClosestAssistant);
  // Locked design T1 safe fallback: only when NO assistant container can be resolved at all.
  if (!answerBody && lastH && lastH.nextElementSibling) {
    const fb = lastH.nextElementSibling;
    answerBody = typeof fb.cloneNode === "function" ? getAnswerBody(fb) : fb;
  }
  // R21 item 1: assistant class unconfirmed (see assistantSiblingFallbackJs
  // header) — last resort only, after the T1 fallback above.
${assistantSiblingFallbackJs("answerBody")}
  // Text remains available for progress observation; waitForCompletion still requires the action-bar signal.
  if (answerBody) answerText = withCodeFences(answerBody);

  // 正面完成信号（2026-11-25 三方 3:0，含 3 次真机 400ms 逐帧实测）：
  // 以最后一条 assistant 的 h4 为锚点，检查其文档序之后是否出现动作栏。
  // - 不判可见性：已完成回答的动作栏实测可为 0x0 或 opacity:0。
  // - 不用全局计数：用户消息也挂动作栏，提交后约 2 秒即 +1（cp-2 t=2026）。
  // - 锚点必须排除「你/You」，否则用户自己的动作栏会给出约 1.36 秒的假完成窗口。
  const actionEls = [
    ...[...document.querySelectorAll(".turn-action-controls")].filter((el) => el.querySelector("button")),
    ...document.querySelectorAll('button[data-testid="copy-turn-action-button"]'),
  ];
  let answerActionsVisible = null;
  if (lastH) {
    answerActionsVisible = actionEls.some((el) => {
      const rel = lastH.compareDocumentPosition(el);
      return rel !== 0 && !(rel & Node.DOCUMENT_POSITION_DISCONNECTED) && Boolean(rel & Node.DOCUMENT_POSITION_FOLLOWING);
    });
  }

  const ed = document.querySelector(${JSON.stringify(editorSelector)});
  const editorEmpty = ed ? ((("value" in ed) ? ed.value : (ed.innerText || ed.textContent || "")).trim() === "") : null;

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

  const title = document.title || "";
  const hasPassword = Boolean(document.querySelector('input[type="password"]'));
  const hasChallenge = Boolean(${turnChallengeTitlePattern.toString()}.test(title));

  const hasProseMirror = Boolean(document.querySelector('div.ProseMirror[contenteditable="true"]'));
  const hasMobileComposer = Boolean(document.querySelector('textarea#mobile-composer-prompt'));
  const loggedOut = !hasProseMirror && hasMobileComposer;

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
      const isAccountRestriction = /查看服务使用限制|使用权限已受到限制|整项服务完全无法使用|此账号似乎曾试图(?:绕过|规避)|account (?:has been |was )?(?:temporarily )?(?:restricted|suspended|disabled|locked)|access to this service has been restricted/i.test(txt);
      const isRateLimit = /(?:HTTP|error|status(?: code)?)\s*429|\b429\b|too many requests|rate[ -]?limit|usage limit (?:has been )?(?:reached|exceeded)|quota (?:has been )?(?:reached|exceeded)|达到(?:使用|请求|消息|次数)?限制|请求过于频繁|超出.{0,12}限制|额度已用完/i.test(txt);
      const isInvalidated = /conversation not found|chat not found|context length|maximum context|对话不存在|上下文过长|会话已失效/i.test(txt);
      pageError = {
        reason: isInvalidated ? "conversation_invalidated" : (isAccountRestriction ? "account_restricted" : (isRateLimit ? "provider_rate_limited" : "provider_error")),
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
    stopVisible,
    editorEmpty,
    title,
    hasChallenge,
    hasPassword,
    loggedOut,
    hasProseMirror,
    hasMobileComposer,
    url: typeof location !== "undefined" && typeof location.href === "string" ? location.href : "",
    pageError,
  });
})()`;
}

// ---------------------------------------------------------------------------
// R20 item 2 — ChatGPT 删除: 两阶段拆分, 让 driver 派发可信 CDP 鼠标点击.
//
// 第 19 轮真机 (目标 a5fb416) 证伪了合成事件: 第 19 轮的全序列合成事件
// (hover + focus + pointerover → pointerdown → mousedown → pointerup →
// mouseup + btn.click()) 仍然没有打开菜单 (delete_menu_not_opened, 单
// provider 与 fan-out 同) — 合成事件, 哪怕全套 pointer/mouse 序列, 触发
// 不了 Radix 菜单. 可信点击 (Input.dispatchMouseEvent, isTrusted) 是唯一
// 已验证能打开 Radix 菜单的交互方式, 与提交路径同理 (第 15 轮
// focus-emulation + dispatchTrustedClick). 因此删除流拆成两阶段, 中间由
// driver 派发可信点击:
//   阶段一 buildDeleteMenuButtonJs: 只找菜单按钮 (与旧单次 evaluate 完全
//   同一套查找: 容器、标签、hover 兜底、fail-closed 护栏), 返回其 rect 与
//   按钮信息, 绝不在这里点按钮; 同时给点击前已可见的菜单打上当轮 token.
//   R21 item 2: 阶段一同时返回点击前标签页的 visibilityState / hasFocus
//   (前台假说诊断, 供 del 透传到 cleanup 输出).
//   阶段二 buildDeleteMenuPollJs: 从“轮询可见菜单”开始的旧逻辑原样保留
//   (r18 的 5 秒轮询、错误区分、delete_menu_item_not_found 附项列表、点删
//   除项、确认框、验证), 只去掉找按钮与点按钮的部分; 菜单内项目与确认按钮
//   的点击仍用 JS .click() (第 19 轮已证明菜单打开后这条路有效).
//   阶段二按 token 排除点击前已可见的菜单 (旧的 preVisibleMenus Set 跨不
//   了两次 evaluate, 见 deletePreClickMenuStampJs 注释).
// 旧的单次 evaluate (buildDeleteConversationJs) 保留原样作为回退: Gemini /
// Claude 没有两阶段函数时走它; 可信点击派发抛错时 cdp-cleanup del 也回退
// 到它. 下面五个片段函数是三处 (阶段一、阶段二、旧单次) 共用的同一份 JS
// 文本——不要各写一份会漂移的副本; 页面内两次 evaluate 之间没有共享作用
// 域, 所以每段以字符串内联进返回的 JS. 各片段假定调用方已定义 sleep /
// isVisible / waitFor (/ label / firstLine), 且位于 async IIFE 的 try 内
// (片段里的早期 return 即整个 evaluate 的返回). R30 的侧边栏滚动片段
// (deleteSidebarScrollJs) 由 Head 片段内联, 旧单次路径在自己的内联头里
// 内联同一份文本.
// ---------------------------------------------------------------------------

// R30 — 侧边栏懒加载: 删除入口在找到目标链接前滚动侧边栏.
//
// 真机复现 (muse c647f94 / neon 0f33f71): 侧边栏首屏只渲染 20 条会话,
// 不滚动就不会加载更早的条目; 删除入口只在 DOM 里找当前会话链接, 10 s
// 拿不到就 current_session_link_not_found, 所以任何不在首屏的会话都必然
// 删失败. 本片段在链接等待的每次未命中时 (节流后) 把侧边栏滚动容器滚到
// 底, 让懒加载追加条目, 再走原有的 href + 可见校验 — 滚动只负责"让链接
// 出现在 DOM 里", 绝不改变"按 href 等于当前 pathname 且可见才认"的规则,
// 也绝不点别的会话的按钮.
// 有界: 最多滚动 5 次, 每次间隔 ≥500 ms, 首次滚动在等待开始 300 ms 后
// (给首屏渲染 / hydration 留时间); 全部发生在调用方原有的链接等待超时
// 内 (阶段一 10 s / 探针 500 ms), 不延长任何超时; 到上限仍未出现时调
// 用方照常返回 current_session_link_not_found. 滚满上限后滚回顶部一次,
// 把首屏状态还给后续轮询 (若列表是虚拟化渲染, 顶部条目可能在滚到底时
// 被卸载, 滚回顶部才能再被找到), 之后不再滚动.
// 诚实边界 (仍会失败 / 仍需注意的情况):
//  - 滚动上限内仍未加载出目标链接 (会话太深、一次加载条数太少): 如实失败.
//  - 侧边栏结构变化, 找不到可滚动容器 (无 a[href^="/c/"] 或 nav 祖先可
//    滚): 滚动静默不做, 行为与改前一致, 如实失败.
//  - 会话真的不存在: 链接永远不会出现, 如实失败 (不改判、不报成功).
//  - 列表是虚拟化 + 卸载的极端形状: 靠滚回顶部兜底, 但若目标在卸载区且
//    滚回顶部后仍不在 DOM 里, 仍会失败.
// R33 — 渐进式 (settle-aware) 滚动 + 滚到目标出现或列表耗尽.
//
// R32 真机证据 (目标 ca56c2d, REPORT-c44e4eb7.md §九): 删除失败
// diagnostics.scroll = { scrolledSteps: 5, scrollerFound: true,
// restoredToTop: true, targetVisibleAfterRestore: false,
// targetInDomAfterRestore: false }, targetSeenDuringScroll 缺席; 只读探
// 针: 首屏 19 条, 滚动 6 次后累计仍是 21 条, 目标 href 始终不在 DOM.
// R31 里同一目标一次滚动 + 1.2 s 后出现在索引 21 — 本轮已不可复现.
//
// Mock 对照实验 (本机, /tmp/r33-experiment.mjs, 未改动代码前跑的):
//  - E6 逐批加载器 (debounce: 每次滚到底重启 1200 ms 渲染定时器) +
//    目标在第 2 批 + 生产默认值: 失败, 10 s 等满, 诊断与 R32 真机一字
//    不差 (scrolledSteps 5 + restoredToTop + 目标从未出现, 卸载 6 行).
//    机理: 5 次滚动全发生在首批渲染出来之前 (0.3/0.8/1.3/1.8/2.3 s,
//    渲染要 1.2 s), 预算在渲染前花完; 滚回顶部在 4.3 s 卸载了首批,
//    之后再也没有滚动去要第 2 批.
//  - E7 同形状 + 快速调参 (上限 3 / 节流 100 ms): 同样失败.
//  - E1 同形状目标在第 2 批 (探针, 渲染 400 ms): 失败;
//    E3 列表在 21 条耗尽、目标不存在 (探针): 失败, 且诊断与 E1 一字
//    不差 — 旧诊断分不清"目标在下一批"与"列表已耗尽".
//  - E4 延迟渲染 1200 ms、目标在第 1 批: 成功 (~1.5 s);
//    E5 非重启式加载器 (guard: 加载中忽略滚动) + 目标第 2 批 + 生产
//    默认值: 成功 (~2.7 s) — 旧逻辑只在某次滚动恰好落在渲染之后时
//    才有效, 成败取决于加载器形状与时序, 不是目标深度.
// 结论: (a) 不能断定列表在 21 条耗尽 — R31 证明它能超过 21 条,
//    R32 探针 19→21 证明加载器对滚动有响应, 恰好停在一批之后正是
//    "滚动先于渲染花完预算"的形状; 两轮之间新建的会话还把目标又推
//    深了一批. (b) 是: 滚动必须改成渐进式 — 滚一次, 等该批渲染出来
//    (链接数 / scrollHeight 增长) 再滚下一次, 而不是连续跳到底.
//    (c) 是: 持续滚动直到目标出现或一个完整渲染窗口内无增长 (耗尽
//    信号), 再滚回顶部兜底; 上限仍是 5 次, 不盲目加次数.
// 修法 (只改本片段, 两处调用共用):
//  - 每次滚动只在 scrollTop 真正增大时才消耗预算 (同值复写在真机上
//    不产生滚动事件, 不应计次); 滚动前记链接数与 scrollHeight 作基线.
//  - 上次滚动后无增长时, 在渲染窗口内不再滚动; 窗口走完仍无增长则
//    记 exhausted, 滚回顶部 (顶部目标兜底) 后如实失败.
//  - 渲染窗口复用 restoreSettleMs (默认 2000 ms, 覆盖 R31 观测的
//    1.2 s / 1.6 s); 预算: 5 次有效滚动 × 至多 2000 ms 等待 +
//    2000 ms 滚回顶部 ≈ 10 s 链接等待内 (渲染慢时能滚的批数相应减
//    少, 失败仍是诚实的).
// 诊断新增 (只加诊断, 不决定成败; 仍只在有真实值时建键):
//  - linksSeen: 等待中见到的最大 /c/ 链接数 (滚动发生过才出现) —
//    下一次真机可直接读出列表停在多少条;
//  - noGrowthAfterSettle: 一个完整渲染窗口内无增长 (耗尽信号).
// 判读更新: linksSeen 停在 21 + noGrowthAfterSettle = 加载器在 21 条
// 停住 (再结合目标是否出现过判断是耗尽还是渲染太慢); linksSeen 逐
// 批增长 + scrolledSteps 到上限 = 目标比 5 批更深.
// 局限: 固定窗口回收行的虚拟化列表 (滚动时链接数与 scrollHeight 都
// 不增长, 旧行被卸载) 会被误读为无增长 — 但 R31/R32 的累计计数
// (19→21) 证明当前观测到的形状是追加不是回收; 若未来真机出现计数
// 不变但内容变化, 再以窗口位置作信号.
// R34 — scrollTop 从不增大: 容器找错了, 不是滚动没发生.
//
// R33 真机证据 (目标 f204b5b, REPORT-93b5ea2c.md §7): 删除失败
// diagnostics.scroll = { scrollerFound: true } —— 没有 scrolledSteps、
// 没有 linksSeen、没有 noGrowthAfterSettle. 第 4 项 fan-out3 的 ChatGPT
// 侧清理失败同型 (刚创建、理应首屏的会话, 同样只有 scrollerFound).
// R32 是 scrolledSteps: 5, R33 是 0 — 但 R32 的计数是无条件计次
// (setter 尝试即计次, 见 6861ae5^ 的 scrollSidebarForLink), 证明不了
// 滚动真的动过; R30/R31 根本没有滚动诊断. 所以 R33 不是回归: R33 的
// "只计有效滚动"只是第一次真正测量了滚动移动, 揭示了它从不动.
// Mock 对照实验 (本机, /tmp/r34-experiment.mjs, 改动前跑的; 探针
// buildDeleteButtonRectJs, 500 ms 等待, 快调 cap 3 / 节流 100 ms /
// grace 0 / settle 100 ms):
//  - A overflow:visible 包装元素 (sh>ch) 在真正滚动容器之下: 复现真机
//    签名一字不差. 当前 findSidebarScrollContainer 只查 sh>ch, 不查
//    overflow — overflow:visible 的元素内容溢出时同样 sh>ch, 但设置
//    scrollTop 对它完全无效 (读回仍是 0). 这正是真机症状.
//  - B 真正滚动容器已在最大 scrollTop (复用标签情形): 同样复现签名 —
//    setter 被钳制到同一值, 不产生滚动事件, 也不触发加载器.
//  - C 第一个 /c/ 链接在主内容区、主内容容器已到底: 同样复现签名.
//  - D 对照 (正确滚动容器、目标在第 2 批): 当前代码成功 — 实验台有效.
//  - F parentElement 链断开时 (如 shadow 边界): 当前代码
//    scrollerFound:false, 根本不看 document.scrollingElement.
// 结论 (a) 是: 找到的容器可能是错的元素 — sh>ch 不等于可滚,
// overflow:visible 的包装元素会冒充滚动容器; (b) setter 在真机上对
// 这类元素不生效 (读回仍是 0), 不是页面重置它; (c) R33 的增大检查
// 本身没有 bug (同一 container 变量读/写、前后比较顺序正确), 它正确
// 地报告了零移动; (d) fan-out3 不是滚动问题: 诊断里没有
// targetSeenDuringScroll, 即刚创建会话的链接在整个 10 s 等待里从未
// 进入 DOM — 时序/列表新鲜度问题 (会话刚创建、侧边栏列表尚未包含
// 它), 本轮不修, 下次验证观察 targetSeenDuringScroll 有无 + 一分钟
// 后重试是否成功; (e) 不是回归 (见上).
// 修法 (只改本片段, 三处调用共用):
//  - 只接受真正可滚的祖先: sh>ch 且计算样式 overflow-y 不是 visible /
//    clip (接受 auto/scroll/hidden; 取不到 overflowY 时按未知处理、
//    仍按 sh>ch 接受, 保证旧 mock 兼容).
//  - 锚点取前 3 个 /c/ 链接的祖先逐个试; 某次 setter 没让 scrollTop
//    增大且不在底部时, 把该容器记入 stuck 列表, 下次查找跳过它、试
//    下一个候选; 没有候选时试 document.scrollingElement (有 sh>ch
//    且未 stuck 时才用; mock 里没有它时 guard 住, 不报错).
//  - 已在底部 (setter 没动但 topBefore >= sh-ch) 时不记 stuck, 记
//    exhausted (滚回顶部兜底后如实失败, 诊断出 noGrowthAfterSettle),
//    不无限重试.
//  - 新诊断 scrollTopStuck: 容器找到、尝试过 setter、scrollTop 从未
//    增大 (且不在已到底情形) 时为真; 只在有真实值时建键. 未来真机可
//    区分"容器找到但 scrollTop 从不动" (scrollTopStuck) 与"滚了但
//    目标没加载" (linksSeen/noGrowthAfterSettle) 与"根本没找到可滚
//    容器" (scrollerFound:false).
// 局限: 形状 C (第一个链接在主内容区、主内容容器已到底) 修后仍失败,
// 只是诊断变诚实 (noGrowthAfterSettle + restoredToTop) — 已到底的容
// 器不触发换候选, 换候选只在 stuck 时发生; 若真机出现此形, 再考虑
// "耗尽后试下一个锚点的容器". fan-out3 的时序问题本轮不修 (见 (d)).
// R32 — 滚动诊断 + 延迟滚回顶部.
//
// 诊断: 链接等待失败时, describeSidebarScrollFailure() 把滚动状态快照
// 成 diagnostics.scroll, 由调用方 (阶段一 / 旧单次路径共用的失败返回)
// 原样带出, del 的 failResult 经已有的 value?.diagnostics 展开透传到
// cleanup.diagnostics.scroll. 只在有真实值时建键 (r18/r21 规则):
//  - scrolledSteps: 实际滚到底的步数 (>0 才出现);
//  - scrollerFound: 找过滚动容器才出现 (true/false 都是真实信号);
//  - linksSeen (R33): 等待中见到的最大 /c/ 链接数 (滚动发生过才出现);
//  - noGrowthAfterSettle (R33): 一个完整渲染窗口内链接数与 scrollHeight
//    都无增长 (耗尽信号, 只有为真时才出现);
//  - scrollTopStuck (R34): 容器找到、尝试过 setter、scrollTop 从未增大
//    (且不在已到底情形, 只有为真时才出现) — 容器找到但滚不动的信号,
//    区别于"滚了但目标没加载" (linksSeen / noGrowthAfterSettle) 与
//    "根本没找到可滚容器" (scrollerFound: false).
//  - targetSeenDuringScroll: 某次轮询时目标 href 已在 DOM 里 (即使当
//    时不可见——可见校验仍由 findSidebarLink 决定, 这里只记"出现过");
//  - restoredToTop: 滚回顶部执行过才出现; 只有这时才另记
//    targetVisibleAfterRestore / targetInDomAfterRestore (滚回顶部后
//    目标是否仍可见 / 是否还在 DOM 里).
// 判读: targetSeenDuringScroll=true + restoredToTop=true +
// targetInDomAfterRestore=false = 目标在滚动中加载出来、滚回顶部后被
// 卸载 (虚拟化指纹, R31 的 6b09e4a1 形状); targetSeenDuringScroll 缺
// 席 + scrolledSteps 到上限 = 滚了也没加载出来 (懒加载太慢 / 会话太深);
// linksSeen 停住 + noGrowthAfterSettle = 一个渲染窗口内列表无增长
// (耗尽信号, 见 R33); scrollerFound=false = 根本没找到可滚容器.
// 延迟滚回顶部: 滚回顶部只在最后一次滚动过去 restoreSettleMs (默认
// 2000 ms) 后才执行. R31 真机证据: 单次滚动后目标 1.2 s 才出现, 另一次
// 1.6 s 仍未出现; 而 R30 的滚回顶部在最后一次滚动后仅 ~500 ms (一次节
// 流间隔) 就触发——渲染完成前视口已被拉回顶部, 虚拟化列表随即卸载刚加
// 载的行, 之后 7 s 的轮询只看首屏, 目标再也找不到. 等渲染窗口过去再
// 滚回顶部, 既保留 R30 滚回顶部对顶部目标的兜底 (首屏渲染慢、目标初
// 始未挂载时), 又让深层目标有时间在底部视口里渲染出来并被轮询命中.
// 本片段只有这一份定义, 由 deleteMenuButtonLookupHeadJs (阶段一 / 三个
// 探针 / 阶段二共用) 与旧单次路径 buildDeleteConversationJs 两处内联同
// 一份文本 — 不要再造副本.
function deleteSidebarScrollJs({ maxScrolls = 5, throttleMs = 500, graceMs = 300, restoreSettleMs = 2000 } = {}) {
  return `    // R30 sidebar scroll — begin
    const sidebarScroll = { start: Date.now(), lastScroll: 0, scrolls: 0, maxScrolls: ${maxScrolls}, throttleMs: ${throttleMs}, graceMs: ${graceMs}, restoreSettleMs: ${restoreSettleMs}, restored: false, containerFound: null, targetSeen: false, linksAtLastScroll: null, heightAtLastScroll: 0, exhausted: false, maxLinks: 0, scrollTopStuck: false, stuckContainers: [], exhaustedContainers: [] };
    const countSidebarLinks = () => {
      try { return [...document.querySelectorAll('a[href^="/c/"]')].length; } catch (e) { return 0; }
    };
    // R33: did the last effective scroll's batch render yet — more /c/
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
        const links = [...document.querySelectorAll('a[href^="/c/"]')];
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
        try { scroll.targetInDomAfterRestore = [...document.querySelectorAll('a[href^="/c/"]')].some((a) => matchesTargetLink(a)); } catch (e) {}
      }
      return Object.keys(scroll).length ? { scroll } : null;
    };
    // R30 sidebar scroll — end
`;
}

// Shared target binding and sidebar lookup for the phased and legacy paths.
// Phase two also uses this binding before deletion verification.
function deleteMenuButtonLookupHeadJs(targetUrl, scrollOpts) {
  return `    // D16: a path prefix or stale aria-current marker is not conversation identity.
    // Accept trailing-slash aliases only, as the local conversation store does.
    const normalizePath = (path) => path.replace(/\\/+$/, "");
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (normalizePath(location.pathname) !== normalizePath(expectedPath)) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname };
    }
    const beforePath = location.pathname;
    const beforeTitle = document.title;
    const matchesTargetLink = (a) => normalizePath(a.getAttribute("href") || "") === normalizePath(expectedPath);
    const findSidebarLink = () => {
      const links = [...document.querySelectorAll('a[href^="/c/"]')];
      return links.find((a) => matchesTargetLink(a) && isVisible(a)) || null;
    };
${deleteSidebarScrollJs(scrollOpts)}
`;
}

// 侧边栏链接等待 + 菜单按钮查找 (r14 容器 + r16 兜底标签 + hover 揭示,
// 一字不动). 找不到时在片段内直接返回现有的 reason.
// 两处等待的超时可由调用方收窄, 默认值即阶段一沿用的 10s/4s: 阶段一不传
// 参数, 生成的 JS 与改前一字相同; R22 item 1 的 settle 探针传 500/500,
// 使单次探针在按钮缺失时最多等 ~1s 而不是 14s.
function deleteMenuButtonLookupBodyJs({ linkTimeoutMs = 10000, buttonTimeoutMs = 4000 } = {}) {
  return `    const link = await waitFor(() => {
      const found = findSidebarLink();
      if (found) return found;
      // R32: remember whether the target href is in the DOM at all on
      // this poll (even if not visible) — a target that was in the DOM
      // while scrolled down and is gone after restore-to-top is the
      // virtualisation fingerprint; a target never in the DOM despite
      // scrolling is the lazy-load-too-slow / too-deep shape. The
      // visibility check above still decides what counts as found.
      if (!sidebarScroll.targetSeen) {
        try {
          sidebarScroll.targetSeen = [...document.querySelectorAll('a[href^="/c/"]')].some((a) => matchesTargetLink(a));
        } catch (e) {}
      }
      // R30: the sidebar lazy-loads — a session below the first screen is
      // not in the DOM yet, so scroll the sidebar to load more entries
      // and let the next poll re-check. Scrolling never picks a link:
      // the href + visibility check above still decides.
      scrollSidebarForLink();
      return null;
    }, ${linkTimeoutMs});
    if (!link) {
      // R32: the failure carries the scroll snapshot (only when there is
      // a real scroll signal — no signal, no diagnostics key); the
      // reason and the delete decision are unchanged.
      const scrollDiagnostics = describeSidebarScrollFailure();
      return { success: false, reason: "current_session_link_not_found", ...(scrollDiagnostics ? { diagnostics: scrollDiagnostics } : {}) };
    }
    let hoverTried = false;
    const menuBtn = await waitFor(() => {
      // Item-scoped lookup (r14 item 2): the old walk swept the whole subtree
      // of each ancestor, so once it climbed past the current item's wrapper
      // into a date-group / list container it could return a lone *visible*
      // button belonging to another item (stale hover, active item, or a
      // section-level menu) — btns.length === 1 gave it full confidence.
      // Clicking that opened a menu with no delete item, hence
      // delete_menu_item_not_found (and, worse, another item's menu could
      // have deleted the wrong conversation). The item root is therefore
      // the widest ancestor whose subtree holds no conversation link other
      // than this one; buttons are searched only inside it, never in a
      // multi-item container. Several visible buttons inside one item fall
      // back to the one nearest the link (shortest DOM distance via their
      // lowest common ancestor).
      //
      // r16 item 3 — why r14 still failed live (REPORT-e586357d, item 5):
      // the live reason was delete_menu_item_not_found, which is only
      // reached AFTER a button was found and clicked, so r14 did NOT
      // fail-closed with session_menu_button_not_found on the live page.
      // Two live shapes are consistent with that, and the container test
      // alone cannot tell them apart (no live DOM on this VM):
      //  (a) the button found was inside the single-link item root yet
      //      belonged to something else — the climb below only
      //      counts a[href^="/c/"] descendants, so a button in the same
      //      subtree with no conversation link of its own (section menu,
      //      a non-/c/ row, a second action button) passes unchallenged;
      //  (b) the right button was clicked but the menu never opened or
      //      its items miss the delete-item lookup below (role/text, or
      //      a Radix menu stuck at opacity 0 in a background tab).
      // This change only hardens the button side. If live verification
      // still reports delete_menu_item_not_found, suspect (b) next and
      // capture the live menu DOM (roles/texts/visibility after the
      // click) before changing anything else.
      // r17 item 2 — (b) is now CONFIRMED by the live menu DOM captured
      // in REPORT-4f8f8db5.md §4 (see the menu-item lookup below): the
      // items are <button>s, not [role="menuitem"], so that lookup never
      // matched. The (a) button-side hardening above is kept as-is; only
      // the item lookup changed.
      // The r14 container test also has a latent hole it never hit live:
      // in a flat DOM (links as direct children of one multi-link list,
      // buttons as their siblings) the item root collapses to the link
      // itself, and querySelectorAll only sees descendants of the <a>,
      // so a sibling button is invisible to it.
      const depthOf = (el) => { let d = 0; let n = el; while (n) { d += 1; n = n.parentElement; } return d; };
      const distance = (btn) => {
        const chain = new Set();
        let n = btn;
        while (n) { chain.add(n); n = n.parentElement; }
        let lca = link;
        while (lca && !chain.has(lca)) lca = lca.parentElement;
        return depthOf(btn) + depthOf(link) - 2 * (lca ? depthOf(lca) : 0);
      };
      // Primary: r14 item-root search, unchanged.
      let itemRoot = null;
      let node = link;
      while (node && node.tagName !== "NAV" && node.tagName !== "BODY") {
        const others = [...node.querySelectorAll('a[href^="/c/"]')].filter((a) => a !== link);
        if (others.length > 0) break;
        itemRoot = node;
        node = node.parentElement;
      }
      if (itemRoot) {
        const btns = [...itemRoot.querySelectorAll('button[aria-label="聊天操作"], button[aria-label="Chat actions"]')].filter(isVisible);
        if (btns.length === 1) return btns[0];
        if (btns.length > 1) {
          let best = btns[0];
          let bestDist = distance(best);
          for (const b of btns.slice(1)) {
            const d = distance(b);
            if (d < bestDist) { best = b; bestDist = d; }
          }
          return best;
        }
      }
      // Fallback (r16 item 3): only when the item container holds no
      // visible button with the r14 labels. Same container, wider labels:
      // r13 live wording was "更多操作", not "聊天操作", so a live button
      // labelled "更多操作"/"More actions" is invisible to the primary
      // search above. The container is still the r14 item root — the
      // widest ancestor holding no other conversation link — so a button
      // found here cannot belong to another session.
      // Deliberately NOT a document-wide "nearest visible button": in a
      // flat or branch layout (links and buttons as siblings, or buttons
      // in a separate actions column) nearness cannot prove ownership —
      // the next row's button sits as near the link as the own one, and
      // trailing vs leading pairing cannot be told apart from the DOM
      // alone. A lone visible foreign button (stale hover, the r13
      // shape) would pass any nearness test. So buttons outside the item
      // container are never accepted, however near they look; the flat
      // layout stays fail-closed with session_menu_button_not_found, and
      // deleting the wrong session stays impossible by construction.
      // Several matches inside the container: nearest wins only on a
      // unique strict minimum; a tie fails closed.
      if (itemRoot) {
        const FALLBACK_SELECTOR = 'button[aria-label="聊天操作"], button[aria-label="Chat actions"], button[aria-label="更多操作"], button[aria-label="More actions"]';
        const fb = [...itemRoot.querySelectorAll(FALLBACK_SELECTOR)].filter(isVisible);
        if (fb.length === 1) return fb[0];
        if (fb.length > 1) {
          let best = fb[0];
          let bestDist = distance(best);
          let tied = false;
          for (const b of fb.slice(1)) {
            const d = distance(b);
            if (d < bestDist) { best = b; bestDist = d; tied = false; }
            else if (d === bestDist) { tied = true; }
          }
          if (!tied) return best;
        }
      }
      // Hover reveal (r16 item 3): sidebar "…" buttons show on hover /
      // active only, and delete runs in a background tab where no hover
      // ever happens, so the own button can be hidden while the lookup
      // runs. Once only, dispatch mouseover/mouseenter on the link and
      // let the next poll re-run the primary + fallback search above;
      // the ownership guardrails still apply to whatever appears, so a
      // revealed foreign button can never be picked up by this. If the
      // page has no MouseEvent/dispatchEvent (or the hover reveals
      // nothing) this is a silent no-op and the lookup fails closed.
      if (!hoverTried) {
        hoverTried = true;
        try {
          const ME = window && window.MouseEvent;
          if (ME && typeof link.dispatchEvent === "function") {
            link.dispatchEvent(new ME("mouseover", { bubbles: true }));
            link.dispatchEvent(new ME("mouseenter", { bubbles: false }));
          }
        } catch (e) {}
      }
      return null;
    }, ${buttonTimeoutMs});
    // R35 item 5 — the lookup restores the sidebar to the top after
    // loading (or scrolls past the target), so a deep session's button
    // can be found yet sit outside the viewport (live r34: y≈1200 with
    // a 1079 viewport). A CDP mouse event at a viewport-outside point
    // never hovers or clicks, so hovered stays false and the menu never
    // opens. Scroll the button itself into view once (nearest edge,
    // instant) and let the caller's rect read see the post-scroll rect.
    // Guarded: no innerHeight (mock DOMs) or no scrollIntoView means no
    // scroll — the old behaviour is unchanged. Shared by phase 1, the
    // rect probe, the hover check and the click-point probe (all run
    // this lookup), and by the legacy single evaluate below.
    let buttonScrolledIntoView = false;
    if (menuBtn) {
      try {
        const vh = (typeof window !== "undefined" && typeof window.innerHeight === "number")
          ? window.innerHeight : null;
        if (vh !== null && typeof menuBtn.getBoundingClientRect === "function" &&
            typeof menuBtn.scrollIntoView === "function") {
          const r = menuBtn.getBoundingClientRect();
          // A real DOMRect always carries bottom; derive it when the
          // rect is a plain object (mocks, proxies) without it.
          const bottom = (r && typeof r.bottom === "number") ? r.bottom
            : (r ? r.top + (typeof r.height === "number" ? r.height : 0) : null);
          if (r && bottom !== null && (r.top < 0 || bottom > vh)) {
            menuBtn.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
            buttonScrolledIntoView = true;
          }
        }
      } catch (e) {}
    }
    // R38: the lookup may have scrolled to find the link — a
    // button-not-found failure after a scrolled lookup carries the
    // scroll snapshot, like the link-not-found return above. Only
    // when there is a real scroll signal; no signal, no key.
    if (!menuBtn) {
      const scrollDiagnostics = describeSidebarScrollFailure();
      return { success: false, reason: "session_menu_button_not_found", ...(scrollDiagnostics ? { diagnostics: scrollDiagnostics } : {}) };
    }
`;
}

// 点击前已可见菜单的当轮 token 盖章 (见内联注释). 旧单次在 clickButton 前
// 执行; 阶段一在找到按钮后、返回 rect 前执行.
function deletePreClickMenuStampJs() {
  return `  // Stamp the menus already visible BEFORE the click with a per-run
  // token (R20 item 2): a menu that was open before the click cannot be
  // the one this click opened — it is a stale menu (e.g. another
  // session's), and its delete item must never be taken. The old code
  // kept this as a Set of node references captured in the same
  // evaluate; across the two-phase split the click happens between two
  // evaluates, so the set cannot cross the boundary — the token carried
  // on the node itself (a plain expando property, not a data attribute,
  // so stamping needs no setAttribute) carries it instead. A fresh token per run means a stamp
  // left by an earlier failed run can never exclude a menu this run
  // opens. A menu node that exists before the click but is invisible
  // (the usual Radix shape) is unaffected: it only counts once it
  // turns visible, and it was never stamped.
  const preClickMenuToken = "wfa-" + Date.now() + "-" + Math.floor(Math.random() * 1000000000);
  [...document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]')].filter(isVisible).forEach((m) => {
    try { m.__wfaPreClickMenuToken = preClickMenuToken; } catch (e) {}
  });
`;
}

// 从“轮询可见菜单”开始的旧逻辑 (r18 5 秒轮询、错误区分、点删除项、确认框、
// 验证, 一字不动), 唯一改动有二: (a) 排除点击前已可见菜单的判断由同一
// evaluate 内的 preVisibleMenus Set 改为当轮 token (变量 preClickMenuToken
// 须在调用方作用域内); (b) delete_menu_not_opened 诊断里的 menuButton 不再
// 直接读调用方的 menuBtn 变量 (阶段二没有它) — 调用方以 menuButtonExpr 传入
// 一段求值后即为 { tag, ariaLabel, text } 的 JS 表达式 (旧单次传
// "describeBtn(menuBtn)", 阶段二传阶段一返回的 menuButton 信息的 JSON 字面
// 量). 假定调用方已定义 beforePath / beforeTitle / findSidebarLink.
function deleteMenuPollAndConfirmJs(menuButtonExpr) {
  return `    let menuSeen = false;
    // R28 item 2 — menu-open latency: the timestamp (page clock — the
    // browser runs on the same machine as del, so this wall clock is
    // directly comparable to del's Date.now()) of the first poll read
    // that sees a visible menu. del subtracts its trusted-click
    // dispatch timestamp to get menuOpenMs. Null when no menu was ever
    // seen (delete_menu_not_opened) — never fabricated.
    let menuSeenAt = null;
    let seenMenuItems = [];
    const describeBtn = (btn) => ({
      tag: btn ? btn.tagName : null,
      ariaLabel: btn && typeof btn.getAttribute === "function" ? btn.getAttribute("aria-label") : null,
      text: firstLine(btn),
    });
    const deleteItem = await waitFor(() => {
      // r17 item 2 — menu items are BUTTONs, not menuitems. Live DOM
      // captured by the verifier after opening the menu (REPORT-4f8f8db5.md
      // §4): the page holds 31 [role="menu"] nodes, almost all invisible;
      // the visible menu's container class starts with
      // "flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflo…";
      // its 7 items, in order, are 置顶 P / 重命名 R / 分享 / 锁定 /
      // 移至项目 / 归档 A / 删除, each a <button> with role "button" and
      // class "no-drag rounded-xl text-start select-none itemBase". The
      // old [role="menuitem"] lookup therefore never matched anything —
      // r16 hypothesis (b), now confirmed, is the direct cause of
      // delete_menu_item_not_found. (The r16 (a) hardening of the
      // menu-button side above is untouched.)
      //
      // Guardrails (r16, unchanged): search ONLY inside a visible menu
      // container — never document-wide and never outside a menu, so a
      // delete item from another session's menu can never be picked up.
      // [data-state="open"] is no longer a container selector: it can sit
      // on triggers and other non-menu nodes. If several menus are
      // visible, the last in document order wins (the just-opened menu is
      // appended last); if no visible menu holds a delete item, fail
      // closed with delete_menu_item_not_found. Text stays first-line
      // exact match: "删除对话" is not a delete item (it is not among
      // the 7 live items) and must not match.
      const isDeleteText = (el) => {
        const t = firstLine(el);
        return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
      };
      const menus = [...document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]')]
        .filter(isVisible)
        .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
      if (menus.length > 0) {
        menuSeen = true;
        // R28 item 2 — first sighting only: later polls re-see the same
        // menu, and the latency is click -> first visible, not click ->
        // last poll.
        if (menuSeenAt === null) menuSeenAt = Date.now();
        // Latest snapshot of what the visible menu(s) hold, for the
        // delete_menu_item_not_found diagnostics below.
        seenMenuItems = menus.map((m) =>
          [...m.querySelectorAll('[role="menuitem"], [role="button"], button')]
            .filter(isVisible)
            .map((it) => firstLine(it))
        );
      }
      for (let i = menus.length - 1; i >= 0; i -= 1) {
        const items = [...menus[i].querySelectorAll('[role="menuitem"], [role="button"], button')].filter(isVisible);
        const hit = items.find(isDeleteText);
        if (hit) return hit;
      }
      return null;
    }, 5000, 250);
    if (!deleteItem) {
      if (!menuSeen) {
        return {
          success: false,
          reason: "delete_menu_not_opened",
          // R28 item 2 — no menu was ever seen, so no sighting time
          // exists; del reads this as menuOpenMs null.
          menuSeenAt,
          diagnostics: {
            detail: "按钮已点击但无可见菜单",
            menuButton: ${menuButtonExpr},
            waitedMs: 5000,
          },
        };
      }
      return {
        success: false,
        reason: "delete_menu_item_not_found",
        // R28 item 2 — the menu DID open (menuSeenAt is a timestamp);
        // only the delete item was missing, so the latency is real.
        menuSeenAt,
        diagnostics: { menuItems: seenMenuItems },
      };
    }
    deleteItem.click();
    const confirmBtn = await waitFor(() => {
      const dialogs = [...document.querySelectorAll('div[role="dialog"][aria-modal="true"]')].filter((d) => {
        if (!isVisible(d)) return false;
        const cls = typeof d.className === "string" ? d.className : "";
        if (cls.indexOf("quick-chat") !== -1 || cls.indexOf("floatingSurface") !== -1) return false;
        return true;
      });
      const dlg = dialogs.find((d) => {
        const text = String(d.innerText || "");
        return text.indexOf("删除聊天") !== -1 || text.indexOf("Delete chat") !== -1;
      });
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll("button")].filter(isVisible);
      return btns.find((b) => {
        const t = label(b);
        return t === "删除聊天" || t === "Delete chat" || t === "删除" || t === "Delete";
      }) || null;
    }, 5000);
    if (!confirmBtn) return { success: false, reason: "confirm_button_not_found", menuSeenAt };
    confirmBtn.click();
    const verified = await waitFor(() => {
      if (location.pathname !== beforePath) return "route_changed";
      if (!findSidebarLink()) return "sidebar_entry_removed";
      if (document.title !== beforeTitle && document.title.indexOf("ChatGPT") !== -1) return "title_reset";
      const body = String(document.body.innerText || "");
      if (body.indexOf("找不到聊天") !== -1 || body.indexOf("Chat not found") !== -1 || body.indexOf("无法找到") !== -1) return "not_found_state";
      return null;
    }, 8000);
    if (!verified) return { success: false, reason: "delete_unverified", menuSeenAt };
    return { success: true, verified, menuSeenAt };
`;
}

// R32: optional second parameter { scroll } tunes the R30 scroll bounds
// (same shape as buildDeleteButtonRectJs) so tests can exhaust the scroll
// budget fast; del never passes it, so production behaviour is unchanged.
export function buildDeleteMenuButtonJs(targetUrl, { scroll } = {}) {
  return `(async () => {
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
  // R21 item 2 — foreground-hypothesis diagnostics: record the tab state
  // BEFORE the trusted click (phase 1 runs before del activates the tab),
  // so the next live verification can tell "tab was hidden / unfocused"
  // from "tab was foreground and still failed". Defensive reads: a page
  // without these APIs reports null instead of throwing.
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
  // R24 item 1 — hydration-hypothesis diagnostics: document.readyState
  // at phase-1 time (loading / interactive / complete). A page whose
  // button is rendered but whose React handlers are not yet attached
  // reports a not-yet-complete readyState; a failure with
  // readyState=complete points away from hydration instead.
  const docReadyState = (typeof document !== "undefined" && typeof document.readyState === "string")
    ? document.readyState
    : null;
  try {
  ${deleteMenuButtonLookupHeadJs(targetUrl, scroll)}
  ${deleteMenuButtonLookupBodyJs()}
  ${deletePreClickMenuStampJs()}
    // 找到按钮: 只返回 rect 与按钮信息, 绝不在这里点按钮. 可信点击由
    // driver (cdp-cleanup del) 在两次 evaluate 之间派发; 随后的阶段二
    // 用 preClickMenuToken 排除点击前已可见的菜单.
    const rect = typeof menuBtn.getBoundingClientRect === "function" ? menuBtn.getBoundingClientRect() : null;
    const x = rect ? (rect.x != null ? rect.x : rect.left || 0) : 0;
    const y = rect ? (rect.y != null ? rect.y : rect.top || 0) : 0;
    // R24 item 1 — whether the button already matches :hover at phase-1
    // time (normally false: del has not moved the mouse yet). The value
    // that can confirm or refute the hydration hypothesis on a failure
    // is the post-hover read from buildDeleteHoverCheckJs, not this one;
    // this is the pre-hover baseline. Defensive: a page without
    // Element.matches reports null instead of throwing.
    let buttonHovered = null;
    try {
      buttonHovered = (typeof menuBtn.matches === "function") ? menuBtn.matches(":hover") : null;
    } catch (e) {
      buttonHovered = null;
    }
    // R35 item 5 — the scroll snapshot rides along so a menu-open
    // failure can tell whether the sidebar scrolled (the r34 live
    // failure carried no scroll fields at all). Only real values mint
    // keys: no scroll signal, no scroll key; no scroll-into-view, no
    // scrolledIntoView key.
    const scrollSnapshot = describeSidebarScrollFailure();
    return {
      success: true,
      rect: { x, y, width: rect ? rect.width || 0 : 0, height: rect ? rect.height || 0 : 0 },
      menuButton: {
        tag: menuBtn.tagName,
        ariaLabel: typeof menuBtn.getAttribute === "function" ? menuBtn.getAttribute("aria-label") : null,
        text: firstLine(menuBtn),
      },
      ...(scrollSnapshot ? { scroll: scrollSnapshot.scroll } : {}),
      ...(buttonScrolledIntoView ? { scrolledIntoView: true } : {}),
      preClickMenuToken,
      // R21 item 2: pre-click tab state (see the reads above the try).
      visibilityState: tabVisibilityState,
      hasFocus: tabHasFocus,
      // R24 item 1: hydration diagnostics (see the reads above the try).
      readyState: docReadyState,
      hovered: buttonHovered,
    };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), visibilityState: tabVisibilityState, hasFocus: tabHasFocus, readyState: docReadyState, hovered: null };
  }
})()`;
}

// R22 item 1 — settle 探针: 只读菜单按钮的 rect, 绝不点击、不盖章.
// del 在导航后、阶段一之前轮询它, 等 rect 连续两次读取相同 (布局稳定)
// 再进阶段一. 复用阶段一的同一套查找 (deleteMenuButtonLookupHeadJs /
// deleteMenuButtonLookupBodyJs), 只把片段内的等待改短 (链接/按钮各 500ms,
// 阶段一是 10s/4s): 单次探针在按钮缺失时最多等 ~1s, 不会像阶段一那样等
// 满 14s 才返回, 否则 5s 的 settle 预算会被单次探针撑破. 不含
// deletePreClickMenuStampJs: 探针盖章会给可见菜单打上阶段一不知道的 token,
// 阶段二可能把一只旧菜单误认成这次点击打开的.
// 返回 { success: true, rect } 或 { success: false, reason } (按钮未找到 /
// 目标不匹配 / eval_error); del 把任何无 rect 的返回都当作“这次没读到”,
// 继续轮询到预算结束, 然后照常进阶段一. 可选的第二参数 { scroll } 只调
// R30 滚动上限 / 节流 / 宽限 (默认与阶段一相同), 供测试快速耗尽滚动预算;
// del 不传, 探针行为与改前一致.
export function buildDeleteButtonRectJs(targetUrl, { scroll } = {}) {
  return `(async () => {
  // R22 item 1 — settle probe: rect only, never clicks.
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
  try {
  ${deleteMenuButtonLookupHeadJs(targetUrl, scroll)}
  ${deleteMenuButtonLookupBodyJs({ linkTimeoutMs: 500, buttonTimeoutMs: 500 })}
    // 只返回 rect: 与阶段一同一份查找、同一份 rect 映射, 供 del 比较两次
    // 读取是否相同; 不盖章 (见上), 不点击.
    const rect = typeof menuBtn.getBoundingClientRect === "function" ? menuBtn.getBoundingClientRect() : null;
    const x = rect ? (rect.x != null ? rect.x : rect.left || 0) : 0;
    const y = rect ? (rect.y != null ? rect.y : rect.top || 0) : 0;
    // R35 item 5 — same scroll snapshot / scrolledIntoView as phase 1
    // (see there): the settle probe runs the lookup first, so it may
    // be the one that scrolls the button into view.
    const scrollSnapshot = describeSidebarScrollFailure();
    return {
      success: true,
      rect: { x, y, width: rect ? rect.width || 0 : 0, height: rect ? rect.height || 0 : 0 },
      ...(scrollSnapshot ? { scroll: scrollSnapshot.scroll } : {}),
      ...(buttonScrolledIntoView ? { scrolledIntoView: true } : {}),
    };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

// R24 item 1 — hover check: read back, after del's hover + dwell and
// before the trusted click, whether the menu button is actually in the
// hover state (and the page's readyState at that moment). Reuses the
// phase-1 lookup with the probe's short waits (500/500) and, like the
// settle probe, never clicks and never stamps a menu. Returns
// { success: true, readyState, hovered } or { success: false, reason }.
// del treats any unusable return as "no hover data" — a failed check
// never blocks the click. Diagnostic reading: on a delete_menu_not_opened
// failure, readyState=complete + hovered=true excludes the hydration /
// hover-state timing gap and points at the click landing / occlusion
// instead; hovered=false after a hover+dwell says the hover never took
// effect.
export function buildDeleteHoverCheckJs(targetUrl) {
  return `(async () => {
  // R24 item 1 — hover check: hover state + readyState, never clicks.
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
  const docReadyState = (typeof document !== "undefined" && typeof document.readyState === "string")
    ? document.readyState
    : null;
  try {
  ${deleteMenuButtonLookupHeadJs(targetUrl)}
  ${deleteMenuButtonLookupBodyJs({ linkTimeoutMs: 500, buttonTimeoutMs: 500 })}
    let buttonHovered = null;
    try {
      buttonHovered = (typeof menuBtn.matches === "function") ? menuBtn.matches(":hover") : null;
    } catch (e) {
      buttonHovered = null;
    }
    return { success: true, readyState: docReadyState, hovered: buttonHovered };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), readyState: docReadyState, hovered: null };
  }
})()`;
}

// R26 item 1 — click-point probe: read, just before del's trusted click,
// which element is topmost at the click point (document.elementFromPoint)
// and whether it is the menu button itself or one of its descendants.
// The point is the actual click point del computed from the phase-1 rect
// (a random point inside the rect), not the button centre: the question
// is what THIS click will hit. Reuses the phase-1 lookup with the
// probe's short waits (500/500) and, like the settle probe and hover
// check, never clicks and never stamps a menu. Returns { success: true,
// topmost: { tag, class, ariaLabel } | null, isButton } or
// { success: false, reason }. del mints diagnostics.clickPoint only when
// a real topmost element is NOT the button/descendant — so a failure can
// show what the click actually hit (an overlay, a tooltip, a neighbour
// row) instead of guessing. A topmost that IS the button or its
// descendant (e.g. an icon inside the button) carries no signal: the
// click lands on the button either way. A page without elementFromPoint
// reports topmost null, which del also treats as no signal.
export function buildDeleteClickPointJs(targetUrl, point) {
  const px = point && typeof point.x === "number" ? point.x : 0;
  const py = point && typeof point.y === "number" ? point.y : 0;
  return `(async () => {
  // R26 item 1 — click point: elementFromPoint, never clicks.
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
  try {
  ${deleteMenuButtonLookupHeadJs(targetUrl)}
  ${deleteMenuButtonLookupBodyJs({ linkTimeoutMs: 500, buttonTimeoutMs: 500 })}
    const top = (typeof document !== "undefined" && typeof document.elementFromPoint === "function")
      ? document.elementFromPoint(${JSON.stringify(px)}, ${JSON.stringify(py)})
      : null;
    let isButton = false;
    let n = top;
    while (n) {
      if (n === menuBtn) { isButton = true; break; }
      n = n.parentElement;
    }
    const info = (el) => {
      if (!el) return null;
      return {
        tag: (typeof el.tagName === "string" ? el.tagName : null),
        class: (typeof el.className === "string" ? el.className : (typeof el.getAttribute === "function" ? el.getAttribute("class") : null)),
        ariaLabel: (typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null),
      };
    };
    return { success: true, topmost: info(top), isButton };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

export function buildDeleteMenuPollJs(targetUrl, preClickMenuToken, menuButton = null) {
  return `(async () => {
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
  try {
  ${deleteMenuButtonLookupHeadJs(targetUrl)}
    // 可信点击已在阶段一与本次 evaluate 之间派发. 没有当轮 token 就无法
    // 区分“这次点击打开的菜单”与“点击前已开着的旧菜单”, 直接 fail-closed,
    // 绝不拿旧菜单的删除项冒险.
    const preClickMenuToken = ${JSON.stringify(preClickMenuToken ?? null)};
    if (!preClickMenuToken) return { success: false, reason: "delete_pre_click_token_missing" };
    // delete_menu_not_opened 的诊断沿用阶段一返回的按钮信息 (本 evaluate
    // 里没有 menuBtn 变量); 没传时诊断为 null, 不伪造.
  ${deleteMenuPollAndConfirmJs(JSON.stringify(menuButton ?? null))}
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}
export function buildDeleteConversationJs(targetUrl) {
  // 三方审核合并实现（Gemini + agy，2026-11-24）：
  // 1) 目标绑定：location.pathname 必须匹配 targetUrl 的 path，否则拒绝。
  // 2) 入口：侧边栏中 href 与目标路径严格一致的可见会话项（仅允许末尾斜杠别名）。
  //    菜单按钮只在当前会话项自己的容器内找（r14 item 2：容器内除本会话
  //    外不得有其他 a[href^="/c/"]），不做跨会话的祖先子树横扫。
  //    r16 item 3 兜底：容器内无可见按钮时，在同一容器内按更宽的标签
  //    再找一次（见 menuBtn 处注释）；仍无法唯一确定则 fail-closed。
  // 3) 菜单项：限定在打开的菜单容器内，按首行文本匹配（菜单项带换行快捷键后缀）。
  // 4) 确认框：aria-modal=true 且非 floating/quick-chat，文本含 删除聊天/Delete chat。
  // 5) 验证：路由离开 / 侧边栏条目消失 / not found 文案。
  // R20 item 2 — 旧的单次 evaluate 路径, 由同一批共享片段重组而成, 行为
  // 与重组前一致 (合成事件序列仍是这里的点击方式). 保留作为回退: 适配器没
  // 有实现两阶段函数 (Gemini/Claude), 或 driver 派发可信点击抛错时,
  // cdp-cleanup del 回退到这里.
  return `(async () => {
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
  // r19 item 2 — click the menu button with the full sequence of a real
  // mouse click instead of a bare .click(). R18 live (target 786bb5b):
  // the button was found and clicked (diagnostics carry BUTTON /
  // aria-label "聊天操作") yet no menu appeared within 5 s
  // (delete_menu_not_opened) — so the menu never opened at all; the
  // problem is the click, not the menu-item lookup. A bare .click()
  // dispatches a single click event; a Radix menu trigger opens on the
  // pointer sequence (pointerdown/mousedown), and the sidebar "…"
  // button only interacts on hover/active, so a lone click event is
  // not enough to open it. This replays the whole sequence on the
  // button itself: hover first (mouseover/mouseenter — r16 hovered the
  // link, and the button need not have been hovered when found), then
  // focus, then pointerover → pointerdown → mousedown → pointerup →
  // mouseup, with the button's rect centre as the coordinates, and the
  // click itself via btn.click().
  // The click is delivered with btn.click() rather than a second
  // synthetic dispatch: in a real browser btn.click() dispatches a
  // click event (the same observable effect, so no second click event
  // reaches the toggle trigger), and the r14–r18 fake-DOM harnesses
  // route the menu-open handler through .click() only (r14's harness
  // has no dispatchEvent at all) — a synthetic click dispatch alone
  // would never open the menu there. The pointer events still carry
  // the rect centre, which is what Radix reads when it opens on
  // pointerdown.
  // Synthetic events are untrusted (isTrusted:false). R19 live
  // (target a5fb416) REFUTED the assumption above: the full sequence
  // still did not open the menu (delete_menu_not_opened, single
  // provider and fan-out alike) — synthetic events, however complete,
  // do not trigger the Radix menu. The trusted CDP mouse click is the
  // only interaction verified to open it (same as the submit path,
  // r15 focus-emulation + dispatchTrustedClick), and R20 splits the
  // delete flow into two phases so the driver can dispatch it
  // (buildDeleteMenuButtonJs + buildDeleteMenuPollJs, driven by
  // cdp-cleanup del). This synthetic sequence stays ONLY as the
  // legacy single-evaluate fallback inside buildDeleteConversationJs.
  const clickButton = (btn) => {
    try {
      let cx = 0;
      let cy = 0;
      try {
        const rect = typeof btn.getBoundingClientRect === "function" ? btn.getBoundingClientRect() : null;
        if (rect) {
          cx = (rect.left || 0) + (rect.width || 0) / 2;
          cy = (rect.top || 0) + (rect.height || 0) / 2;
        }
      } catch (e) {}
      const MouseCtor = (window && window.MouseEvent) || null;
      const PointerCtor = (window && window.PointerEvent) || MouseCtor;
      const dispatch = (Ctor, type, bubbles) => {
        try {
          if (Ctor && typeof btn.dispatchEvent === "function") {
            btn.dispatchEvent(new Ctor(type, { bubbles, cancelable: true, view: window, clientX: cx, clientY: cy }));
          }
        } catch (e) {}
      };
      dispatch(MouseCtor, "mouseover", true);
      dispatch(MouseCtor, "mouseenter", false);
      try { if (typeof btn.focus === "function") btn.focus(); } catch (e) {}
      dispatch(PointerCtor, "pointerover", true);
      dispatch(PointerCtor, "pointerdown", true);
      dispatch(MouseCtor, "mousedown", true);
      dispatch(PointerCtor, "pointerup", true);
      dispatch(MouseCtor, "mouseup", true);
      try { btn.click(); } catch (e) {}
    } catch (e) {
      try { btn.click(); } catch (e2) {}
    }
  };
  try {
${deleteMenuButtonLookupHeadJs(targetUrl)}
    const link = await waitFor(() => {
      const found = findSidebarLink();
      if (found) return found;
      // R32: 与阶段一同一份出现记录 (见 deleteMenuButtonLookupBodyJs) —
      // 目标 href 在某次轮询时是否已在 DOM 里 (即使当时不可见).
      if (!sidebarScroll.targetSeen) {
        try {
          sidebarScroll.targetSeen = [...document.querySelectorAll('a[href^="/c/"]')].some((a) => matchesTargetLink(a));
        } catch (e) {}
      }
      // R30: 与阶段一同一份滚动逻辑 (deleteSidebarScrollJs) — 侧边栏懒加
      // 载时滚到底加载更早的条目, 再由下一次轮询按 href + 可见校验.
      scrollSidebarForLink();
      return null;
    }, 10000);
    if (!link) {
      // R32: 与阶段一同一份失败诊断 — 有真实滚动信号才带 diagnostics.
      const scrollDiagnostics = describeSidebarScrollFailure();
      return { success: false, reason: "current_session_link_not_found", ...(scrollDiagnostics ? { diagnostics: scrollDiagnostics } : {}) };
    }
    let hoverTried = false;
    const menuBtn = await waitFor(() => {
      // Item-scoped lookup (r14 item 2): the old walk swept the whole subtree
      // of each ancestor, so once it climbed past the current item's wrapper
      // into a date-group / list container it could return a lone *visible*
      // button belonging to another item (stale hover, active item, or a
      // section-level menu) — btns.length === 1 gave it full confidence.
      // Clicking that opened a menu with no delete item, hence
      // delete_menu_item_not_found (and, worse, another item's menu could
      // have deleted the wrong conversation). The item root is therefore
      // the widest ancestor whose subtree holds no conversation link other
      // than this one; buttons are searched only inside it, never in a
      // multi-item container. Several visible buttons inside one item fall
      // back to the one nearest the link (shortest DOM distance via their
      // lowest common ancestor).
      //
      // r16 item 3 — why r14 still failed live (REPORT-e586357d, item 5):
      // the live reason was delete_menu_item_not_found, which is only
      // reached AFTER a button was found and clicked, so r14 did NOT
      // fail-closed with session_menu_button_not_found on the live page.
      // Two live shapes are consistent with that, and the container test
      // alone cannot tell them apart (no live DOM on this VM):
      //  (a) the button found was inside the single-link item root yet
      //      belonged to something else — the climb below only
      //      counts a[href^="/c/"] descendants, so a button in the same
      //      subtree with no conversation link of its own (section menu,
      //      a non-/c/ row, a second action button) passes unchallenged;
      //  (b) the right button was clicked but the menu never opened or
      //      its items miss the delete-item lookup below (role/text, or
      //      a Radix menu stuck at opacity 0 in a background tab).
      // This change only hardens the button side. If live verification
      // still reports delete_menu_item_not_found, suspect (b) next and
      // capture the live menu DOM (roles/texts/visibility after the
      // click) before changing anything else.
      // r17 item 2 — (b) is now CONFIRMED by the live menu DOM captured
      // in REPORT-4f8f8db5.md §4 (see the menu-item lookup below): the
      // items are <button>s, not [role="menuitem"], so that lookup never
      // matched. The (a) button-side hardening above is kept as-is; only
      // the item lookup changed.
      // The r14 container test also has a latent hole it never hit live:
      // in a flat DOM (links as direct children of one multi-link list,
      // buttons as their siblings) the item root collapses to the link
      // itself, and querySelectorAll only sees descendants of the <a>,
      // so a sibling button is invisible to it.
      const depthOf = (el) => { let d = 0; let n = el; while (n) { d += 1; n = n.parentElement; } return d; };
      const distance = (btn) => {
        const chain = new Set();
        let n = btn;
        while (n) { chain.add(n); n = n.parentElement; }
        let lca = link;
        while (lca && !chain.has(lca)) lca = lca.parentElement;
        return depthOf(btn) + depthOf(link) - 2 * (lca ? depthOf(lca) : 0);
      };
      // Primary: r14 item-root search, unchanged.
      let itemRoot = null;
      let node = link;
      while (node && node.tagName !== "NAV" && node.tagName !== "BODY") {
        const others = [...node.querySelectorAll('a[href^="/c/"]')].filter((a) => a !== link);
        if (others.length > 0) break;
        itemRoot = node;
        node = node.parentElement;
      }
      if (itemRoot) {
        const btns = [...itemRoot.querySelectorAll('button[aria-label="聊天操作"], button[aria-label="Chat actions"]')].filter(isVisible);
        if (btns.length === 1) return btns[0];
        if (btns.length > 1) {
          let best = btns[0];
          let bestDist = distance(best);
          for (const b of btns.slice(1)) {
            const d = distance(b);
            if (d < bestDist) { best = b; bestDist = d; }
          }
          return best;
        }
      }
      // Fallback (r16 item 3): only when the item container holds no
      // visible button with the r14 labels. Same container, wider labels:
      // r13 live wording was "更多操作", not "聊天操作", so a live button
      // labelled "更多操作"/"More actions" is invisible to the primary
      // search above. The container is still the r14 item root — the
      // widest ancestor holding no other conversation link — so a button
      // found here cannot belong to another session.
      // Deliberately NOT a document-wide "nearest visible button": in a
      // flat or branch layout (links and buttons as siblings, or buttons
      // in a separate actions column) nearness cannot prove ownership —
      // the next row's button sits as near the link as the own one, and
      // trailing vs leading pairing cannot be told apart from the DOM
      // alone. A lone visible foreign button (stale hover, the r13
      // shape) would pass any nearness test. So buttons outside the item
      // container are never accepted, however near they look; the flat
      // layout stays fail-closed with session_menu_button_not_found, and
      // deleting the wrong session stays impossible by construction.
      // Several matches inside the container: nearest wins only on a
      // unique strict minimum; a tie fails closed.
      if (itemRoot) {
        const FALLBACK_SELECTOR = 'button[aria-label="聊天操作"], button[aria-label="Chat actions"], button[aria-label="更多操作"], button[aria-label="More actions"]';
        const fb = [...itemRoot.querySelectorAll(FALLBACK_SELECTOR)].filter(isVisible);
        if (fb.length === 1) return fb[0];
        if (fb.length > 1) {
          let best = fb[0];
          let bestDist = distance(best);
          let tied = false;
          for (const b of fb.slice(1)) {
            const d = distance(b);
            if (d < bestDist) { best = b; bestDist = d; tied = false; }
            else if (d === bestDist) { tied = true; }
          }
          if (!tied) return best;
        }
      }
      // Hover reveal (r16 item 3): sidebar "…" buttons show on hover /
      // active only, and delete runs in a background tab where no hover
      // ever happens, so the own button can be hidden while the lookup
      // runs. Once only, dispatch mouseover/mouseenter on the link and
      // let the next poll re-run the primary + fallback search above;
      // the ownership guardrails still apply to whatever appears, so a
      // revealed foreign button can never be picked up by this. If the
      // page has no MouseEvent/dispatchEvent (or the hover reveals
      // nothing) this is a silent no-op and the lookup fails closed.
      if (!hoverTried) {
        hoverTried = true;
        try {
          const ME = window && window.MouseEvent;
          if (ME && typeof link.dispatchEvent === "function") {
            link.dispatchEvent(new ME("mouseover", { bubbles: true }));
            link.dispatchEvent(new ME("mouseenter", { bubbles: false }));
          }
        } catch (e) {}
      }
      return null;
    }, 4000);
    // R38: same scroll snapshot as the two-phase body above — a
    // button-not-found failure after a scrolled lookup carries it.
    if (!menuBtn) {
      const scrollDiagnostics = describeSidebarScrollFailure();
      return { success: false, reason: "session_menu_button_not_found", ...(scrollDiagnostics ? { diagnostics: scrollDiagnostics } : {}) };
    }
  // Stamp the menus already visible BEFORE the click with a per-run
  // token (R20 item 2): a menu that was open before the click cannot be
  // the one this click opened — it is a stale menu (e.g. another
  // session's), and its delete item must never be taken. The old code
  // kept this as a Set of node references captured in the same
  // evaluate; across the two-phase split the click happens between two
  // evaluates, so the set cannot cross the boundary — the token carried
  // on the node itself (a plain expando property, not a data attribute,
  // so stamping needs no setAttribute) carries it instead. A fresh token per run means a stamp
  // left by an earlier failed run can never exclude a menu this run
  // opens. A menu node that exists before the click but is invisible
  // (the usual Radix shape) is unaffected: it only counts once it
  // turns visible, and it was never stamped.
  const preClickMenuToken = "wfa-" + Date.now() + "-" + Math.floor(Math.random() * 1000000000);
  [...document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]')].filter(isVisible).forEach((m) => {
    try { m.__wfaPreClickMenuToken = preClickMenuToken; } catch (e) {}
  });
    // r19 item 2: full pointer sequence (see clickButton above) instead
    // of the bare menuBtn.click() that never opened the menu live.
    clickButton(menuBtn);
    // r18 item 1 — Radix menus render asynchronously: the menu (and its
    // items) may not exist yet when menuBtn.click() returns, so the old
    // one-shot lookup raced the render and reported
    // delete_menu_item_not_found even when the menu would have appeared a
    // few hundred ms later (r17 live: the menu items DO have
    // role="menuitem", so the r17 selector fix was not the point — timing
    // is the remaining suspect (a)). Poll up to ~5 s at ~250 ms for a
    // visible menu holding a delete item instead of looking once.
    // Two failures are distinguished, so the next live round can tell
    // them apart without a fresh DOM capture:
    //  - no visible menu appears at all within the window:
    //    delete_menu_not_opened — the button was clicked but the menu
    //    never rendered (timing/rendering, not a missing item);
    //  - a visible menu appears but holds no delete item:
    //    delete_menu_item_not_found, with the visible menu's item texts
    //    in diagnostics so the next round can see which menu opened.
    // Guardrails unchanged (r16/r17): only inside a visible menu
    // container, last in document order wins, never outside a menu.
    // One addition: menus already visible before the click are excluded
    // (the per-run pre-click token below) — a stale menu from another session must
    // never supply the delete item, even if the just-opened menu renders
    // late and the stale one is the only visible menu for the first
    // polls; the poll keeps waiting for the menu this click opened.
    let menuSeen = false;
    let seenMenuItems = [];
    const describeBtn = (btn) => ({
      tag: btn ? btn.tagName : null,
      ariaLabel: btn && typeof btn.getAttribute === "function" ? btn.getAttribute("aria-label") : null,
      text: firstLine(btn),
    });
    const deleteItem = await waitFor(() => {
      // r17 item 2 — menu items are BUTTONs, not menuitems. Live DOM
      // captured by the verifier after opening the menu (REPORT-4f8f8db5.md
      // §4): the page holds 31 [role="menu"] nodes, almost all invisible;
      // the visible menu's container class starts with
      // "flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflo…";
      // its 7 items, in order, are 置顶 P / 重命名 R / 分享 / 锁定 /
      // 移至项目 / 归档 A / 删除, each a <button> with role "button" and
      // class "no-drag rounded-xl text-start select-none itemBase". The
      // old [role="menuitem"] lookup therefore never matched anything —
      // r16 hypothesis (b), now confirmed, is the direct cause of
      // delete_menu_item_not_found. (The r16 (a) hardening of the
      // menu-button side above is untouched.)
      //
      // Guardrails (r16, unchanged): search ONLY inside a visible menu
      // container — never document-wide and never outside a menu, so a
      // delete item from another session's menu can never be picked up.
      // [data-state="open"] is no longer a container selector: it can sit
      // on triggers and other non-menu nodes. If several menus are
      // visible, the last in document order wins (the just-opened menu is
      // appended last); if no visible menu holds a delete item, fail
      // closed with delete_menu_item_not_found. Text stays first-line
      // exact match: "删除对话" is not a delete item (it is not among
      // the 7 live items) and must not match.
      const isDeleteText = (el) => {
        const t = firstLine(el);
        return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
      };
      const menus = [...document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]')]
        .filter(isVisible)
        .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
      if (menus.length > 0) {
        menuSeen = true;
        // Latest snapshot of what the visible menu(s) hold, for the
        // delete_menu_item_not_found diagnostics below.
        seenMenuItems = menus.map((m) =>
          [...m.querySelectorAll('[role="menuitem"], [role="button"], button')]
            .filter(isVisible)
            .map((it) => firstLine(it))
        );
      }
      for (let i = menus.length - 1; i >= 0; i -= 1) {
        const items = [...menus[i].querySelectorAll('[role="menuitem"], [role="button"], button')].filter(isVisible);
        const hit = items.find(isDeleteText);
        if (hit) return hit;
      }
      return null;
    }, 5000, 250);
    if (!deleteItem) {
      if (!menuSeen) {
        return {
          success: false,
          reason: "delete_menu_not_opened",
          diagnostics: {
            detail: "按钮已点击但无可见菜单",
            menuButton: describeBtn(menuBtn),
            waitedMs: 5000,
          },
        };
      }
      return {
        success: false,
        reason: "delete_menu_item_not_found",
        diagnostics: { menuItems: seenMenuItems },
      };
    }
    deleteItem.click();
    const confirmBtn = await waitFor(() => {
      const dialogs = [...document.querySelectorAll('div[role="dialog"][aria-modal="true"]')].filter((d) => {
        if (!isVisible(d)) return false;
        const cls = typeof d.className === "string" ? d.className : "";
        if (cls.indexOf("quick-chat") !== -1 || cls.indexOf("floatingSurface") !== -1) return false;
        return true;
      });
      const dlg = dialogs.find((d) => {
        const text = String(d.innerText || "");
        return text.indexOf("删除聊天") !== -1 || text.indexOf("Delete chat") !== -1;
      });
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll("button")].filter(isVisible);
      return btns.find((b) => {
        const t = label(b);
        return t === "删除聊天" || t === "Delete chat" || t === "删除" || t === "Delete";
      }) || null;
    }, 5000);
    if (!confirmBtn) return { success: false, reason: "confirm_button_not_found" };
    confirmBtn.click();
    const verified = await waitFor(() => {
      if (location.pathname !== beforePath) return "route_changed";
      if (!findSidebarLink()) return "sidebar_entry_removed";
      if (document.title !== beforeTitle && document.title.indexOf("ChatGPT") !== -1) return "title_reset";
      const body = String(document.body.innerText || "");
      if (body.indexOf("找不到聊天") !== -1 || body.indexOf("Chat not found") !== -1 || body.indexOf("无法找到") !== -1) return "not_found_state";
      return null;
    }, 8000);
    if (!verified) return { success: false, reason: "delete_unverified" };
    // R38: the lookup may have scrolled to find the link — a legacy
    // success carries the scroll snapshot, like the phase-1 success
    // return. (No scrolledIntoView here: the legacy path never runs
    // the scrollIntoView block, it clicks synthetically.)
    const scrollSnapshot = describeSidebarScrollFailure();
    return { success: true, verified, ...(scrollSnapshot ? { scroll: scrollSnapshot.scroll } : {}) };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}
