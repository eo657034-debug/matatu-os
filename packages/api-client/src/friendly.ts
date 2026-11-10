const BY_CODE: Record<string, string> = {
  AUTH_INVALID: "That phone number or password is not right. Try the number you registered, like 0712 345 678.",
  AUTH_REQUIRED: "Please sign in again. Your session has ended.",
  SESSION_REUSE_DETECTED: "This sign-in was used somewhere else, so it was closed for safety. Sign in again.",
  MPESA_NOT_CONFIGURED: "M-Pesa checkout is not switched on for this SACCO yet. Keep your booking reference and pay the conductor in cash. Ask them to confirm the seat at the counter. Do not pay a second time.",
  BOOKING_EXPIRED: "The seat hold has expired. Search again and reserve a new seat.",
  BOOKING_ALREADY_CONFIRMED: "This seat is already paid. Open My tickets to see the boarding code.",
  SEAT_UNAVAILABLE: "That seat was just taken. Pick another free seat.",
  CAPACITY_EXCEEDED: "This matatu is full for that part of the route. Choose another ride.",
  FARE_NOT_CONFIGURED: "This SACCO has not set a fare for that journey yet. Try another pickup or destination.",
  TRIP_NOT_BOOKABLE: "This ride is no longer taking passengers.",
  BOOKING_NOT_CONFIRMED: "A boarding code is available after the seat is paid.",
  BOOKING_ALREADY_BOARDED: "This passenger is already on the bus, so the ticket cannot be refunded here.",
  PLAN_UPGRADE_REQUIRED: "This is a Premium tool. Daily trips, bookings, and boarding still work on the Basic plan.",
  SACCO_ACCESS_DENIED: "Your account is not active for this SACCO. Ask the SACCO office to check your membership.",
  TRIP_DRIVER_MISMATCH: "This trip is assigned to another driver.",
  TRIP_NOT_BOARDING: "Boarding opens when the trip is boarding or already on the road.",
  REQUEST_TIMEOUT: "The network is slow. Check your connection and try again.",
  CORS_ORIGIN_DENIED: "This page is not allowed to talk to the server. Open the app from the address the SACCO gave you."
};

function apiFailure(cause: unknown): { code?: string; message?: string } | null {
  if (!(cause instanceof Error)) return null;
  const code = "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
  return {
    ...(code ? { code } : {}),
    ...(cause.message ? { message: cause.message } : {})
  };
}

/** Turn an API failure into a sentence a person can act on. */
export function explainError(cause: unknown, fallback: string): string {
  const failure = apiFailure(cause);
  const code = failure?.code;
  if (code && code in BY_CODE) return BY_CODE[code]!;
  const message = failure?.message?.trim();
  if (message && !/^[A-Z0-9_]+$/.test(message)) return message;
  return fallback;
}
