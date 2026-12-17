import fs from "node:fs";
import path from "node:path";
import esbuild from "esbuild";
import process from "process";

const prod = process.argv[2] === "production";

async function buildWorkbenchHtml() {
  const result = await esbuild.build({
    entryPoints: ["src/app/workbench.ts"],
    bundle: true,
    write: false,
    format: "iife",
    target: "es2022",
    platform: "browser",
    minify: prod,
    sourcemap: prod ? false : "inline",
  });

  const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
  const cssCode = fs
    .readFileSync(path.resolve("src/app/workbench.css"), "utf8")
    .replace(/<\/style>/gi, "<\\/style>");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>BlockMind Workbench</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="root"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/workbench.html", html, "utf8");
  const kb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
  console.log(`[build:app] Built dist/workbench.html (${kb} KB)`);
}

await buildWorkbenchHtml();
