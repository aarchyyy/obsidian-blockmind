#!/usr/bin/env node
import fs from "fs";

const targetVersion = process.env.npm_package_version;
if (!targetVersion) {
  console.error("Missing npm_package_version environment variable.");
  process.exit(1);
}

const manifestPath = "manifest.json";
const versionsPath = "versions.json";

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const { minAppVersion } = manifest;
manifest.version = targetVersion;
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const versions = fs.existsSync(versionsPath)
  ? JSON.parse(fs.readFileSync(versionsPath, "utf8"))
  : {};
if (!Object.prototype.hasOwnProperty.call(versions, targetVersion)) {
  versions[targetVersion] = minAppVersion;
}
fs.writeFileSync(versionsPath, `${JSON.stringify(versions, null, 2)}\n`);
