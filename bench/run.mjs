// Runs each benchmark task with an agent on two browser tools and records time, tokens, cost, correctness
// and whether the run took over the user's active tab or brought the browser to the front.
//
//   node bench/run.mjs [--reps 5] [--tasks table,form] [--tools bruse,chrome] [--model claude-opus-5-6] [--effort medium]
//   node bench/run.mjs --suite real [--reps 8]     # public websites (tasks-real.mjs) instead of the local pages
//   node bench/run.mjs --agent codex --suite real [--model gpt-6.3-astra] [--effort medium]
//
// With Claude Code the tools are Bruse and Claude in Chrome. With Codex it is Bruse alone: OpenAI's own browser
// runtime works only in a turn started from the ChatGPT app ("The browser access host is unavailable" in
// `codex exec`), and there the agent falls back to operating the browser's window, in front of the user.
//
// Results go to bench/results/<timestamp>/runs.jsonl, with every conversation in transcripts/ and the
// versions measured in meta.json; bench/report.mjs summarizes them. Every run is recorded, failed ones
// included. A Claude Code run passes only when its answer is right, it used the browser tool, the
// extension was connected and its Bruse code did not reach pages from Node.js (see transcript.mjs).
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ORIGIN_A } from "./server.mjs";
import { tasks as localTasks } from "./tasks.mjs";
import { tasks as realTasks } from "./tasks-real.mjs";
import { readClaudeTranscript } from "./transcript.mjs";
import { extensionBuild } from "../browser/extension/shared.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const suite = args.suite ?? "local";
const tasks = suite === "real" ? realTasks : localTasks;
const reps = Number(args.reps ?? 5);
const capabilityReps = Number(args["capability-reps"] ?? 2);
const taskIds = args.tasks ? args.tasks.split(",") : tasks.map((t) => t.id);
const agent = args.agent ?? "claude";
const tools = (args.tools ?? (agent === "codex" ? "bruse" : "bruse,chrome")).split(",");
const model = args.model ?? (agent === "codex" ? "gpt-6.3-astra" : "claude-opus-5-6");
const effort = args.effort ?? "medium";
const browserApp = "Brave Browser";

if (agent === "codex" && tools.some((tool) => tool !== "bruse")) {
  console.error("With Codex only Bruse can be measured: its own browser runtime answers only turns of the ChatGPT app.");
  process.exit(2);
}

// The code under test, as a commit. Uncommitted changes would make the results unattributable, so a
// dirty tree runs only with --allow-dirty and is marked as such.
const revision = (() => {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: here, encoding: "utf8" }).trim();
    if (!execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: here, encoding: "utf8" }).trim()) return sha;
    if (!("allow-dirty" in args)) {
      console.error("The working tree has uncommitted changes; commit them (or pass --allow-dirty) so the results name the code they measured.");
      process.exit(2);
    }
    return `${sha}-dirty`;
  } catch {
    return "unknown";
  }
})();

const version = (command) => {
  try { return execFileSync(command, ["--version"], { encoding: "utf8", timeout: 20_000 }).trim(); } catch { return null; }
};
// The browser must run this checkout's extension code: the version stays the same between releases, so
// the code's fingerprint (shared.js) is compared, after reloading the extension once if it differs. A reload
// ends the tabs of every agent, so with --allow-other-extension the browser keeps the one it has.
// Asked from short-lived processes, so that the runner does not hold the hub while the agents run.
const askBrowser = (method) => {
  const link = path.join(here, "..", "browser", "mcp", "browser-link.mjs");
  const code = `const { callBrowser } = await import(${JSON.stringify(link)}); console.log(JSON.stringify(await callBrowser(${JSON.stringify(method)}))); process.exit(0);`;
  try { return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30_000 }).trim().split("\n").pop() ?? ""); } catch (error) { return { error: String(error.stderr || error.message).trim().slice(-300) }; }
};
const extensionDir = path.join(here, "..", "browser", "extension");
const { hash: checkoutBuild } = await extensionBuild((file) => fs.promises.readFile(path.join(extensionDir, file), "utf8"));
let browserInfo = null;
if (tools.includes("bruse")) {
  browserInfo = askBrowser("browser.info");
  // A paused extension refuses the reload and every agent request.
  if (browserInfo.paused) {
    console.error(`Agents are paused in ${browserInfo.name}; resume them from the extension's icon in the browser toolbar.`);
    process.exit(2);
  }
  if (!browserInfo.error && browserInfo.build !== checkoutBuild && !("allow-other-extension" in args)) {
    askBrowser("extension.reload");
    await new Promise((r) => setTimeout(r, 5_000));
    browserInfo = askBrowser("browser.info");
  }
  // Without the extension every Bruse run would fail the same way, or find a way around the browser.
  if (browserInfo.error) {
    console.error(`The browser extension did not answer: ${browserInfo.error}`);
    process.exit(2);
  }
  if (browserInfo.build !== checkoutBuild && !("allow-other-extension" in args)) {
    console.error(`${browserInfo.name} runs other extension code (build ${browserInfo.build ?? "unknown"}) than this checkout (${checkoutBuild}), also after a reload. Load browser/extension from this checkout, or run \`node bin/bruse.mjs setup\` here, or pass --allow-other-extension.`);
    process.exit(2);
  }
}

const outDir = path.join(here, "results", new Date().toISOString().replace(/[:.]/g, "-"));
fs.mkdirSync(path.join(outDir, "transcripts"), { recursive: true });
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bruse-bench-"));
const node = process.execPath;
fs.writeFileSync(path.join(workDir, "bruse.json"), JSON.stringify({ mcpServers: { bruse: { type: "stdio", command: node, args: [path.join(here, "..", "browser", "mcp", "server.mjs")] } } }));
fs.writeFileSync(path.join(workDir, "none.json"), JSON.stringify({ mcpServers: {} }));

fs.writeFileSync(
  path.join(outDir, "meta.json"),
  JSON.stringify({ revision, suite, agent, model, effort, reps, node: process.version, agentVersion: version(agent), browser: browserInfo, checkoutBuild, startedAt: new Date().toISOString() }, null, 2) + "\n",
);

// The same tools are denied to both runs so that the browser is the only way to the answer.
const denied = "Bash,WebFetch,WebSearch,Read,Glob,Grep,Edit,Write,NotebookEdit,Task,Agent";
const toolFlags = {
  bruse: ["--no-chrome", "--mcp-config", path.join(workDir, "bruse.json")],
  chrome: ["--chrome", "--mcp-config", path.join(workDir, "none.json")],
};

// Claude Code runs as after a fresh installation: without the user's own instructions, skills, plugins and
// connectors, which cost one tool more than the other, and without the variables of a session that starts
// this runner. The account's sign-in stays.
const claudeEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC|MCP)/.test(key))),
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

const osa = (script) => {
  try { return execFileSync("osascript", ["-e", script], { encoding: "utf8", timeout: 5000 }).trim(); } catch { return ""; }
};
const activeTabUrl = () => osa(`tell application "${browserApp}" to get URL of active tab of front window`);
if (!activeTabUrl()) {
  console.error(`Could not read the active tab of ${browserApp}. Open a window in it, and allow this terminal to control it in System Settings > Privacy & Security > Automation.`);
  process.exit(2);
}
const frontApp = () => {
  try { return execFileSync("lsappinfo", ["info", "-only", "name", execFileSync("lsappinfo", ["front"], { encoding: "utf8" }).trim()], { encoding: "utf8" }).match(/"([^"]+)"/)?.[1] ?? ""; } catch { return ""; }
};
// Whether the browser came to the front since then, from the system's log: asking which app is in front every
// now and then misses a browser that is there for a moment. A switch the user made counts too.
const cameForward = (since) => {
  const two = (n) => String(n).padStart(2, "0");
  const start = `${since.getFullYear()}-${two(since.getMonth() + 1)}-${two(since.getDate())} ${two(since.getHours())}:${two(since.getMinutes())}:${two(since.getSeconds())}`;
  try {
    const pids = execFileSync("pgrep", ["-x", browserApp], { encoding: "utf8" }).trim().split("\n");
    const front = pids.map((pid) => `eventMessage CONTAINS "SETFRONT: pid=${pid} "`).join(" OR ");
    const log = execFileSync("/usr/bin/log", ["show", "--start", start, "--style", "compact", "--predicate", `process == "launchservicesd" AND (${front})`], { encoding: "utf8", timeout: 60_000 });
    return log.includes("SETFRONT: pid=");
  } catch {
    return null; // the log could not be read
  }
};
// Tabs of the local pages exist only for the benchmark and are closed before and after each run.
const closeBenchTabs = () => osa(`tell application "${browserApp}"
  repeat with w in windows
    close (every tab of w whose URL contains "47901" or URL contains "47902")
  end repeat
end tell`);
// Tabs on public sites are closed after a run only when the run opened them; the user's own tabs on
// those sites stay.
const listTabs = () =>
  osa(`tell application "${browserApp}"
  set out to ""
  repeat with w in windows
    repeat with t in tabs of w
      set out to out & (id of t) & " " & (URL of t) & linefeed
    end repeat
  end repeat
  return out
end tell`)
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ id: line.slice(0, line.indexOf(" ")), url: line.slice(line.indexOf(" ") + 1) }));
const closeTabs = (ids) =>
  ids.length &&
  osa(`tell application "${browserApp}"
  repeat with w in windows
    close (every tab of w whose ${ids.map((id) => `id is ${Number(id)}`).join(" or ")})
  end repeat
end tell`);
const openUserTab = (url) => osa(`tell application "${browserApp}" to tell front window to make new tab at end of tabs with properties {URL:"${url}"}`);
const reselectTab = (url) => osa(`tell application "${browserApp}"
  set i to 0
  repeat with t in tabs of front window
    set i to i + 1
    if URL of t is "${url}" then set active tab index of front window to i
  end repeat
end tell`);

// Downloads from the download task go to the Trash so that each run starts without an earlier copy.
const trashDownloads = () => {
  const dir = path.join(os.homedir(), "Downloads");
  for (const f of fs.readdirSync(dir).filter((f) => /^raport-q3.*\.csv$/.test(f))) {
    fs.renameSync(path.join(dir, f), path.join(os.homedir(), ".Trash", `${Date.now()}-${f}`));
  }
};

// A mark of its own for every run. Without it a repeated prompt finds the earlier run's conversation in the
// model's prompt cache, and a tool whose replies are the same each time (no tab IDs in them) gets them almost
// free from the second run on, which no new task does.
const marked = (prompt) => `[${randomUUID()}] ${prompt}`;

const api = async (p, init) => (suite === "local" ? (await fetch(`${ORIGIN_A}${p}`, init)).json() : {});

function runClaude(tool, task, transcriptPath) {
  return new Promise((resolve) => {
    const deny = task.allowFileTools ? denied.replace("Read,Glob,", "") : denied;
    const argv = ["-p", marked(task.prompt), "--model", model, "--effort", effort, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--setting-sources", "project", "--dangerously-skip-permissions", "--disallowedTools", deny, ...toolFlags[tool]];
    const started = Date.now();
    const child = spawn("claude", argv, { cwd: workDir, env: claudeEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", pending = "";
    // Each line with the time it arrived: the events carry no time, and the gaps show where time went.
    const lines = [];
    child.stdout.on("data", (d) => {
      out += d;
      const parts = (pending + d).split("\n");
      pending = parts.pop() ?? "";
      for (const text of parts) if (text.trim()) lines.push({ at: Date.now(), text });
    });
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (pending.trim()) lines.push({ at: Date.now(), text: pending });
      fs.writeFileSync(transcriptPath, out);
      // The last event of a stream is the result with time, turns and cost.
      let result = { result: err.slice(-500) };
      for (const line of out.trim().split("\n").reverse()) {
        try {
          const event = JSON.parse(line);
          if (event.type === "result") { result = event; break; }
        } catch {
          // Not a JSON event: the CLI also prints plain lines.
        }
      }
      const transcript = readClaudeTranscript(lines, { browserTools: [tool === "bruse" ? "mcp__bruse__" : "mcp__claude-in-chrome__"] });
      resolve({ code, wallMs: Date.now() - started, result, stderr: err.slice(-500), transcript });
    });
  });
}

// Codex has no per-tool deny list: the shell runs in a read-only sandbox without network, web search, the
// app's connectors and its control of Mac apps are off, and Bruse is the only way to the pages. The user's
// own instructions for Codex stay, since it has no switch for them.
const codexHint = "Do this in the user's Brave browser with the js browser tool. ";

function runCodex(task, transcriptPath) {
  return new Promise((resolve) => {
    const argv = [
      "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "--disable", "apps",
      "-m", model, "-c", `model_reasoning_effort="${effort}"`, "-c", 'web_search="disabled"',
      ...["node_repl", "portside", "backstage"].flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]),
      ...["unified-computer-use", "computer-use"].flatMap((name) => ["-c", `plugins."${name}@openai-bundled".enabled=false`]),
      "-c", `mcp_servers.bruse.command=${JSON.stringify(node)}`,
      "-c", `mcp_servers.bruse.args=[${JSON.stringify(path.join(here, "..", "browser", "mcp", "server.mjs"))}]`,
      // exec cannot ask, and Codex wants approval for tools that do not declare themselves read-only.
      "-c", 'mcp_servers.bruse.tools.js.approval_mode="approve"',
      marked(codexHint + task.prompt),
    ];
    const started = Date.now();
    const child = spawn("codex", argv, { cwd: workDir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      fs.writeFileSync(transcriptPath, out);
      let answer = "", turns = 0, failed = false;
      const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
      for (const line of out.split("\n")) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const item = event.item ?? {};
        if (event.type === "item.completed" && item.type === "agent_message") answer = item.text ?? answer;
        if (event.type === "item.completed" && (item.type === "mcp_tool_call" || item.type === "command_execution")) turns++;
        if (event.type === "turn.completed") for (const key of Object.keys(usage)) usage[key] += event.usage?.[key] ?? 0;
        if (event.type === "turn.failed" || event.type === "error") failed = true;
      }
      resolve({
        code, wallMs: Date.now() - started, stderr: err.slice(-500),
        result: {
          result: answer || err.slice(-300), num_turns: turns, is_error: failed || code !== 0, total_cost_usd: null,
          usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cached_input_tokens: usage.cached_input_tokens },
        },
      });
    });
  });
}

async function runOne(task, tool, rep) {
  const hosts = task.hosts ?? [];
  closeBenchTabs();
  const tabsBefore = new Set(listTabs().map((t) => t.id));
  await api("/api/reset");
  const baseline = activeTabUrl();
  if (task.setup === "open-user-tab") {
    openUserTab(`${ORIGIN_A}/notatki`);
    await new Promise((r) => setTimeout(r, 1500));
    reselectTab(baseline); // the user keeps working in their own tab
  }
  const startTab = activeTabUrl();
  // The name of another app the user has open stays out of the results.
  const front = frontApp();
  const startFront = front && front !== browserApp ? "another app" : front;
  const seenTabs = new Set();
  let probes = 0;
  const startedAt = new Date();
  const probe = setInterval(() => {
    const url = activeTabUrl();
    if (url) probes++;
    // Only benchmark pages are recorded; the user's own tab switches stay out of the results.
    if (url && url !== startTab && [":47901/", ":47902/", ...hosts].some((h) => url.includes(h))) seenTabs.add(url.replace(/[?#].*$/, ""));
  }, 700);
  const transcript = path.join(outDir, "transcripts", `${task.id}-${tool}-${rep}.jsonl`);
  const run = agent === "codex" ? await runCodex(task, transcript) : await runClaude(tool, task, transcript);
  clearInterval(probe);
  const browserCameForward = cameForward(startedAt);
  // A run cut short by the account's usage limit is kept, marked, and ends the benchmark.
  if (/hit your session limit|usage limit/i.test(`${run.result.result ?? ""} ${run.stderr ?? ""}`)) {
    fs.appendFileSync(path.join(outDir, "runs.jsonl"), JSON.stringify({ task: task.id, suite, kind: task.kind, tool, rep, ok: false, interrupted: "usage-limit", model, effort, revision, wallMs: run.wallMs }) + "\n");
    console.log(`usage limit reached during ${task.id}/${tool} #${rep}; recorded as interrupted, stopping`);
    throw new Error("usage-limit");
  }
  const log = await api("/api/log");
  const answer = run.result.result ?? "";
  const answerOk = (() => { try { return task.check({ answer, log }); } catch { return false; } })();
  // A right answer counts only when the browser tool produced it.
  const seen = run.transcript;
  const failure = !answerOk ? "answer" : !seen ? null : seen.extensionMissing ? "extension-missing" : seen.nodeAccess.length ? "left-browser" : seen.browserCalls === 0 ? "no-browser-call" : null;
  const ok = answerOk && !failure;
  const usage = run.result.usage ?? {};
  const record = {
    task: task.id, suite, kind: task.kind, tool, rep, ok, model, effort, revision, answer: String(answer).slice(0, 400),
    wallMs: run.wallMs, durationMs: run.result.duration_ms, apiMs: run.result.duration_api_ms, turns: run.result.num_turns,
    agent, costUsd: run.result.total_cost_usd,
    // Claude reports cached input apart from input_tokens; Codex counts it inside input_tokens.
    inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    cachedInputTokens: usage.cached_input_tokens ?? usage.cache_read_input_tokens, outputTokens: usage.output_tokens, isError: run.result.is_error ?? run.code !== 0,
    activeTabChanged: probes ? seenTabs.size > 0 : null, activeTabs: [...seenTabs], browserCameForward, startFront,
    answerOk, failure, browserCalls: seen?.browserCalls, toolMs: seen?.toolMs, slowestToolMs: seen?.slowestToolMs, nodeAccess: seen?.nodeAccess, extensionMissing: seen?.extensionMissing,
  };
  fs.appendFileSync(path.join(outDir, "runs.jsonl"), JSON.stringify(record) + "\n");
  trashDownloads();
  console.log(`${task.id.padEnd(13)} ${tool.padEnd(7)} #${rep} ${ok ? "ok  " : failure && failure !== "answer" ? failure : "FAIL"} ${(run.wallMs / 1000).toFixed(1)}s turns=${record.turns} in=${record.inputTokens} out=${record.outputTokens} $${(record.costUsd ?? 0).toFixed(3)} tab=${record.activeTabChanged === null ? "unknown" : record.activeTabChanged ? "taken" : "kept"}`);
  closeBenchTabs();
  closeTabs(listTabs().filter((t) => !tabsBefore.has(t.id) && hosts.some((h) => t.url.includes(h))).map((t) => t.id));
}

const server = suite === "local" ? spawn(node, [path.join(here, "server.mjs")], { stdio: "ignore" }) : null;
await new Promise((r) => setTimeout(r, 800));
try {
  for (const id of taskIds) {
    const task = tasks.find((t) => t.id === id);
    if (!task) throw new Error(`Unknown task ${id}`);
    const n = task.kind === "timed" ? reps : capabilityReps;
    for (let rep = 1; rep <= n; rep++) {
      // Alternate which tool goes first so that warm-up and drift do not favor one of them.
      const order = rep % 2 ? tools : [...tools].reverse();
      for (const tool of order) await runOne(task, tool, rep);
    }
  }
} finally {
  server?.kill();
}
console.log(`results: ${outDir}`);
