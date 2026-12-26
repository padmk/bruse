// Turns chats of the ChatGPT app into benchmark records: the app's built-in browser answers only in the app,
// so those runs are started by hand there and read afterwards from the session logs Codex keeps on this
// computer. A chat counts when it is one of the public-site tasks after a plain request for one of the tools:
//
//   Użyj Bruse. <task>
//   Zrób to we wbudowanej przeglądarce, nie używaj Bruse. <task>
//
// where <task> is the prompt of tasks-real.mjs without its closing rules and without "https://", which the
// app's composer turns into a link. Only what the records of run.mjs hold goes to the results.
//
//   node bench/chatgpt.mjs --since 2026-12-26T08:49:00Z --until 2026-12-26T09:05:00Z --revision v0.33.0
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { rules } from "./grading.mjs";
import { tasks } from "./tasks-real.mjs";
import { reachesNode } from "./transcript.mjs";

const REQUESTS = { bruse: "Użyj Bruse. ", "built-in": "Zrób to we wbudowanej przeglądarce, nie używaj Bruse. " };
// The MCP server behind each tool in the app.
const SERVERS = { bruse: "bruse", "built-in": "cua_repl" };

/**
 * The benchmark record of one chat, or null when it is not a run of the benchmark.
 * @param {string} log the lines of a session log
 */
export function readChat(log) {
  const events = log.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const payloads = events.map((event) => event.payload ?? {});
  const asked = payloads.filter((p) => p.type === "message" && p.role === "user").map((p) => String(p.content?.[0]?.text ?? "").trim());
  for (const [tool, request] of Object.entries(REQUESTS)) {
    const task = tasks.find(({ prompt }) => asked.includes(request + prompt.replace(rules, "").replaceAll("https://", "").trim()));
    const done = payloads.find((p) => p.type === "task_complete");
    if (!task || !done) continue;
    const items = payloads.filter((p) => p.type === "item_completed").map((p) => p.item);
    const calls = items.filter((item) => item.type === "McpToolCall" && item.server === SERVERS[tool]);
    const others = items.filter((item) => item.type === "McpToolCall" && Object.values(SERVERS).includes(item.server) && item.server !== SERVERS[tool]);
    const settings = events.find((event) => event.type === "turn_context")?.payload ?? {};
    const usage = payloads.filter((p) => p.type === "token_count" && p.info).at(-1)?.info.total_token_usage ?? {};
    const answer = String(done.last_agent_message ?? "");
    const answerOk = Boolean(task.check({ answer }));
    const left = calls.some((call) => reachesNode(String(call.arguments?.code ?? ""))) || items.some((item) => item.type === "WebSearch" || (item.type === "CommandExecution" && /curl|wget|https?:/.test(String(item.command))));
    const failure = !answerOk ? "answer" : others.length ? "other-browser" : left ? "left-browser" : !calls.length ? "no-browser-call" : null;
    return {
      startedAt: events[0].timestamp, task: task.id, suite: "real", kind: task.kind, tool, ok: answerOk && !failure, model: settings.model, effort: settings.effort,
      answer, wallMs: done.duration_ms, turns: items.filter((item) => item.type === "McpToolCall" || item.type === "CommandExecution").length, agent: "chatgpt-app", costUsd: null,
      inputTokens: usage.input_tokens, cachedInputTokens: usage.cached_input_tokens, outputTokens: usage.output_tokens, browserCalls: calls.length,
      toolMs: Math.round(calls.reduce((sum, { duration }) => sum + (duration ? duration.secs * 1000 + duration.nanos / 1e6 : 0), 0)), answerOk, failure,
    };
  }
  return null;
}

function main() {
  const { values } = parseArgs({ options: { since: { type: "string" }, until: { type: "string" }, revision: { type: "string" } } });
  if (!values.since || !values.revision) {
    console.error("Usage: node bench/chatgpt.mjs --since <ISO time> [--until <ISO time>] --revision <commit of the Bruse in use>");
    process.exit(2);
  }
  const since = new Date(values.since).toISOString();
  const until = values.until ? new Date(values.until).toISOString() : new Date().toISOString();
  const revision = execFileSync("git", ["rev-parse", `${values.revision}^{commit}`], { cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: "utf8" }).trim();
  const sessions = path.join(process.env.CODEX_HOME || path.join(homedir(), ".codex"), "sessions");
  const files = fs.readdirSync(sessions, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".jsonl")).map((file) => path.join(sessions, file));
  const chats = files.filter((file) => fs.statSync(file).mtime.toISOString() >= since).flatMap((file) => {
    // A chat under way can end in half a line; the runs are over when this reads them.
    const log = fs.readFileSync(file, "utf8");
    const startedAt = log.slice(0, 200).match(/"timestamp":"([^"]+)"/)?.[1] ?? "";
    const run = startedAt >= since && startedAt <= until ? readChat(log) : null;
    return run ? [{ run, version: log.match(/"cli_version":"([^"]+)"/)?.[1] }] : [];
  }).sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt));
  if (!chats.length) {
    console.error("No benchmark chat in that time.");
    process.exit(1);
  }
  const counts = new Map();
  const lines = chats.map(({ run: { startedAt, ...run } }) => {
    const key = `${run.task} ${run.tool}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return JSON.stringify({ ...run, rep: counts.get(key), revision });
  });
  const first = chats[0];
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "results", first.run.startedAt.replace(/[:.]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "runs.jsonl"), `${lines.join("\n")}\n`);
  const meta = { revision, suite: "real", agent: "chatgpt-app", model: first.run.model, effort: first.run.effort, reps: Math.max(...counts.values()), agentVersion: first.version, startedAt: first.run.startedAt };
  fs.writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  console.log(`${lines.length} runs written to ${dir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
