import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PRODUCT_NAME } from "./src/brand";

const root = import.meta.dir;
const outDir = join(root, "dist");

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function page(entry: string, css: string, template: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(root, "src", entry)],
    target: "browser",
    format: "esm",
    minify: true,
  });
  if (!built.success) {
    for (const log of built.logs) console.error(log);
    process.exit(1);
  }
  const script = (await built.outputs[0]!.text()).replace(/<\/script/gi, "<\\/script");
  const style = (await readFile(join(root, "src", css), "utf8")).replace(/\s+/g, " ").trim();
  const html = await readFile(join(root, "src", template), "utf8");
  return html
    .replaceAll("{{PRODUCT_NAME}}", () => escapeHtml(PRODUCT_NAME))
    .replace("<style></style>", () => `<style>${style}</style>`)
    .replace('<script type="module"></script>', () => `<script type="module">${script}</script>`);
}

const pages: [string, string, string, string][] = [
  ["index.html", "main.ts", "style.css", "index.html"],
  ["dash.html", "dash.ts", "dash.css", "dash.html"],
  ["promo.html", "promo.ts", "promo.css", "promo.html"],
];

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
for (const [out, entry, css, template] of pages) {
  const html = await page(entry, css, template);
  await writeFile(join(outDir, out), html);
  const gzipped = Bun.gzipSync(new TextEncoder().encode(html)).length;
  console.log(`web/dist/${out}  ${html.length} bytes  ${gzipped} gzipped`);
}
