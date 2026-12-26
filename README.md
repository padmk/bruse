<h1 align="center">
  <a href="https://foreverbeta.app/bruse/"><img src="docs/social/social-preview-1280x640.jpg" width="720" alt="Bruse. A crew behind every tab."></a>
</h1>

<p align="center"><b>Let local AI agents work in your signed-in browser while you keep using it.</b></p>

<p align="center">
  <a href="https://github.com/padmk/bruse/releases/latest"><img src="https://img.shields.io/github/v/release/padmk/bruse?labelColor=650d26&amp;color=ffd05a" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Linux-Brave%20%C2%B7%20Chrome-720f2c?labelColor=301820" alt="macOS or Linux, with Brave or Chrome">
  <img src="https://img.shields.io/badge/Node.js-26%2B-720f2c?labelColor=301820" alt="Node.js 26 or newer">
  <img src="https://img.shields.io/badge/MCP-stdio-720f2c?labelColor=301820" alt="MCP server over stdio">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/padmk/bruse?labelColor=301820&amp;color=720f2c" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install"><b>Install</b></a> ·
  <a href="#usage"><b>Usage</b></a> ·
  <a href="#when-a-tab-needs-you"><b>Demo</b></a> ·
  <a href="#for-ai-agents"><b>For AI agents</b></a> ·
  <a href="#commands"><b>Commands</b></a> ·
  <a href="#security-and-privacy"><b>Security</b></a> ·
  <a href="docs/development.md"><b>Development</b></a> ·
  <a href="CHANGELOG.md"><b>Changelog</b></a>
</p>

**Bruse (browser use) is an MCP server and a browser extension that give local AI agents fast, background control of your real browser, independent of any vendor's runtime.** The agent (Claude Code, Codex or another MCP client) gets a persistent JavaScript REPL with a `cua` object that reads and operates your Chromium browser's tabs in the background, without taking focus or moving the cursor.

- **Your browser, your sign-ins.** Its tabs open in your browser profile, where you are already signed in, in a collapsed "Bruse" tab group.
- **Fewer turns.** The API follows the shape of Codex's browser computer use: numbered accessibility trees with diffs, input by element number, Playwright-style locators, dialogs, uploads and downloads. An agent batches many steps into one call.
- **You stay in control.** By default an agent uses only the tabs it opens and the tabs you share with it. **Pause agents** in the toolbar popup detaches it from every tab at once.
- **One tool for every MCP client,** including ones without a browser tool of their own. If your client's own browser tool already does what you need, a second tool may not add much.
- **Nothing third-party.** No npm dependencies in what you install (the repository's type checker and linter are development tools that never ship), no telemetry; setup writes native messaging host manifests in the browser's user data directory and does not change browser profiles, browser policies or system settings.

On six read and interaction tasks on public websites (Wikipedia, GitHub, the Python documentation, a
paginated shop and a single-page app), measured on 2026-12-25 with the same model and prompts, Bruse's
median run took 22 to 61 % less time and 39 to 69 % less money than Claude in Chrome, with all 96 runs
of both tools passing. That is one computer, one browser (Brave), one model (Claude Opus 5.6, medium
effort) and eight runs per task, on version 0.33.0; on one of the tasks the difference in time is within
the spread of the runs.

In the ChatGPT app the same tasks took 21 to 46 % less time than with the app's built-in browser on five of
the six and as long on the paginated shop, with 21 to 50 % fewer input tokens on all six (2026-12-26, GPT-6.3
Astra, low effort, three runs per task and tool, all 36 passing). On the Python documentation, where the
difference was largest, it is within the spread of the runs. Bruse had both settings from
[Codex and ChatGPT](#codex-and-chatgpt). See [the benchmark](bench/README.md) for the method, every run and
what the numbers do not cover.

## Requirements

- macOS (Linux works too, but is tested less), with Node.js 26 or newer
- Brave or Chrome
- An MCP client; setup registers the server with the supported ones you pick (see [Install](#install))
- A browser that allows extensions loaded in Developer mode and their `debugger` permission. A browser
  your organization manages may block either by policy; then an administrator has to allow the
  extension.

## Install

With Homebrew (macOS or Linux):

```sh
brew install padmk/tap/bruse
bruse setup
```

Or download a release zip, unpack it and double-click **Install Bruse.command**. You can also open an
agent in the unpacked folder and ask it to install Bruse; the package's `AGENTS.md` tells it how. From
a checkout of this repository, run `node bin/bruse.mjs setup`. A copy of Bruse from the Chrome Web Store
(0.17.0, public briefly on 2026-10-30) no longer works with the current server; remove it before you load
the unpacked one.

Or ask an agent you trust, with no download first:

> Install Bruse for me by following https://github.com/padmk/bruse/blob/main/installer/agent-instructions.md
> Ask me before you install anything or change a browser setting.

Setup:

- copies the extension and the MCP server to `~/.local/share/bruse/browser`, replacing a previous
  version (`~/.local/share/bruse` holds the program and pairing state; native host manifests live
  in the `NativeMessagingHosts` directory of each installed browser; run setup again after installing
  another one). When the
  new copy cannot take the place of the previous one, setup puts the previous one back and stops; if
  that fails too, it keeps it next to the installed path and prints the command that restores it;
- on a first install, says what agents can reach through Bruse (your user account's permissions and
  the accounts signed in to your browser profile) and links to [SECURITY.md](SECURITY.md);
- lists the agent clients it finds (Claude, which covers Claude Code and Claude Desktop, Codex, Cursor,
  VS Code and Insiders, GitHub Copilot CLI, Antigravity CLI, Devin Desktop, Windsurf) and registers the
  MCP server as `bruse` with the ones you pick; Enter picks all of them. The registration pins the pairing state directory, even if
  the client starts with a different `XDG_DATA_HOME`. `bruse setup --clients claude,codex` picks without
  asking. Run without a terminal (by an agent or a script) and without `--clients`, setup updates the
  clients registered to this copy. If it finds clients but none use this copy, it stops and lists the
  choices. Explicitly picking a client can replace another server named `bruse`.
  It uses the client's own `mcp add` command where there is one; otherwise it edits the client's
  JSON configuration, keeping everything else, after a backup to `~/.local/share/bruse/backups`, and
  leaves a file with comments untouched and reports it;
- when the extension is not connected yet, shows its folder in Finder and opens the browser's
  extensions page (the first time, macOS asks to let the terminal control the browser);
- registers the native pairing host and waits until the extension connects (see [Security and privacy](#security-and-privacy)),
  or reloads a connected extension only when its version or code differs.

The one manual step, on first install only, takes three clicks on the extensions page that setup opens:

1. Turn on **Developer mode** (top right).
2. Click **Load unpacked**.
3. Select the `extension` folder. In a terminal on macOS setup puts its path on the clipboard, so in the
   dialog press `Cmd+Shift+G`, `Cmd+V`, `Return`, then **Select**. Dragging the folder from the Finder
   window onto the page works too.

Setup continues by itself once the extension connects. Chromium browsers let no installer load an
extension from a folder, so this step stays with you, or with an agent that has a desktop control tool
and your permission. Reloading clears manual tab shares. Setup keeps them when the extension is already up to date.
Use **Share this tab** again for any tabs you still want to share.

A zip downloaded from the internet is quarantined: macOS refuses to open the unsigned
`Install Bruse.command` until you allow it in System Settings › Privacy & Security (**Open Anyway**).

Start a new agent session afterwards: MCP servers load when a session starts.

Bruse does not update itself. To update, get the new version (`brew upgrade bruse`, or a newer zip or
checkout) and run `bruse setup`, which replaces the installed copy and reloads changed extension code; `bruse
doctor` tells you when the browser still runs older extension code. After `brew upgrade bruse`, agents
keep the previous version until you run `bruse setup`. When the version you set up is 0.23.0 or later,
an agent tells you so on its first browser call.

### Codex and ChatGPT

Codex and the ChatGPT app share `~/.codex/config.toml`. Two lines in Bruse's entry there make browser tasks
quicker; a change applies to new chats:

```toml
[mcp_servers.bruse]
omit_tools_from = ["code_mode", "deferred"]
default_tools_approval_mode = "approve"
```

- **`omit_tools_from`** lets the model call Bruse directly. Otherwise it may call Bruse from a script of its
  own that cuts each reply before the model has seen it, so the model misses what is on the page and takes
  more steps. This line changes nothing about what Bruse may do. `bruse setup` adds it, unless the entry
  already has one; to go without it, set it to `[]`.
- **`default_tools_approval_mode`** skips approvals for Bruse, and only you can add it. With **Approve for
  me**, another model reviews each call of the `js` tool before it runs, which adds a few seconds to every
  step. The review covers more than the browser: code in the `js` tool runs outside Codex's sandbox, with your
  user account's permissions, and acts in your signed-in tabs. With this line nothing checks it first, so
  leave it out if you rely on the sandbox or on approvals.

`bruse setup` keeps both lines, and the timeouts you set there. When it has to write the entry anew, for
example after Node.js moved, it does not carry over other options and enables a disabled entry. If you had
rules for single tools (`[mcp_servers.bruse.tools.…]`), it then drops the approval mode too, so that approvals
never get looser. The file as it was is in `~/.local/share/bruse/backups`.

## Commands

| Command | What it does |
| --- | --- |
| `bruse setup` | Install or update, register the MCP server with the clients you pick and wait for the extension |
| `bruse setup --clients claude,codex` | The same, with the named clients and without asking (names as `bruse doctor` shows them) |
| `bruse doctor` | Check Node.js, the installed server and its tools, registrations, pairing and the browser connection |
| `bruse uninstall` | Remove the registrations, the installed copy and the pairing state, and open the extensions page for removing the extension |
| `bruse version` | Print the version |

From a checkout or the unpacked zip, run them as `node bin/bruse.mjs <command>`. Agent sessions started before an update
keep working when their hub protocol is compatible. If setup or newer sessions report a version
mismatch, restart the older sessions. To uninstall, run `bruse uninstall` and, after a Homebrew install,
`brew uninstall bruse`. On macOS the command opens the browser's extensions page; remove the extension
there to finish uninstalling. Agent sessions
started before the uninstall keep the removed server until they end. Uninstall leaves registrations
pointing to other servers alone. For Claude Code and Codex, setup and uninstall check the user registration independently of project overrides. If it cannot check a registration or remove one of its own,
it keeps the installed files and reports which client needs attention.

## Usage

Ask the agent to do something in your browser. Its first call to the `js` tool returns a short guide to
the API; `cua.help(topic)` gives the rest. A real session on a test form (`https://httpbin.org/forms/post`), shortened: the agent
opens a background tab and gets its accessibility tree with numbered elements,

```js
const form = await cua.createBrowserTab("1", "https://httpbin.org/forms/post");
```

```text
Browser tab: 658149390, Title: "httpbin.org/forms/post", URL: "https://httpbin.org/forms/post".
0 AXWebArea
	1 form
		2 label
			3 text Customer name:
			4 text field (settable) Customer name:
		…
			14 radio button (settable) Small
			15 radio button (settable) Medium
			16 radio button (settable) Large
		…
			20 checkbox (settable) Bacon
			21 checkbox (settable) Extra Cheese
		…
		35 button Submit order
```

then acts by number in one call and sees only what changed:

```js
await form.typeText(4, "Ada Lovelace"); await form.click(15); await form.setValue(21, "true"); await form.getAXState();
```

```text
Browser tab: 658149390, Title: "httpbin.org/forms/post", URL: "https://httpbin.org/forms/post".
Changes since the last state (~ changed, + added):
~			4 text field (settable) Customer name:, Value: Ada Lovelace
~			15 radio button (settable, checked) Medium
~			21 checkbox (settable, checked) Extra Cheese
Focus: 15 radio button (settable, checked) Medium
```

Other calls on the same tab:

```js
await cua.getState();                                                       // browsers and tabs
await form.playwright.getByRole("button", { name: "Submit order" }).click(); // Playwright-style locators
await form.getScreenshot();                                                 // when the tree does not show enough
await form.markDeliverable();                                               // keep the tab open after the session
```

The full API is in [browser/mcp/cua/docs.mjs](browser/mcp/cua/docs.mjs).

### When a tab needs you

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/popup-dark.png">
    <img src="docs/images/popup-light.png" width="317" alt="Bruse is connected. The toolbar popup shows a button that pauses agents, a shared tab and the current access scope.">
  </picture>
</p>

The toolbar popup shows the connection and your tab access setting. **Connected** means the
extension has authenticated the local hub. **Idle** means no hub is connected. Starting an agent
session brings the hub online. **Waiting** means another browser or profile is connected.
**Pairing failed** shows how to check the installation. **Paused** takes priority and shows
how many tabs from ended sessions will close when you resume, if any.
Open **Access** to change which tabs agents can use or to manage history and bookmark permissions.

When an agent needs you, for example to sign in or to complete a verification, it says so in your
conversation with it: what to do and in which tab. Do the step in that tab and answer the agent there.
Nothing in the browser asks for your attention, and there is nothing to confirm in the popup. The tab stays
open if the session ends. Agents are instructed to leave it alone meanwhile, but still have access. Use
**Pause agents** when you want to stop access during your step.

## For AI agents

If you are an agent asked to install Bruse: follow
[installer/agent-instructions.md](installer/agent-instructions.md). It tells the user first what agents
can reach through Bruse and asks whether to go on, asks which agent clients to register
(`bruse setup --clients <names>`), and gets the extension loaded on the browser's extensions page,
the one step no command can do: give the user the steps, or do them with a desktop control tool only
after the user agrees. Do not edit browser profiles, policies or system settings, and do not read the
files in `~/.local/share/bruse/state`.

If you are an agent using Bruse: the first browser call returns a short guide with the safety rules, and
`await cua.help(topic)` gives the rest. Both come from
[browser/mcp/cua/docs.mjs](browser/mcp/cua/docs.mjs).

### Checking results

- **Delayed updates.** A read after an action waits for the page's answer by itself (see
  [Behavior](#behavior)). For anything slower name what you expect:
  `await tab.waitFor("Order saved")`, `await tab.waitFor({gone: "Stop generating"})` with a
  longer `timeout_ms` for the call, or `{quietMs: 2000}` until the page stops changing. It then shows the changes.
  `await tab.waitForChange({timeoutMs: 5000})` returns the first observed change of any kind in the same
  view, including navigation or a dialog. Focus alone and filtered text are ignored. Brief changes
  between samples can be missed. Verify the specific result before retrying an action.
- **Large pages.** `await tab.getAXState({ interactiveOnly: true })` lists controls and focusable elements,
  including those beyond the first 3000 elements of the full tree. It reserves up to 40 extra elements
  for alerts and status messages and counts how many elements the filter left out. Each view has its own 3000-element
  limit plus up to 20 extra fields, prioritizing focus. Switching views shows a fresh list and keeps
  element numbers stable. The same option works with `createBrowserTab`, `getTab` and `getAXStateAndScreenshot`.
  `await tab.find("Invoice 4711")` shows only the elements with that text, each with its
  row or the form part around it, and `getAXState({ within: 12 })` only the part under one element, each element on a line of its own and
  links with their addresses. Other views show a paragraph, a table row or a card as one line with the numbers
  of the links and buttons in it. A view over 6,000 characters is an outline: the first and last items of its
  long lists and regions, and a line for what is left out. The first 20 text fields, alerts and dialogs always stay.
  `{ disableDiffing: true }` shows all.
- **Verification pages.** Both views flag some short English and Polish verification or access denial
  pages. These hints use the main page's accessibility tree and never interact with the page. Human
  verification stays with you.
- **Visual changes.** Keep `const before = await tab.screenshotBaseline()` before an action and run
  `const diff = await tab.compareScreenshot(before, {threshold: 5})` afterwards. The result gives
  `changedPixels`, a fraction in `ratio` and a CSS pixel rectangle. When `diff.bounds` is non-null,
  inspect just that area with `await nodeRepl.emitImage(await tab.screenshot({clip: diff.bounds}))`.
  The reference stays in memory. Keep the same tab and viewport dimensions, up to 8192 per side and
  8,388,608 pixels in total. Scrolling and animations count as changes. If a background tab supplies
  no frame within 10 seconds, viewport captures fail. Use the accessibility tree or retry after an update.
- **Printing.** `const pdf = await tab.pdf({pageRanges: "1-3, 5", printBackground: true})` returns
  PDF bytes in memory, up to 32 MiB. Defaults are all pages, A4 portrait, 10 mm margins and scale 1.
  The browser runs the site's print styles and print handlers. Select fewer pages for large reports.
- **Named tabs.** Use `await tab.setName("orders")` on your own tab and `await cua.getTab({name:"orders"})`
  to find it again after `js_reset`. Names are case-sensitive, appear only in the owning session's
  `cua.listTabs()` and expire with the tab or session. Clear a name with `await tab.setName(null)`.
  Use short descriptive identifiers without secrets.
- **User steps.** `await tab.markHandoff()` keeps your tab open. Then ask in the conversation what the user
  should do and in which tab, leave the tab alone until they answer, and check the page.

## Security and privacy

- **The agent gets your browser and runs code on your computer.** Code sent to the `js` tool runs as
  your user with Node.js privileges: it can read and write your files, use the network and start
  programs, also when the agent client has its own shell turned off. It acts in your signed-in tabs,
  and page content may try to steer the agent. The agent is told to confirm irreversible or
  outward-facing steps with you, but that is an instruction to the model, not a guarantee. Tabs the
  agent opens are in your browser profile, where you are signed in, so a page can still steer the agent
  within the sites it visits. To keep agents away from your accounts altogether, install the extension
  in a separate browser profile without important sign-ins.
- **You can stop it at any moment.** Click the Bruse icon in the toolbar and **Pause agents** (or
  **Cancel** on the browser's "started debugging" bar): the extension detaches from every tab at once
  and refuses agent requests until you resume. Agent tabs stay open, so you can look at what was done;
  those of sessions that ended during the pause close when you resume. Agent tabs that the browser
  restores after a restart belong to no session anymore and stay open as your own tabs.
- **Page content goes to your model provider.** What the agent reads from a tab (accessibility trees,
  screenshots, page text) is returned to the agent and so reaches the provider of the model it runs on.
  The server and the extension themselves talk only over `127.0.0.1`; code the agent runs in the `js`
  tool can still reach the network.
- **One browser.** The hub talks to one paired extension, in one browser profile, at a time. The first connected profile keeps the connection until it disconnects. Enable Bruse in just the profile you want to use.
- **Agents use their own tabs and the tabs you share.** By default an agent session sees and uses
  only the tabs it opened (and tabs their pages opened from its input), plus the tabs you share: click
  the Bruse icon on a tab and **Share this tab**; **Stop** ends the share and detaches the debugger at
  once, and an agent waiting for a download from the tab does not get the file. The extension checks
  every request against this, using the session the hub says the request comes from, not one the
  request names:
  - Your other tabs, and the tabs of other agent sessions, are hidden: agents do not see their titles
    or addresses (only how many there are), and cannot read, drive, close or move them.
  - Agent tabs open in the background in your window, in the collapsed grey "Bruse" tab group. A window
    counts as the agent's only when the agent opened every tab in it: sharing a tab shares that tab,
    not its window. Agents do not see windows and tab groups without a tab of theirs or a shared tab.
    They cannot resize, focus or close your windows, move tabs into them or into groups holding tabs
    they cannot use, or make a tab the active one in them, so they do not switch the tab you are
    looking at. Your tab strip stays yours: agents cannot pin, move, group, close or discard a tab
    you shared through the tab and management APIs, and sharing does not put it in a group.
    Page scripts can still close a shared tab with `window.close()` when the browser allows it, including
    scripts an agent evaluates or triggers by clicking. Sharing permits page JavaScript; it cannot guarantee
    that the tab stays open.
  - Tabs an agent opens through the browser's management functions (a new window, a duplicated tab)
    are its own, like the tabs it opens directly, and close when its session ends.
  - Pinned tabs stay open. In every access mode, agents cannot close, unpin, move to another window,
    group, crash or discard a tab you pinned, or close a window that holds one, and they cannot pin tabs
    themselves. An agent tab you pin stays when its session ends. Page scripts can still call `window.close()`, as above.
  - An agent tab you make your own stays when its session ends, with what you typed in it: one you move
    out of its tab group, or have in front of you at that moment.

  Under **Access** in the popup you can let agents use all tabs instead. Shares end when the browser
  restarts. A shared tab is shared with every agent session, not with one, and nothing locks it to one
  agent: actions of several agents on the same shared tab can interleave.
- **Tab isolation is not account isolation, and not a sandbox.** It limits what an agent does through
  Bruse's browser API. An agent can still open any site where you are signed in; only a separate browser
  profile keeps your accounts out of reach. Code in the `js` tool could read the hub token like any
  program of yours, so isolation does not stop an agent that sets out to get around it.
- **Why there is no list of allowed sites.** Such a list would keep an agent that a page steered, or
  that simply erred, out of signed-in sites the task never needed. A first version, with a confirmation
  the agent could click itself, was dropped. Enforced on every navigation of agent tabs, a list would
  hold better now that agents cannot open the extension's pages and raw DevTools commands are limited,
  but it would still not stop an agent from sending what it read elsewhere, and every task would need
  its sign-in redirects, payment pages and other domains allowed, a list users would widen until it
  limits little. A browser profile without important sign-ins protects those accounts fully and needs no
  list, so that is the recommendation. An enforced list would still limit the reach of an agent's
  mistake; it is left out for now because of its scope and upkeep, and stays an option if users ask
  for one.
- **Why `fetch` stays in the REPL, and confirmations stay instructions.** Turning off `fetch` would not
  stop the network, since Node.js modules and processes reach it too. A real limit would take a REPL in
  a process of its own and a sandbox of the operating system, would keep agents from local files they
  are asked to work with, and would still let an agent send what it read through the browser. Technical
  confirmations cannot tell an irreversible click from any other at the input level and would interrupt
  every step, so the agent is instructed to confirm such steps with you instead.
- **Pages, not the browser.** The extension lets agents open and drive web pages (and data and file
  pages, blob pages of those, `about:blank` and `about:srcdoc`), not the browser's internal pages or the extension's own
  pages, where the pause switch and the access settings are; other `about:` addresses, which the browser
  turns into its internal pages, blob addresses made by an extension's or internal page, and going back or forward to such a page in a
  shared tab's history are refused. The extension's storage is open only to its own pages
  and service worker, not to scripts it runs in web pages. Raw DevTools commands are limited to the
  domains that act on the page in the tab (`Accessibility`, `Animation`, `CSS`, `DOM`, `DOMSnapshot`,
  `Emulation`, `Input`, `Log`, `Network`, `Overlay`, `Page`, `Performance`, `Runtime`). In `Network`
  and `Page` only listed commands pass, without the cookie and cache commands, scripts registered for the
  next page (also through `Page.reload`), the download folder and bringing the window to the front, so a command a later browser
  version adds is refused until it is listed. Raw commands run JavaScript only in the
  page's own contexts, never in the isolated worlds where extensions' content scripts run. On browsers with zero-isolate
  handles, raw Runtime object commands without a unique context selector (including `getProperties`,
  `awaitPromise`, `queryObjects` and `releaseObject`) are refused; use `Runtime.callFunctionOn` instead.
  Locators remain supported. A frame's
  session works only with the tab it belongs to.
- **Who can drive it.** The hub accepts peer MCP servers only when they prove that they read the token
  in `~/.local/share/bruse/state/hub-token` (mode 0600), so web pages and other users cannot drive it.
  The proof works in both directions, with HMAC keyed with the token over fresh nonces, and the token
  itself is never sent: a server sends no request until the hub has proved the token too, so a process
  of another user that takes the port after the hub exits gets neither the token nor any request.
  Until a connection has authenticated, the hub takes only small messages from it, closes it when it
  leaves the hub's replies unread, and keeps only a few such connections at a time. Hub and extension authenticate each other with HMAC over fresh nonces.
  The extension executes requests only after the hub proves the shared secret.
- **Native pairing.** Setup registers a native messaging host for your browser. The manifest's public key pins the unpacked extension ID regardless of its folder. The
  browser starts the host over private pipes and the extension retrieves the secret from
  `~/.local/share/bruse/state/extension-secret` (0600). The secret never crosses the hub port, even
  on first use, so a process of another account that binds the port first cannot pair or drive tabs.
  The host reuses existing pairings; removing and loading the extension again needs no pairing reset.
  Programs running as your user remain outside this protection: they can read your files or copy an
  unpacked extension's public key.
- **Upgrading.** Run `bruse setup` after upgrading. Paired extensions from 0.18.0 on keep working
  with newer servers. An older extension that was never paired must be updated; the hub no longer
  accepts secrets over the port. If the browser disables the extension after adding the `nativeMessaging` permission,
  enable it on its extensions page and run setup again.

- **No independent audit yet.** No external security audit of Bruse has been published. The changes
  are reviewed by models and covered by end-to-end tests, which do not replace one.
- **Nothing third-party.** The server and the extension use only Node.js built-ins and browser APIs:
  no npm dependencies, no code downloaded at run time, no telemetry. The type checker and linter in the
  repository's `devDependencies` only check the code; they are not in the package or the installed copy. The extension's only network connection is the
  WebSocket to `127.0.0.1`; requests to websites are made by the pages themselves, for example when
  exporting a Google Doc the agent was asked to export.

The extension asks for these permissions:

| Permission | Used for |
| --- | --- |
| `debugger` | Reading pages and sending input to them (Chrome DevTools Protocol); the browser shows its "started debugging" bar while attached |
| `<all_urls>` (host) | Debugging and reading tabs on any site, and removing password manager menus that block debugging |
| `scripting` | Removing those password manager menus from a page's frames |
| `tabs`, `tabGroups` | Listing tabs, opening agent tabs in the background and grouping them |
| `webNavigation` | Telling which tab a page opened, so new tabs and downloads go to the right session |
| `downloads` | Reporting the files a tab downloaded |
| `history`, `bookmarks` (optional) | `browser.history()` and bookmarks in the `management` capability; off until you turn them on under **Access** in the popup, and the browser asks you to confirm |
| `nativeMessaging` | Retrieve the pairing secret through the locally installed host |
| `storage` | The pairing secret, which session owns which tab, the pause, the access setting and the tabs you share |
| `alarms` | Restarting the connection to the local hub after the browser stopped the extension |

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Behavior

- Agent tabs open without focus in the window's grey "Bruse" tab group, which all agent sessions share and
  which starts collapsed, so that many sessions' tabs take one chip in the tab strip;
  the extension remembers which session owns each tab, also across extension reloads. When a session
  ends, its unmarked tabs close, unless you took them (pinned them, moved them out of the group or have
  them in front of you). They include tabs its pages opened in response to the agent's input: the
  page reported the opening (`Page.windowOpen`) within 5 s of the agent's input (1 s
  in the tab you are looking at, where a later click may be yours), or the agent clicked for
  a new tab (with Command, Ctrl or the middle button), and the browser
  reported the new tab with its opener (`webNavigation.onCreatedNavigationTarget`), so tool results
  name the exact new tab. Tabs the user opens from an agent page, for example from its context menu
  or by a click of their own while looking at it, stay the user's. `markDeliverable()` and `markHandoff()` keep a tab, which then leaves the group.
  Tabs bound with `getTab` stay untouched, and other tabs in the group, such as ones the user moves
  there, leave it once no live session has a tab in it.
- A session also ends when its MCP server is gone without ending it (killed, also while it was the
  hub). The hub tells the extension which sessions are live, its own and those of the servers connected
  to it, and the other servers reconnect at once when their hub goes away; a session that owns tabs and
  stays off that list for 45 s ends as above, so its marked tabs stay. While no hub runs, no tab is
  closed.
- Agent work keeps the user's app in front. Brave brings its window forward when a page opens a tab
  or window. So the extension opens what an agent's input would open in a new tab itself, in the background
  (without a referrer): links, and the windows a page's script asks for (`window.open`), popup windows
  included. The script gets a stand-in for the window. Only a window the script writes into or listens to at
  once, a form sent to a new tab, and one the agent asks for with `{ allowPopup: true }` (a sign-in that has to
  answer the page) are the page's own; those become background tabs of the agent group after the browser
  came forward, and on macOS `focus-guard.mjs` returns the front to the app that had it before.
  When Brave cleans the address an agent's click or Enter leads to, it would raise its window as well;
  there the navigation is started again without the user gesture, so the window stays where it is.
- Password manager menus are frames of another extension, which make the browser cut off debugger
  access. Fields the agent clicks or focuses get the opt-out attributes password managers honor, and
  password manager buttons and live regions are left out of the accessibility tree. When such a frame
  still blocks a command or a state read, it is removed (only the frame, or a known password manager's
  wrapper, also inside shadow roots), the debugger attaches again and the call is retried, up to three
  times; a call that still fails says what was removed and what came back. A command for a cross-origin
  frame goes to the frame's new debugger session after such a reattach.
- The `js` tool is loaded up front (`_meta["anthropic/alwaysLoad"]`), so Claude Code does not spend a
  turn on tool search before the first browser call. A call returns at most 30,000 characters of text,
  keeping the start and end with the omitted range and a hint for reading it from the REPL. Claude Code would otherwise move a
  result over 25,000 tokens (a busy page's first tree) to a file outside the agent's view.
- A page counts as open once it has loaded, or 1 s after its document and scripts are ready while the rest
  (a slow image, an advertisement) still loads; the state then says so. That holds for opening a tab, for
  `goto()` and for a click or key press that starts a navigation.
- State reads after an action wait for the page's answer instead of a fixed delay: until the fetch, XHR and
  script requests in flight are answered (each for at most 1.5 s, 3 s from the action) and the DOM has had
  no mutations for 60 ms. A read that finds nothing changed by a click waits up to 1 s from the click for a
  first change.
- Screenshots are captured in CSS pixels, so points in the image are the points `click([x, y])` takes. While
  the page scrolls, for example smoothly to a link's target, the capture waits up to 2 s for it to stand still.
- `tab.hover()` and `locator.hover()` open hover menus; `tab.drag()` takes element numbers or points and
  `locator.dragTo()` drags onto another element; `tab.dev.requests()` lists recent network requests,
  for example to confirm a submission made with `fetch`.
- Input that opens a JavaScript dialog returns immediately; the dialog is reported and handled with
  `getJsDialog()`. A screenshot of a page behind an open dialog fails at once with that pointer, since
  such a page answers no capture.
- A `js` call that the client cancels (the user interrupts the agent) stops at once, like one that runs
  into its timeout: its code, and what earlier calls left running, acts on no page and fetches nothing
  afterwards; Node.js modules and other processes it started may still run. Variables stay, unless the code
  never paused (an endless loop); then the REPL starts afresh and the reply says so. The reply also says that an action
  already sent may have taken effect. A cancelled call that was still waiting for its turn never runs.
  Browser requests that the stopped code had already sent are cancelled in the extension as well: one
  that has not reached its last check before acting takes no effect. The reply says when the extension
  could not confirm that (it is unreachable or older than the server).
- The REPL has Node.js's usual globals (`process`, `require`, `fetch`, `AbortController`, `crypto` and
  others). What its code prints to standard output goes to the server's log, not into the MCP stream.
- A tab whose page crashed fails calls at once with a message to load it again; `tab.reload()` and
  `tab.goto(url)` do that. A tab that closed is reported as closed, not as a tab to ask the user for.
- When the browser has no normal window, `createBrowserTab` opens its tab in a new window that does
  not take the focus. On macOS, Brave keeps its extensions running after its last window closes, so
  this works there; Chrome stops them (seen in Chrome for Testing 156), so calls say that the
  extension did not connect until a window is open again.
- Console logs include only the page's own contexts, not other extensions' content scripts.
- All frames, including cross-origin ones in other processes, are part of the accessibility tree and
  accept input by element number. Playwright locators reach them too, through `frameLocator()`.
- Clicks aim at the center of the element's visible part and check that the element receives them: a
  click by element number waits up to 1 s and a locator click up to its timeout for a covering element
  (an overlay, a toast) to go away, then fails naming what would receive the click instead (also when
  the element has `pointer-events: none`). If a menu appears under the pointer during movement,
  the final check can stop the press. `{ force: true }` clicks the point anyway. An action on an element that a page script replaced
  since the read (Wikipedia's search field becomes a combo box) goes to the element that took its
  place only when that one is new to the page and the only one of its name and role in that document,
  and the old one was the only one in its read. Otherwise an action on a removed element fails with a
  pointer to `getAXState()` instead of changing the detached node or another element of the same name.
- Clicks, hovers, drags and wheel scrolls move the pointer as a mouse does: it travels to the point in
  a few steps along a slight curve from where it last was, rests briefly, and a click holds the button
  for about 70 ms with the pressure a mouse reports. This adds about 0.2 s per click. Some pages score
  how the pointer reached a click: in December 2026 Gemini answered every message with a canned
  refusal ("I'm only a language model") after a click whose events arrived at once, and answered
  normally after a click made this way. `{ fast: true }` on a click jumps to the point and clicks at
  once, as before. This makes automated input harder to tell apart, not impossible: the browser still
  shows its "started debugging" bar, and a page can find other signs.
- `waitForLoadState({ state: "networkidle" })` waits until the tab has had no request in flight for
  500 ms. `waitForEvent("download")` takes the next download the tab starts, or a tab it opened (such
  as a `target=_blank` link to an attachment): a download counts when that tab reported it, either
  through the debugger (`Page.downloadWillBegin`) or because the extension held the tab's first
  document response (CDP `Fetch`) and saw a file, or when it is the only one that fits the address, time and
  referrer of a tab the agent just opened. A download nothing ties to the tab is never handed out.
  Reports and downloads are matched by address and order, so if you download from the very same address
  within the same few milliseconds, the two files can be swapped.
- Locators reach into open shadow roots, including searches scoped to the host. Text searches skip the document head.
- `locator.isChecked()` reads checkboxes, radios and switches. A mixed state returns `false`.
  `check()`, `uncheck()` and `setChecked(boolean)`
  verify the original control after a click and refuse a mixed checkbox if one click would set the opposite state. If the page replaces it or updates it later, read the current state
  before retrying. `selectOption("x")` and `setValue` on a select prefer an exact value over a visible label.
  Use `selectOption({ label: "x" })` to select by label, or specify an index. All supplied fields must match.
- A page that stops responding (an endless script) makes the tool's own commands fail after 8 s with
  a message saying so, instead of hanging; reading whole pages, screenshots and the agent's own code
  in the page may take up to 30 s.
- The `management` capability organizes tabs but cannot navigate them; pages are opened and driven
  through tab objects.
- Agent tabs are kept from being discarded when the browser frees memory, since a discarded tab loses
  its page and what the agent typed. A tab that is discarded anyway (one the user shares, or by hand)
  fails page calls with a message to reload it.
- Without a connected extension, every browser call waits 8 s and fails, and agents are told to stop
  and tell the user rather than reach the pages another way; `bruse doctor` shows what is missing.
- The first call of a new session connects within about 0.5 s, or a few seconds when no session has
  run for a while: the extension retries twice a second, and the browser spaces out repeated failed
  connections. The browser logs the refused connections on the extension's card under **Errors**,
  which is expected. When the extension's process crashes, the extension comes back by itself: the
  browser starts it again at its next alarm, scheduled every 30 s, and it reconnects a moment later.
- `tab.setViewport()` overrides the viewport for responsive testing; `browser.capabilities.get("management")`
  organizes windows, tabs, tab groups and bookmarks; `tab.content` exports YouTube transcripts and
  Google Docs, Sheets and Slides to local files.
- The browser lets an extension open a `data:` address only in a new tab (`createBrowserTab`), not
  navigate an existing tab to one, and internal (`brave://`, `chrome://`) pages are refused. An address
  that is a file to download loads no page: `tab.goto()` says so, and the file comes through
  `waitForEvent("download")`.

## Development

The code layout, working on the code and the benchmarks are in [docs/development.md](docs/development.md).
Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
