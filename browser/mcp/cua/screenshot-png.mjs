import { crc32, inflateSync } from "node:zlib";

// Chrome for Testing returns non-interlaced 8-bit RGB, sometimes with multiple IDATs.
// Only decode the browser's own lossless screenshots. Bounds are checked before capture.
const signature = Buffer.from("89504e470d0a1a0a", "hex");

/** @param {number} width @param {number} height */
export function checkSize(width, height) {
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 8192) || width * height > 8_388_608) {
    throw new Error("Unsupported viewport size for screenshot comparison. Use setViewport() to limit it to 8,388,608 pixels and 8192 pixels per side");
  }
}

/** @param {string} data @param {number} width @param {number} height */
export function decodeScreenshot(data, width, height) {
  checkSize(width, height);
  if (data.length > 48 * 1024 * 1024) throw new Error("Screenshot data too large for comparison");
  const png = Buffer.from(data, "base64");
  if (png.length < 45 || !png.subarray(0, 8).equals(signature) || png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("Expected a PNG screenshot from the browser");
  }
  if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw new Error("Screenshot dimensions do not match the CSS viewport");
  const channels = png[25] === 2 ? 3 : png[25] === 6 ? 4 : 0;
  if (png[24] !== 8 || !channels || png[26] || png[27] || png[28]) throw new Error("Unsupported screenshot pixel format");
  const parts = [];
  let complete = false;
  let chunks = 0;
  for (let i = 8; i + 12 <= png.length;) {
    // Bound the number of views into the input as well as the bytes they cover.
    if (++chunks > 16_384) throw new Error("Too many chunks in PNG screenshot");
    const end = i + 8 + png.readUInt32BE(i);
    if (end + 4 > png.length || crc32(png.subarray(i + 4, end)) !== png.readUInt32BE(end)) throw new Error("Damaged PNG screenshot");
    const type = png.toString("ascii", i + 4, i + 8);
    if (type === "IDAT") parts.push(png.subarray(i + 8, end));
    if (type === "IEND") {
      complete = end === i + 8 && end + 4 === png.length;
      break;
    }
    i = end + 4;
  }
  if (!complete || !parts.length) throw new Error("Incomplete PNG screenshot");
  const stride = 1 + width * channels;
  const length = height * stride;
  const pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: length });
  if (pixels.length !== length) throw new Error("Incomplete screenshot pixels");
  for (let row = 0; row < length; row += stride) {
    const filter = pixels[row];
    if (filter === 0) continue;
    if (filter > 4) throw new Error("Unsupported PNG scanline filter");
    for (let i = row + 1; i < row + stride; i++) {
      const left = i - row > channels ? pixels[i - channels] : 0;
      const up = row ? pixels[i - stride] : 0;
      const corner = row && i - row > channels ? pixels[i - stride - channels] : 0;
      pixels[i] += filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
    }
  }
  return { width, height, channels, pixels };
}

// PNG filter 4 picks the nearest sample, breaking ties in left, up, corner order.
function paeth(left, up, corner) {
  const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
  return a <= b && a <= c ? left : b <= c ? up : corner;
}
