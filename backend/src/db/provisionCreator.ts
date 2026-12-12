import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

export function normalizeKenyanPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  const normalized = digits.length === 10 && digits.startsWith("0")
    ? `254${digits.slice(1)}`
    : digits;
  if (!/^254[17]\d{8}$/.test(normalized)) {
    throw new Error("Enter a valid Kenyan mobile number.");
  }
  return normalized;
}

export function validateCreatorPassword(password: string): void {
  const length = Array.from(password).length;
  if (length < 12 || length > 128) {
    throw new Error("Choose a password between 12 and 128 characters.");
  }
}

export function maskPhone(phone: string): string {
  return `+${phone.slice(0, 3)}*****${phone.slice(-4)}`;
}

async function promptLine(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await terminal.question(question)).trim();
  } finally {
    terminal.close();
  }
}

function promptSecret(question: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    throw new Error("Run this command in the VS Code integrated terminal so secret prompts stay hidden.");
  }

  return new Promise((resolvePrompt, rejectPrompt) => {
    let value = "";
    process.stdout.write(question);

    const cleanup = () => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write("\n");
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const character of text) {
        if (character === "\u0003") {
          cleanup();
          rejectPrompt(new Error("Prompt cancelled."));
          return;
        }
        if (character === "\r" || character === "\n") {
          cleanup();
          resolvePrompt(value);
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = Array.from(value).slice(0, -1).join("");
        } else if (character >= " ") {
          value += character;
        }
      }
    };

    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

function getRenderDatabaseTarget(databaseUrl: string): { host: string; database: string } {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("The database URL is not valid.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("The database URL must use PostgreSQL.");
  }
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(".render.com")) {
    throw new Error("Use the external PostgreSQL URL from the Matatu OS Render database.");
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database) {
    throw new Error("The PostgreSQL URL must include a database name.");
  }
  return { host, database };
}

async function main(): Promise<void> {
  const databaseUrl = (await promptSecret("Render PostgreSQL external URL (hidden): ")).trim();
  const target = getRenderDatabaseTarget(databaseUrl);
  const fieldKey = (await promptSecret("FIELD_ENCRYPTION_KEY from the Render API environment (hidden): ")).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(fieldKey)) {
    throw new Error("FIELD_ENCRYPTION_KEY must be the 64-character value from Render.");
  }

  const phone = normalizeKenyanPhone(await promptSecret("Creator phone (must match Render CREATOR_OWNER_PHONE; hidden): "));
  if ((await promptLine("Confirm this matches CREATOR_OWNER_PHONE in Render (type YES): ")).toUpperCase() !== "YES") {
    throw new Error("Phone confirmation did not match.");
  }
  const displayName = await promptLine("Creator display name: ");
  if (displayName.length < 2 || displayName.length > 80) {
    throw new Error("Display name must be between 2 and 80 characters.");
  }

  const password = await promptSecret("New Creator password (hidden, 12-128 characters): ");
  validateCreatorPassword(password);
  if ((await promptSecret("Confirm Creator password (hidden): ")) !== password) {
    throw new Error("The password entries did not match.");
  }

  const confirmation = `PROVISION ${target.host}/${target.database}`;
  console.log(`\nTarget database: ${target.host}/${target.database}`);
  if (await promptLine(`Type "${confirmation}" to proceed: `) !== confirmation) {
    throw new Error("Database target confirmation did not match.");
  }

  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = databaseUrl;
  process.env.FIELD_ENCRYPTION_KEY = fieldKey;
  process.env.CREATOR_OWNER_PHONE = `+${phone}`;
  process.env.JWT_SECRET = randomBytes(32).toString("base64url");

  const [{ PrismaClient, UserRole }, { withFieldSecurity }, { blindIndexPhone, decryptField }, { hashPassword }] = await Promise.all([
    import("@prisma/client"),
    import("../security/fieldSecurity.js"),
    import("../security/fieldCrypto.js"),
    import("../modules/auth/passwords.js")
  ]);
  const prisma = withFieldSecurity(new PrismaClient({ datasources: { db: { url: databaseUrl } } }));

  try {
    await prisma.$connect();
    const [identity] = await prisma.$queryRaw<{ database_name: string }[]>`SELECT current_database() AS database_name`;
    if (identity?.database_name !== target.database) {
      throw new Error("Connected database does not match the confirmed database name.");
    }

    const encryptedPhones = await prisma.$queryRaw<{ phone: string }[]>`
      SELECT phone FROM "User" WHERE phone LIKE 'v1:%' LIMIT 1
    `;
    if (encryptedPhones[0]) {
      decryptField(encryptedPhones[0].phone);
    } else {
      const keyConfirmation = await promptLine(
        "No encrypted phone is available to verify the key. Type FIELD KEY VERIFIED to confirm it was copied from Render: "
      );
      if (keyConfirmation !== "FIELD KEY VERIFIED") {
        throw new Error("Field encryption key was not confirmed.");
      }
    }

    const phoneHash = blindIndexPhone(`+${phone}`);
    const existing = await prisma.user.findUnique({
      where: { phoneHash },
      select: { id: true, role: true }
    });
    const passwordHash = await hashPassword(password);

    if (existing && existing.role !== "CREATOR") {
      throw new Error("That phone already belongs to a non-Creator account; no account was changed.");
    }

    if (existing) {
      if (await promptLine("Creator already exists. Type RESET CREATOR to change its password and revoke sessions: ") !== "RESET CREATOR") {
        throw new Error("Existing Creator account was left unchanged.");
      }
      const now = new Date();
      await prisma.$transaction(async (transaction) => {
        await transaction.user.update({
          where: { id: existing.id },
          data: { displayName, passwordHash }
        });
        await transaction.session.updateMany({
          where: { userId: existing.id, revokedAt: null },
          data: { revokedAt: now }
        });
        await transaction.stepUpGrant.updateMany({
          where: { userId: existing.id, consumedAt: null },
          data: { consumedAt: now }
        });
      });
      console.log(`Creator password updated for ${maskPhone(phone)}; existing sessions were revoked.`);
    } else {
      await prisma.user.create({
        data: {
          phone: `+${phone}`,
          displayName,
          passwordHash,
          role: UserRole.CREATOR
        }
      });
      console.log(`Creator account created for ${maskPhone(phone)}.`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

const invokedFile = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedFile === import.meta.url) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown provisioning error.";
    const safeMessage = message.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[redacted PostgreSQL URL]");
    console.error(`Creator provisioning failed: ${safeMessage}`);
    process.exitCode = 1;
  });
}
