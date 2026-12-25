// Content exports from a tab into local files: YouTube transcripts and Google Workspace documents.
// Both read through the page itself, so they use the user's signed-in session.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

const TRANSCRIPT_WAIT_MS = 8_000;

const GSUITE_FORMATS = {
  document: { pdf: "export?format=pdf", docx: "export?format=docx", md: "export?format=md", txt: "export?format=txt" },
  spreadsheets: { xlsx: "export?format=xlsx", csv: "export?format=csv", pdf: "export?format=pdf" },
  presentation: { pptx: "export/pptx", pdf: "export/pdf" },
};

// A file name without path separators or leading dots, so it stays inside the export directory.
function safeName(text) {
  return (text || "export").replace(/[^\p{L}\p{N} ._-]+/gu, "_").replace(/^[.\s]+/, "").trim().slice(0, 80) || "export";
}

// Exports go to a directory of this process that only the user can read (mkdtemp creates it with mode
// 0700), and a file never replaces an earlier export or follows a path planted there.
let exportDir = null;
function save(name, data) {
  exportDir ??= mkdtempSync(join(tmpdir(), "browser-control-exports-"));
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const path = join(exportDir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      writeFileSync(path, data, { mode: 0o600, flag: "wx" });
      return path;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

// Reads caption tracks from the player, falling back to the page's transcript panel.
const READ_TRANSCRIPT = `async (waitMs) => {
  const player = document.querySelector("#movie_player");
  const response = player?.getPlayerResponse?.() ?? window.ytInitialPlayerResponse;
  const tracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const track = tracks.find((t) => t.kind !== "asr") ?? tracks[0];
  if (track) {
    try {
      const json = await (await fetch(track.baseUrl + "&fmt=json3", { credentials: "include" })).json();
      const lines = (json.events ?? []).filter((e) => e.segs).map((e) => {
        const seconds = Math.floor((e.tStartMs ?? 0) / 1000);
        const stamp = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
        return stamp + " " + e.segs.map((s) => s.utf8).join("").replace(/\\n/g, " ").trim();
      }).filter((line) => line.split(" ").length > 1);
      if (lines.length) return lines.join("\\n");
    } catch {}
  }
  const segments = () => [...document.querySelectorAll("ytd-transcript-segment-renderer, transcript-segment-view-model")];
  if (!segments().length) {
    document.querySelector("#description-inline-expander #expand, tp-yt-paper-button#expand")?.click();
    await new Promise((r) => setTimeout(r, 400));
    const button =
      document.querySelector("ytd-video-description-transcript-section-renderer button") ??
      [...document.querySelectorAll("button")].find((b) => /transcript|transkrypcj/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
    button?.click();
    const deadline = Date.now() + waitMs;
    while (!segments().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  }
  const lines = segments().map((segment) => {
    const stamp = segment.querySelector(".segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp")?.textContent.trim();
    const text = segment.querySelector(".segment-text, [role=text], .ytAttributedStringHost")?.textContent.trim();
    return stamp && text ? stamp + " " + text : segment.innerText.split("\\n").filter(Boolean).pop();
  }).filter(Boolean);
  if (!lines.length) throw new Error("This video has no transcript available");
  return lines.join("\\n");
}`;

export function createContentApi(tab) {
  return {
    async exportYouTubeTranscript() {
      const url = new URL(await tab.url());
      if (!/(^|\.)youtube\.com$/.test(url.hostname) || url.pathname !== "/watch") throw new Error("Open a youtube.com/watch page first");
      const text = await tab.evaluateInPage(`(${READ_TRANSCRIPT})(${TRANSCRIPT_WAIT_MS})`);
      const title = (await tab.title())?.replace(/^\(\d+\)\s*/, "").replace(/ - YouTube$/, "");
      return save(`${safeName(title)}-${safeName(url.searchParams.get("v"))}.txt`, text);
    },

    async exportGsuite(type) {
      const url = new URL(await tab.url());
      const match = url.pathname.match(/^\/(document|spreadsheets|presentation)(\/u\/\d+)?\/d\/([^/]+)/);
      if (url.hostname !== "docs.google.com" || !match) throw new Error("Open a Google Docs, Sheets or Slides document first");
      // With several accounts signed in, the address names the one in use (/u/1/).
      const [, kind, account = "", id] = match;
      const suffix = GSUITE_FORMATS[kind][type];
      if (!suffix) throw new Error(`Google ${kind} cannot be exported as ${type}; use one of ${Object.keys(GSUITE_FORMATS[kind]).join(", ")}`);
      // A CSV file holds one sheet; without its gid, Google sends the first.
      const gid = type === "csv" ? (url.hash.match(/\bgid=(\d+)/)?.[1] ?? url.search.match(/\bgid=(\d+)/)?.[1]) : undefined;
      const path = `/${kind}${account}/d/${id}/${suffix}${gid ? `&gid=${gid}` : ""}`;
      const base64 = await tab.evaluateInPage(`(async () => {
        const response = await fetch(${JSON.stringify(path)}, { credentials: "include" });
        if (!response.ok) throw new Error("Export failed with HTTP " + response.status);
        const bytes = new Uint8Array(await response.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(binary);
      })()`);
      return save(`${safeName((await tab.title())?.replace(/ - Google (Docs|Sheets|Slides)$/, ""))}.${type}`, Buffer.from(base64, "base64"));
    },
  };
}
