import { env } from "../../config/env.js";

function baseUrl() {
  return env.MPESA_ENVIRONMENT === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
}

function timestamp() {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date()).replace(/[^0-9]/g, "").slice(0, 14);
}

function credentialsConfig() {
  const values = [env.MPESA_CONSUMER_KEY, env.MPESA_CONSUMER_SECRET, env.MPESA_SHORT_CODE];
  if (values.some((value) => !value)) throw new Error("M-Pesa Daraja credentials are incomplete");
  return { consumerKey: env.MPESA_CONSUMER_KEY!, consumerSecret: env.MPESA_CONSUMER_SECRET!, shortCode: env.MPESA_SHORT_CODE! };
}

function stkConfig() {
  if (!env.MPESA_PASSKEY || !env.MPESA_CALLBACK_URL) throw new Error("M-Pesa STK configuration is incomplete");
  return { ...credentialsConfig(), passkey: env.MPESA_PASSKEY, callbackUrl: env.MPESA_CALLBACK_URL };
}

export function isMpesaConfigured() {
  return Boolean(env.MPESA_CONSUMER_KEY && env.MPESA_CONSUMER_SECRET && env.MPESA_SHORT_CODE && env.MPESA_PASSKEY && env.MPESA_CALLBACK_URL);
}

export function isB2cConfigured() {
  return Boolean(
    env.MPESA_CONSUMER_KEY
    && env.MPESA_CONSUMER_SECRET
    && env.MPESA_SHORT_CODE
    && env.MPESA_INITIATOR_NAME
    && env.MPESA_SECURITY_CREDENTIAL
    && env.MPESA_B2C_RESULT_URL
    && env.MPESA_B2C_QUEUE_TIMEOUT_URL
  );
}

export function normalizePhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  throw new Error("Phone number must be a valid Kenyan mobile number");
}

export async function initiateStkPush(input: { phone: string; amountMinor: number; accountReference: string; description: string }) {
  if (!isMpesaConfigured()) {
    throw new Error("M-Pesa Daraja configuration is incomplete");
  }

  const config = stkConfig();
  const oauth = await fetch(`${baseUrl()}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString("base64")}` } });
  if (!oauth.ok) throw new Error("M-Pesa OAuth request failed");
  const oauthBody = await oauth.json() as { access_token?: string };
  if (!oauthBody.access_token) throw new Error("M-Pesa OAuth token was not returned");
  const time = timestamp();
  const password = Buffer.from(`${config.shortCode}${config.passkey}${time}`).toString("base64");
  const response = await fetch(`${baseUrl()}/mpesa/stkpush/v1/processrequest`, { method: "POST", headers: { Authorization: `Bearer ${oauthBody.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ BusinessShortCode: config.shortCode, Password: password, Timestamp: time, TransactionType: "CustomerPayBillOnline", Amount: Math.max(1, Math.ceil(input.amountMinor / 100)), PartyA: normalizePhone(input.phone), PartyB: config.shortCode, PhoneNumber: normalizePhone(input.phone), CallBackURL: config.callbackUrl, AccountReference: input.accountReference, TransactionDesc: input.description }) });
  const body = await response.json() as { MerchantRequestID?: string; CheckoutRequestID?: string; ResponseCode?: string; ResponseDescription?: string };
  if (!response.ok || body.ResponseCode !== "0" || !body.CheckoutRequestID) throw new Error(body.ResponseDescription ?? "M-Pesa STK request failed");
  return body;
}


/**
 * Initiates an automated M-Pesa B2C payout (e.g. daily owner earnings or driver allowances).
 */
export async function initiateB2cDisbursement(input: {
  phone: string;
  amountMinor: number;
  remarks: string;
  occasion?: string;
}) {
  const normalizedPhone = normalizePhone(input.phone);
  const amountKes = Math.max(1, Math.floor(input.amountMinor / 100));

  if (!isB2cConfigured()) {
    throw new Error("M-Pesa B2C credentials, initiator name, security credential, and result/timeout URLs are required");
  }

  const config = credentialsConfig();
  const oauth = await fetch(`${baseUrl()}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString("base64")}` }
  });
  if (!oauth.ok) throw new Error("M-Pesa OAuth request failed for B2C");
  const oauthBody = await oauth.json() as { access_token?: string };
  if (!oauthBody.access_token) throw new Error("M-Pesa OAuth token was not returned");

  const payload = {
    InitiatorName: env.MPESA_INITIATOR_NAME,
    SecurityCredential: env.MPESA_SECURITY_CREDENTIAL,
    CommandID: "BusinessPayment",
    Amount: amountKes,
    PartyA: config.shortCode,
    PartyB: normalizedPhone,
    Remarks: input.remarks.slice(0, 100),
    QueueTimeOutURL: env.MPESA_B2C_QUEUE_TIMEOUT_URL,
    ResultURL: env.MPESA_B2C_RESULT_URL,
    Occasion: input.occasion ?? "Matatu Payout"
  };

  const response = await fetch(`${baseUrl()}/mpesa/b2c/v1/paymentrequest`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${oauthBody.access_token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const body = await response.json() as {
    ConversationID?: string;
    OriginatorConversationID?: string;
    ResponseCode?: string;
    ResponseDescription?: string;
  };

  if (!response.ok || body.ResponseCode !== "0") {
    throw new Error(body.ResponseDescription ?? "M-Pesa B2C disbursement request failed");
  }

  return body;
}
