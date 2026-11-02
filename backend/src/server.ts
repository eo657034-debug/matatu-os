import { createServer } from "node:http";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./db/prisma.js";
import { createRealtimeServer } from "./realtime/socket.js";
import { startHoldExpirationWorker, stopHoldExpirationWorker } from "./modules/bookings/expirationWorker.js";

const app = createApp();
const httpServer = createServer(app);
const realtime = createRealtimeServer(httpServer);

startHoldExpirationWorker();

httpServer.listen(env.PORT, () => {
  console.log(`Matatu OS API listening on http://localhost:${env.PORT}`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received; shutting down`);
  stopHoldExpirationWorker();
  realtime.close();
  await prisma.$disconnect();
  httpServer.close(() => process.exit(0));
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
