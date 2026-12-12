import { checkPdfSize } from "../../extension/shared.js";
import { PAGE_CODE_MS } from "./elements.mjs";

const PAPER_MM = { A3: [297, 420], A4: [210, 297], A5: [148, 210], Letter: [215.9, 279.4], Legal: [215.9, 355.6] };
const MM_PER_INCH = 25.4;

/**
 * @typedef {object} PdfOptions
 * @property {keyof typeof PAPER_MM} [format]
 * @property {boolean} [landscape]
 * @property {boolean} [printBackground]
 * @property {boolean} [preferCSSPageSize]
 * @property {number} [marginMm]
 * @property {number} [scale]
 * @property {string} [pageRanges]
 */

/** @param {PdfOptions} options */
function printOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Expected an object of PDF options");
  const { format = "A4", landscape = false, printBackground = false, preferCSSPageSize = false, marginMm = 10, scale = 1, pageRanges, ...extra } = options;
  if (Object.keys(extra).length) throw new Error(`Unknown PDF option: ${Object.keys(extra)[0]}`);
  if (typeof format !== "string" || !Object.hasOwn(PAPER_MM, format)) throw new Error("PDF format must be A3, A4, A5, Letter or Legal");
  for (const [name, value] of Object.entries({ landscape, printBackground, preferCSSPageSize })) {
    if (typeof value !== "boolean") throw new Error(`PDF ${name} must be a boolean`);
  }
  const [width, height] = PAPER_MM[format];
  if (!Number.isFinite(marginMm) || marginMm < 0 || marginMm * 2 >= width) throw new Error(`PDF marginMm must be nonnegative and less than ${width / 2} for ${format}`);
  if (!Number.isFinite(scale) || scale < 0.1 || scale > 2) throw new Error("PDF scale must be between 0.1 and 2");
  if (pageRanges !== undefined) {
    if (typeof pageRanges !== "string" || !pageRanges.trim()) throw new Error("Expected PDF pageRanges such as '1-3, 5'");
    if (pageRanges.length > 4096) throw new Error("PDF pageRanges must fit in 4096 characters");
    for (const range of pageRanges.split(",")) {
      const match = /^(\d{1,9})(?:\s*-\s*(\d{1,9}))?$/.exec(range.trim());
      if (!match || Number(match[1]) < 1 || (match[2] && Number(match[2]) < Number(match[1]))) throw new Error("Expected one-based PDF pageRanges such as '1-3, 5'");
    }
  }
  const margin = marginMm / MM_PER_INCH;
  return {
    paperWidth: width / MM_PER_INCH, paperHeight: height / MM_PER_INCH,
    marginTop: margin, marginRight: margin, marginBottom: margin, marginLeft: margin,
    landscape, printBackground, preferCSSPageSize, scale, pageRanges,
  };
}

/**
 * @param {import("./tab.mjs").Tab} tab
 * @param {PdfOptions} options
 */
export async function printPdf(tab, options) {
  const params = printOptions(options);
  await tab.settle();
  const cdp = tab.cdpSender(null, { timeoutMs: PAGE_CODE_MS });
  const { data } = await cdp("Page.printToPDF", params).catch((error) => {
    if (/^Page\.printToPDF:.*(?:wasn't found|method not found|not supported|not implemented|not available|-32601)/i.test(error.message)) {
      throw new Error("This browser does not support printing this tab to PDF", { cause: error });
    }
    throw error;
  });
  if (typeof data !== "string") throw new Error("The browser did not return PDF data");
  checkPdfSize(data);
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("ascii", 0, 5) !== "%PDF-" || !bytes.subarray(-32).toString("ascii").trimEnd().endsWith("%%EOF")) {
    throw new Error("The browser did not return a complete PDF");
  }
  return new Uint8Array(bytes);
}
