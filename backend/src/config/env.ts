import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { z } from "zod";

config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)) });

const isPlaceholderSecret = (value: string) => /(replace-with|change-me|example|development|demo|sample|placeholder)/i.test(value);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8080),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32).refine((value) => !isPlaceholderSecret(value), "JWT_SECRET must be a unique secret that is not a placeholder"),
  FIELD_ENCRYPTION_KEY: z.string().min(32).refine((value) => !isPlaceholderSecret(value), "FIELD_ENCRYPTION_KEY must be a unique, non-placeholder 256-bit secret used for phone encryption at rest"),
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
  TRUST_PROXY: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  MPESA_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
  MPESA_CONSUMER_KEY: z.string().optional(),
  MPESA_CONSUMER_SECRET: z.string().optional(),
  MPESA_SHORT_CODE: z.string().optional(),
  MPESA_PASSKEY: z.string().optional(),
  MPESA_CALLBACK_URL: z.string().url().optional(),
  MPESA_CALLBACK_TOKEN: z.string().optional(),
  MPESA_INITIATOR_NAME: z.string().optional(),
  MPESA_SECURITY_CREDENTIAL: z.string().optional(),
  MPESA_B2C_RESULT_URL: z.string().url().optional(),
  MPESA_B2C_QUEUE_TIMEOUT_URL: z.string().url().optional(),
  PAYOUT_MODE: z.enum(["disabled", "simulated", "live"]).optional(),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().positive().max(24 * 30).default(168),
  AT_API_KEY: z.string().optional(),
  AT_USERNAME: z.string().optional(),
  AT_SENDER_ID: z.string().optional()
}).superRefine((value, ctx) => {
  const webOrigin = new URL(value.WEB_ORIGIN);

  if (value.NODE_ENV === "production") {
    if (value.JWT_SECRET.includes("replace-with") || isPlaceholderSecret(value.JWT_SECRET)) {
      ctx.addIssue({ code: "custom", path: ["JWT_SECRET"], message: "JWT_SECRET must be a unique production secret" });
    }

    if (webOrigin.hostname === "localhost" || webOrigin.hostname === "127.0.0.1" || webOrigin.hostname === "[::1]") {
      ctx.addIssue({ code: "custom", path: ["WEB_ORIGIN"], message: "WEB_ORIGIN must not use localhost in production" });
    }

    if (!webOrigin.protocol.startsWith("https")) {
      ctx.addIssue({ code: "custom", path: ["WEB_ORIGIN"], message: "WEB_ORIGIN must use HTTPS in production" });
    }

    if (value.MPESA_ENVIRONMENT !== "production") {
      ctx.addIssue({ code: "custom", path: ["MPESA_ENVIRONMENT"], message: "Production deployments must use the production Daraja endpoint" });
    }

    if (!value.MPESA_CALLBACK_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["MPESA_CALLBACK_TOKEN"], message: "MPESA_CALLBACK_TOKEN is required in production to protect callback validation" });
    }

    if (!value.MPESA_CONSUMER_KEY || !value.MPESA_CONSUMER_SECRET || !value.MPESA_SHORT_CODE || !value.MPESA_PASSKEY || !value.MPESA_CALLBACK_URL) {
      ctx.addIssue({ code: "custom", path: ["MPESA_*"], message: "M-Pesa production credentials and callback URL are required" });
    }

    if (value.MPESA_CALLBACK_URL && !new URL(value.MPESA_CALLBACK_URL).protocol.startsWith("https")) {
      ctx.addIssue({ code: "custom", path: ["MPESA_CALLBACK_URL"], message: "MPESA_CALLBACK_URL must use HTTPS in production" });
    }
  }

  const payoutMode = value.PAYOUT_MODE ?? (value.NODE_ENV === "production" ? "disabled" : "simulated");

  if (value.NODE_ENV === "production" && payoutMode === "simulated") {
    ctx.addIssue({ code: "custom", path: ["PAYOUT_MODE"], message: "PAYOUT_MODE=simulated is not allowed in production" });
  }

  if (payoutMode === "live") {
    if (!value.MPESA_CONSUMER_KEY || !value.MPESA_CONSUMER_SECRET || !value.MPESA_SHORT_CODE || !value.MPESA_INITIATOR_NAME || !value.MPESA_SECURITY_CREDENTIAL) {
      ctx.addIssue({ code: "custom", path: ["PAYOUT_MODE"], message: "Live payouts require M-Pesa B2C credentials, initiator name, and security credential" });
    }

    for (const key of ["MPESA_B2C_RESULT_URL", "MPESA_B2C_QUEUE_TIMEOUT_URL"] as const) {
      const urlValue = value[key];
      if (!urlValue) {
        ctx.addIssue({ code: "custom", path: [key], message: `${key} is required for live payouts` });
      } else if (!new URL(urlValue).protocol.startsWith("https")) {
        ctx.addIssue({ code: "custom", path: [key], message: `${key} must use HTTPS for live payouts` });
      }
    }

    if (!value.MPESA_CALLBACK_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["MPESA_CALLBACK_TOKEN"], message: "MPESA_CALLBACK_TOKEN is required to authenticate live payout callbacks" });
    }
  }
});

const parsedEnv = envSchema.parse(process.env);

export const env = {
  ...parsedEnv,
  PAYOUT_MODE: parsedEnv.PAYOUT_MODE ?? (parsedEnv.NODE_ENV === "production" ? "disabled" : "simulated")
};
