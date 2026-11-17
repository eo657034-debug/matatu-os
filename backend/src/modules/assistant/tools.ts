import { z } from "zod";
import type { StepUpScope } from "../auth/mfa/stepUp.js";

export type Risk = "read" | "write" | "confirm";

export interface ToolContext {
  role: string;
  saccoId: string;
}

export interface HttpCall {
  method: "GET" | "POST" | "PATCH";
  path: string;
  body?: unknown;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: Risk;
  /** Step-up scope the existing route demands; set only for money tools. */
  scope?: StepUpScope;
  /** Idempotent writes get a server-generated key so a retry cannot double-post. */
  idempotent?: boolean;
  roles: readonly string[];
  schema: z.ZodTypeAny;
  summarize(input: Record<string, unknown>): string;
  request(input: Record<string, unknown>, ctx: ToolContext): HttpCall;
}

const ADMIN = ["CREATOR", "SACCO_ADMIN"] as const;
const ADMIN_DISPATCH = ["CREATOR", "SACCO_ADMIN", "DISPATCHER"] as const;
const CREW = ["CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "TURNBOY", "INSPECTOR", "DRIVER", "RELIEF_DRIVER"] as const;
const TRIP_WRITERS = ["CREATOR", "SACCO_ADMIN", "DISPATCHER", "DRIVER", "RELIEF_DRIVER"] as const;
const PASSENGER = ["PASSENGER"] as const;

const id = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/, "must be an id returned by another tool");
const optionalId = id.optional();

function money(amountMinor: number): string {
  return `KES ${(amountMinor / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function saccoPath(ctx: ToolContext, suffix: string): string {
  return `/api/v1/saccos/${encodeURIComponent(ctx.saccoId)}${suffix}`;
}

function tool(def: ToolDef): ToolDef {
  return def;
}

export const ASSISTANT_TOOLS: ToolDef[] = [
  tool({
    name: "business_overview",
    description: "Headline numbers for this SACCO: vehicles, routes, trips, revenue, passengers. Start here for 'how are we doing'.",
    parameters: {
      type: "object",
      properties: { saccoId: { type: "string", description: "SACCO id; omit to use the current workspace" } },
      additionalProperties: false
    },
    risk: "read",
    roles: ADMIN_DISPATCH,
    schema: z.object({ saccoId: optionalId }),
    summarize: () => "Business overview",
    request: (_input, ctx) => ({ method: "GET", path: saccoPath(ctx, "/summary") })
  }),
  tool({
    name: "payments_to_review",
    description: "List payment transactions for this SACCO filtered by status. Use PENDING for money still to be confirmed.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["PENDING", "VERIFIED", "FAILED", "REFUNDED"], description: "Payment status filter" },
        saccoId: { type: "string" }
      },
      additionalProperties: false
    },
    risk: "read",
    roles: ADMIN_DISPATCH,
    schema: z.object({ status: z.enum(["PENDING", "VERIFIED", "FAILED", "REFUNDED"]).default("PENDING"), saccoId: optionalId }),
    summarize: (input) => `Payments (${String(input.status ?? "PENDING")})`,
    request: (input, ctx) => ({ method: "GET", path: saccoPath(ctx, `/finance/payments?status=${String(input.status ?? "PENDING")}`) })
  }),
  tool({
    name: "mpesa_reconciliation",
    description: "M-Pesa reconciliation report for the last N days: attempts that still need an operator decision.",
    parameters: {
      type: "object",
      properties: { days: { type: "number", minimum: 1, maximum: 30, description: "How many days back to check" }, saccoId: { type: "string" } },
      additionalProperties: false
    },
    risk: "read",
    roles: ADMIN,
    schema: z.object({ days: z.coerce.number().int().min(1).max(30).default(7), saccoId: optionalId }),
    summarize: (input) => `M-Pesa reconciliation (${String(input.days ?? 7)} days)`,
    request: (input, ctx) => ({ method: "GET", path: saccoPath(ctx, `/payments/mpesa/reconciliation?days=${String(input.days ?? 7)}`) })
  }),
  tool({
    name: "list_trips",
    description: "Trips for this SACCO with status, route, vehicle and scheduled time. Use this to find tripIds.",
    parameters: { type: "object", properties: { saccoId: { type: "string" } }, additionalProperties: false },
    risk: "read",
    roles: CREW,
    schema: z.object({ saccoId: optionalId }),
    summarize: () => "Trip list",
    request: (_input, ctx) => ({ method: "GET", path: saccoPath(ctx, "/trips") })
  }),
  tool({
    name: "trip_manifest",
    description: "Passenger manifest for one trip: seats, boarding status. Requires a tripId from list_trips or my_tickets.",
    parameters: {
      type: "object",
      properties: { tripId: { type: "string", description: "Trip id" }, saccoId: { type: "string" } },
      required: ["tripId"],
      additionalProperties: false
    },
    risk: "read",
    roles: CREW,
    schema: z.object({ tripId: id, saccoId: optionalId }),
    summarize: (input) => `Manifest for trip ${String(input.tripId)}`,
    request: (input, ctx) => ({ method: "GET", path: saccoPath(ctx, `/trips/${encodeURIComponent(String(input.tripId))}/manifest`) })
  }),
  tool({
    name: "fleet_radar",
    description: "Live positions and freshness for every vehicle on the road right now.",
    parameters: { type: "object", properties: { saccoId: { type: "string" } }, additionalProperties: false },
    risk: "read",
    roles: ADMIN_DISPATCH,
    schema: z.object({ saccoId: optionalId }),
    summarize: () => "Fleet radar",
    request: (_input, ctx) => ({ method: "GET", path: saccoPath(ctx, "/tracking/fleet/radar") })
  }),
  tool({
    name: "refund_queue",
    description: "Refund requests waiting for review (status REQUESTED by default).",
    parameters: {
      type: "object",
      properties: { status: { type: "string", enum: ["REQUESTED", "APPROVED", "REJECTED", "PAID"] }, saccoId: { type: "string" } },
      additionalProperties: false
    },
    risk: "read",
    roles: ADMIN_DISPATCH,
    schema: z.object({ status: z.enum(["REQUESTED", "APPROVED", "REJECTED", "PAID"]).default("REQUESTED"), saccoId: optionalId }),
    summarize: (input) => `Refund queue (${String(input.status ?? "REQUESTED")})`,
    request: (input, ctx) => ({ method: "GET", path: saccoPath(ctx, `/operations/refunds?status=${String(input.status ?? "REQUESTED")}`) })
  }),
  tool({
    name: "operations_alerts",
    description: "Open operational alerts: late trips, stale tracking, payments to check, vehicle defects.",
    parameters: { type: "object", properties: { saccoId: { type: "string" } }, additionalProperties: false },
    risk: "read",
    roles: ADMIN_DISPATCH,
    schema: z.object({ saccoId: optionalId }),
    summarize: () => "Operations alerts",
    request: (_input, ctx) => ({ method: "GET", path: saccoPath(ctx, "/operations/alerts") })
  }),
  tool({
    name: "platform_overview",
    description: "Creator only: every SACCO on the platform with plan, fleet size and subscription state.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    risk: "read",
    roles: ["CREATOR"],
    schema: z.object({}),
    summarize: () => "Platform overview",
    request: () => ({ method: "GET", path: "/api/v1/saccos" })
  }),
  tool({
    name: "search_trips",
    description: "Passenger trip search on this network between two stage names. Returns tripIds and fares.",
    parameters: {
      type: "object",
      properties: { from: { type: "string", description: "Pickup stage or town" }, to: { type: "string", description: "Drop-off stage or town" }, saccoId: { type: "string" } },
      additionalProperties: false
    },
    risk: "read",
    roles: PASSENGER,
    schema: z.object({ from: z.string().trim().max(60).optional(), to: z.string().trim().max(60).optional(), saccoId: optionalId }),
    summarize: (input) => `Trip search${input.from ? ` from ${String(input.from)}` : ""}${input.to ? ` to ${String(input.to)}` : ""}`,
    request: (input, ctx) => {
      const query = new URLSearchParams();
      if (input.from) query.set("from", String(input.from));
      if (input.to) query.set("to", String(input.to));
      const qs = query.toString();
      return { method: "GET", path: `/api/v1/discovery/saccos/${encodeURIComponent(ctx.saccoId)}/trips${qs ? `?${qs}` : ""}` };
    }
  }),
  tool({
    name: "my_tickets",
    description: "The signed-in passenger's own bookings and tickets for this SACCO.",
    parameters: {
      type: "object",
      properties: { status: { type: "string", enum: ["PENDING", "CONFIRMED", "CANCELLED", "COMPLETED"] }, saccoId: { type: "string" } },
      additionalProperties: false
    },
    risk: "read",
    roles: PASSENGER,
    schema: z.object({ status: z.enum(["PENDING", "CONFIRMED", "CANCELLED", "COMPLETED"]).optional(), saccoId: optionalId }),
    summarize: () => "My tickets",
    request: (input, ctx) => ({ method: "GET", path: saccoPath(ctx, `/bookings/mine${input.status ? `?status=${String(input.status)}` : ""}`) })
  }),
  tool({
    name: "fare_quote",
    description: "Exact fare between two stages on a route. Needs routeId and both stage ids from search_trips.",
    parameters: {
      type: "object",
      properties: {
        routeId: { type: "string" },
        fromStageId: { type: "string" },
        toStageId: { type: "string" },
        saccoId: { type: "string" }
      },
      required: ["routeId", "fromStageId", "toStageId"],
      additionalProperties: false
    },
    risk: "read",
    roles: PASSENGER,
    schema: z.object({ routeId: id, fromStageId: id, toStageId: id, saccoId: optionalId }),
    summarize: () => "Fare quote",
    request: (input, ctx) => ({
      method: "GET",
      path: saccoPath(ctx, `/routes/${encodeURIComponent(String(input.routeId))}/fares/quote?fromStageId=${encodeURIComponent(String(input.fromStageId))}&toStageId=${encodeURIComponent(String(input.toStageId))}`)
    })
  }),
  tool({
    name: "set_trip_status",
    description: "Move a trip to BOARDING, IN_TRANSIT or COMPLETED. Use CANCELLED only through cancel_trip, which needs confirmation.",
    parameters: {
      type: "object",
      properties: {
        tripId: { type: "string" },
        status: { type: "string", enum: ["BOARDING", "IN_TRANSIT", "COMPLETED"] },
        saccoId: { type: "string" }
      },
      required: ["tripId", "status"],
      additionalProperties: false
    },
    risk: "write",
    roles: TRIP_WRITERS,
    schema: z.object({ tripId: id, status: z.enum(["BOARDING", "IN_TRANSIT", "COMPLETED"]), saccoId: optionalId }),
    summarize: (input) => `Set trip ${String(input.tripId)} to ${String(input.status).replace("_", " ").toLowerCase()}`,
    request: (input, ctx) => ({
      method: "PATCH",
      path: saccoPath(ctx, `/trips/${encodeURIComponent(String(input.tripId))}/status`),
      body: { status: input.status }
    })
  }),
  tool({
    name: "report_incident",
    description: "File an incident report (breakdown, accident, security, complaint) against a trip or vehicle.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string", description: "Short category, e.g. BREAKDOWN, ACCIDENT, SECURITY" },
        severity: { type: "string", enum: ["LOW", "MEDIUM", "HIGH", "CRITICAL"] },
        description: { type: "string", description: "What happened, in the reporter's words" },
        tripId: { type: "string" },
        vehicleId: { type: "string" },
        saccoId: { type: "string" }
      },
      required: ["category", "description"],
      additionalProperties: false
    },
    risk: "write",
    roles: CREW,
    schema: z.object({
      category: z.string().trim().min(3).max(60),
      severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("MEDIUM"),
      description: z.string().trim().min(5).max(1000),
      tripId: optionalId,
      vehicleId: optionalId,
      saccoId: optionalId
    }),
    summarize: (input) => `File ${String(input.severity ?? "MEDIUM")} incident: ${String(input.description).slice(0, 80)}`,
    request: (input, ctx) => ({
      method: "POST",
      path: saccoPath(ctx, "/incidents"),
      body: {
        category: input.category,
        severity: input.severity ?? "MEDIUM",
        description: input.description,
        ...(input.tripId ? { tripId: input.tripId } : {}),
        ...(input.vehicleId ? { vehicleId: input.vehicleId } : {})
      }
    })
  }),
  tool({
    name: "create_booking",
    description: "Create a seat hold for the signed-in passenger. Creates no payment; the passenger pays in the app.",
    parameters: {
      type: "object",
      properties: {
        tripId: { type: "string" },
        fromStageId: { type: "string" },
        toStageId: { type: "string" },
        seats: { type: "number", minimum: 1, maximum: 4 },
        seatNumbers: { type: "array", items: { type: "number" }, description: "Optional preferred seat numbers" },
        saccoId: { type: "string" }
      },
      required: ["tripId", "fromStageId", "toStageId", "seats"],
      additionalProperties: false
    },
    risk: "write",
    idempotent: true,
    roles: PASSENGER,
    schema: z.object({
      tripId: id,
      fromStageId: id,
      toStageId: id,
      seats: z.coerce.number().int().min(1).max(4),
      seatNumbers: z.array(z.coerce.number().int().positive().max(200)).max(4).optional(),
      saccoId: optionalId
    }),
    summarize: (input) => `Hold ${String(input.seats)} seat(s) on trip ${String(input.tripId)}`,
    request: (input, ctx) => ({
      method: "POST",
      path: saccoPath(ctx, `/trips/${encodeURIComponent(String(input.tripId))}/bookings`),
      body: {
        seats: input.seats,
        fromStageId: input.fromStageId,
        toStageId: input.toStageId,
        ...(input.seatNumbers ? { seatNumbers: input.seatNumbers } : {}),
        idempotencyKey: input.idempotencyKey
      }
    })
  }),
  tool({
    name: "cancel_trip",
    description: "Cancel a whole trip. Refunds passengers automatically and cannot be undone, so an operator must confirm.",
    parameters: {
      type: "object",
      properties: { tripId: { type: "string" }, reason: { type: "string", description: "Why the trip is cancelled" }, saccoId: { type: "string" } },
      required: ["tripId"],
      additionalProperties: false
    },
    risk: "confirm",
    roles: ADMIN_DISPATCH,
    schema: z.object({ tripId: id, reason: z.string().trim().max(300).optional(), saccoId: optionalId }),
    summarize: (input) => `Cancel trip ${String(input.tripId)}${input.reason ? ` — ${String(input.reason)}` : ""}`,
    request: (input, ctx) => ({
      method: "PATCH",
      path: saccoPath(ctx, `/trips/${encodeURIComponent(String(input.tripId))}/status`),
      body: { status: "CANCELLED" }
    })
  }),
  tool({
    name: "request_refund",
    description: "Request a refund for a booking. Refund policy and amount are calculated by the server; money needs an operator confirmation.",
    parameters: {
      type: "object",
      properties: {
        tripId: { type: "string" },
        bookingId: { type: "string" },
        reason: { type: "string" },
        saccoId: { type: "string" }
      },
      required: ["tripId", "bookingId"],
      additionalProperties: false
    },
    risk: "confirm",
    roles: [...ADMIN_DISPATCH, "PASSENGER"],
    schema: z.object({ tripId: id, bookingId: id, reason: z.string().trim().max(300).optional(), saccoId: optionalId }),
    summarize: (input) => `Request a refund for booking ${String(input.bookingId)}`,
    request: (input, ctx) => ({
      method: "POST",
      path: saccoPath(ctx, `/trips/${encodeURIComponent(String(input.tripId))}/bookings/${encodeURIComponent(String(input.bookingId))}/refund`),
      body: input.reason ? { reason: input.reason } : {}
    })
  }),
  tool({
    name: "disburse_payout",
    description: "Send an M-Pesa B2C payout to an owner or driver. Money leaves the SACCO account, so this always creates a confirmation card with step-up MFA.",
    parameters: {
      type: "object",
      properties: {
        phone: { type: "string", description: "Recipient M-Pesa phone, e.g. 07XX XXX XXX" },
        amountMinor: { type: "number", description: "Amount in cents (Ksh 1500 = 150000)" },
        remarks: { type: "string", description: "What this payout is for" },
        accountType: { type: "string", enum: ["VEHICLE_OWNER_PAYOUT", "DRIVER_DAILY_ALLOWANCE"] },
        saccoId: { type: "string" }
      },
      required: ["phone", "amountMinor", "remarks", "accountType"],
      additionalProperties: false
    },
    risk: "confirm",
    scope: "finance.disburse",
    idempotent: true,
    roles: ADMIN,
    schema: z.object({
      phone: z.string().trim().min(9).max(16),
      amountMinor: z.coerce.number().int().min(100).max(10_000_000),
      remarks: z.string().trim().min(3).max(100),
      accountType: z.enum(["VEHICLE_OWNER_PAYOUT", "DRIVER_DAILY_ALLOWANCE"]),
      saccoId: optionalId
    }),
    summarize: (input) => `Pay ${money(Number(input.amountMinor))} to ${String(input.phone)} — ${String(input.remarks)}`,
    request: (input, ctx) => ({
      method: "POST",
      path: saccoPath(ctx, "/finance/disburse"),
      body: {
        phone: input.phone,
        amountMinor: input.amountMinor,
        remarks: input.remarks,
        accountType: input.accountType,
        idempotencyKey: input.idempotencyKey
      }
    })
  }),
  tool({
    name: "approve_payout",
    description: "Approve a payout that is waiting for a second person. Moves money; always confirmed with step-up MFA.",
    parameters: {
      type: "object",
      properties: { payoutId: { type: "string" }, saccoId: { type: "string" } },
      required: ["payoutId"],
      additionalProperties: false
    },
    risk: "confirm",
    scope: "finance.disburse",
    roles: ADMIN,
    schema: z.object({ payoutId: id, saccoId: optionalId }),
    summarize: (input) => `Approve payout ${String(input.payoutId)}`,
    request: (input, ctx) => ({
      method: "POST",
      path: saccoPath(ctx, `/finance/payouts/${encodeURIComponent(String(input.payoutId))}/approve`),
      body: {}
    })
  })
];

export function toolsForRole(role: string): ToolDef[] {
  return ASSISTANT_TOOLS.filter((def) => def.roles.includes(role));
}

export function findTool(name: string): ToolDef | undefined {
  return ASSISTANT_TOOLS.find((def) => def.name === name);
}
