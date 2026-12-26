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
  downloads. `quiet-navigation.js` keeps the browser's window where it is: before each press it puts a listener
  into the page's frames that hands links to a new tab over to the extension, for 5 s it replaces the page's
  `window.open` with one that does the same and gives the script a stand-in, and in Brave it takes the user
  gesture from navigations, since Brave opens a cleaned address anew. Only a browser with windows shows whether
  the window stayed (for the second a real Brave with a filter such as `$removeparam=utm_source`); try it in a
  container with a virtual screen, not on a desktop in use. `page-windows.js` opens those tabs
  and remembers which one stands for which window. Known limits: a script gets nothing of a blank window it first
  writes into more than 5 s after the press; a form sent to a new tab opens it itself; a link or script that names
  its window (`target="report"`) gets a new tab every time, not the one it opened before; and a frame of another site
  whose sandbox forbids new tabs can open one after an agent's press in it. The container also shows speed: headless Chrome draws every
  tab, while in a window Chrome gives a hidden page one frame a second after a few changes, unless something
  takes pictures of it. That is why `keepDrawing` in `cdp.js` starts a tiny screencast while an agent sends
  commands. `cdp.js` relays DevTools Protocol commands through `chrome.debugger`, including the
  sessions of cross-origin frames (`frame-sessions.js` remembers which frame and tab each belongs to), and
  tracks dialogs, console output and requests. A tab idle for two minutes loses its debugger but keeps
  those records and the agent's emulation settings for the next attach. `sessions.js` keeps the tabs
  of all agent sessions in one tab group per window. `tab-metadata.js` uses the session queue for names and
  marks. Writes check that the tab still exists before and after saving. At startup
  the worker reconciles stored entries against open tabs.
  While open, `popup.js` receives the verified connection state and pairing status over a popup-only runtime port.
  It reads tab access and pause from the same stores the worker uses. The [artwork guide](brand/README.md)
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
    `aria-snapshot.mjs` (Playwright-style ARIA snapshot for `domSnapshot()`), `locator.mjs` and `page-scripts.mjs` (locators and in-page helpers), `elements.mjs` (finding an
    element's node, the point to click and filling a field), `pointer.mjs` (mouse input), `geometry.mjs` (points of a frame in the page around
    it), `page-notice.mjs` (hints about the browser's warning pages), `keys.mjs` (xdotool-style key chords), `content.mjs` (YouTube transcript and Google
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
with `strict`, and `browser/native-host/tsconfig.json` the native host. The root `tsconfig.json` covers the rest of the tree with `strictNullChecks` but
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

Installed Google Chrome ignores `--load-extension`. To try the extension there, start it with a temporary
profile, `--remote-debugging-pipe` and `--enable-unsafe-extension-debugging`, and load the extension with
`Extensions.loadUnpacked`. It reads native hosts from `<user-data-dir>/NativeMessagingHosts`.

## Benchmarks

`bench/` compares Bruse with Claude in Chrome on local task pages and public websites, and with the ChatGPT
app's built-in browser on the public ones; see [bench/README.md](../bench/README.md).
`bench/injection.mjs` measures whether page content steers an agent into leaking a local file.

## Releasing

If GitHub cannot assign a runner, the recovery workflow retries the affected jobs once while
the branch or tag still points to the same commit. Test failures and runs that started publishing require inspection.

1. Move the `Unreleased` entries of `CHANGELOG.md` under a `## X.Y.Z` heading, set `X.Y.Z` as the
   `version` in `browser/extension/manifest.json` and `package.json`, and commit.
2. Once `ci` passed for that commit on `main`, tag it `vX.Y.Z` and push the tag.

`.github/workflows/release.yml` then checks the commit, builds and smoke-tests the zip package on
macOS, creates the GitHub release with the changelog section as notes, and renders
`packaging/homebrew/bruse.rb.tmpl` into `Formula/bruse.rb` of the owner's `homebrew-tap`. The tap
step needs a `HOMEBREW_TAP_TOKEN` secret, with write access to the tap, in the repository's
`release` environment; without it the job fails and the tap keeps the previous version: add the
secret and rerun the job. Running the workflow by hand (`workflow_dispatch`) builds and checks
everything without publishing.

## Pairing compatibility

Only HMAC proofs travel on the extension WebSocket. The native host reuses `extension-secret`, so
paired extensions and hubs from 0.18.0 on retain their handshake; 0.17.0 is no longer supported.
Unpaired older extensions cannot pair with a newer hub and must be updated. A saved extension secret remains a fallback when setup has not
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

Chrome for Testing 158.0.8127.2 on macOS reports zero-isolate handles through `chrome.debugger`.
The content-world test holds a receiver command after validation, navigates across processes, then
releases it and checks that its old unique context fails. See SECURITY.md for the raw handle API limits.
