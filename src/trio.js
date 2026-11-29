// R43/item 1 (N4 trio) — side-by-side comparison of a trio run.
//
// Pure logic only: no browser, no broker, no prompt text. The comparison
// file (<runDir>/comparison.md) records which provider returned first and
// the content-difference points between the two answers; the answers
// themselves stay in <runDir>/<provider>/response.md. Only a prompt
// SHA-256 is recorded here, never the prompt text.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const TRIO_DIFF_EXAMPLE_LIMIT = 10;
export const TRIO_DIFF_EXAMPLE_MAX_CHARS = 160;

function countWords(text) {
  return String(text ?? "").split(/\s+/).filter(Boolean).length;
}

function countChars(text) {
  return [...String(text ?? "")].length;
}

function normalizedLines(text) {
  const seen = new Set();
  const lines = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return { lines, set: seen };
}

function truncateLine(line) {
  return line.length > TRIO_DIFF_EXAMPLE_MAX_CHARS
    ? `${line.slice(0, TRIO_DIFF_EXAMPLE_MAX_CHARS)}...`
    : line;
}

function textStats(text) {
  const { lines } = normalizedLines(text);
  return { chars: countChars(text), lines: lines.length, words: countWords(text) };
}

// Content-difference points between the two answers, from normalized
// non-empty lines (trimmed, de-duplicated, order-preserving). Pure and
// deterministic: no provider call, no prompt text involved.
export function trioDiffPoints(chatgptText, geminiText) {
  const a = normalizedLines(chatgptText);
  const b = normalizedLines(geminiText);
  const onlyChatgpt = a.lines.filter((line) => !b.set.has(line));
  const onlyGemini = b.lines.filter((line) => !a.set.has(line));
  const sharedLines = a.lines.filter((line) => b.set.has(line)).length;
  return {
    chatgpt: textStats(chatgptText),
    gemini: textStats(geminiText),
    sharedLines,
    onlyChatgptLines: onlyChatgpt.length,
    onlyGeminiLines: onlyGemini.length,
    onlyChatgptExamples: onlyChatgpt.slice(0, TRIO_DIFF_EXAMPLE_LIMIT).map(truncateLine),
    onlyGeminiExamples: onlyGemini.slice(0, TRIO_DIFF_EXAMPLE_LIMIT).map(truncateLine),
    identical: onlyChatgpt.length === 0 && onlyGemini.length === 0,
  };
}

function firstReturned(results) {
  const finished = (results ?? [])
    .filter((result) => result?.status === "completed" && typeof result?.completedAt === "string" && result.completedAt)
    .map((result) => ({ provider: result.provider, completedAt: result.completedAt }))
    .sort((a, b) => (a.completedAt < b.completedAt ? -1 : a.completedAt > b.completedAt ? 1 : 0));
  if (!finished.length) return { firstReturned: null, firstReturnedAt: null, tie: false };
  const earliest = finished[0].completedAt;
  const tied = finished.filter((entry) => entry.completedAt === earliest);
  if (tied.length > 1) {
    return { firstReturned: null, firstReturnedAt: earliest, tie: true, tiedProviders: tied.map((entry) => entry.provider) };
  }
  return { firstReturned: finished[0].provider, firstReturnedAt: earliest, tie: false };
}

// Build the side-by-side comparison for a trio run. `results` are the
// fan-out envelopes (in-memory, with text); the returned markdown
// references the per-provider response.md files instead of duplicating
// the answers. Never includes the prompt text — only promptSha256.
export function buildTrioComparison({ parentTaskId, runId, runDir, promptSha256, state, results = [] } = {}) {
  const byProvider = new Map((results ?? []).map((result) => [result?.provider, result]));
  const chatgpt = byProvider.get("chatgpt") ?? null;
  const gemini = byProvider.get("gemini") ?? null;
  const order = firstReturned(results);
  const bothCompleted = chatgpt?.status === "completed" && gemini?.status === "completed";
  const differences = bothCompleted
    ? trioDiffPoints(chatgpt.text ?? "", gemini.text ?? "")
    : null;

  const rows = (results ?? []).map((result) => {
    const stats = result?.status === "completed" ? textStats(result.text ?? "") : null;
    return [
      result?.provider ?? "",
      result?.status ?? "",
      result?.requestId ?? "",
      result?.turnId ?? "",
      result?.resultPath ?? "",
      stats ? String(stats.chars) : "",
      stats ? String(stats.lines) : "",
      result?.completedAt ?? "",
    ];
  });

  const lines = [
    `# Trio comparison — ${runId}`,
    "",
    `- Parent task: ${parentTaskId}`,
    `- Run: ${runId} (${runDir})`,
    `- Prompt SHA-256: ${promptSha256}`,
    `- State: ${state}`,
    `- First returned: ${order.tie
      ? `tie at ${order.firstReturnedAt} (${(order.tiedProviders ?? []).join(", ")})`
      : order.firstReturned
        ? `${order.firstReturned} (${order.firstReturnedAt})`
        : "none completed"}`,
    "",
    "## Results",
    "",
    "| Provider | Status | Request ID | Task ID | Result file | Chars | Lines | Finished at |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row.join(" | ")} |`),
    "",
    "## Difference points",
    "",
  ];
  if (!bothCompleted) {
    for (const result of [chatgpt, gemini]) {
      if (!result) continue;
      if (result.status !== "completed") {
        lines.push(`- ${result.provider}: no answer to compare — ${result.status}${result.reason ? ` (${result.reason})` : ""}.`);
      }
    }
    if (!chatgpt && !gemini) lines.push("- No provider results to compare.");
  } else if (differences.identical) {
    lines.push("- The two answers contain the same non-empty lines (ignoring order, blank lines, and duplicates).");
    lines.push(`- ChatGPT: ${differences.chatgpt.chars} chars, ${differences.chatgpt.lines} lines, ${differences.chatgpt.words} words.`);
    lines.push(`- Gemini: ${differences.gemini.chars} chars, ${differences.gemini.lines} lines, ${differences.gemini.words} words.`);
  } else {
    lines.push(`- ChatGPT: ${differences.chatgpt.chars} chars, ${differences.chatgpt.lines} lines, ${differences.chatgpt.words} words.`);
    lines.push(`- Gemini: ${differences.gemini.chars} chars, ${differences.gemini.lines} lines, ${differences.gemini.words} words.`);
    lines.push(`- Shared lines: ${differences.sharedLines}; lines only in ChatGPT: ${differences.onlyChatgptLines}; lines only in Gemini: ${differences.onlyGeminiLines}.`);
    if (differences.onlyChatgptExamples.length) {
      lines.push(`- Lines only in ChatGPT (first ${differences.onlyChatgptExamples.length}):`);
      for (const example of differences.onlyChatgptExamples) lines.push(`  - ${example}`);
    }
    if (differences.onlyGeminiExamples.length) {
      lines.push(`- Lines only in Gemini (first ${differences.onlyGeminiExamples.length}):`);
      for (const example of differences.onlyGeminiExamples) lines.push(`  - ${example}`);
    }
  }
  lines.push("", "## Answers", "");
  for (const result of [chatgpt, gemini]) {
    if (!result) continue;
    lines.push(`- ${result.provider}: ${result.resultPath ?? "(no result file)"}`);
  }
  lines.push("");
  return {
    markdown: `${lines.join("\n")}`,
    summary: {
      firstReturned: order.firstReturned,
      firstReturnedAt: order.firstReturnedAt,
      tie: order.tie,
      ...(order.tiedProviders ? { tiedProviders: order.tiedProviders } : {}),
      differences,
    },
  };
}

export async function writeTrioComparison({ runDir, markdown } = {}) {
  if (!runDir) throw new Error("A trio run directory is required.");
  await mkdir(runDir, { recursive: true });
  const comparisonPath = path.join(runDir, "comparison.md");
  await writeFile(comparisonPath, `${markdown}`, { encoding: "utf8", mode: 0o600 });
  return { comparisonPath };
}
