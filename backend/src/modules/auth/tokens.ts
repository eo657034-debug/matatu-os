import { createHash, randomBytes } from "node:crypto";
import { SignJWT, decodeProtectedHeader, jwtVerify, type JWTPayload } from "jose";
import { env } from "../../config/env.js";

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createSessionSecret(): string {
  return randomBytes(32).toString("base64url");
}

// A stable, non-secret key identifier derived from the secret itself, so a
// rotation needs no extra config: the new JWT_SECRET becomes the signing key
// and any prior secret listed in JWT_PREVIOUS_SECRETS keeps verifying tokens
// minted under it, until those sessions expire.
export function deriveKeyId(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

const encoder = new TextEncoder();

export interface TokenService {
  issueAccessToken(userId: string, role: string, sessionId: string, expiresAt: Date): Promise<string>;
  verifyAccessToken(token: string): Promise<{ payload: JWTPayload }>;
}

export function createTokenService(config: {
  currentSecret: string;
  previousSecrets?: string[];
  issuer: string;
  audience: string;
}): TokenService {
  const currentKid = deriveKeyId(config.currentSecret);
  const keys = new Map<string, Uint8Array>();
  for (const secret of config.previousSecrets ?? []) keys.set(deriveKeyId(secret), encoder.encode(secret));
  keys.set(currentKid, encoder.encode(config.currentSecret));

  return {
    async issueAccessToken(userId, role, sessionId, expiresAt) {
      return new SignJWT({ role, sid: sessionId })
        .setProtectedHeader({ alg: "HS256", typ: "JWT", kid: currentKid })
        .setIssuer(config.issuer)
        .setAudience(config.audience)
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
        .sign(encoder.encode(config.currentSecret));
    },
    async verifyAccessToken(token) {
      // Resolve the signing key from the token's kid header. Legacy tokens
      // without a kid fall back to the current secret so already-issued tokens
      // stay valid across the upgrade. Signature + iss/aud/alg are still
      // enforced by jwtVerify with the concrete key.
      const kid = decodeProtectedHeader(token).kid;
      const key = typeof kid === "string" ? keys.get(kid) : keys.get(currentKid);
      if (!key) {
        throw new Error(`Unknown JWT key id: ${kid ?? "current"}`);
      }
      return jwtVerify<{ role: string; sid: string }>(token, key, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ["HS256"]
      });
    }
  };
}

const defaultService = createTokenService({
  currentSecret: env.JWT_SECRET,
  previousSecrets: env.JWT_PREVIOUS_SECRETS,
  issuer: env.JWT_ISSUER,
  audience: env.JWT_AUDIENCE
});

export const issueAccessToken = defaultService.issueAccessToken;
export const verifyAccessToken = defaultService.verifyAccessToken;
