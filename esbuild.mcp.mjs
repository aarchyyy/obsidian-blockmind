import fs from "node:fs";
import esbuild from "esbuild";
import process from "process";
import builtins from "builtin-modules";

const prod = process.argv[2] === "production";

const nodeExternals = Array.from(
  new Set([
    "node:sqlite",
    ...builtins,
    ...builtins.map((m) => `node:${m}`),
  ])
);

const context = await esbuild.context({
  banner: {
    js: "#!/usr/bin/env node",
  },
  entryPoints: ["src/mcp/server.ts"],
  bundle: true,
  external: nodeExternals,
  format: "esm",
  target: "node22",
  platform: "node",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "dist/blockmind-mcp.mjs",
  minify: prod,
});

if (prod) {
  await context.rebuild();
  try {
    fs.chmodSync("dist/blockmind-mcp.mjs", 0o755);
  } catch {
    // Non-fatal on platforms without POSIX chmod
  }
  process.exit(0);
} else {
  await context.watch();
}
