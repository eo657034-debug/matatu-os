import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { decryptField, encryptField } from "../../security/fieldCrypto.js";
import { recordAudit } from "../audit/audit.js";

export type MpesaEnvironment = "sandbox" | "production";
export type MpesaShortCodeType = "PAYBILL" | "TILL";

/**
 * Everything a Daraja call needs for one SACCO. Resolved either from the SACCO's own
 * encrypted account row or, outside production only, from the platform demo credentials.
 */
export interface MpesaCredentials {
  environment: MpesaEnvironment;
  consumerKey: string;
  consumerSecret: string;
  shortCode: string;
  shortCodeType: MpesaShortCodeType;
  passkey?: string;
  callbackUrl?: string;
  initiatorName?: string;
  securityCredential?: string;
  resultUrl?: string;
  timeoutUrl?: string;
}

export interface ResolvedMpesa {
  saccoId: string;
  source: "tenant" | "platform";
  state: "ACTIVE";
  credentials: MpesaCredentials;
}

export interface MpesaCallbackUrls {
  stkCallback: string;
  c2bValidation: string;
  c2bConfirmation: string;
  b2cResult: string;
  b2cTimeout: string;
}

export interface SaccoMpesaSummary {
  configured: boolean;
  source: "tenant" | "platform" | "none";
  state: "ACTIVE" | "DISABLED" | "UNCONFIGURED";
  environment: MpesaEnvironment;
  shortCode: string | null;
  shortCodeType: MpesaShortCodeType | null;
  hasPasskey: boolean;
  hasPayoutCredentials: boolean;
  verifiedAt: string | null;
  verificationError: string | null;
  urls: MpesaCallbackUrls | null;
  platformFallbackAllowed: boolean;
}

export interface SaveMpesaAccountInput {
  saccoId: string;
  actorId: string;
  environment: MpesaEnvironment;
  shortCode: string;
  shortCodeType: MpesaShortCodeType;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  initiatorName?: string;
  securityCredential?: string;
}

const SECRET_CONTEXTS = {
  consumerKey: "mpesa:consumerKey",
  consumerSecret: "mpesa:consumerSecret",
  passkey: "mpesa:passkey",
  securityCredential: "mpesa:securityCredential",
  callbackToken: "mpesa:callbackToken"
} as const;

export function platformFallbackAllowed(): boolean {
  return env.NODE_ENV !== "production";
}

function baseUrl(path: string, saccoId: string, token: string): string {
  const configured = env.PUBLIC_API_BASE_URL ?? (env.MPESA_CALLBACK_URL ? new URL(env.MPESA_CALLBACK_URL).origin : undefined);
  const base = configured ?? `http://127.0.0.1:${env.PORT}`;
  if (env.NODE_ENV === "production" && !base.startsWith("https://")) {
    throw new HttpError(409, "PUBLIC_API_BASE_URL must be HTTPS before callback URLs can be issued", "MPESA_CALLBACK_BASE_INSECURE");
  }
  return `${base.replace(/\/$/, "")}${path}?saccoId=${encodeURIComponent(saccoId)}&token=${encodeURIComponent(token)}`;
}

export function callbackUrls(saccoId: string, token: string): MpesaCallbackUrls {
  const root = "/api/v1/payments/mpesa";
  return {
    stkCallback: baseUrl(`${root}/callback`, saccoId, token),
    c2bValidation: baseUrl(`${root}/c2b/validation`, saccoId, token),
    c2bConfirmation: baseUrl(`${root}/c2b/confirmation`, saccoId, token),
    b2cResult: baseUrl(`${root}/b2c/result`, saccoId, token),
    b2cTimeout: baseUrl(`${root}/b2c/timeout`, saccoId, token)
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateCallbackToken(): string {
  return randomBytes(24).toString("base64url");
}

export function callbackTokenMatches(storedHash: string, provided: string): boolean {
  const providedHash = Buffer.from(hashToken(provided), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return providedHash.length === expected.length && timingSafeEqual(providedHash, expected);
}

export function platformCredentials(): MpesaCredentials | null {
  if (!env.MPESA_CONSUMER_KEY || !env.MPESA_CONSUMER_SECRET || !env.MPESA_SHORT_CODE) return null;
  return {
    environment: env.MPESA_ENVIRONMENT,
    consumerKey: env.MPESA_CONSUMER_KEY,
    consumerSecret: env.MPESA_CONSUMER_SECRET,
    shortCode: env.MPESA_SHORT_CODE,
    shortCodeType: "PAYBILL",
    ...(env.MPESA_PASSKEY ? { passkey: env.MPESA_PASSKEY } : {}),
    ...(env.MPESA_CALLBACK_URL ? { callbackUrl: env.MPESA_CALLBACK_URL } : {}),
    ...(env.MPESA_INITIATOR_NAME ? { initiatorName: env.MPESA_INITIATOR_NAME } : {}),
    ...(env.MPESA_SECURITY_CREDENTIAL ? { securityCredential: env.MPESA_SECURITY_CREDENTIAL } : {}),
    ...(env.MPESA_B2C_RESULT_URL ? { resultUrl: env.MPESA_B2C_RESULT_URL } : {}),
    ...(env.MPESA_B2C_QUEUE_TIMEOUT_URL ? { timeoutUrl: env.MPESA_B2C_QUEUE_TIMEOUT_URL } : {})
  };
}

function platformCallbackToken(): string | null {
  if (!env.MPESA_CALLBACK_TOKEN) return null;
  return env.MPESA_CALLBACK_TOKEN;
}

/**
 * Resolves the credentials a SACCO's payments must use. A tenant with its own account always
 * wins. The platform credentials are a development-only convenience so local work and the demo
 * tenant keep working; production fails closed rather than moving a tenant's money through the
 * platform's short code.
 */
export async function resolveSaccoMpesa(saccoId: string): Promise<ResolvedMpesa | null> {
  const account = await prisma.saccoMpesaAccount.findUnique({ where: { saccoId } });
  if (account) {
    if (account.state !== "ACTIVE") return null;
    const token = decryptField(account.callbackTokenEnc, SECRET_CONTEXTS.callbackToken);
    const urls = callbackUrls(saccoId, token);
    const credentials: MpesaCredentials = {
      environment: account.environment === "production" ? "production" : "sandbox",
      consumerKey: decryptField(account.consumerKeyEnc, SECRET_CONTEXTS.consumerKey),
      consumerSecret: decryptField(account.consumerSecretEnc, SECRET_CONTEXTS.consumerSecret),
      shortCode: account.shortCode,
      shortCodeType: account.shortCodeType === "TILL" ? "TILL" : "PAYBILL",
      callbackUrl: urls.stkCallback,
      resultUrl: urls.b2cResult,
      timeoutUrl: urls.b2cTimeout,
      ...(account.passkeyEnc ? { passkey: decryptField(account.passkeyEnc, SECRET_CONTEXTS.passkey) } : {}),
      ...(account.initiatorName ? { initiatorName: account.initiatorName } : {}),
      ...(account.securityCredentialEnc ? { securityCredential: decryptField(account.securityCredentialEnc, SECRET_CONTEXTS.securityCredential) } : {})
    };
    return { saccoId, source: "tenant", state: "ACTIVE", credentials };
  }

  if (!platformFallbackAllowed()) return null;
  const credentials = platformCredentials();
  if (!credentials) return null;
  return { saccoId, source: "platform", state: "ACTIVE", credentials };
}

export async function resolveMpesaByShortCode(shortCode: string): Promise<ResolvedMpesa | null> {
  const account = await prisma.saccoMpesaAccount.findUnique({ where: { shortCode } });
  if (!account) return null;
  return resolveSaccoMpesa(account.saccoId);
}

/**
 * Verifies a Daraja callback. A tenant account's own token is required when one exists, so a
 * leaked platform token cannot post money into, or confirm bookings for, a tenant it does not own.
 */
export async function authorizeSaccoCallback(
  saccoId: string | null,
  providedToken: string | null
): Promise<{ saccoId: string | null; source: "tenant" | "platform" }> {
  const account = saccoId ? await prisma.saccoMpesaAccount.findUnique({ where: { saccoId } }) : null;
  if (account) {
    if (account.state !== "ACTIVE") throw new HttpError(401, "M-Pesa is disabled for this SACCO", "MPESA_CALLBACK_UNAUTHORIZED");
    if (!providedToken || !callbackTokenMatches(account.callbackTokenHash, providedToken)) {
      throw new HttpError(401, "Invalid M-Pesa callback security token", "MPESA_CALLBACK_UNAUTHORIZED");
    }
    return { saccoId: account.saccoId, source: "tenant" };
  }

  const platformToken = platformCallbackToken();
  if (!platformToken) {
    // Development/test without a shared secret: keep the historical fail-open so local callbacks
    // work. In production a configured SACCO was handled above, so this means the tenant has no
    // account and the callback is rejected instead of failing open.
    if (platformFallbackAllowed()) return { saccoId, source: "platform" };
    throw new HttpError(401, "M-Pesa callback token is not configured", "MPESA_CALLBACK_UNAUTHORIZED");
  }
  if (!providedToken) throw new HttpError(401, "Invalid M-Pesa callback security token", "MPESA_CALLBACK_UNAUTHORIZED");
  const expected = Buffer.from(hashToken(platformToken), "hex");
  const provided = Buffer.from(hashToken(providedToken), "hex");
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    throw new HttpError(401, "Invalid M-Pesa callback security token", "MPESA_CALLBACK_UNAUTHORIZED");
  }
  return { saccoId, source: "platform" };
}

export async function getSaccoMpesaSummary(saccoId: string): Promise<SaccoMpesaSummary> {
  const account = await prisma.saccoMpesaAccount.findUnique({ where: { saccoId } });
  if (account) {
    const token = decryptField(account.callbackTokenEnc, SECRET_CONTEXTS.callbackToken);
    return {
      configured: account.state === "ACTIVE",
      source: "tenant",
      state: account.state === "ACTIVE" ? "ACTIVE" : "DISABLED",
      environment: account.environment === "production" ? "production" : "sandbox",
      shortCode: account.shortCode,
      shortCodeType: account.shortCodeType === "TILL" ? "TILL" : "PAYBILL",
      hasPasskey: Boolean(account.passkeyEnc),
      hasPayoutCredentials: Boolean(account.initiatorName && account.securityCredentialEnc),
      verifiedAt: account.verifiedAt?.toISOString() ?? null,
      verificationError: account.verificationError,
      urls: callbackUrls(saccoId, token),
      platformFallbackAllowed: platformFallbackAllowed()
    };
  }

  const fallback = platformFallbackAllowed() ? platformCredentials() : null;
  const token = platformCallbackToken();
  return {
    configured: Boolean(fallback),
    source: fallback ? "platform" : "none",
    state: fallback ? "ACTIVE" : "UNCONFIGURED",
    environment: fallback?.environment ?? env.MPESA_ENVIRONMENT,
    shortCode: fallback?.shortCode ?? null,
    shortCodeType: fallback?.shortCodeType ?? null,
    hasPasskey: Boolean(fallback?.passkey),
    hasPayoutCredentials: Boolean(fallback?.initiatorName && fallback?.securityCredential),
    verifiedAt: null,
    verificationError: null,
    urls: token ? callbackUrls(saccoId, token) : null,
    platformFallbackAllowed: platformFallbackAllowed()
  };
}

export async function saveSaccoMpesaAccount(input: SaveMpesaAccountInput) {
  const sacco = await prisma.sacco.findUnique({ where: { id: input.saccoId }, select: { id: true } });
  if (!sacco) throw new HttpError(404, "SACCO not found", "SACCO_NOT_FOUND");

  const existing = await prisma.saccoMpesaAccount.findUnique({ where: { saccoId: input.saccoId } });
  const conflictingShortCode = await prisma.saccoMpesaAccount.findUnique({ where: { shortCode: input.shortCode } });
  if (conflictingShortCode && conflictingShortCode.saccoId !== input.saccoId) {
    throw new HttpError(409, "That short code is already linked to another SACCO", "MPESA_SHORTCODE_TAKEN");
  }

  const token = existing
    ? decryptField(existing.callbackTokenEnc, SECRET_CONTEXTS.callbackToken)
    : generateCallbackToken();

  const data = {
    environment: input.environment,
    shortCode: input.shortCode,
    shortCodeType: input.shortCodeType,
    consumerKeyEnc: encryptField(input.consumerKey, SECRET_CONTEXTS.consumerKey),
    consumerSecretEnc: encryptField(input.consumerSecret, SECRET_CONTEXTS.consumerSecret),
    passkeyEnc: encryptField(input.passkey, SECRET_CONTEXTS.passkey),
    initiatorName: input.initiatorName ?? null,
    securityCredentialEnc: input.securityCredential ? encryptField(input.securityCredential, SECRET_CONTEXTS.securityCredential) : null,
    state: "ACTIVE",
    verificationError: null,
    updatedById: input.actorId
  };

  const saved = existing
    ? await prisma.saccoMpesaAccount.update({ where: { saccoId: input.saccoId }, data })
    : await prisma.saccoMpesaAccount.create({
        data: {
          ...data,
          saccoId: input.saccoId,
          callbackTokenEnc: encryptField(token, SECRET_CONTEXTS.callbackToken),
          callbackTokenHash: hashToken(token),
          createdById: input.actorId
        }
      });

  await recordAudit({
    actorId: input.actorId,
    action: existing ? "MPESA_ACCOUNT_UPDATED" : "MPESA_ACCOUNT_CREATED",
    entity: "SaccoMpesaAccount",
    entityId: saved.id,
    metadata: {
      saccoId: input.saccoId,
      environment: input.environment,
      shortCode: input.shortCode,
      shortCodeType: input.shortCodeType,
      payouts: Boolean(input.initiatorName && input.securityCredential)
    }
  });

  return { summary: await getSaccoMpesaSummary(input.saccoId), callbackToken: existing ? null : token };
}

export async function rotateSaccoCallbackToken(saccoId: string, actorId: string) {
  const account = await prisma.saccoMpesaAccount.findUnique({ where: { saccoId } });
  if (!account) throw new HttpError(404, "This SACCO has no M-Pesa configuration yet", "MPESA_ACCOUNT_NOT_FOUND");
  const token = generateCallbackToken();
  await prisma.saccoMpesaAccount.update({
    where: { saccoId },
    data: {
      callbackTokenEnc: encryptField(token, SECRET_CONTEXTS.callbackToken),
      callbackTokenHash: hashToken(token),
      updatedById: actorId
    }
  });
  await recordAudit({
    actorId,
    action: "MPESA_CALLBACK_TOKEN_ROTATED",
    entity: "SaccoMpesaAccount",
    entityId: account.id,
    metadata: { saccoId }
  });
  return { callbackToken: token, summary: await getSaccoMpesaSummary(saccoId) };
}

export async function disableSaccoMpesaAccount(saccoId: string, actorId: string) {
  const account = await prisma.saccoMpesaAccount.findUnique({ where: { saccoId } });
  if (!account) throw new HttpError(404, "This SACCO has no M-Pesa configuration yet", "MPESA_ACCOUNT_NOT_FOUND");
  await prisma.saccoMpesaAccount.update({ where: { saccoId }, data: { state: "DISABLED", updatedById: actorId } });
  await recordAudit({
    actorId,
    action: "MPESA_ACCOUNT_DISABLED",
    entity: "SaccoMpesaAccount",
    entityId: account.id,
    metadata: { saccoId, shortCode: account.shortCode }
  });
  return getSaccoMpesaSummary(saccoId);
}

export async function recordSaccoMpesaVerification(saccoId: string, ok: boolean, message: string) {
  await prisma.saccoMpesaAccount.updateMany({
    where: { saccoId },
    data: ok
      ? { verifiedAt: new Date(), verificationError: null }
      : { verificationError: message.slice(0, 300) }
  });
}
