import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PRODUCT_NAME } from "./src/brand";

const root = import.meta.dir;
const outDir = join(root, "dist");

const built = await Bun.build({
  entrypoints: [join(root, "src/main.ts")],
  target: "browser",
  format: "esm",
  minify: true,
});

if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}

const script = (await built.outputs[0]!.text()).replace(/<\/script/gi, "<\\/script");
const style = (await readFile(join(root, "src/style.css"), "utf8")).replace(/\s+/g, " ").trim();
const page = await readFile(join(root, "src/index.html"), "utf8");

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const html = page
  .replaceAll("{{PRODUCT_NAME}}", () => escapeHtml(PRODUCT_NAME))
  .replace("<style></style>", () => `<style>${style}</style>`)
  .replace('<script type="module"></script>', () => `<script type="module">${script}</script>`);

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "index.html"), html);

const gzipped = Bun.gzipSync(new TextEncoder().encode(html)).length;
console.log(`web/dist/index.html  ${html.length} bytes  ${gzipped} gzipped`);
