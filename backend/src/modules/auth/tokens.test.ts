import assert from "node:assert/strict";
import test from "node:test";
import { SignJWT } from "jose";
import { createTokenService, deriveKeyId } from "./tokens.js";

const ISSUER = "matatu-os";
const AUDIENCE = "matatu-os-users";
const SECRET_A = "a-current-signing-secret-value-32plus";
const SECRET_B = "b-rotated-signing-secret-value-32plus-chars";
const future = new Date(Date.now() + 60 * 60 * 1000);

test("deriveKeyId is stable, short and non-secret", () => {
  assert.equal(deriveKeyId(SECRET_A), deriveKeyId(SECRET_A));
  assert.notEqual(deriveKeyId(SECRET_A), deriveKeyId(SECRET_B));
  assert.equal(deriveKeyId(SECRET_A).length, 16);
});

test("a token verifies against the key that minted it", async () => {
  const service = createTokenService({ currentSecret: SECRET_A, issuer: ISSUER, audience: AUDIENCE });
  const token = await service.issueAccessToken("user-1", "DRIVER", "session-1", future);
  const { payload } = await service.verifyAccessToken(token);
  assert.equal(payload.sub, "user-1");
  assert.equal(payload.sid, "session-1");
  assert.equal(payload.role, "DRIVER");
});

test("after rotation the previous key still verifies old tokens, and is rejected once dropped", async () => {
  const before = createTokenService({ currentSecret: SECRET_A, issuer: ISSUER, audience: AUDIENCE });
  const token = await before.issueAccessToken("user-1", "DRIVER", "session-1", future);

  const rotated = createTokenService({ currentSecret: SECRET_B, previousSecrets: [SECRET_A], issuer: ISSUER, audience: AUDIENCE });
  const { payload } = await rotated.verifyAccessToken(token);
  assert.equal(payload.sub, "user-1", "old token must still verify while its key is in the ring");

  const dropped = createTokenService({ currentSecret: SECRET_B, issuer: ISSUER, audience: AUDIENCE });
  await assert.rejects(() => dropped.verifyAccessToken(token), "token minted under a retired key must be rejected");
});

test("a legacy token with no kid header falls back to the current secret", async () => {
  const legacyToken = await new SignJWT({ role: "DRIVER", sid: "session-1" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime(Math.floor(future.getTime() / 1000))
    .sign(new TextEncoder().encode(SECRET_A));

  const service = createTokenService({ currentSecret: SECRET_A, issuer: ISSUER, audience: AUDIENCE });
  const { payload } = await service.verifyAccessToken(legacyToken);
  assert.equal(payload.sub, "user-1");
});
