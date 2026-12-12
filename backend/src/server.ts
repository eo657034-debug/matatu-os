import { createServer } from "node:http";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./db/prisma.js";
import { closeRealtimeRedis, createRealtimeServer } from "./realtime/socket.js";
import { startBackgroundJobs, stopBackgroundJobs } from "./jobs/scheduler.js";
import { startHoldExpirationWorker } from "./modules/bookings/expirationWorker.js";

const SHUTDOWN_DEADLINE_MS = 20_000;

const app = createApp();
const httpServer = createServer(app);
// Bound slow clients and stuck requests so one deployment cannot exhaust sockets.
httpServer.requestTimeout = 30_000;
httpServer.headersTimeout = 15_000;
httpServer.keepAliveTimeout = 5_000;

const realtime = createRealtimeServer(httpServer);

startHoldExpirationWorker();
if (env.RUN_BACKGROUND_JOBS) startBackgroundJobs();

httpServer.listen(env.PORT, env.BIND_HOST, () => {
  console.log(`Matatu OS API listening on ${env.BIND_HOST}:${env.PORT}`);
});

let shuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; shutting down`);

  const deadline = setTimeout(() => {
    console.error("Shutdown deadline exceeded; exiting");
    process.exit(1);
  }, SHUTDOWN_DEADLINE_MS);
  deadline.unref();

  stopBackgroundJobs();
  realtime.close();
  await closeRealtimeRedis();
  httpServer.closeIdleConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await prisma.$disconnect();
  clearTimeout(deadline);
  process.exit(exitCode);
}

// Only the error name/code is logged: provider and Prisma errors can embed
// request data, phone numbers, or credential material in their messages.
function faultCode(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? `${error.name}:${code}` : error.name;
  }
  return typeof error;
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// An unhandled rejection or uncaught exception leaves the process in an unknown
// state. Drain, then let systemd restart a clean process instead of serving
// money operations from a suspect runtime.
process.on("unhandledRejection", (reason) => {
  console.error(`[Process] Unhandled rejection (${faultCode(reason)}); restarting`);
  void shutdown("unhandledRejection", 1);
});

process.on("uncaughtException", (error) => {
  console.error(`[Process] Uncaught exception (${faultCode(error)}); restarting`);
  void shutdown("uncaughtException", 1);
});
