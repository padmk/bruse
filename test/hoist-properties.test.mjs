// Generated code cells check what hoist.mjs promises for every cell, not one reported instance:
// - persistence: every top-level declaration (let, const, var, class, function) is readable in the next cell;
// - same values: each declared name holds what plain JavaScript gives it when the cell runs unrewritten;
// - nested scopes: names declared inside blocks and functions do not become globals.
// The oracle is the JavaScript engine running the original cell, so the expected values are not computed
// the way the rewrite computes them. Cases are seeded; a failure prints the seed and a shrunk cell.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { Worker } from "node:worker_threads";

const SEED = Number(process.env.HOIST_SEED ?? 0x5eed);
const CASES = Number(process.env.HOIST_CASES ?? 400);

// Globals the generated statements use, defined the same way in the oracle and in the REPL.
const SETUP = "var x = 1, obj = { return: 1, typeof: 1 }, arr = [1]; function f() { return 1 }";
// Summarizes a declared value comparably across realms.
const SUMMARY = `globalThis.S = (v) => typeof v === "function"
  ? (/^class/.test(Function.prototype.toString.call(v)) ? "class:" + v.v : v.constructor.name === "AsyncFunction" ? "async" : "fn:" + v())
  : typeof v + ":" + String(v);`;

function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Statements that declare nothing, ending the ways that decide whether a line break ends a statement.
const PLAIN = {
  postfix: "x++", postfixMinus: "x--", prefixSameLine: "++x", prefixAtLineEnd: "++\nx", typeofPrefix: "typeof ++\nx",
  awaitPrefix: "await ++\nx", voidPrefix: "void --\nx", keywordProperty: "obj.return++", keywordPropertyTypeof: "obj.typeof--",
  indexPostfix: "arr[0]++", parenPostfix: "(x)++", call: "f()", regex: "/a+/g.lastIndex", template: "`t${x\n}`",
  string: '"s"', notEqualNextLine: "x\n!= 0", commentBeforeStrictNotEqual: "x /* c\n */ !== 0",
  functionNameAfterComment: "y = function /* c\n */ g() { return 1 }", classExpression: "y = class {}",
  regexAfterDivision: "y = 8 / /,x/.source.length", bracketStart: "[x][0]", parenStart: "(x)", templateStart: "`t`",
};
// Declarations; N is replaced by fresh names, V by fresh values.
const DECLARE = {
  let: "let N = V", const: "const N = V", var: "var N = V", letBare: "let N", varBare: "var N",
  objectPattern: "const { k: N } = { k: V }", arrayPattern: "let [N] = [V]",
  mixedPatternFirst: "let [N] = [V], N = V, N", mixedObject: "var N, { k: N } = { k: V }, N = V",
  class: "class N { static v = V }", function: "function N() { return V }", asyncFunction: "async function N() { return V }",
  functionBodyNextLine: "let N = function ()\n{ return V }", templateNextLine: "let N = `${V\n}`", templateMiddleNextLine: "let [N] = `${V\n}-${V}`",
  regexInitializer: 'let [N] = 8 / /,x/.source.length + ""', lineBreakBeforeOperator: "let N = V\n != 0",
  prefixAtLineEndInPattern: "let [N] = [V], N = ++\nx", typeofPrefixInPattern: "const { k: N } = { k: V }, N = typeof ++\nx",
};
// Declarations in nested scopes; M is replaced by a fresh name that must not become a global.
const NESTED = {
  block: "{ let M = 1 }", ifBlock: "if (x) { const M = 2 }", iife: ";(() => { var M = 3 })()",
  forLet: "for (let M = 0; M < 1; M++) {}", tryBlock: "try { let M = 5 } catch {}", innerFunction: ";(function () { function M() {} })()",
  arrowBody: ";(() => { class M {} })()",
};
const SEPARATORS = { semicolon: ";", semicolonNewline: ";\n", newline: "\n", crlf: "\r\n", lineSeparator: " ", multilineComment: " /* c\n */ ", paragraphComment: " /* c  */ " };

function generate(next) {
  const pick = (table) => {
    const keys = Object.keys(table);
    const key = keys[Math.floor(next() * keys.length)];
    return [key, table[key]];
  };
  let counter = 0;
  const statements = [];
  const count = 1 + Math.floor(next() * 5);
  for (let i = 0; i < count; i++) {
    const roll = next();
    const [kind, template] = pick(roll < 0.45 ? DECLARE : roll < 0.8 ? PLAIN : NESTED);
    const names = [];
    const nested = [];
    const text = template
      .replace(/\bN\b/g, () => (names.push(`n${counter}`), `n${counter++}`))
      .replace(/\bM\b/g, () => {
        const name = `m${counter}`;
        if (!nested.includes(name)) nested.push(name);
        return name;
      })
      .replace(/\bV\b/g, () => String(100 + counter++));
    // One nested name per statement: the same M appears several times in one template.
    const fixed = nested.length ? text.replace(/\bm\d+\b/g, nested[0]) : text;
    // Known limit: the scanner reads "/" after a name as division, so a regular expression that starts a
    // statement on the line after a declaration without an initializer is misread. Such a statement
    // follows a ";" here.
    const separator = fixed.startsWith("/") ? ["semicolon", ";"] : pick(SEPARATORS);
    statements.push({ kind, text: fixed, names, nested: nested.slice(0, 1), separator });
  }
  return statements;
}

const source = (statements) => statements.map((s, i) => (i ? s.separator[1] : "") + s.text).join("");
const declared = (statements) => statements.flatMap((s) => s.names);
const nestedNames = (statements) => statements.flatMap((s) => s.nested);

// Runs the cell as plain JavaScript in the same async function shape the REPL uses.
async function oracle(statements) {
  const context = vm.createContext({});
  vm.runInContext(SETUP, context);
  vm.runInContext(SUMMARY, context);
  const report = `[${declared(statements).map((n) => `S(${n})`).join(", ")}]`;
  try {
    return { ok: true, values: await vm.runInContext(`(async () => {\n${source(statements)}\n;return ${report}\n})()`, context, { timeout: 1000 }) };
  } catch {
    return { ok: false };
  }
}

function startWorker(t) {
  const worker = new Worker(new URL("../browser/mcp/repl-worker.mjs", import.meta.url), { workerData: { sessionId: "hoist-properties" } });
  t.after(() => worker.terminate());
  const waiting = new Map();
  worker.on("message", (message) => {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let id = 0;
  const send = (message) =>
    new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => reject(new Error(`No worker reply to ${message.type}`)), 5000);
      waiting.set(requestId, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      worker.postMessage({ ...message, id: requestId });
    });
  const run = async (code) => {
    const reply = await send({ type: "run", code, timeoutMs: 2000 });
    return { isError: reply.result.isError, text: reply.result.content.map((item) => item.text).join("\n") };
  };
  return { run, reset: () => send({ type: "reset" }) };
}

// Returns a description of the broken guarantee, or null when the REPL agrees with the oracle.
async function check(repl, statements) {
  const expected = await oracle(statements);
  if (!expected.ok) return { skipped: true };
  await repl.reset();
  await repl.run(SETUP);
  await repl.run(SUMMARY);
  const ran = await repl.run(source(statements));
  if (ran.isError) return { failure: `same values: the rewritten cell failed where plain JavaScript runs:\n${ran.text}` };
  const names = declared(statements);
  const nested = nestedNames(statements);
  const read = await repl.run(
    `nodeRepl.write(JSON.stringify([[${names.map((n) => `typeof ${n} === "undefined" && !(${JSON.stringify(n)} in globalThis) ? "missing" : S(${n})`).join(", ")}], [${nested.map((m) => `${JSON.stringify(m)} in globalThis`).join(", ")}]]))`,
  );
  if (read.isError) return { failure: `persistence: reading the declared names failed:\n${read.text}` };
  const [values, leaked] = JSON.parse(read.text);
  for (const [i, name] of names.entries()) {
    if (values[i] === "missing") return { failure: `persistence: ${name} did not persist to the next cell` };
    if (values[i] !== expected.values[i]) return { failure: `same values: ${name} is ${values[i]}, plain JavaScript gives ${expected.values[i]}` };
  }
  const leak = nested.find((_, i) => leaked[i]);
  if (leak) return { failure: `nested scopes: ${leak}, declared in a nested scope, became a global` };
  return {};
}

test("hoisting keeps every top-level declaration, its value and nested scopes for generated cells", async (t) => {
  const repl = startWorker(t);
  const next = random(SEED);
  const reached = new Set();
  let skipped = 0;
  for (let n = 0; n < CASES; n++) {
    let statements = generate(next);
    let result = await check(repl, statements);
    if (result.skipped) {
      skipped++;
      continue;
    }
    for (const s of statements) reached.add(s.kind).add(`separator:${s.separator[0]}`);
    if (!result.failure) continue;
    // Shrink: drop statements while the cell still fails.
    for (let i = statements.length - 1; i >= 0; i--) {
      const smaller = statements.filter((_, j) => j !== i);
      if (!smaller.length) continue;
      const smallerResult = await check(repl, smaller);
      if (smallerResult.failure) [statements, result] = [smaller, smallerResult];
    }
    assert.fail(`${result.failure}\nseed ${SEED}, case ${n}; minimal cell:\n${JSON.stringify(source(statements))}`);
  }
  // The generator must reach every statement kind and separator, not only easy cells.
  const all = [...Object.keys(PLAIN), ...Object.keys(DECLARE), ...Object.keys(NESTED), ...Object.keys(SEPARATORS).map((s) => `separator:${s}`)];
  assert.deepEqual(all.filter((kind) => !reached.has(kind)), [], "statement kinds and separators the generated cells never reached");
  t.diagnostic(`seed ${SEED}: ${CASES - skipped} cells checked, ${skipped} generated cells skipped as invalid JavaScript`);
  assert.ok(skipped < CASES / 2, `${skipped} of ${CASES} generated cells did not run as plain JavaScript`);
});
