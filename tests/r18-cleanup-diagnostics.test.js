import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deleteOneOffConversation } from "../src/engines/cdp-cleanup.js";

// Round 18, item 1 (coordinator integration): the adapter's delete
// diagnostics must pass through the cleanup layers into result.cleanup,
// otherwise the round-18 error distinction (delete_menu_not_opened vs
// delete_menu_item_not_found) is visible only as a reason code and the
// locating detail (button info, visible menu item texts) is lost.

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r18-cleanup-diag-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const CHATGPT_ONE_OFF = "https://chatgpt.com/c/one-off-1";

function fakeDelete(evalValue) {
  return {
    home: null, // set by caller
    provider: "chatgpt",
    conversationUrl: CHATGPT_ONE_OFF,
    recover: async () => ({ chrome: { port: 9222 } }),
    connect: async () => ({
      send: async (method) => {
        if (method === "Runtime.evaluate") return { result: { value: evalValue } };
        if (method === "Target.closeTarget") return {};
        throw new Error(`unexpected CDP ${method}`);
      },
      close: () => {},
    }),
    driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: {
      chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
    },
  };
}

test("r18: delete_menu_not_opened diagnostics reach result.cleanup", async () => {
  await withHome(async (home) => {
    const res = await deleteOneOffConversation({
      ...fakeDelete({
        success: false,
        reason: "delete_menu_not_opened",
        diagnostics: {
          detail: "按钮已点击但无可见菜单",
          menuButton: { tag: "BUTTON", ariaLabel: "聊天操作", text: "" },
          waitedMs: 5000,
        },
      }),
      home,
    });
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "delete_menu_not_opened");
    assert.equal(res.diagnostics.detail, "按钮已点击但无可见菜单");
    assert.equal(res.diagnostics.menuButton.ariaLabel, "聊天操作");
    assert.equal(res.diagnostics.waitedMs, 5000);
  });
});

test("r18: delete_menu_item_not_found diagnostics carry the visible menu item texts", async () => {
  await withHome(async (home) => {
    const res = await deleteOneOffConversation({
      ...fakeDelete({
        success: false,
        reason: "delete_menu_item_not_found",
        diagnostics: {
          menuItems: [["置顶 P", "重命名 R", "分享", "锁定", "移至项目", "归档 A"]],
        },
      }),
      home,
    });
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "delete_menu_item_not_found");
    assert.deepEqual(res.diagnostics.menuItems, [["置顶 P", "重命名 R", "分享", "锁定", "移至项目", "归档 A"]]);
  });
});

test("r18: a failure without diagnostics adds no diagnostics key", async () => {
  await withHome(async (home) => {
    const res = await deleteOneOffConversation({
      ...fakeDelete({ success: false, reason: "delete_eval_failed" }),
      home,
    });
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "delete_eval_failed");
    assert.equal("diagnostics" in res, false);
  });
});
