// MCP server settings.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));

// User-visible product name, which also names the data directory below.
export const PRODUCT_NAME = manifest.name;

// Where programs keep a user's data; the XDG specification has a relative path ignored.
const { XDG_DATA_HOME = "" } = process.env;
export const DATA_HOME = isAbsolute(XDG_DATA_HOME) ? XDG_DATA_HOME : join(homedir(), ".local", "share");

// Everything setup and the server keep for this user: the installed copy (browser/) and the pairing
// state (state/).
export const DATA_DIR = join(DATA_HOME, PRODUCT_NAME.toLowerCase());

export const STATE_DIR = process.env.BROWSER_CONTROL_STATE_DIR ?? join(DATA_DIR, "state");

// Secret that MCP servers present to the hub; web pages cannot read it, so they cannot drive the hub.
export const TOKEN_PATH = join(STATE_DIR, "hub-token");

// File in an installed copy naming the browser/ folder setup copied it from, for example Homebrew's
// stable opt path, so the server can tell when a newer version waits for `bruse setup`.
export const UPDATE_SOURCE_FILE = "update-source.json";

// Code of the error a server gets when the hub on the port runs another version, which it cannot talk to.
export const HUB_VERSION_MISMATCH = "HUB_VERSION_MISMATCH";

// Native host supplies this secret to the extension; hub and extension prove it to each other.
export const EXTENSION_SECRET_PATH = join(STATE_DIR, "extension-secret");
// What a complete pairing secret looks like; a file holding anything else holds no secret.
export const COMPLETE_SECRET = /^[0-9a-f]{64}$/;

// Chromium derives an extension's ID from the SHA-256 of its manifest key, written with letters a-p.
/** @param {string} manifestKey */
export function extensionId(manifestKey) {
  const hash = createHash("sha256").update(Buffer.from(manifestKey, "base64")).digest("hex").slice(0, 32);
  return [...hash].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join("");
}

// The extension the hub accepts: the unpacked copy, whose ID the manifest key pins.
export const EXTENSION_ORIGINS = new Set([`chrome-extension://${extensionId(manifest.key)}`]);

// The release version, from the manifest of the extension shipped with this server.
export const VERSION = manifest.version;
