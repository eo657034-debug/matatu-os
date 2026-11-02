import { createHash, randomBytes } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { env } from "../../config/env.js";

const secret = new TextEncoder().encode(env.JWT_SECRET);
const issuer = env.JWT_ISSUER;
const audience = env.JWT_AUDIENCE;

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function issueAccessToken(userId: string, role: string, sessionId: string, expiresAt: Date): Promise<string> {
  return new SignJWT({ role, sid: sessionId })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(secret);
}

export function createSessionSecret(): string {
  return randomBytes(32).toString("base64url");
}

export async function verifyAccessToken(token: string) {
  return jwtVerify<{ role: string; sid: string }>(token, secret, {
    issuer,
    audience,
    algorithms: ["HS256"]
  });
}
