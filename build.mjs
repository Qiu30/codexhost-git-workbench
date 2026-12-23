import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { zipSync } from "fflate";
import { bundledLanguages } from "shiki/langs";

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
// Keep grammar data out of the 2 MiB script budget. Embedded languages share assets.
const grammar = {};
const languages = {};
for (const [lang, load] of Object.entries(bundledLanguages)) {
  const data = (await load()).default;
  languages[lang] = data.map((entry) => entry.name);
  for (const entry of data)
    grammar["assets/syntax/" + entry.name + ".json"] ??= Buffer.from(JSON.stringify(entry));
}
const result = await build({
  entryPoints: ["web.mjs"],
  bundle: true,
  format: "esm",
  target: "es2022",
  write: false,
  define: {
    "process.env.NODE_ENV": '"production"',
    WORKBENCH_LANGUAGES: JSON.stringify(languages),
  },
  metafile: true,
  plugins: [
    {
      name: "local-highlighter-catalogs",
      setup(builder) {
        // The plugin registers its two themes and language loaders through Pierre's public API.
        builder.onResolve(
          { filter: /^(shiki\/langs|@pierre\/(theming\/themes|highlights\/themes\/loader))$/ },
          (args) => ({ path: args.path, namespace: "catalog" }),
        );
        builder.onLoad({ filter: /.*/, namespace: "catalog" }, () => ({
          contents: "export const themes = {}, bundledLanguages = {}",
        }));
      },
    },
  ],
  minify: true,
  legalComments: "inline",
});
const modules = new Set(["node_modules/@shikijs/langs", "node_modules/shiki"]);
for (const input of Object.keys(result.metafile.inputs)) {
  const dir = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
  if (dir) modules.add(dir);
}
const licenses = ["graph.LICENSE"];
for (const dir of modules) {
  for (const name of readdirSync(dir))
    if (/^(license|notice)(\..+)?$/i.test(name)) licenses.push(dir + "/" + name);
}
const notices = licenses.map((path) => path + "\n" + readFileSync(path, "utf8")).join("\n\n");
const bundle = {
  ...grammar,
  "manifest.json": readFileSync("manifest.json"),
  "web.mjs": result.outputFiles[0].contents,
  "backend.mjs": (
    await build({
      entryPoints: ["backend.mjs"],
      bundle: true,
      platform: "node",
      format: "esm",
      write: false,
    })
  ).outputFiles[0].contents,
  "panel.css": Buffer.concat(["panel.css", "diff.css", "mobile.css"].map((path) => readFileSync(path))),
  "THIRD_PARTY_NOTICES.txt": Buffer.from(
    "Graph adapted from codex-host/apps/web-ui, git-graph-layout.ts\n" + notices,
  ),
};
for (const path of [manifest.icon, ...manifest.screenshots]) {
  const bytes = readFileSync(path);
  const limit = path === manifest.icon ? 128 : 512;
  if (bytes.length > limit * 1024) throw new Error(`${path} exceeds ${limit} KiB`);
  bundle[path] = bytes;
}
if (bundle["web.mjs"].length > 2 * 1024 * 1024) throw new Error("Web entry exceeds 2 MiB");
mkdirSync("dist", { recursive: true });
const output = "dist/git-workbench-" + manifest.version + ".zip";
const zip = zipSync(bundle);
writeFileSync(output, zip);
console.log(output, zip.length, "bytes; web module", bundle["web.mjs"].length, "bytes");
