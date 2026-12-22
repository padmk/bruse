// Runs the REPL in a worker thread so that the server can stop code that never yields (an endless loop) by
// terminating the worker. Messages: run, stop (the running call), reset.

import { parentPort as threadPort } from "node:worker_threads";
import { abandonPendingCalls } from "./browser-port.mjs";
import { Repl } from "./repl.mjs";

if (!threadPort) throw new Error("repl-worker.mjs runs in a worker thread that server.mjs starts");
const parentPort = threadPort;

/** @type {Repl | undefined} */
let repl;

// Agent code can leave promises unhandled (an un-awaited call that later fails) or throw from a timer
// callback; neither may end the worker, and the agent hears of it with the next output.
process.on("unhandledRejection", (reason) => {
  repl?.noteStrayError(reason);
  process.stderr.write(`[browser-control] Unhandled rejection: ${reason instanceof Error ? reason.stack : reason}\n`);
});
process.on("uncaughtException", (error) => {
  repl?.noteStrayError(error);
  process.stderr.write(`[browser-control] Uncaught exception in REPL code: ${error?.stack ?? error}\n`);
});

// Dynamic import support in the vm is flagged experimental; keep that notice out of the client's log.
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name !== "ExperimentalWarning") process.stderr.write(`${warning.stack ?? warning}\n`);
});

repl = new Repl();

parentPort.on("message", (message) => {
  if (message.type === "run") {
    // A failure of the REPL itself still answers the call, which would otherwise wait for its timeout.
    repl.run(message.code, message.timeoutMs, message.replyBy).then(
      (result) => parentPort.postMessage({ id: message.id, result }),
      (error) => parentPort.postMessage({ id: message.id, result: { content: [{ type: "text", text: `The REPL failed: ${error instanceof Error ? error.stack : error}` }], isError: true, timedOut: false } }),
    );
  } else if (message.type === "stop") {
    repl.stop();
    parentPort.postMessage({ id: message.id, result: null });
  } else if (message.type === "reset") {
    repl.reset();
    abandonPendingCalls("The REPL was reset");
    parentPort.postMessage({ id: message.id, result: null });
  }
});
