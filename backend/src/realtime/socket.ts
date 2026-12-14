import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { createClient } from "redis";
import { env } from "../config/env.js";
import { isPrivateNetworkOrigin } from "../config/origins.js";
import { prisma } from "../db/prisma.js";
import { verifyAccessToken } from "../modules/auth/tokens.js";
import { isSessionPastAbsoluteLifetime } from "../modules/auth/middleware.js";
import { isCreatorOwner } from "../modules/auth/creatorAccess.js";

type SocketAuth = { userId: string; role: string; sessionId: string };
let realtimeServer: Server | undefined;
let redisPubClient: ReturnType<typeof createClient> | undefined;
let redisSubClient: ReturnType<typeof createClient> | undefined;

export async function closeRealtimeRedis(): Promise<void> {
  await Promise.allSettled([
    redisPubClient?.isOpen ? redisPubClient.quit() : Promise.resolve(),
    redisSubClient?.isOpen ? redisSubClient.quit() : Promise.resolve()
  ]);
  redisPubClient = undefined;
  redisSubClient = undefined;
}

export function createRealtimeServer(httpServer: HttpServer) {
  const allowedOrigins = [
    ...env.WEB_ORIGINS,
    ...(env.NODE_ENV === "development"
    ? [3000, 3001, 3002, 3003, 5173, 5174, 5175, 5176].flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`])
      : [])
  ];
  const io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        const allowed = !origin || allowedOrigins.includes(origin) || (env.NODE_ENV === "development" && isPrivateNetworkOrigin(origin));
        callback(null, allowed);
      },
      credentials: true
    }
  });
  realtimeServer = io;

  if (env.REDIS_URL) {
    redisPubClient = createClient({ url: env.REDIS_URL });
    redisSubClient = redisPubClient.duplicate();
    Promise.all([redisPubClient.connect(), redisSubClient.connect()])
      .then(() => {
        io.adapter(createAdapter(redisPubClient!, redisSubClient!));
        console.log("[Realtime] Socket.IO Redis adapter connected");
      })
      .catch((error) => {
        console.error("[Realtime] Socket.IO Redis adapter failed to connect", error instanceof Error ? error.name : "UNKNOWN");
      });
  }

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) return next(new Error("Authentication required"));
      const { payload } = await verifyAccessToken(token);
      if (typeof payload.sub !== "string" || typeof payload.sid !== "string" || typeof payload.role !== "string") return next(new Error("Invalid authentication token"));
      const session = await prisma.session.findUnique({
        where: { id: payload.sid },
        include: { user: { select: { role: true, phoneHash: true } } }
      });
      if (!session || session.userId !== payload.sub || session.revokedAt || session.expiresAt <= new Date() || isSessionPastAbsoluteLifetime(session)) return next(new Error("Session expired or revoked"));
      if (session.user.role === "CREATOR" && (!session.user.phoneHash || !isCreatorOwner(session.user.phoneHash))) {
        await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
        return next(new Error("Creator owner restriction"));
      }
      socket.data.auth = { userId: payload.sub, role: payload.role, sessionId: session.id } satisfies SocketAuth;
      next();
    } catch {
      next(new Error("Invalid authentication token"));
    }
  });

  io.on("connection", (socket) => {
    const auth = socket.data.auth as SocketAuth;
    socket.join(`user:${auth.userId}`);

    socket.on("sacco:subscribe", async (saccoId: string, acknowledge?: (result: { ok: boolean; error?: string }) => void) => {
      const membership = auth.role === "CREATOR" ? true : Boolean(await prisma.membership.findUnique({ where: { userId_saccoId: { userId: auth.userId, saccoId } }, select: { id: true, status: true } }).then((value: { status: string } | null) => value?.status === "ACTIVE"));
      if (!membership) { acknowledge?.({ ok: false, error: "SACCO access denied" }); return; }
      await socket.join(`sacco:${saccoId}`);
      acknowledge?.({ ok: true });
    });

    socket.on("trip:subscribe", async (payload: { saccoId?: string; tripId?: string }, acknowledge?: (result: { ok: boolean; error?: string }) => void) => {
      if (!payload?.saccoId || !payload.tripId) { acknowledge?.({ ok: false, error: "SACCO and trip IDs are required" }); return; }
      const trip = await prisma.trip.findFirst({ where: { id: payload.tripId, saccoId: payload.saccoId }, select: { id: true, status: true, driver: { select: { userId: true } } } });
      if (!trip) { acknowledge?.({ ok: false, error: "Trip not found" }); return; }
      const canView = auth.role === "CREATOR"
        || (auth.role === "PASSENGER" && trip.status === "IN_TRANSIT")
        || (auth.role === "DRIVER" && trip.driver.userId === auth.userId)
        || (auth.role !== "PASSENGER" && auth.role !== "CREATOR" && auth.role !== "DRIVER"
          && Boolean(await prisma.membership.findUnique({ where: { userId_saccoId: { userId: auth.userId, saccoId: payload.saccoId } }, select: { status: true } }).then((value: { status: string } | null) => value?.status === "ACTIVE")));
      if (!canView) { acknowledge?.({ ok: false, error: "Trip tracking access denied" }); return; }
      await socket.join(`trip:${payload.tripId}`);
      acknowledge?.({ ok: true });
    });
  });

  return io;
}

export function publishSaccoEvent(saccoId: string, event: string, payload: unknown, tripId?: string) {
  realtimeServer?.to(`sacco:${saccoId}`).emit(event, payload);
  if (tripId) realtimeServer?.to(`trip:${tripId}`).emit(event, payload);
}
