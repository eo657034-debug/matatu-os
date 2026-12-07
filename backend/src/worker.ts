import { env } from "./config/env.js";
import { prisma } from "./db/prisma.js";
import { startBackgroundJobs, stopBackgroundJobs } from "./jobs/scheduler.js";

if (!env.RUN_BACKGROUND_JOBS) {
  console.error("RUN_BACKGROUND_JOBS must be true for the background worker process.");
  process.exit(1);
}

startBackgroundJobs();

const keepAlive = setInterval(() => undefined, 60_000);
let shuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; stopping background jobs`);

  const deadline = setTimeout(() => {
    console.error("Worker shutdown deadline exceeded");
    process.exit(1);
  }, 20_000);
  deadline.unref();

  stopBackgroundJobs();
  clearInterval(keepAlive);
  try {
    await prisma.$disconnect();
    process.exitCode = exitCode;
  } catch {
    console.error("Worker database shutdown failed");
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}

function faultCode(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? `${error.name}:${code}` : error.name;
  }
  return typeof error;
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  console.error(`[Worker] Unhandled rejection (${faultCode(reason)}); stopping`);
  void shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (error) => {
  console.error(`[Worker] Uncaught exception (${faultCode(error)}); stopping`);
  void shutdown("uncaughtException", 1);
});
