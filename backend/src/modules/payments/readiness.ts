import { env } from "../../config/env.js";
import { hasB2cCapability, hasStkCapability } from "./provider.js";
import { platformCredentials } from "./tenantMpesa.js";

export interface PaymentsReadiness {
  environment: "sandbox" | "production";
  nodeEnv: string;
  stk: {
    configured: boolean;
    consumerKey: boolean;
    consumerSecret: boolean;
    shortCode: boolean;
    passkey: boolean;
    callbackUrl: boolean;
    callbackUrlSecure: boolean;
  };
  b2c: {
    configured: boolean;
    initiatorName: boolean;
    securityCredential: boolean;
    resultUrl: boolean;
    resultUrlSecure: boolean;
    queueTimeoutUrl: boolean;
    queueTimeoutUrlSecure: boolean;
  };
  callback: { tokenConfigured: boolean };
  payoutMode: "disabled" | "simulated" | "live";
}

function urlState(value: string | undefined): { present: boolean; secure: boolean } {
  if (!value) return { present: false, secure: false };
  try {
    return { present: true, secure: new URL(value).protocol.startsWith("https") };
  } catch {
    return { present: false, secure: false };
  }
}

// Reports ONLY whether each credential slot is populated and whether callback URLs are HTTPS.
// It never returns a credential value or a partial/derived fragment of one, so the result is safe
// to show to a platform owner over an authenticated channel.
export function paymentsReadiness(): PaymentsReadiness {
  const callback = urlState(env.MPESA_CALLBACK_URL);
  const result = urlState(env.MPESA_B2C_RESULT_URL);
  const timeout = urlState(env.MPESA_B2C_QUEUE_TIMEOUT_URL);
  const platform = platformCredentials();
  return {
    environment: env.MPESA_ENVIRONMENT,
    nodeEnv: env.NODE_ENV,
    stk: {
      configured: platform ? hasStkCapability(platform) : false,
      consumerKey: Boolean(env.MPESA_CONSUMER_KEY),
      consumerSecret: Boolean(env.MPESA_CONSUMER_SECRET),
      shortCode: Boolean(env.MPESA_SHORT_CODE),
      passkey: Boolean(env.MPESA_PASSKEY),
      callbackUrl: callback.present,
      callbackUrlSecure: callback.secure
    },
    b2c: {
      configured: platform ? hasB2cCapability(platform) : false,
      initiatorName: Boolean(env.MPESA_INITIATOR_NAME),
      securityCredential: Boolean(env.MPESA_SECURITY_CREDENTIAL),
      resultUrl: result.present,
      resultUrlSecure: result.secure,
      queueTimeoutUrl: timeout.present,
      queueTimeoutUrlSecure: timeout.secure
    },
    callback: { tokenConfigured: Boolean(env.MPESA_CALLBACK_TOKEN) },
    payoutMode: env.PAYOUT_MODE
  };
}
