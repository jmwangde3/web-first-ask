import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { confirmAttachmentsPostSubmit } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R21 item 1 — ChatGPT 会话 DOM 结构变更：turn 选择器更新.
//
// R20 live (target a9fae08): ChatGPT 把会话 DOM 从
// `article[data-message-author-role="user"]` 改成 `div.group/user-message`；
// 探针页 0 个 <article>，post-submit 确认数到 userTurns=0，报
// user_turn_not_rendered，R20 的省略容忍匹配根本没机会跑。修复：
//   - user turn：h4 → `div[class~="group/user-message"]` → article（旧 DOM 回退）；
//   - assistant turn：h4 → article → 兄弟块启发式兜底（assistant 容器类名
//     未经真机确认，绝不硬编猜测的 `div.group/assistant-message`）。
// 类名含斜杠，用属性 token 选择器 [class~=...] 而非 class 选择器。
// No test here touches a live browser.
// ---------------------------------------------------------------------------

const DOM_NODE = {
  DOCUMENT_POSITION_DISCONNECTED: 1,
  DOCUMENT_POSITION_FOLLOWING: 4,
};

const R20_FILE = "wt-m-e8defdc8c3ba108.txt";

// A message block: carries text, a parentElement/children link for the
// sibling fallback, and the minimal DOM surface the adapter JS touches
// (querySelectorAll for [aria-label]/[title] and body readers, cloneNode).
function makeBlock({ text = "", parent = null } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    parentElement: parent,
    children: null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 12, height: 12 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    nextElementSibling: null,
    cloneNode: () => makeBlock({ text }),
    click() { el.clicked = true; },
  };
  return el;
}

// Conversation container whose children alternate user / assistant blocks,
// mirroring the R20 probe's ancestor chain (chip inside div.group/user-message).
function makeConversation(children) {
  const container = { children, querySelectorAll: () => [], querySelector: () => null };
  for (const child of children) child.parentElement = container;
  return container;
}

function makePostSubmitDocument({ userBlocks = [], articleUserTurns = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      if (String(selector).includes("group/user-message")) return userBlocks;
      if (String(selector).includes('data-message-author-role="user"')) return articleUserTurns;
      return [];
    },
    querySelector: () => null,
  };
}

// Full document stub for buildReadStateJs / buildAnswerTextJs. `h4s` are
// header stubs ({ text, nextElementSibling }); `articles` are the legacy
// article containers; `userBlocks`/`assistantBlocks` are the new-DOM
// sibling blocks (already linked to their shared parent container).
function makeStateDocument({
  h4s = [],
  userBlocks = [],
  assistantBlocks = [],
  articleUserTurns = [],
  articleAssistantTurns = [],
} = {}) {
  return {
    title: "ChatGPT conversation",
    querySelectorAll: (selector) => {
      if (selector === "h4") return h4s;
      if (String(selector).includes("group/user-message")) return userBlocks;
      if (String(selector).includes('data-message-author-role="user"')) return articleUserTurns;
      if (String(selector).includes('data-message-author-role="assistant"')) return articleAssistantTurns;
      return [];
    },
    querySelector: () => null,
  };
}

function makeH4(text, nextElementSibling = null) {
  return {
    innerText: text,
    textContent: text,
    nextElementSibling,
    closest: () => null,
    compareDocumentPosition: () => 0,
  };
}

// Runs adapter page JS against a fake document; passes Node through like
// tests/g1-r2.test.js does (buildReadStateJs references Node constants).
function runPageJs(js, documentStub) {
  return new Function("document", "window", "Node", `"use strict"; return (${js});`)(
    documentStub, {}, DOM_NODE,
  );
}

function runReadState(documentStub) {
  return JSON.parse(runPageJs(chatgptAdapter.buildReadStateJs(), documentStub));
}

// --- buildAttachmentPostSubmitVerifyJs -------------------------------------

test("R21 item 1: new DOM (div.group/user-message, no article) counts the turn and matches the filename", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${R20_FILE}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userBlocks: [makeBlock({ text: `R20_CODETASK\nVerify the repository in ${R20_FILE}` })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.fileNames, [R20_FILE]);
  assert.ok(res.turnTextPreview.includes(R20_FILE));
});

test("R21 item 1: new DOM + R20 ellipsis truncation in the turn still matches", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${R20_FILE}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userBlocks: [makeBlock({ text: "Verify the repository in wt-m-e8def...3ba108.txt" })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true]);
});

test("R21 item 1: old DOM (article) still confirms", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${R20_FILE}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    articleUserTurns: [makeBlock({ text: `Verify the repository in ${R20_FILE}` })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true]);
});

test("R21 item 1: new DOM wins when both shapes are present (latest turn from group blocks)", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${R20_FILE}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userBlocks: [
      makeBlock({ text: "old turn without the file" }),
      makeBlock({ text: `Verify the repository in ${R20_FILE}` }),
    ],
    articleUserTurns: [makeBlock({ text: "stale article turn" })],
  }));
  assert.equal(res.userTurns, 2);
  assert.deepEqual(res.matched, [true]);
});

test("R21 item 1: neither DOM shape -> userTurns 0, matched false, empty preview", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${R20_FILE}`]);
  const res = runPageJs(js, makePostSubmitDocument({}));
  assert.equal(res.userTurns, 0);
  assert.deepEqual(res.matched, [false]);
  assert.equal(res.turnTextPreview, "");
});

test("R21 item 1: driver confirm on the new DOM succeeds; on an empty DOM it reports user_turn_not_rendered", async () => {
  const evaluatingCdp = (doc) => ({
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      return { result: { value: runPageJs(params.expression, doc) } };
    },
  });
  let fakeNow = 1000;
  const tick = { sleep: async () => { fakeNow += 500; }, now: () => fakeNow };

  const confirmed = await confirmAttachmentsPostSubmit(
    evaluatingCdp(makePostSubmitDocument({
      userBlocks: [makeBlock({ text: `Verify the repository in ${R20_FILE}` })],
    })),
    "sess-r21", chatgptAdapter, [`/tmp/${R20_FILE}`],
    { ...tick, baselineUserTurns: 0, timeoutMs: 10000, intervalMs: 500 },
  );
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.userTurns, 1);
  assert.deepEqual(confirmed.matched, [true]);

  fakeNow = 1000;
  const neverRendered = await confirmAttachmentsPostSubmit(
    evaluatingCdp(makePostSubmitDocument({})),
    "sess-r21", chatgptAdapter, [`/tmp/${R20_FILE}`],
    { ...tick, baselineUserTurns: 0, timeoutMs: 1000, intervalMs: 500 },
  );
  assert.equal(neverRendered.confirmed, false);
  assert.equal(neverRendered.reason, "user_turn_not_rendered");
  assert.equal(neverRendered.userTurns, 0);
});

// --- buildReadStateJs ------------------------------------------------------

test("R21 item 1: buildReadStateJs on the new DOM counts user + assistant turns via the sibling fallback", () => {
  const user1 = makeBlock({ text: "first prompt" });
  const asst1 = makeBlock({ text: "first answer" });
  const user2 = makeBlock({ text: "second prompt" });
  const asst2 = makeBlock({ text: "second answer, with the file list" });
  makeConversation([user1, asst1, user2, asst2]);
  const state = runReadState(makeStateDocument({ userBlocks: [user1, user2] }));
  assert.equal(state.userTurns, 2);
  assert.equal(state.answerTurns, 2);
  assert.equal(state.answerText, "second answer, with the file list");
});

test("R21 item 1: buildReadStateJs sibling fallback dedupes an assistant block seen from two user blocks", () => {
  // [user1, asst1, user2, asst2]: asst2 follows both user1 and user2 in
  // document order, so a naive union would count it twice; the Set must
  // keep it at one turn.
  const user1 = makeBlock({ text: "prompt one" });
  const asst1 = makeBlock({ text: "answer one" });
  const user2 = makeBlock({ text: "prompt two" });
  const asst2 = makeBlock({ text: "answer two" });
  makeConversation([user1, asst1, user2, asst2]);
  const state = runReadState(makeStateDocument({ userBlocks: [user1, user2] }));
  assert.equal(state.answerTurns, 2);
});

test("R21 item 1: buildReadStateJs sibling fallback skips empty siblings (action-bar chrome is not a turn)", () => {
  const user1 = makeBlock({ text: "prompt" });
  const emptyBar = makeBlock({ text: "   " });
  const asst1 = makeBlock({ text: "the answer" });
  makeConversation([user1, emptyBar, asst1]);
  const state = runReadState(makeStateDocument({ userBlocks: [user1] }));
  assert.equal(state.answerTurns, 1);
  assert.equal(state.answerText, "the answer");
});

test("R21 item 1: buildReadStateJs on the old DOM still counts via article", () => {
  const state = runReadState(makeStateDocument({
    articleUserTurns: [makeBlock({ text: "prompt" })],
    articleAssistantTurns: [makeBlock({ text: "legacy answer" })],
  }));
  assert.equal(state.userTurns, 1);
  assert.equal(state.answerTurns, 1);
  assert.equal(state.answerText, "legacy answer");
});

test("R21 item 1: buildReadStateJs h4 priority is unchanged (h4 wins over group blocks)", () => {
  const user1 = makeBlock({ text: "first prompt" });
  const asst1 = makeBlock({ text: "first answer" });
  const user2 = makeBlock({ text: "second prompt" });
  const asst2 = makeBlock({ text: "second answer" });
  makeConversation([user1, asst1, user2, asst2]);
  const state = runReadState(makeStateDocument({
    h4s: [makeH4("你说："), makeH4("ChatGPT 说：")],
    userBlocks: [user1, user2],
  }));
  assert.equal(state.userTurns, 1);
  assert.equal(state.answerTurns, 1);
});

test("R21 item 1: buildReadStateJs with no turns at all reports zeros and empty text", () => {
  const state = runReadState(makeStateDocument({}));
  assert.equal(state.userTurns, 0);
  assert.equal(state.answerTurns, 0);
  assert.equal(state.answerText, "");
});

// --- buildAnswerTextJs -----------------------------------------------------

test("R21 item 1: buildAnswerTextJs on the new DOM reads the last assistant sibling block", () => {
  const user1 = makeBlock({ text: "prompt" });
  const asst1 = makeBlock({ text: "the answer text" });
  makeConversation([user1, asst1]);
  const doc = makeStateDocument({ userBlocks: [user1] });
  assert.equal(runPageJs(chatgptAdapter.buildAnswerTextJs(), doc), "the answer text");
});

test("R21 item 1: buildAnswerTextJs on the old DOM still reads the article", () => {
  const doc = makeStateDocument({
    articleAssistantTurns: [makeBlock({ text: "legacy answer text" })],
  });
  assert.equal(runPageJs(chatgptAdapter.buildAnswerTextJs(), doc), "legacy answer text");
});

test("R21 item 1: buildAnswerTextJs with no assistant anywhere returns empty string", () => {
  const doc = makeStateDocument({ userBlocks: [makeBlock({ text: "prompt only" })] });
  assert.equal(runPageJs(chatgptAdapter.buildAnswerTextJs(), doc), "");
});
