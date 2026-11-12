import { Router } from "express";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { authenticate, type AuthenticatedRequest, requireRoles, requireSaccoMembership } from "../auth/middleware.js";
import { requireSaccoFeature } from "../auth/entitlements.js";
import { requireStepUp } from "../auth/mfa/stepUp.js";
import { recordAudit } from "../audit/audit.js";
import { probeMpesaCredentials, registerC2bUrls } from "./provider.js";
import { buildSaccoReconciliation, MAX_RECONCILIATION_DAYS } from "./reconciliation.js";
import {
  disableSaccoMpesaAccount,
  getSaccoMpesaSummary,
  recordSaccoMpesaVerification,
  resolveSaccoMpesa,
  rotateSaccoCallbackToken,
  saveSaccoMpesaAccount
} from "./tenantMpesa.js";

const saveSchema = z.object({
  environment: z.enum(["sandbox", "production"]),
  shortCode: z.string().trim().regex(/^\d{5,7}$/, "Short code must be 5-7 digits"),
  shortCodeType: z.enum(["PAYBILL", "TILL"]),
  consumerKey: z.string().trim().min(8).max(200),
  consumerSecret: z.string().trim().min(8).max(200),
  passkey: z.string().trim().min(8).max(400),
  initiatorName: z.string().trim().min(2).max(80).optional(),
  securityCredential: z.string().trim().min(20).max(2000).optional()
}).superRefine((value, ctx) => {
  const hasInitiator = Boolean(value.initiatorName);
  const hasCredential = Boolean(value.securityCredential);
  if (hasInitiator !== hasCredential) {
    ctx.addIssue({ code: "custom", path: ["securityCredential"], message: "Payouts need both the initiator name and the security credential, or neither" });
  }
});

const reconciliationQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(MAX_RECONCILIATION_DAYS).default(7)
});

function saccoIdFrom(req: AuthenticatedRequest): string {
  const saccoId = routeParam(req, "saccoId");
  if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
  return saccoId;
}

/**
 * A SACCO's own M-Pesa integration. Credentials are write-only over this API: reads return a
 * masked summary plus the callback URLs, never the consumer key, secret, passkey or credential.
 */
export const paymentsSettingsRouter: Router = Router({ mergeParams: true });

const adminOnly = [authenticate, requireSaccoMembership, requireSaccoFeature("finance_ledger_payouts"), requireRoles("CREATOR", "SACCO_ADMIN")] as const;

paymentsSettingsRouter.get("/mpesa", ...adminOnly, async (req: AuthenticatedRequest, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: await getSaccoMpesaSummary(saccoIdFrom(req)) });
  } catch (error) {
    next(error);
  }
});

paymentsSettingsRouter.put("/mpesa", ...adminOnly, requireStepUp("payments.credentials.manage"), validate(saveSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdFrom(req);
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const input = saveSchema.parse(req.body);
    const saved = await saveSaccoMpesaAccount({
      saccoId,
      actorId: req.auth.userId,
      environment: input.environment,
      shortCode: input.shortCode,
      shortCodeType: input.shortCodeType,
      consumerKey: input.consumerKey,
      consumerSecret: input.consumerSecret,
      passkey: input.passkey,
      ...(input.initiatorName ? { initiatorName: input.initiatorName } : {}),
      ...(input.securityCredential ? { securityCredential: input.securityCredential } : {})
    });
    res.status(saved.callbackToken ? 201 : 200).json({
      data: saved,
      message: saved.callbackToken
        ? "M-Pesa account saved. Register the C2B URLs below with Daraja to accept PayBill/Till payments."
        : "M-Pesa account updated. The existing callback URLs stay valid."
    });
  } catch (error) {
    next(error);
  }
});

// No-money check: only requests a Daraja OAuth token for this SACCO's application.
paymentsSettingsRouter.post("/mpesa/probe", ...adminOnly, requireStepUp("payments.credentials.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdFrom(req);
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const mpesa = await resolveSaccoMpesa(saccoId);
    const result = await probeMpesaCredentials(mpesa?.credentials ?? null);
    await recordSaccoMpesaVerification(saccoId, result.ok, result.message);
    await recordAudit({
      actorId: req.auth.userId,
      action: "MPESA_CREDENTIAL_PROBE",
      entity: "SaccoMpesaAccount",
      entityId: mpesa?.source === "tenant" ? saccoId : "mpesa-unconfigured",
      metadata: { saccoId, environment: result.environment, configured: result.configured, ok: result.ok, source: mpesa?.source ?? "none" }
    });
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
});

paymentsSettingsRouter.post("/mpesa/register-c2b", ...adminOnly, requireStepUp("payments.credentials.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdFrom(req);
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const summary = await getSaccoMpesaSummary(saccoId);
    const mpesa = await resolveSaccoMpesa(saccoId);
    if (!mpesa || mpesa.source !== "tenant" || !summary.urls) {
      throw new HttpError(409, "Save this SACCO's Daraja credentials before registering C2B URLs", "MPESA_ACCOUNT_NOT_CONFIGURED");
    }
    let response: { ResponseCode?: string; ResponseDescription?: string };
    try {
      response = await registerC2bUrls(mpesa.credentials, {
        validationUrl: summary.urls.c2bValidation,
        confirmationUrl: summary.urls.c2bConfirmation
      });
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : "M-Pesa C2B registration failed", "MPESA_C2B_REGISTRATION_FAILED");
    }
    await recordAudit({
      actorId: req.auth.userId,
      action: "MPESA_C2B_URLS_REGISTERED",
      entity: "SaccoMpesaAccount",
      entityId: saccoId,
      metadata: { saccoId, shortCode: mpesa.credentials.shortCode, responseCode: response.ResponseCode ?? null }
    });
    res.json({
      data: {
        registered: true,
        shortCode: mpesa.credentials.shortCode,
        description: response.ResponseDescription ?? "C2B URLs registered"
      }
    });
  } catch (error) {
    next(error);
  }
});

paymentsSettingsRouter.post("/mpesa/rotate-token", ...adminOnly, requireStepUp("payments.credentials.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdFrom(req);
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const rotated = await rotateSaccoCallbackToken(saccoId, req.auth.userId);
    res.json({
      data: rotated,
      message: "Callback token rotated. The previous token is rejected immediately; re-register the C2B URLs with Daraja."
    });
  } catch (error) {
    next(error);
  }
});

paymentsSettingsRouter.post("/mpesa/disable", ...adminOnly, requireStepUp("payments.credentials.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdFrom(req);
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const summary = await disableSaccoMpesaAccount(saccoId, req.auth.userId);
    res.json({ data: summary, message: "M-Pesa is disabled for this SACCO. New payment requests are refused; existing settlements still complete." });
  } catch (error) {
    next(error);
  }
});

paymentsSettingsRouter.get("/mpesa/reconciliation", ...adminOnly, async (req: AuthenticatedRequest, res, next) => {
  try {
    const query = reconciliationQuerySchema.safeParse(req.query);
    if (!query.success) throw new HttpError(400, "Reconciliation window is invalid", "VALIDATION_ERROR", query.error.issues);
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: await buildSaccoReconciliation(saccoIdFrom(req), query.data.days) });
  } catch (error) {
    next(error);
  }
});
