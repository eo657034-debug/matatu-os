import type { MpesaCredentials, MpesaEnvironment } from "./tenantMpesa.js";

function baseUrl(environment: MpesaEnvironment) {
  return environment === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
}

// Safaricom can be slow or unreachable; without a ceiling a hung request ties up the socket and the
// caller. Every Daraja round-trip is bounded so a misbehaving provider fails fast and visibly.
const MPESA_REQUEST_TIMEOUT_MS = 15_000;

async function mpesaFetch(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MPESA_REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error("M-Pesa request timed out");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function timestamp() {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date()).replace(/[^0-9]/g, "").slice(0, 14);
}

interface DarajaErrorBody {
  ResponseDescription?: string;
  errorMessage?: string;
  errorCode?: string;
}

// Daraja returns its rejection details under errorCode/errorMessage, while success-shaped
// responses use ResponseDescription. Surfacing both keeps a failed STK actionable instead of
// collapsing every provider refusal into the same generic message.
function darajaFailure(fallback: string, body: DarajaErrorBody): Error {
  const description = body.ResponseDescription ?? body.errorMessage ?? fallback;
  const code = body.errorCode ? ` [${body.errorCode}]` : "";
  return new Error(`${description}${code}`.slice(0, 300));
}

export function hasStkCapability(credentials: MpesaCredentials): boolean {
  return Boolean(credentials.consumerKey && credentials.consumerSecret && credentials.shortCode && credentials.passkey && credentials.callbackUrl);
}

export function hasB2cCapability(credentials: MpesaCredentials): boolean {
  return Boolean(
    credentials.consumerKey
    && credentials.consumerSecret
    && credentials.shortCode
    && credentials.initiatorName
    && credentials.securityCredential
    && credentials.resultUrl
    && credentials.timeoutUrl
  );
}

export function normalizePhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  throw new Error("Phone number must be a valid Kenyan mobile number");
}

// Requests an OAuth access token from Daraja. Shared by STK, B2C and the credential probe so there
// is exactly one place that talks to /oauth/v1/generate. Never logs or returns secret material.
export async function getMpesaAccessToken(credentials: Pick<MpesaCredentials, "environment" | "consumerKey" | "consumerSecret">): Promise<string> {
  const oauth = await mpesaFetch(`${baseUrl(credentials.environment)}/oauth/v1/generate?grant_type=client_credentials`, {
    method: "GET",
    headers: { Authorization: `Basic ${Buffer.from(`${credentials.consumerKey}:${credentials.consumerSecret}`).toString("base64")}` }
  });
  if (!oauth.ok) throw new Error(`M-Pesa OAuth request failed (HTTP ${oauth.status})`);
  const oauthBody = await oauth.json() as { access_token?: string };
  if (!oauthBody.access_token) throw new Error("M-Pesa OAuth token was not returned");
  return oauthBody.access_token;
}

export interface MpesaCredentialProbe {
  configured: boolean;
  ok: boolean;
  environment: MpesaEnvironment;
  message: string;
}

// A no-money check that Daraja accepts these credentials. It only requests an OAuth token; it
// never initiates a payment, moves funds, or touches a booking.
export async function probeMpesaCredentials(credentials: MpesaCredentials | null): Promise<MpesaCredentialProbe> {
  const environment = credentials?.environment ?? "sandbox";
  if (!credentials) {
    return { configured: false, ok: false, environment, message: "No Daraja credentials are configured for this SACCO. Payments stay disabled until the SACCO's own Daraja app is saved." };
  }
  try {
    await getMpesaAccessToken(credentials);
    return { configured: true, ok: true, environment, message: `Daraja ${environment} credentials are valid (OAuth token issued).` };
  } catch (error) {
    return { configured: true, ok: false, environment, message: error instanceof Error ? error.message : "Daraja credential check failed" };
  }
}

export async function initiateStkPush(
  credentials: MpesaCredentials,
  input: { phone: string; amountMinor: number; accountReference: string; description: string }
) {
  if (!hasStkCapability(credentials)) {
    throw new Error("This SACCO's M-Pesa STK configuration is incomplete");
  }

  const accessToken = await getMpesaAccessToken(credentials);
  const time = timestamp();
  const password = Buffer.from(`${credentials.shortCode}${credentials.passkey}${time}`).toString("base64");
  const transactionType = credentials.shortCodeType === "TILL" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline";
  const response = await mpesaFetch(`${baseUrl(credentials.environment)}/mpesa/stkpush/v1/processrequest`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      BusinessShortCode: credentials.shortCode,
      Password: password,
      Timestamp: time,
      TransactionType: transactionType,
      Amount: Math.max(1, Math.ceil(input.amountMinor / 100)),
      PartyA: normalizePhone(input.phone),
      PartyB: credentials.shortCode,
      PhoneNumber: normalizePhone(input.phone),
      CallBackURL: credentials.callbackUrl,
      AccountReference: input.accountReference,
      TransactionDesc: input.description
    })
  });
  const body = await response.json() as { MerchantRequestID?: string; CheckoutRequestID?: string; ResponseCode?: string; ResponseDescription?: string } & DarajaErrorBody;
  if (!response.ok || body.ResponseCode !== "0" || !body.CheckoutRequestID) throw darajaFailure("M-Pesa STK request failed", body);
  return body;
}

export interface StkQueryResult {
  outcome: "SUCCESS" | "TERMINAL_FAILURE" | "PENDING" | "UNKNOWN";
  resultCode: number | null;
  description: string;
}

// Codes Daraja uses when the prompt ended without a payment. Any other code is not treated as a
// clean failure: an unrecognised result could still have moved money, so the caller must record
// reconciliation evidence instead of closing the attempt as if nothing happened.
const STK_TERMINAL_RESULT_CODES = new Set([1, 1001, 1019, 1025, 1032, 1036, 1037, 2001, 9999]);

/**
 * Asks Daraja what became of an STK push whose callback never arrived. The query returns no
 * receipt or amount, so a SUCCESS here confirms the attempt but can never be posted to the ledger
 * without an operator reconciling it against the M-Pesa statement.
 */
export async function queryStkStatus(credentials: MpesaCredentials, checkoutRequestId: string): Promise<StkQueryResult> {
  try {
    const accessToken = await getMpesaAccessToken(credentials);
    const time = timestamp();
    const password = Buffer.from(`${credentials.shortCode}${credentials.passkey}${time}`).toString("base64");
    const response = await mpesaFetch(`${baseUrl(credentials.environment)}/mpesa/stkpushquery/v1/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        BusinessShortCode: credentials.shortCode,
        Password: password,
        Timestamp: time,
        CheckoutRequestID: checkoutRequestId
      })
    });
    const body = await response.json() as { ResultCode?: string; ResultDesc?: string; ResponseDescription?: string } & DarajaErrorBody;

    if (body.ResultCode !== undefined) {
      const resultCode = Number(body.ResultCode);
      const description = (body.ResultDesc ?? body.ResponseDescription ?? "M-Pesa returned no description").slice(0, 200);
      if (resultCode === 0) return { outcome: "SUCCESS", resultCode, description };
      if (resultCode === 4999) return { outcome: "PENDING", resultCode, description };
      if (STK_TERMINAL_RESULT_CODES.has(resultCode)) return { outcome: "TERMINAL_FAILURE", resultCode, description };
      return { outcome: "UNKNOWN", resultCode, description };
    }

    const detail = `${body.errorCode ?? ""} ${body.errorMessage ?? body.ResponseDescription ?? ""}`.trim();
    if (/500\.001\.1001|being processed|still.*process/i.test(detail)) {
      return { outcome: "PENDING", resultCode: null, description: detail.slice(0, 200) || "M-Pesa is still processing this request" };
    }
    return { outcome: "UNKNOWN", resultCode: null, description: (detail || `M-Pesa query failed (HTTP ${response.status})`).slice(0, 200) };
  } catch (error) {
    return { outcome: "UNKNOWN", resultCode: null, description: (error instanceof Error ? error.message : "M-Pesa query failed").slice(0, 200) };
  }
}


/**
 * Initiates an automated M-Pesa B2C payout (e.g. daily owner earnings or driver allowances).
 */
export async function initiateB2cDisbursement(
  credentials: MpesaCredentials,
  input: { phone: string; amountMinor: number; remarks: string; occasion?: string }
) {
  const normalizedPhone = normalizePhone(input.phone);
  const amountKes = Math.max(1, Math.floor(input.amountMinor / 100));

  if (!hasB2cCapability(credentials)) {
    throw new Error("This SACCO's M-Pesa B2C credentials, initiator name, security credential, and result/timeout URLs are required");
  }

  const accessToken = await getMpesaAccessToken(credentials);

  const payload = {
    InitiatorName: credentials.initiatorName,
    SecurityCredential: credentials.securityCredential,
    CommandID: "BusinessPayment",
    Amount: amountKes,
    PartyA: credentials.shortCode,
    PartyB: normalizedPhone,
    Remarks: input.remarks.slice(0, 100),
    QueueTimeOutURL: credentials.timeoutUrl,
    ResultURL: credentials.resultUrl,
    Occasion: input.occasion ?? "Matatu Payout"
  };

  const response = await mpesaFetch(`${baseUrl(credentials.environment)}/mpesa/b2c/v1/paymentrequest`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const body = await response.json() as {
    ConversationID?: string;
    OriginatorConversationID?: string;
    ResponseCode?: string;
    ResponseDescription?: string;
  } & DarajaErrorBody;

  if (!response.ok || body.ResponseCode !== "0") throw darajaFailure("M-Pesa B2C disbursement request failed", body);

  return body;
}

/**
 * Registers the SACCO's C2B validation and confirmation URLs with Daraja. Registration is scoped
 * to one short code, so it must use the SACCO's own Daraja application.
 */
export async function registerC2bUrls(
  credentials: MpesaCredentials,
  urls: { validationUrl: string; confirmationUrl: string }
) {
  const accessToken = await getMpesaAccessToken(credentials);
  const response = await mpesaFetch(`${baseUrl(credentials.environment)}/mpesa/c2b/v1/registerurl`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      ShortCode: credentials.shortCode,
      ResponseType: "Completed",
      ConfirmationURL: urls.confirmationUrl,
      ValidationURL: urls.validationUrl
    })
  });
  const body = await response.json() as { ResponseCode?: string; ResponseDescription?: string } & DarajaErrorBody;
  if (!response.ok || (body.ResponseCode && body.ResponseCode !== "0")) throw darajaFailure("M-Pesa C2B URL registration failed", body);
  return body;
}
