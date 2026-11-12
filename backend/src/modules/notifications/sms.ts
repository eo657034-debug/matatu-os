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
    // Never log the recipient or body: messages can carry invite codes and phone numbers.
    console.warn("[SMS:Unavailable] SMS provider is not configured; message was not sent.");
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
    body: formParams.toString(),
    signal: AbortSignal.timeout(10_000)
  }).catch((error: unknown) => {
    // Timeouts and transport failures surface as an unresponsive provider, not a crash.
    const name = error instanceof Error ? error.name : "SMS_TRANSPORT_ERROR";
    console.error(`[SMS:Error] ${name}`);
    return null;
  });

  if (!response) {
    return { success: false, recipient: normalizedRecipient, status: "SMS_PROVIDER_UNREACHABLE" };
  }

  if (!response.ok) {
    const errorText = (await response.text()).slice(0, 200);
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

function nairobiDeparture(instant: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(instant);
}

/**
 * Builds the SMS a driver receives when a dispatcher schedules them on a trip.
 * Kept plain ASCII and under two GSM segments so the assignment is cheap to send.
 */
export function buildTripAssignmentSms(params: {
  saccoName: string;
  routeName: string;
  origin: string;
  destination: string;
  plateNumber: string;
  scheduledAt: Date;
}): string {
  return `${params.saccoName}: new trip ${params.routeName}, ${params.origin} to ${params.destination}. Vehicle ${params.plateNumber}. Departs ${nairobiDeparture(params.scheduledAt)}. Open the driver app for the manifest.`;
}

/** Builds the SMS a paid passenger receives when their trip is cancelled. */
export function buildTripCancelledSms(params: {
  saccoName: string;
  routeName: string;
  scheduledAt: Date;
  bookingReference: string;
  refundAmountMinor: number;
  currency: string;
}): string {
  const amount = `${params.currency} ${Math.round(params.refundAmountMinor / 100)}`;
  return `${params.saccoName}: trip ${params.routeName} on ${nairobiDeparture(params.scheduledAt)} was cancelled. ${amount} is queued for refund under booking ${params.bookingReference}.`;
}

/** Builds the SMS a driver receives when their assigned trip is cancelled. */
export function buildTripCancelledDriverSms(params: {
  saccoName: string;
  routeName: string;
  scheduledAt: Date;
}): string {
  return `${params.saccoName}: trip ${params.routeName} on ${nairobiDeparture(params.scheduledAt)} has been cancelled. Do not depart. Open the driver app for updates.`;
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
