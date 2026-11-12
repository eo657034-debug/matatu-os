#!/usr/bin/env node
import { cp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sites = [
  { app: "creator", pkg: "@matatu/creator", host: "creator.example.com" },
  { app: "admin", pkg: "@matatu/admin", host: "admin.example.com" },
  { app: "driver", pkg: "@matatu/driver", host: "driver.example.com" },
  { app: "passenger", pkg: "@matatu/passenger", host: "ride.example.com" }
];
const requiredFiles = ["index.html", "manifest.webmanifest", "sw.js", "offline.html"];

function fail(message) {
  console.error(`\nERROR ${message}`);
  process.exit(1);
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

const releaseDir = path.join(root, "release");
await rm(releaseDir, { recursive: true, force: true });

if (!process.env.VITE_API_URL) {
  console.warn(
    "\nWARNING VITE_API_URL is not set. The bundles will call https://<page-host>:8080 at runtime.\n" +
      "Set VITE_API_URL=https://api.example.com before building a real release.\n"
  );
} else {
  console.log(`API URL baked into the bundles: ${process.env.VITE_API_URL}`);
}

for (const site of sites) {
  console.log(`\n==> Building ${site.pkg}`);
  const build = spawnSync("corepack", ["pnpm", "--filter", site.pkg, "build"], {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32"
  });
  if (build.status !== 0) fail(`${site.pkg} build failed`);

  const dist = path.join(root, "apps", site.app, "dist");
  if (!(await exists(dist))) fail(`${site.app} has no dist folder after build`);

  for (const file of requiredFiles) {
    if (!(await exists(path.join(dist, file)))) fail(`${site.app}/dist is missing ${file}`);
  }

  const manifest = JSON.parse(await readFile(path.join(dist, "manifest.webmanifest"), "utf8"));
  for (const field of ["name", "short_name", "start_url", "display", "icons"]) {
    if (!manifest[field]) fail(`${site.app} manifest is missing ${field}`);
  }
  if (!Array.isArray(manifest.icons) || manifest.icons.length < 2) fail(`${site.app} manifest needs 192 and 512 icons`);
  for (const icon of manifest.icons) {
    const iconPath = path.join(dist, icon.src.replace(/^\//, ""));
    if (!(await exists(iconPath))) fail(`${site.app} manifest lists a missing icon: ${icon.src}`);
  }

  const target = path.join(releaseDir, site.app);
  await mkdir(target, { recursive: true });
  await cp(dist, target, { recursive: true });
  console.log(`Staged ${site.app} -> release/${site.app} (${site.host})`);
}

console.log(`
Release bundles are in ${releaseDir}
Upload each folder to its host root (Caddy expects /srv/matatu-os/apps/<app>/dist).
Use release/passenger for Matatu GO and release/driver for the crew/driver web app.
The Android driver app is separate: corepack pnpm --filter @matatu/driver-native build:apk
`);
