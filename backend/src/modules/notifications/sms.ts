import { env } from "../../config/env.js";
import { normalizePhone } from "../payments/provider.js";

export interface SmsSendResult {
  success: boolean;
  messageId?: string;
  recipient: string;
  cost?: string;
  status: string;
}

export function isSmsConfigured(): boolean {
  return Boolean(env.AT_API_KEY && env.AT_USERNAME);
}

/**
 * Sends an SMS message via Africa's Talking API.
 * If provider credentials are missing, the message is not sent and the request fails closed.
 */
export async function sendSms(to: string, message: string): Promise<SmsSendResult> {
  let normalizedRecipient: string;
  try {
    normalizedRecipient = `+${normalizePhone(to)}`;
  } catch {
    normalizedRecipient = to.startsWith("+") ? to : `+${to}`;
  }

  if (!isSmsConfigured()) {
    console.warn(`[SMS:Unavailable] To: ${normalizedRecipient} | Message: "${message}"`);
    return {
      success: false,
      recipient: normalizedRecipient,
      status: "SMS_PROVIDER_NOT_CONFIGURED"
    };
  }

  const username = env.AT_USERNAME!;
  const apiKey = env.AT_API_KEY!;
  const senderId = env.AT_SENDER_ID;

  const endpoint = username === "sandbox"
    ? "https://api.sandbox.africastalking.com/version1/messaging"
    : "https://api.africastalking.com/version1/messaging";

  const formParams = new URLSearchParams();
  formParams.set("username", username);
  formParams.set("to", normalizedRecipient);
  formParams.set("message", message);
  if (senderId) {
    formParams.set("from", senderId);
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "apiKey": apiKey,
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json"
    },
    body: formParams.toString()
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error(`[SMS:Error] HTTP ${response.status}: ${errorText}`);
    return {
      success: false,
      recipient: normalizedRecipient,
      status: `HTTP_ERROR_${response.status}`
    };
  }

  const data = await response.json() as {
    SMSMessageData?: {
      Message?: string;
      Recipients?: Array<{
        number: string;
        cost: string;
        status: string;
        messageId: string;
      }>;
    };
  };

  const recipientResult = data.SMSMessageData?.Recipients?.[0];
  const isSuccess = recipientResult?.status === "Success";

  return {
    success: isSuccess,
    recipient: recipientResult?.number ?? normalizedRecipient,
    status: recipientResult?.status ?? "UNKNOWN",
    ...(recipientResult?.messageId ? { messageId: recipientResult.messageId } : {}),
    ...(recipientResult?.cost ? { cost: recipientResult.cost } : {})
  };
}

/**
 * Builds standard Matatu ticket confirmation SMS text
 */
export function buildTicketSms(params: {
  saccoName: string;
  bookingReference: string;
  routeOrigin: string;
  routeDestination: string;
  plateNumber: string;
  departureTime: string;
  seats: number;
  amountMinor?: number | null;
  currency?: string;
}): string {
  const amountStr = params.amountMinor != null
    ? `${params.currency ?? "KES"} ${Math.round(params.amountMinor / 100)}`
    : "";
  return `${params.saccoName}: Confirmed ticket ${params.bookingReference}. ${params.seats} seat(s) on ${params.plateNumber} (${params.routeOrigin} to ${params.routeDestination}). Dept: ${params.departureTime}. Paid: ${amountStr}. Have a safe journey!`;
}
