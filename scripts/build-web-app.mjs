#!/usr/bin/env node
/**
 * Production build for the four web apps.
 *
 * The monorepo `.env` belongs to the API and sets NODE_ENV=development, which
 * Vite adopts for `vite build`; that ships development React and the
 * development branch of `import.meta.env.PROD` (the service worker would never
 * register). Force the production node env and drop the variable Vite would
 * otherwise read back from the env files.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(join(process.cwd(), "package.json"));
const viteBin = join(dirname(require.resolve("vite/package.json")), "bin", "vite.js");
const env = { ...process.env, NODE_ENV: "production" };
delete env.VITE_USER_NODE_ENV;

const result = spawnSync(process.execPath, [viteBin, "build"], { cwd: process.cwd(), stdio: "inherit", env });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
