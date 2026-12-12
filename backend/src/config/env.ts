import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { originProblem, splitOrigins } from "./origins.js";

// Development convenience only. A production process takes its configuration
// from the service environment (systemd EnvironmentFile or a secret manager);
// reading a .env that may still sit in the deploy checkout could silently
// reintroduce development values such as TRUST_PROXY=false.
if (process.env.NODE_ENV !== "production") {
  config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)) });
}

const isPlaceholderSecret = (value: string) => /(replace-with|change-me|example|development|demo|sample|placeholder)/i.test(value);

const USER_ROLES = ["CREATOR", "SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "TURNBOY", "INSPECTOR", "RELIEF_DRIVER", "DRIVER", "PASSENGER"] as const;

// Empty values in a copied .env template mean "not set", not "invalid URL".
const optionalUrl = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().url().optional()
);
const optionalText = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().min(1).optional()
);
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8080),
  RUN_BACKGROUND_JOBS: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  // Network interface for the HTTP server. Production binds loopback so only
  // the reverse proxy on the same host can reach the API; development binds all
  // interfaces so phones and tablets on the LAN can use the apps.
  HOST: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().regex(/^[A-Za-z0-9.:-]+$/, "HOST must be an IP address or hostname").optional()
  ),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32).refine((value) => !isPlaceholderSecret(value), "JWT_SECRET must be a unique secret that is not a placeholder"),
  FIELD_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "FIELD_ENCRYPTION_KEY must be a unique 32-byte secret encoded as 64 hexadecimal characters"),
  CREATOR_OWNER_PHONE: z.string().trim().optional().transform((value) => value || undefined).refine((value) => {
    if (!value) return true;
    const digits = value.replace(/\D/g, "");
    return (digits.startsWith("254") && digits.length === 12) || (digits.startsWith("0") && digits.length === 10);
  }, "CREATOR_OWNER_PHONE must be a valid Kenyan mobile number"),
  JWT_ISSUER: z.string().min(1).default("matatu-os"),
  JWT_AUDIENCE: z.string().min(1).default("matatu-os-users"),
  JWT_PREVIOUS_SECRETS: z
    .string()
    .optional()
    .transform((value) =>
      (value ?? "")
        .split(",")
        .map((secret) => secret.trim())
        .filter(Boolean)
    )
    .refine(
      (secrets) =>
        secrets.every(
          (secret) => secret.length >= 32 && !isPlaceholderSecret(secret)
        ),
      "Every JWT_PREVIOUS_SECRETS entry must be a unique, non-placeholder secret of at least 32 characters"
    ),
  WEB_ORIGIN: z.string().url().default("http://127.0.0.1:3001"),
  ADMIN_APP_URL: optionalUrl,
  // Extra browser origins allowed to sign in (creator, driver, passenger
  // consoles). Comma-separated, exact scheme + host, no paths.
  ADDITIONAL_WEB_ORIGINS: z
    .string()
    .optional()
    .transform((value) => splitOrigins(value)),
  // Express `trust proxy`: false, true (one hop — the bundled Caddy), or an
  // explicit hop count. A bare `true` trusts the entire client-supplied
  // X-Forwarded-For chain, so anyone could spoof their address and dodge per-IP
  // limits; `true` is therefore normalised to exactly one hop.
  TRUST_PROXY: z
    .string()
    .trim()
    .default("false")
    .transform((value, ctx) => {
      if (value === "false") return false;
      if (value === "true") return 1;
      if (/^[1-9]\d?$/.test(value)) return Number(value);
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "TRUST_PROXY must be true, false, or a positive hop count" });
      return z.NEVER;
    }),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  // Bearer token for GET /api/v1/metrics. When unset the endpoint is not
  // mounted (404), so metrics are never public by default.
  METRICS_TOKEN: z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined)
    .refine((value) => value === undefined || value.length >= 16, "METRICS_TOKEN must be at least 16 characters"),
  // Public HTTPS origin Daraja can reach. Used to hand each SACCO its own callback URLs.
  PUBLIC_API_BASE_URL: optionalUrl,
  MPESA_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
  MPESA_CONSUMER_KEY: z.string().optional(),
  MPESA_CONSUMER_SECRET: z.string().optional(),
  MPESA_SHORT_CODE: z.string().optional(),
  MPESA_PASSKEY: z.string().optional(),
  MPESA_CALLBACK_URL: optionalUrl,
  MPESA_CALLBACK_TOKEN: z.string().optional(),
  // Premium subscription payments are collected into the platform's own Daraja
  // account, not a tenant short code. The callback URL defaults to
  // PUBLIC_API_BASE_URL + /api/v1/subscriptions/mpesa/callback; the token falls
  // back to MPESA_CALLBACK_TOKEN so an existing deployment needs no new secret.
  SUBSCRIPTION_CALLBACK_URL: optionalUrl,
  SUBSCRIPTION_CALLBACK_TOKEN: z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined)
    .refine((value) => value === undefined || value.length >= 16, "SUBSCRIPTION_CALLBACK_TOKEN must be at least 16 characters"),
  MPESA_INITIATOR_NAME: z.string().optional(),
  MPESA_SECURITY_CREDENTIAL: z.string().optional(),
  MPESA_B2C_RESULT_URL: optionalUrl,
  MPESA_B2C_QUEUE_TIMEOUT_URL: optionalUrl,
  PAYOUT_MODE: z.enum(["disabled", "simulated", "live"]).optional(),
  // Server-side money policy. Defaults are conservative and apply to every
  // environment; production live payouts must set all three explicitly.
  PAYOUT_MAX_PER_TRANSACTION_MINOR: z.coerce.number().int().positive().optional(),
  PAYOUT_DAILY_LIMIT_MINOR: z.coerce.number().int().positive().optional(),
  PAYOUT_APPROVAL_THRESHOLD_MINOR: z.coerce.number().int().nonnegative().optional(),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().positive().max(24 * 30).default(168),
  // Optional shared backplane for Socket.IO across multiple API instances.
  REDIS_URL: optionalUrl,
  // Roles that must complete MFA step-up before privileged actions. Empty by
  // default so an incomplete rollout keeps working; flip it deliberately once
  // factors are enrolled.
  MFA_REQUIRED_ROLES: z
    .string()
    .optional()
    .transform((value) =>
      (value ?? "")
        .split(",")
        .map((role) => role.trim().toUpperCase())
        .filter(Boolean)
    )
    .refine(
      (roles) => roles.every((role) => (USER_ROLES as readonly string[]).includes(role)),
      `MFA_REQUIRED_ROLES entries must be one of: ${USER_ROLES.join(", ")}`
    ),
  AT_API_KEY: z.string().optional(),
  AT_USERNAME: z.string().optional(),
  AT_SENDER_ID: z.string().optional(),
  // Operator assistant. "none" keeps the whole feature off (the routes answer
  // 503), so a deployment without a real model key never half-works.
  AI_PROVIDER: z.enum(["none", "openai", "anthropic"]).default("none"),
  AI_API_KEY: z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined)
    .refine((value) => value === undefined || value.length >= 20, "AI_API_KEY must be a real provider key"),
  AI_MODEL: z.string().trim().optional(),
  AI_BASE_URL: optionalUrl,
  AI_DAILY_MESSAGES: z.coerce.number().int().positive().max(2000).default(200),
  // Assistant actions expire unsent, so a forgotten confirmation card cannot be
  // pressed hours later against a changed fare or payout.
  AI_ACTION_TTL_MINUTES: z.coerce.number().int().positive().max(120).default(15)
}).superRefine((value, ctx) => {
  if (value.AI_PROVIDER !== "none" && !value.AI_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["AI_API_KEY"], message: "AI_API_KEY is required when AI_PROVIDER is set" });
  }
  if (value.AI_PROVIDER !== "none" && !value.AI_MODEL) {
    ctx.addIssue({ code: "custom", path: ["AI_MODEL"], message: "AI_MODEL is required when AI_PROVIDER is set (for example gpt-4o-mini or claude-sonnet-4-5)" });
  }
  const production = value.NODE_ENV === "production";
  const origins: Array<{ field: "WEB_ORIGIN" | "ADDITIONAL_WEB_ORIGINS"; origin: string }> = [
    { field: "WEB_ORIGIN", origin: value.WEB_ORIGIN },
    ...value.ADDITIONAL_WEB_ORIGINS.map((origin) => ({ field: "ADDITIONAL_WEB_ORIGINS" as const, origin }))
  ];
  for (const entry of origins) {
    const problem = originProblem(entry.origin, production);
    if (problem) ctx.addIssue({ code: "custom", path: [entry.field], message: `${entry.field} ${problem}` });
  }

  if (production) {
    if (!value.CREATOR_OWNER_PHONE) {
      ctx.addIssue({ code: "custom", path: ["CREATOR_OWNER_PHONE"], message: "CREATOR_OWNER_PHONE must be set in production to restrict platform Creator access to its owner" });
    }
    if (value.JWT_SECRET.includes("replace-with") || isPlaceholderSecret(value.JWT_SECRET)) {
      ctx.addIssue({ code: "custom", path: ["JWT_SECRET"], message: "JWT_SECRET must be a unique production secret" });
    }

    // Behind a proxy, a silent `false` makes every client share one rate-limit
    // bucket keyed on the proxy address. Make the operator state the topology.
    if ((process.env.TRUST_PROXY ?? "").trim() === "") {
      ctx.addIssue({
        code: "custom",
        path: ["TRUST_PROXY"],
        message: "TRUST_PROXY must be set explicitly in production (true for the bundled single-hop Caddy proxy, a hop count when more proxies sit in front, false only when clients connect directly)"
      });
    }

    if (value.MPESA_ENVIRONMENT !== "production") {
      ctx.addIssue({ code: "custom", path: ["MPESA_ENVIRONMENT"], message: "Production deployments must use the production Daraja endpoint" });
    }

    // Each SACCO configures its own Daraja account, so platform-wide M-Pesa
    // credentials are optional in production. If a deployment still sets them,
    // require the complete set so the fallback can never half-work.
    const platformFields = [
      value.MPESA_CONSUMER_KEY,
      value.MPESA_CONSUMER_SECRET,
      value.MPESA_SHORT_CODE,
      value.MPESA_PASSKEY,
      value.MPESA_CALLBACK_URL
    ];
    if (platformFields.some(Boolean) && platformFields.some((field) => !field)) {
      ctx.addIssue({ code: "custom", path: ["MPESA_*"], message: "Platform M-Pesa credentials must be set completely or left empty" });
    }

    if (platformFields.some(Boolean) && !value.MPESA_CALLBACK_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["MPESA_CALLBACK_TOKEN"], message: "MPESA_CALLBACK_TOKEN is required when platform M-Pesa credentials are set" });
    }

    if (value.MPESA_CALLBACK_URL && !new URL(value.MPESA_CALLBACK_URL).protocol.startsWith("https")) {
      ctx.addIssue({ code: "custom", path: ["MPESA_CALLBACK_URL"], message: "MPESA_CALLBACK_URL must use HTTPS in production" });
    }

    if (value.SUBSCRIPTION_CALLBACK_URL && !new URL(value.SUBSCRIPTION_CALLBACK_URL).protocol.startsWith("https")) {
      ctx.addIssue({ code: "custom", path: ["SUBSCRIPTION_CALLBACK_URL"], message: "SUBSCRIPTION_CALLBACK_URL must use HTTPS in production" });
    }

    if (platformFields.some(Boolean) && !value.SUBSCRIPTION_CALLBACK_TOKEN && !value.MPESA_CALLBACK_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["SUBSCRIPTION_CALLBACK_TOKEN"], message: "SUBSCRIPTION_CALLBACK_TOKEN (or MPESA_CALLBACK_TOKEN) is required to authenticate subscription callbacks" });
    }

    if (!value.PUBLIC_API_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_API_BASE_URL"], message: "PUBLIC_API_BASE_URL is required in production so SACCO callback URLs are reachable" });
    } else if (!new URL(value.PUBLIC_API_BASE_URL).protocol.startsWith("https")) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_API_BASE_URL"], message: "PUBLIC_API_BASE_URL must use HTTPS in production" });
    }

    if (value.ADMIN_APP_URL) {
      const adminAppUrl = new URL(value.ADMIN_APP_URL);
      if (adminAppUrl.protocol !== "https:") {
        ctx.addIssue({ code: "custom", path: ["ADMIN_APP_URL"], message: "ADMIN_APP_URL must use HTTPS in production" });
      }
      if (adminAppUrl.origin !== new URL(value.WEB_ORIGIN).origin) {
        ctx.addIssue({ code: "custom", path: ["ADMIN_APP_URL"], message: "ADMIN_APP_URL must use the configured Admin web origin" });
      }
    }
  }

  if (value.NODE_ENV === "staging" && !value.CREATOR_OWNER_PHONE) {
    ctx.addIssue({ code: "custom", path: ["CREATOR_OWNER_PHONE"], message: "CREATOR_OWNER_PHONE must be set in staging to restrict platform Creator access to its owner" });
  }

  const payoutMode = value.PAYOUT_MODE ?? (value.NODE_ENV === "production" ? "disabled" : "simulated");
  const maxPerTransaction = value.PAYOUT_MAX_PER_TRANSACTION_MINOR ?? 5_000_000;
  const dailyLimit = value.PAYOUT_DAILY_LIMIT_MINOR ?? 20_000_000;
  const approvalThreshold = value.PAYOUT_APPROVAL_THRESHOLD_MINOR ?? 2_500_000;

  if (dailyLimit < maxPerTransaction) {
    ctx.addIssue({ code: "custom", path: ["PAYOUT_DAILY_LIMIT_MINOR"], message: "PAYOUT_DAILY_LIMIT_MINOR must be at least PAYOUT_MAX_PER_TRANSACTION_MINOR" });
  }

  if (approvalThreshold > maxPerTransaction) {
    ctx.addIssue({ code: "custom", path: ["PAYOUT_APPROVAL_THRESHOLD_MINOR"], message: "PAYOUT_APPROVAL_THRESHOLD_MINOR must not exceed PAYOUT_MAX_PER_TRANSACTION_MINOR" });
  }

  if (value.NODE_ENV === "production" && value.PAYOUT_MODE === undefined) {
    ctx.addIssue({ code: "custom", path: ["PAYOUT_MODE"], message: "PAYOUT_MODE must be set deliberately in production (disabled or live)" });
  }

  if (value.NODE_ENV === "production") {
    if (payoutMode === "simulated") {
      ctx.addIssue({ code: "custom", path: ["PAYOUT_MODE"], message: "PAYOUT_MODE=simulated is not allowed in production" });
    }

    for (const role of ["CREATOR", "SACCO_ADMIN"] as const) {
      if (!value.MFA_REQUIRED_ROLES.includes(role)) {
        ctx.addIssue({ code: "custom", path: ["MFA_REQUIRED_ROLES"], message: `MFA_REQUIRED_ROLES must include ${role} in production so money movement requires step-up` });
      }
    }
  }

  if (payoutMode === "live") {
    if (value.PAYOUT_MAX_PER_TRANSACTION_MINOR === undefined || value.PAYOUT_DAILY_LIMIT_MINOR === undefined || value.PAYOUT_APPROVAL_THRESHOLD_MINOR === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["PAYOUT_*"],
        message: "Live payouts require explicit PAYOUT_MAX_PER_TRANSACTION_MINOR, PAYOUT_DAILY_LIMIT_MINOR, and PAYOUT_APPROVAL_THRESHOLD_MINOR"
      });
    }

    // B2C credentials and result/timeout callbacks come from each SACCO's own
    // account; a live payout is refused at request time when that account
    // cannot pay out. The API still needs a public base URL to hand Daraja.
    if (!value.PUBLIC_API_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_API_BASE_URL"], message: "PUBLIC_API_BASE_URL is required for live payouts so B2C callbacks are reachable" });
    } else if (!new URL(value.PUBLIC_API_BASE_URL).protocol.startsWith("https")) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_API_BASE_URL"], message: "PUBLIC_API_BASE_URL must use HTTPS for live payouts" });
    }
  }
});

const parsedEnv = envSchema.parse(process.env);

export const env = {
  ...parsedEnv,
  BIND_HOST: parsedEnv.HOST ?? (parsedEnv.NODE_ENV === "production" || parsedEnv.NODE_ENV === "staging" ? "127.0.0.1" : "0.0.0.0"),
  WEB_ORIGINS: [...new Set([parsedEnv.WEB_ORIGIN, ...parsedEnv.ADDITIONAL_WEB_ORIGINS])],
  PAYOUT_MODE: parsedEnv.PAYOUT_MODE ?? (parsedEnv.NODE_ENV === "production" ? "disabled" : "simulated"),
  PAYOUT_MAX_PER_TRANSACTION_MINOR: parsedEnv.PAYOUT_MAX_PER_TRANSACTION_MINOR ?? 5_000_000,
  PAYOUT_DAILY_LIMIT_MINOR: parsedEnv.PAYOUT_DAILY_LIMIT_MINOR ?? 20_000_000,
  PAYOUT_APPROVAL_THRESHOLD_MINOR: parsedEnv.PAYOUT_APPROVAL_THRESHOLD_MINOR ?? 2_500_000
};
