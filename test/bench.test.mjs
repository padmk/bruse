// What the benchmark's own code makes of an answer and of a conversation. No browser is needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { onlyNumber, tokensIn } from "../bench/grading.mjs";
import { readClaudeTranscript } from "../bench/transcript.mjs";

test("thousands written with a space are one number, the end of a date before them is not part of it", () => {
  assert.deepEqual(tokensIn("1 022 km, 12\u00a0345\u00a0678 and 2026-09 201 447,90"), ["1022", "12345678", "2026", "09", "201447,90"]);
  assert.equal(onlyNumber("2026-09 201 447,90", 201447.9, { tolerance: 0.005, restated: "2026-09" }), true);
  assert.equal(onlyNumber("2026-09\n201 447,90", 201447.9, { tolerance: 0.005, restated: "2026-09" }), true);
  assert.equal(onlyNumber("1 022", 1022), true);
});

test("the time in the browser tool counts its own calls, and calls made at once only once", () => {
  const use = (id, name) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });
  const result = (id) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "done" }] } });
  const lines = [
    { at: 0, text: use("read", "Read") }, { at: 900, text: result("read") },
    { at: 1_000, text: use("a", "mcp__bruse__js") }, { at: 1_100, text: use("b", "mcp__bruse__js") },
    { at: 1_500, text: result("a") }, { at: 1_600, text: result("b") },
  ];
  const { browserCalls, toolMs, slowestToolMs } = readClaudeTranscript(lines, { browserTools: ["mcp__bruse__"] });
  assert.deepEqual({ browserCalls, toolMs, slowestToolMs }, { browserCalls: 2, toolMs: 600, slowestToolMs: 500 });
});
