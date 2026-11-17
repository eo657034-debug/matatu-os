import type { PrismaClient } from "@prisma/client";
import { blindIndexPhone, decryptField, encryptField, isEncryptedField } from "./fieldCrypto.js";

/**
 * Transparent at-rest protection for phone numbers. Wraps every Prisma
 * operation:
 *  - writes to User store the phone as an encrypted envelope and a
 *    deterministic blind index (phoneHash) used for equality lookups;
 *  - writes to Payment, Payout and VehicleSubscriptionPayment store the M-Pesa
 *    number as an encrypted envelope only (those rows are looked up by
 *    booking/invoice/reference, never by phone);
 *  - filters on `where.phone` for User are rewritten to `where.phoneHash`, so
 *    callers (login, walk-in booking) keep passing plaintext and the correct
 *    row is found;
 *  - every read result is deep-scanned and any encrypted `phone` leaf —
 *    including relation-nested ones such as booking.passenger.phone — is
 *    decrypted before returning, so display paths are unchanged.
 *
 * The returned client is typed as the base PrismaClient so the rest of the
 * codebase is unaffected; the transform happens at runtime.
 */

const WRITE_OPERATIONS = new Set(["create", "createMany", "update", "updateMany", "upsert"]);

type Rec = Record<string, unknown>;

function encryptPhoneInData(data: unknown, withBlindIndex: boolean): void {
  const items = Array.isArray(data) ? data : [data];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Rec;
    // createMany/update accept nested { data: [...] } too.
    if (record.data && typeof record.data === "object") {
      encryptPhoneInData(record.data, withBlindIndex);
    }
    const phone = record.phone;
    if (typeof phone === "string" && !isEncryptedField(phone)) {
      if (withBlindIndex) record.phoneHash = blindIndexPhone(phone);
      record.phone = encryptField(phone);
    }
  }
}

function rewritePhoneFilter(where: unknown): void {
  if (!where || typeof where !== "object") return;
  if (Array.isArray(where)) {
    for (const clause of where) rewritePhoneFilter(clause);
    return;
  }
  const record = where as Rec;
  if ("phone" in record) {
    const value = record.phone;
    if (typeof value === "string") {
      record.phoneHash = blindIndexPhone(value);
      delete record.phone;
    } else if (value && typeof value === "object") {
      const filter = value as Rec;
      if (Array.isArray(filter.in)) {
        record.phoneHash = { in: [...new Set(filter.in.map((entry) => (typeof entry === "string" ? blindIndexPhone(entry) : entry)))] };
        delete record.phone;
      } else if ("equals" in filter) {
        record.phoneHash = { equals: typeof filter.equals === "string" ? blindIndexPhone(filter.equals) : filter.equals };
        delete record.phone;
      }
    }
  }
  for (const key of ["AND", "OR", "NOT"]) {
    if (key in record) rewritePhoneFilter(record[key]);
  }
}

function decryptPhoneLeaves(node: unknown): unknown {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) node[i] = decryptPhoneLeaves(node[i]);
    return node;
  }
  if (!node || typeof node !== "object" || node instanceof Date || Buffer.isBuffer(node)) {
    return node;
  }
  const record = node as Rec;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (key === "phone" && typeof value === "string" && isEncryptedField(value)) {
      record[key] = decryptField(value);
    } else if (value && typeof value === "object") {
      decryptPhoneLeaves(value);
    }
  }
  return record;
}

function transformArgs(model: string | undefined, operation: string, args: Rec | undefined): Rec | undefined {
  if (!args) return args;
  const phoneModel = model === "User"
    || model === "Payment"
    || model === "Payout"
    || model === "Subscription"
    || model === "VehicleSubscriptionPayment";
  if (phoneModel) {
    if (WRITE_OPERATIONS.has(operation)) {
      const withBlindIndex = model === "User";
      if (args.data !== undefined) encryptPhoneInData(args.data, withBlindIndex);
      if (operation === "upsert") {
        if (args.create !== undefined) encryptPhoneInData(args.create, withBlindIndex);
        if (args.update !== undefined) encryptPhoneInData(args.update, withBlindIndex);
      }
    }
    if (model === "User" && args.where !== undefined) rewritePhoneFilter(args.where);
  }
  return args;
}

export function withFieldSecurity(client: PrismaClient): PrismaClient {
  const secured = (client as unknown as {
    $extends(config: unknown): PrismaClient;
  }).$extends({
    name: "field-security",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }: {
          model: string;
          operation: string;
          args: Rec | undefined;
          query: (args: Rec | undefined) => Promise<unknown>;
        }) {
          const result = await query(transformArgs(model, operation, args));
          return decryptPhoneLeaves(result);
        }
      }
    }
  });
  return secured;
}
