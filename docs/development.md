# Development

## Layout

```text
native host ──private pipes──▶ extension (pairing secret)
MCP server (hub) ◀──WebSocket 127.0.0.1:47615──▶ extension ──chrome.debugger / chrome.tabs──▶ tabs
   ▲
   └── other MCP servers (one per agent session) connect to the hub as clients
```

- `browser/extension/`: MV3 extension, a thin executor. `hub-connection.js` holds the WebSocket to the
  hub in the service worker and retries twice a second, so it connects within moments of a session
  starting, and drops a connection that does not open within 15 s. An extension API call every 20 s
  keeps the browser from stopping the worker as idle, and an alarm every 30 s starts a stopped worker
  again. The connection stays out of an offscreen
  document on purpose: when the extension's process dies, Chromium marks an extension with an offscreen
  document as crashed and runs none of its code until it is reloaded, while it restarts a lone service
  worker on its next event. `service-worker.js` checks each request with `guard.js` (web pages only,
  no raw DevTools commands beyond the tab) and handles tab lifecycle, browser management, history and
  downloads. `cdp.js` relays DevTools Protocol commands through `chrome.debugger`, including the
  sessions of cross-origin frames (`frame-sessions.js` remembers which frame and tab each belongs to), and
  tracks dialogs, console output and requests. A tab idle for two minutes loses its debugger but keeps
  those records and the agent's emulation settings for the next attach. `sessions.js` keeps the tabs
  of all agent sessions in one tab group per window. `tab-metadata.js` uses the session queue for names, marks
  and handoff requests. Writes check that the tab still exists before and after saving. At startup
  the worker reconciles stored entries against open tabs. Only the popup can acknowledge a pending request, with its ID and current origin.
  While open, `popup.js` receives the verified connection state and pairing status over a popup-only runtime port.
  It reads tab access, pause and handoffs from the same stores the worker uses. The [artwork guide](brand/README.md)
  covers the two icon masters, the popup states and how to regenerate the PNGs.
  `sessions.js` tracks tab ownership and closes unmarked tabs the user has not taken (`userTookTab` in
  `agent-state.js`: pinned, moved out of the group they were put in, or in front) when their session ends or the hub
  stops listing the session for a while. A tab group the browser refuses to change fails no call and is tried once more later. Every tab close passes `closeTab` in `cdp.js`, which refuses a
  pinned tab right before it goes; the `browser.manage` handler in `service-worker.js` refuses management
  calls that pin or unpin a tab, and those that would move, group or discard a pinned one. `downloads.js` pairs downloads with the tabs that started
  them, and `created-tabs.js` tells which tabs of a new window the window's creation opened. `shared.js` is the one owner of what the extension and the MCP server must agree on (hub
  port, the requests the extension takes and how each is checked, management method allow-list, which input counts as the agent's press and for how long,
  password manager element names, the unresponsive-page error, the extension code fingerprint that
  setup, doctor and the benchmark compare); it uses no browser or Node APIs beyond Web Crypto, so
  the MCP server imports it from the extension directory. `browser/package.json` marks the `.js`
  files as ES modules for Node; installed copies of `browser/` include it.
- `bench/`: benchmark against Claude in Chrome on local task pages (`tasks.mjs`) and public websites
  (`tasks-real.mjs`), with one grading rule (`grading.mjs`) and the conversation checks that decide
  whether the browser produced an answer (`transcript.mjs`), plus a prompt injection test
  (`injection.mjs`); see `bench/README.md`.
- `installer/`: `install.mjs` (the installer), `Install.command` (its double-click entry point on macOS,
  which finds Node.js), `agent-instructions.md` (installation steps for an agent, shipped as the
  package's `AGENTS.md` with a `CLAUDE.md` that imports it), `clients.mjs` (clients with JSON settings,
  including Claude Code) and `package.mjs` (builds the zip package, with every other installer module, and points the README's
  links and images to files the package leaves out at the release's tag in the repository).
- `browser/native-host/pairing.mjs`: one framed native request, retrieving or creating the private
  pairing secret through `secret.mjs`, which setup also calls. `installer/native-host.mjs` writes browser manifests and a launcher in the stable
  installed copy, using the same stable Node path as MCP registration. The extension manifest key
  pins `dcebpfjehgpkddgcdaipjemnndbdpmpc`, the ID used in `allowed_origins`. Native host manifests live outside versioned Homebrew paths.
- `browser/mcp/`: MCP stdio server, no dependencies.
  - `server.mjs`: the `js` and `js_reset` tools. It runs the REPL in a worker thread (`repl-worker.mjs`).
    A call that times out or that the client cancels (`notifications/cancelled`) is stopped inside the
    worker, which keeps the REPL's variables: the cell's browser calls stay unanswered, now and later, and
    its timers no longer fire (`stop()` in `repl.mjs`). A worker that does not confirm in time (an endless
    loop) or crashed is replaced. Either way nothing the call left running can act on a page later.
    Each worker has a generation, which the
    server sends with every request it relays from that worker. After a stop, reset or replacement it moves
    the generation on and sends `session.cancel` with it, which aborts the session's requests of earlier
    generations still in flight in the extension (`browser/extension/requests.js`): each is refused at
    its next check before an effect (`requireAgentEffect` in `access.js`, the debugger gate in `cdp.js`).
    Then it releases the keys and mouse buttons the stopped code held; the server's own requests carry no
    generation, so no later cancel stops those releases. The browser connection stays in the main
    thread and survives the replacement; the worker reaches it through `browser-port.mjs`. The worker's
    standard output is piped to the server's standard error, because the server's own carries the protocol.
  - `repl.mjs`: the persistent REPL; `hoist.mjs`: turns top-level declarations of a cell into globals so
    they persist and can be redeclared.
  - `lines.mjs`: splits the MCP stream into messages at newlines only, since JSON may hold U+2028 and
    U+2029, which `node:readline` takes for line ends.
  - `update-notice.mjs`: tells the agent once per session when the folder setup copied from (recorded
    in the installed copy's `update-source.json`; Homebrew's stable opt path, from `INSTALL_SOURCE`)
    holds another version, as after `brew upgrade bruse` without `bruse setup`.
  - `focus-guard.mjs`: gives the front back to the user's app when an agent action makes a page
    open a tab and the browser takes the front (see Behavior); a switch the user makes stands.
  - `browser-link.mjs`, `websocket.mjs`, `config.mjs`: hub election, authentication and transport. The
    first server to bind the port becomes the hub; the others connect to it. A hub that exits first lets
    in-flight requests finish, read-only requests interrupted by a handover or by the extension disconnecting are resent, and a new hub
    is elected right away by the servers whose sessions used the browser (by the others on their next
    call). The hub tells the extension which sessions are live.
  - `cua/`: the browser API. `index.mjs` (`cua` object, browser and management capability), `tab.mjs`
    (tab methods), `ax-tree.mjs` (accessibility snapshots across frames with stable element numbers and
    diffs), `find.mjs` (the parts of the tree around a text or under a number), `change-wait.mjs` (waits for a
    change or a condition: DOM events trigger earlier reads, periodic reads catch silent changes,
    and only a changed view advances the snapshot), `screenshot-diff.mjs`
    and `screenshot-png.mjs` (viewport captures and bounded pixel comparison), `pdf.mjs` (browser printing),
    `aria-snapshot.mjs` (Playwright-style ARIA snapshot for `domSnapshot()`), `locator.mjs` and `page-scripts.mjs` (locators and in-page helpers), `elements.mjs` (pointer
    input), `keys.mjs` (xdotool-style key chords), `content.mjs` (YouTube transcript and Google
    Workspace exports), `docs.mjs` (the guide of the first call, kept under 4,000 characters, and the topics of `cua.help()`), `output.mjs`.
- `bin/bruse.mjs`: the `bruse` command; `installer/doctor.mjs` and `installer/uninstall.mjs` hold its
  `doctor` and `uninstall` commands, and `installer/lib.mjs` the paths and agent CLI handling they
  share with the installer.

## Working on the code

Run the MCP server from a checkout by registering `browser/mcp/server.mjs` with your agent instead of
the installed copy, and load `browser/extension` unpacked. After editing extension files, reload the
extension on the extensions page, or let it reload itself:

```sh
node --input-type=module -e 'import { callBrowser } from "./browser/mcp/browser-link.mjs"; await callBrowser("extension.reload"); process.exit(0)'
```

MCP server changes take effect in new agent sessions. `node scripts/check.mjs` runs the checks CI
runs: every module parses, the versions agree, the MCP server starts and lists its tools, every
TypeScript project type-checks and ESLint finds no errors (the last two need `npm ci` first). `node installer/package.mjs` builds the zip
package in `dist/`.

## Type checking and lint

The code stays plain JavaScript without a build step; types are JSDoc comments (`@param`, `@typedef`)
that `tsc` checks with `checkJs` and `noEmit`. `npm ci` installs the tools from `package-lock.json`:
TypeScript, ESLint with typescript-eslint, and the types of Node.js, the `chrome.*` APIs and the
DevTools Protocol (`devtools-protocol`). They are `devDependencies` only: the server and the extension
import none of them, setup and the zip package copy none of them (nor the `tsconfig.json` files, see
`isDevelopmentFile` in `installer/lib.mjs`), and `.npmrc` installs only exact versions published at
least a day earlier. TypeScript stays on 6.0, the newest release typescript-eslint supports.

Each `tsconfig.json` is one project, and `scripts/check.mjs` runs `tsc -p` for every one it finds;
`tsconfig.base.json` holds what they share. `browser/extension/tsconfig.json` checks the extension
with `strict`. The root `tsconfig.json` covers the rest of the tree with `strictNullChecks` but
without the other `strict` checks (`noImplicitAny` above all); `strict` moves there directory by
directory. A directory switches by getting a `tsconfig.json` of its own that extends the base, which
the root one then excludes.

`eslint.config.mjs` uses the types for its rules (typescript-eslint's project service, which picks each
file's nearest `tsconfig.json`). Errors:

- `@typescript-eslint/no-floating-promises` and `@typescript-eslint/no-misused-promises`: a promise
  is awaited, returned, or ends in `.catch(...)`; `void` does not count. A callback whose caller
  ignores its result (an event listener, a timer, a `Promise` executor) does not return a promise.
- `no-empty` and `no-restricted-syntax`: no empty `catch` block (a comment inside that says why the
  error does not matter is enough) and no empty function as a rejection or `error` handler. Such a
  handler is `ignore("reason")` from `browser/extension/shared.js`; one whose failure must show is
  `logFailure("what")`, which logs to the console (standard error in Node.js).

`max-lines` (800) and `max-lines-per-function` (200) only warn.

The requests the server sends the extension are listed in `PROTOCOL` in `browser/extension/shared.js`:
for each method, what it acts on (`scope`: the browser, a tab, its page, or its loaded page), whether
it only reads (`readOnly`, resent after a hub handover), whether it runs while agents are paused
(`pauseExempt`) and whether it runs without a session (`sessionless`). `Protocol` gives each method's
parameter and result types. The service worker's checks before a handler, the guard's page checks and
the server's resend rule all read the table, and the handler object is typed by it, so a method
without an entry or without a handler fails the type check.

`.githooks/pre-commit` runs `node scripts/check.mjs`; turn it on for a checkout with
`git config core.hooksPath .githooks`. It checks the working tree, including changes that are not
staged.

The release version is the `version` of `browser/extension/manifest.json`; `package.json` carries the
same value.

## Tests

`npm test` runs the unit tests and the end-to-end tests, with at most four files at once so browser startup does not saturate the host. The end-to-end tests load a copy of the
extension into headless Chrome for Testing and drive it through MCP sessions, the way an agent does.
Each test file uses its own hub port, state directory, native host manifest and browser profile, so the tests never reach an
installed Bruse or the browser it is connected to. They look for Chromium in Playwright's cache
(`npx playwright install chromium`) or take its executable from `BRUSE_TEST_CHROME`. `test/harness.mjs`
starts the browser, sessions and local test sites, and `hubClient()` connects to the hub as a peer MCP
server does, to send requests to the extension directly. `env.holdCall()` holds one browser API call
of the extension's service worker (a storage read or write, a tab lookup) until the test releases it,
so a test can pause, stop a share or reconnect a session at a chosen step between the extension's check
and its action; the race tests use it instead of timing. `test/fixtures/password-manager` is an
extension that shows a menu frame the way password managers do.

Brave looks for native hosts in its user data directory, as Chrome for Testing does: the pairing tests
pass with `BRUSE_TEST_CHROME` set to Brave 156 on macOS.

## Benchmarks

`bench/` compares Bruse with Claude in Chrome on local task pages; see [bench/README.md](../bench/README.md).
`bench/injection.mjs` measures whether page content steers an agent into leaking a local file. The
proposal for a REPL with restricted permissions, which that test is meant to judge, is in
[restricted-repl.md](restricted-repl.md).

## Releasing

If GitHub cannot assign a runner or pull a service image, the recovery workflow retries
the affected jobs once while the branch or tag still points to the same commit.
Test failures and runs that started publishing require inspection.

1. Move the `Unreleased` entries of `CHANGELOG.md` under a `## X.Y.Z` heading, set `X.Y.Z` as the
   `version` in `browser/extension/manifest.json` and `package.json`, and commit.
2. Once `ci` passed for that commit on `main`, tag it `vX.Y.Z` and push the tag.

`.github/workflows/release.yml` then checks the commit, builds and smoke-tests the zip package on
macOS, creates the GitHub release with the changelog section as notes, and renders
`packaging/homebrew/bruse.rb.tmpl` into `Formula/bruse.rb` of the owner's `homebrew-tap`. The tap
step needs a `HOMEBREW_TAP_TOKEN` secret, with write access to the tap, in the repository's
`release` environment; without it the step is skipped. Running the workflow by hand
(`workflow_dispatch`) builds and checks everything without publishing.

## Pairing compatibility

Only HMAC proofs travel on the extension WebSocket. The native host reuses `extension-secret`, so
paired older extensions and older hubs retain their handshake. Unpaired older extensions cannot pair
with a newer hub and must be updated. A saved extension secret remains a fallback when setup has not
yet installed the native host. Reinstalls obtain the host's secret without reset approval. The legacy
`pair` message, reset approval command and pairing-offer error codes are removed. Setup creates the
secret before it reloads the extension, because a still-running 0.18 hub stores a `pair` secret from any
local process while no secret file exists.

A second profile that proves the secret and sends `acceptsBusy: true` in `auth` receives
`busy` with an HMAC of `busy:<extension nonce>`. This proof cannot authorize requests.
The profile retries after the existing handshake deadline, using its saved secret for fresh
proofs until the hub accepts it, stops answering or rejects the proof. Older extensions
receive no extra message and older hubs ignore the optional field.

An extension that has no secret to answer the hub's challenge with (no host and none saved) sends
`{"type": "pairing-failed", "reason": <code>}` instead, with a code from `PAIRING_FAILURES` in
`shared.js`. The hub keeps the connection until its authentication deadline, so the extension starts
the native host at most once per connection attempt, and names the cause in the "did not connect" error
it gives agents, `bruse doctor` and setup; it also names a missing secret file or a proof of another
secret. Older hubs close the connection on that message, as on any other before `auth`, and older
extensions never send it, so both pairings keep their behavior. A newer hub falls back to a generic
cause for codes it does not know.

`installer/browsers.mjs` owns the supported browsers, their data directories and how to tell that one
is installed: on macOS its app is in `/Applications` or `~/Applications`, on Linux its command is on
`PATH`. Chrome for Testing has neither, so it counts once its data directory exists. A data directory
alone does not count for the others, because other programs (1Password, agent CLIs) create them for
browsers that are not installed. Setup registers hosts only for the installed browsers, so a browser
installed later needs another setup, and moves this installation's manifests of browsers that are no
longer installed to the Trash. A directory that cannot be written gets a line in the output; setup
fails when no supported browser is installed, none could be written or the written hosts would not
start. On macOS these live under `~/Library/Application Support/<browser>/NativeMessagingHosts`; on
Linux under the browser's XDG config directory. Uninstall moves manifests belonging to this
installation to the Trash, from every supported browser's directory, once the installation itself
has moved. Doctor checks the manifests of the installed browsers, allowed origins, the launcher, Node
executable and host module; repair with `bruse setup`.

Adding `nativeMessaging` and reloading an existing unpacked extension stayed enabled in Chrome for
Testing 153.0.8010.12 and in Brave 156 on macOS. The pairing tests cover this update path. Other browser builds may
require enabling the extension again. Chrome's general permission-update warning rules are documented
[here](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings).
The [Chromium security FAQ](https://chromium.googlesource.com/chromium/src/+/main/extensions/docs/security_faq.md)
explains why an unpacked extension's key is not proof of publisher identity.

## Inspector compatibility

V8 commit [205922abe6](https://chromium.googlesource.com/v8/v8/+/205922abe6)
uses isolate ID zero for untrusted inspector sessions. It is present in
[V8 15.8](https://chromium.googlesource.com/v8/v8/+/refs/branch-heads/15.8/src/inspector/injected-script.cc)
but absent from the inspected
[15.7 branch head](https://chromium.googlesource.com/v8/v8/+/refs/branch-heads/15.7/src/inspector/injected-script.cc).
Chrome's [8127 branch DEPS](https://chromium.googlesource.com/chromium/src/+/refs/branch-heads/8127/DEPS)
pins V8 b17064889ef49a632dd09bead566cf50887886bf, whose session implementation includes this change;
[chrome/VERSION](https://chromium.googlesource.com/chromium/src/+/refs/branch-heads/8127/chrome/VERSION)
identifies it as milestone 158.
[Chromiumdash's milestone 158 schedule](https://chromiumdash.appspot.com/fetch_milestone_schedule?mstone=158)
queried on 2026-10-30 gives early stable 2026-11-04 and stable 2026-11-17. These are scheduled dates,
not confirmation of a completed rollout; backports to other milestones were not established.

Chrome for Testing 158.0.8127.2 on macOS reports zero-isolate handles through `chrome.debugger`.
The content-world test holds a receiver command after validation, navigates across processes, then
releases it and checks that its old unique context fails. See SECURITY.md for the raw handle API limits.

### Verification on 2026-10-30

- macOS: two runs of actions, isolation, native pairing, sessions and downloads passed 42/42 each.
  One full suite passed 103/103 after bounding file concurrency; a later loaded repeat passed 91/103,
  with initial extension-connection failures and subsequent dependent assertions. The gate script passed.
- Chrome for Testing 158.0.8127.2: actions, content-world and smoke passed 18/18; the final content-world
  regressions passed 7/7, including zero-isolate handles and the queued cross-process receiver command.
- Linux arm64, disposable Playwright v1.64.1 container, Chrome for Testing 156.0.8078.4: the six affected
  files passed 49/49 once. Repeated runs exposed the creation/end test ordering assumption and a
  cross-origin click that sometimes had no effect. Waiting for the effect did not repair the click;
  the cause remains unresolved. Popup ownership and blank-attachment checks passed in these runs.
- A shared tab was closed by an agent's evaluated `window.close()`; the API ownership guards and
  Browser/Target refusals passed. This script-closure limitation is documented in SECURITY.md.
- Installed Chrome 156.0.8078.74, temporary profile, extension loaded with `Extensions.loadUnpacked` over
  `--remote-debugging-pipe` because `--load-extension` has no effect there. Chrome reads hosts from
  `<user-data-dir>/NativeMessagingHosts`: without the manifest there it reports "host not found". With a
  copy of the manifest setup wrote, the pinned extension ID got a valid secret from the host and another
  ID was refused as forbidden. The default profile's directory is the one setup writes; it was not driven
  directly, so the user's profile stays untouched. The user's Brave was not used.
- The saved-pairing test checks the reloaded build rather than accepting a pre-reload connection.
  Window tests wait for chrome.tabs, and creation/end tests accept either ordering while checking cleanup.
  The original saved-pairing failure and the intermittent popup/download reports were not reproduced
  independently. File-concurrency limits do not guarantee passing tests on an overloaded host.

### Cross-origin input investigation on 2026-10-30

The actions file was repeated ten times in the Linux arm64 Playwright v1.64.1 container with Chrome
for Testing 156.0.8078.4, two files at a time alongside four bounded CPU workers. Three repetitions
failed only the cross-origin click assertion. Temporary capture listeners recorded pointerdown,
pointerup and click on the parent document's iframe element at (65.64, 253.5), with no pointer events
in the child. The child button's center mapped to that point: its rectangle was (8, 29, 95.28, 21),
inside an iframe whose content started at (10, 214). This establishes incorrect input routing despite
successful DOM hit tests, rather than a delayed button effect. Stale compositor routing is the inferred
browser mechanism; compositor internals were not instrumented.

Element-targeted cross-origin clicks probe delivery with trusted mouse movement before pressing.
Only moves are retried, with fresh geometry and hit tests each time; after 3 seconds without a
confirmed move the click goes ahead, because a page's own listeners can hide delivered moves. The same
path serves locator and numbered clicks; forced clicks skip the probe.
Ten repetitions with the fix passed all 100 tests under the same container load. The existing
cross-origin test also checks that both click styles increment a counter exactly once.

Ten macOS cold-start probes with sixteen bounded CPU workers all authenticated successfully, taking
435 to 981 ms from the first MCP browser call. The locally selected Chrome for Testing was
153.0.8010.12. A separate ten-file actions repetition had six failing files: five initial 30-second
cell timeouts and one later Runtime timeout, followed by dependent assertions. Its sixteen CPU
workers expired after four minutes, so later repetitions did not retain the same artificial load.
These are not reproductions of the reported initial extension-connection error. Reconnect backoff,
challenge handling and native-host startup remain unproven causes; no authentication changes were made.
The post-fix loaded macOS full suite passed 94/103 with no skipped tests. Its nine failures were in
orphan cleanup, password-manager handling, debugger reattachment, pause, replacement and sessions;
the reported errors were cell or Runtime timeouts and dependent assertions, with no initial
extension-connection error. The gate script passed. Those timeouts remain unresolved, so this is
not a clean full-suite verification.

### Loaded macOS verification on 2026-10-31

Full-suite repetitions used Chrome for Testing 153.0.8010.12, four concurrent files and sixteen
test-owned CPU workers. Each worker had a forty-minute limit and was stopped when its three-run
batch finished. Shared activity changed substantially during the runs, so identical worker counts
do not establish identical host conditions. The one-minute load at baseline run boundaries ranged
from 93 to 148; a separate initial attempt observed load above 240.

The initial ordinary runner attempt stalled after reporting results and browser cleanup. It was
stopped and is excluded from the comparison. The bounded repetitions used:

```sh
node --test --test-force-exit --test-timeout=300000 --test-reporter=tap --test-concurrency=4 test/*.test.mjs
```

The runner options do not change the extension's authentication, browser command or MCP cell budgets.
TAP records the actual error and stack when a test fails. There were 107 baseline tests; the pairing
regression adds one test. Skips depend on browser capabilities.

Two post-fix repetitions exited with truncated piped TAP output, so they are excluded from the
count comparison. Replacement repetitions write stdout/stderr directly to an opened log file rather
than through a pipe. One other piped post-fix repetition had a complete summary: 66 passed, 42 failed,
none skipped. Chrome for Testing renderer helpers sometimes outlived their browser parent and profile
cleanup. Helpers were stopped only when their exact profile appeared in this task's Trash records;
no process using another profile was stopped. Host load exceeded 700 during the post-fix batch.
These changing conditions prevent a controlled estimate of the fix's effect on full-suite reliability.

First failures must be distinguished from assertions after them:

| Path | First observed failure | Interpretation |
| --- | --- | --- |
| Actions | `The page did not respond within 8 s (Runtime.callFunctionOn)` in the overlay test; another run first failed with `Input.insertText` | Product command deadline, visible to a user; late completion was not established. Later Runtime errors and missing REPL bindings are not separate proof of a cause. |
| Orphan cleanup | `The browser extension did not connect.` in the first test | Product's 8-second connection wait. The next test's undefined client's `kill` is dependent on the failed setup. Native spawn time and worker wake were not measured. |
| Content world | `cdp: no hub reply within 30 s` when checking a removed context | Harness deadline; the product hub allows at least 90 seconds. Later `page.state` failures and direct `Runtime.evaluate: no CDP reply within 30 s` occurred in that file. A reply shortly after the deadline was not established. |
| Guard | `tabs.navigate: no hub reply within 30 s` | Harness deadline, with late completion unproven. |
| Downloads | `Execution timed out after 30000 ms` opening a tab | Product cell budget; the reset explains missing variables in subsequent cells. This does not prove incorrect download assignment. |
| Password manager, pause, replacement, sessions and smoke | `Execution timed out after 30000 ms` during initial tab creation or reading | Product cell budget, also observable outside tests. Subsequent missing bindings or incomplete session setup are dependent failures. |

An independently reproduced product race affected reconnects: a native reply from a disconnected
connection wrote its expected hub proof into the replacement connection's state. Completing the
replacement's native reply first and the old reply second made the valid replacement fail authentication.
The expected proof is scoped to its connection and obsolete answers are discarded. The browser
regression holds both native replies, releases them in that order, waits for their HMAC operations,
then authenticates and successfully requests `browser.info`. The one-challenge-per-connection rule
and the 500 ms retry interval are unchanged. This establishes the race and its correction, not that
it caused the loaded suite's first connection failure.

The remaining failures are unresolved. They cannot be classified as environmental-only from these
runs. Service-worker wake latency, native host spawn latency, and eventual completion of timed-out
hub or Runtime operations remain unproven; no timeout was increased.

### Installed Chrome full flow on 2026-10-31

A throwaway script outside the repository ran the real extension code in headless installed Google
Chrome 156.0.8078.74, before and after the pairing fix. It used `--remote-debugging-pipe`,
`--enable-unsafe-extension-debugging` and `Extensions.loadUnpacked`, with `--use-mock-keychain` and
`--disable-features=MacAppCodeSignClone`. A browser copy changed only the hub port to a free port,
explicitly rejecting 47615. Setup wrote the test-owned native manifest and launcher into the temporary
profile, pinning a temporary state directory. The manifest admitted the real pinned extension ID.

Through MCP stdio, the extension authenticated to that isolated hub, created a tab on a local HTTP
page, clicked its button with a locator and read back the changed button text. Both runs passed.
The script sent `Browser.close`, waited for Chrome to exit and moved its profile, browser copy and
state directory to Trash. It did not drive the user's profile, use the installed hub/state, or change
real client registrations. This proves the isolated full flow in that installed Chrome build; it does
not verify the user's existing profile or other browser products.
