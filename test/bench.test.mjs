// What the benchmark's own code makes of an answer and of a conversation. No browser is needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { onlyNumber, tokensIn } from "../bench/grading.mjs";
import { readChat } from "../bench/chatgpt.mjs";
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

test("a chat of the ChatGPT app counts only with the asked tool, a right answer and the browser", () => {
  const chat = ({ request = "Użyj Bruse. ", server = "bruse", code = "await tab.getAXState()", answer = "1022" } = {}) => [
    { timestamp: "2026-12-26T08:00:00Z", type: "session_meta", payload: {} },
    { type: "turn_context", payload: { model: "m", effort: "low" } },
    { payload: { type: "message", role: "user", content: [{ text: `${request}Otwórz pl.wikipedia.org, użyj wyszukiwarki na stronie, aby znaleźć artykuł o rzece Wiśle, i podaj jej długość w kilometrach według infoboksu. Odpowiedz tylko liczbą.\n` }] } },
    { payload: { type: "item_completed", item: { type: "McpToolCall", server, arguments: { code }, duration: { secs: 1, nanos: 500_000_000 } } } },
    { payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 2 } } } },
    { payload: { type: "task_complete", last_agent_message: answer, duration_ms: 9_000 } },
  ].map((event) => JSON.stringify(event)).join("\n");
  const right = readChat(chat());
  assert.deepEqual([right?.task, right?.tool, right?.ok, right?.wallMs, right?.toolMs, right?.inputTokens], ["wiki-search", "bruse", true, 9_000, 1_500, 10]);
  assert.equal(readChat(chat({ answer: "1047" }))?.failure, "answer");
  assert.equal(readChat(chat({ code: "await fetch('https://pl.wikipedia.org')" }))?.failure, "left-browser");
  assert.equal(readChat(chat({ server: "cua_repl" }))?.failure, "other-browser");
  assert.equal(readChat(chat({ server: "backstage" }))?.failure, "no-browser-call");
  const builtIn = "Zrób to we wbudowanej przeglądarce, nie używaj Bruse. ";
  assert.deepEqual([readChat(chat({ request: builtIn, server: "cua_repl" }))?.tool, readChat(chat({ request: builtIn, server: "cua_repl" }))?.ok], ["built-in", true]);
  assert.equal(readChat(chat({ request: "Otwórz " })), null);
});
