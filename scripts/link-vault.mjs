#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const args = process.argv.slice(2);
const useCopy = args.includes("--copy");
const vaultPath = args.find((arg) => !arg.startsWith("-"));

if (!vaultPath) {
  console.error('Usage: npm run link-vault -- "/path/to/ObsidianVault" [--copy]');
  process.exit(1);
}

const resolvedVault = path.resolve(vaultPath);
if (!fs.existsSync(resolvedVault)) {
  console.error(`Target vault does not exist: ${resolvedVault}`);
  process.exit(1);
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = ["main.js", "manifest.json", "styles.css"];

for (const file of files) {
  const src = path.join(rootDir, file);
  if (!fs.existsSync(src)) {
    console.error(`Missing build artifact: ${src}. Run "npm run build" first.`);
    process.exit(1);
  }
}

const targetDir = path.join(resolvedVault, ".obsidian", "plugins", "obsidian-blockmind");
fs.mkdirSync(targetDir, { recursive: true });

for (const file of files) {
  const src = path.join(rootDir, file);
  const dest = path.join(targetDir, file);
  if (fs.existsSync(dest) || fs.lstatSync(dest, { throwIfNoEntry: false })) {
    fs.rmSync(dest, { force: true });
  }
  if (useCopy) {
    fs.copyFileSync(src, dest);
    console.log(`Copied ${file} -> ${dest}`);
  } else {
    fs.symlinkSync(src, dest);
    console.log(`Linked ${file} -> ${dest}`);
  }
}

console.log(`\nBlockMind installed in: ${targetDir}`);
console.log("Restart or reload Community Plugins in Obsidian to enable BlockMind.");
