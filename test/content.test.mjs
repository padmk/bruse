// Exports of Google documents: which address the page is asked for. No browser is needed.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { after, test } from "node:test";
import { createContentApi } from "../browser/mcp/cua/content.mjs";

let exportDir;
after(() => exportDir && rmSync(exportDir, { recursive: true }));

async function exportedFrom(url, type) {
  let requested;
  const tab = {
    url: async () => url,
    title: async () => "Plan - Google Sheets",
    evaluateInPage: async (/** @type {string} */ code) => {
      requested = JSON.parse(code.match(/fetch\((".*?")/)?.[1] ?? "null");
      return "";
    },
  };
  exportDir = dirname(await createContentApi(tab).exportGsuite(type));
  return requested;
}

test("an export keeps the account of the open document and the open sheet", async () => {
  const sheets = "https://docs.google.com/spreadsheets";
  assert.equal(await exportedFrom("https://docs.google.com/document/d/ID/edit", "pdf"), "/document/d/ID/export?format=pdf");
  assert.equal(await exportedFrom("https://docs.google.com/document/u/1/d/ID/edit", "pdf"), "/document/u/1/d/ID/export?format=pdf");
  assert.equal(await exportedFrom(`${sheets}/d/ID/edit?gid=5#gid=123`, "csv"), "/spreadsheets/d/ID/export?format=csv&gid=123");
  assert.equal(await exportedFrom(`${sheets}/u/2/d/ID/edit?gid=5`, "csv"), "/spreadsheets/u/2/d/ID/export?format=csv&gid=5");
  assert.equal(await exportedFrom(`${sheets}/d/ID/edit`, "csv"), "/spreadsheets/d/ID/export?format=csv");
  // The other formats hold every sheet.
  assert.equal(await exportedFrom(`${sheets}/d/ID/edit#gid=123`, "xlsx"), "/spreadsheets/d/ID/export?format=xlsx");
});
