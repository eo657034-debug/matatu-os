#!/usr/bin/env node
/**
 * Runs the backend suite against a disposable PostgreSQL database.
 *
 * Some tests drain the real SMS outbox and close real money rows, so they refuse
 * to run against a database that already holds undelivered or unresolved data.
 * This creates a throwaway database, applies every migration, runs the tests, and
 * drops it again. The configured DATABASE_URL is used only for host/credentials;
 * the database named in it is never touched.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function baseDatabaseUrl() {
  if (!process.env.DATABASE_URL) {
    const envFile = resolve(root, ".env");
    if (!existsSync(envFile)) throw new Error("DATABASE_URL is not set and no .env file exists");
    process.loadEnvFile(envFile);
  }
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("DATABASE_URL is not set");
  return value;
}

const baseUrl = new URL(baseDatabaseUrl());
const databaseName = `matatu_os_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
if (!/^matatu_os_test_[a-z0-9]+$/.test(databaseName)) throw new Error("refusing to use an unexpected database name");

const runUrl = new URL(baseUrl);
runUrl.pathname = `/${databaseName}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = "/postgres";

function run(label, command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, NODE_ENV: "test", DATABASE_URL: runUrl.toString() }
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}`);
}

run("Prisma client generation", "corepack", ["pnpm", "exec", "prisma", "generate", "--schema", "prisma/schema.prisma"]);
const { PrismaClient } = await import("@prisma/client");

const admin = new PrismaClient({ datasourceUrl: adminUrl.toString() });
let exitCode = 1;
try {
  await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);
  console.log(`[test-isolated] created ${databaseName}`);
  run("prisma migrate deploy", "corepack", ["pnpm", "exec", "prisma", "migrate", "deploy", "--schema", "prisma/schema.prisma"]);
  run("backend tests", "corepack", ["pnpm", "--filter", "@matatu/api", "test"]);
  exitCode = 0;
} catch (error) {
  console.error(`[test-isolated] ${error instanceof Error ? error.message : error}`);
} finally {
  try {
    await admin.$queryRawUnsafe(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      databaseName
    );
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
    console.log(`[test-isolated] dropped ${databaseName}`);
  } catch (error) {
    console.error(`[test-isolated] could not drop ${databaseName}: ${error instanceof Error ? error.message : error}`);
  }
  await admin.$disconnect();
}

process.exit(exitCode);
