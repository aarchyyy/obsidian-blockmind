import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WORKBENCH_RESOURCE_URI = "ui://blockmind/workbench.html";
export const WORKBENCH_MIME_TYPE = "text/html;profile=mcp-app";

const FALLBACK_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>BlockMind Workbench</title>
  <style>
    body { font-family: var(--font-sans, system-ui, sans-serif); margin: 0; padding: 24px; background: var(--color-background-primary, #fff); color: var(--color-text-primary, #1f1f1f); }
    .box { border: 1px solid var(--color-border-primary, #e2e8f0); border-radius: 10px; padding: 16px; }
  </style>
</head>
<body>
  <div class="box">
    <h3>BlockMind Workbench</h3>
    <p>Workbench bundle not built yet. Run <code>npm run build:app</code>.</p>
  </div>
</body>
</html>`;

export function loadWorkbenchHtml(explicitPath?: string): string {
  const candidates: string[] = [];
  if (explicitPath?.trim()) {
    candidates.push(path.resolve(explicitPath.trim()));
  }
  if (process.env.BLOCKMIND_APP_HTML?.trim()) {
    candidates.push(path.resolve(process.env.BLOCKMIND_APP_HTML.trim()));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.join(here, "workbench.html"));
    candidates.push(path.resolve(here, "../../dist/workbench.html"));
  } catch {
    // Ignore import.meta.url errors in synthetic test environments
  }
  candidates.push(path.resolve(process.cwd(), "dist", "workbench.html"));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const html = fs.readFileSync(candidate, "utf8");
        if (html.trim()) return html;
      }
    } catch {
      // Try next candidate
    }
  }
  return FALLBACK_HTML;
}
