// Render the two editable SVG masters in the same engine that draws the popup.
// Run by hand after artwork changes. The extension ships the resulting PNGs.
import { readFile, writeFile } from "node:fs/promises";
import { startEnvironment } from "../test/harness.mjs";

const icons = new URL("../browser/extension/icons/", import.meta.url);
const browser = await startEnvironment();
try {
  for (const size of [16, 32, 48, 128]) {
    const source = size <= 32 ? new URL("../docs/brand/toolbar.svg", import.meta.url) : new URL("mascot.svg", icons);
    const svg = (await readFile(source)).toString("base64");
    const png = await browser.inPopup(`(async () => {
      const image = new Image();
      image.src = "data:image/svg+xml;base64,${svg}";
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = ${size};
      canvas.getContext("2d").drawImage(image, 0, 0, ${size}, ${size});
      return canvas.toDataURL().split(",")[1];
    })()`);
    await writeFile(new URL(`icon-${size}.png`, icons), Buffer.from(png, "base64"));
  }
} finally {
  await browser.close();
}
