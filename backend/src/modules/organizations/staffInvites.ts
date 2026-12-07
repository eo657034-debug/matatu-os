import { createHash, randomBytes } from "node:crypto";
import type { StaffInvite } from "@prisma/client";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { recordAudit } from "../audit/audit.js";
import { blindIndexPhone, canonicalizePhone, decryptField, encryptField } from "../../security/fieldCrypto.js";
import { isSmsConfigured } from "../notifications/sms.js";
import { enqueueSms } from "../../jobs/outbox.js";
import type { StaffRole } from "@matatu/shared-types";

export const STAFF_ROLES: readonly StaffRole[] = ["SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "TURNBOY", "INSPECTOR", "RELIEF_DRIVER", "DRIVER"];
export const STAFF_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Crockford-style alphabet: no I, L, O or U, so a code read over the phone is unambiguous.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export type InviteTokenLength = 16 | 32;

export function normalizeStaffPhone(value: string): string {
  const digits = canonicalizePhone(value);
  if (!/^254[17]\d{8}$/.test(digits)) {
    throw new HttpError(400, "Enter a valid Kenyan mobile number, for example 0712 345 678.", "STAFF_PHONE_INVALID");
  }
  return digits;
}

export function maskPhone(value: string): string {
  const digits = canonicalizePhone(value);
  return digits.length >= 8 ? `${digits.slice(0, 4)}***${digits.slice(-3)}` : "***";
}

export function normalizeInviteToken(value: string): string {
  return value.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

export function hashInviteToken(value: string): string {
  return createHash("sha256").update(normalizeInviteToken(value)).digest("hex");
}

export function buildStaffInvitationUrl(token: string): string {
  const baseUrl = env.ADMIN_APP_URL ?? env.WEB_ORIGIN;
  const url = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  url.hash = new URLSearchParams({ activation: token }).toString();
  return url.toString();
}

export function generateInviteToken(length: InviteTokenLength = 16): string {
  const bytes = randomBytes(length);
  let raw = "";
  for (const byte of bytes) raw += ALPHABET[byte & 31];
  return raw.match(/.{1,4}/g)!.join("-");
}

export function invitePhone(invite: Pick<StaffInvite, "phoneEnc">): string {
  return decryptField(invite.phoneEnc, "staff-invite");
}

export interface CreateStaffInviteInput {
  saccoId: string;
  role: StaffRole;
  phone: string;
  displayName: string;
  licenseNo?: string | undefined;
  actorId: string;
  tokenLength?: InviteTokenLength;
  queueSms?: boolean;
}

export interface CreatedStaffInvite {
  invite: StaffInvite;
  token: string;
  /** True when the invite SMS was durably queued for delivery (not yet delivered). */
  smsQueued: boolean;
}

/**
 * Creates a single-use staff invite bound to a phone number. The raw code is
 * returned exactly once (and queued for SMS when configured); only its SHA-256
 * hash is stored, and the phone is encrypted at rest.
 */
export async function createStaffInvite(input: CreateStaffInviteInput): Promise<CreatedStaffInvite> {
  const phone = normalizeStaffPhone(input.phone);
  const phoneHash = blindIndexPhone(phone);
  const now = new Date();

  const membership = await prisma.membership.findFirst({
    where: { saccoId: input.saccoId, user: { phoneHash } },
    select: { status: true }
  });
  if (membership?.status === "ACTIVE") {
    throw new HttpError(409, "This phone number is already an active member of this SACCO.", "STAFF_ALREADY_MEMBER");
  }
  if (membership?.status === "SUSPENDED") {
    throw new HttpError(409, "This membership is suspended. Reinstate it from the staff roster instead of inviting again.", "STAFF_MEMBERSHIP_SUSPENDED");
  }

  const existingUser = await prisma.user.findFirst({ where: { phoneHash }, select: { id: true, role: true } });
  if (existingUser && existingUser.role !== input.role) {
    throw new HttpError(
      409,
      `This phone belongs to a ${existingUser.role.replace("_", " ").toLowerCase()} account. Staff roles cannot be changed on an existing account.`,
      "STAFF_ROLE_CONFLICT"
    );
  }

  const pending = await prisma.staffInvite.findFirst({
    where: { saccoId: input.saccoId, phoneHash, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
    select: { id: true, expiresAt: true }
  });
  if (pending) {
    throw new HttpError(409, "An invite for this phone number is already pending.", "STAFF_INVITE_PENDING", {
      expiresAt: pending.expiresAt.toISOString()
    });
  }

  const licenseNo = input.licenseNo?.trim().toUpperCase() || null;
  if (input.role === "DRIVER" || input.role === "RELIEF_DRIVER") {
    if (!licenseNo) throw new HttpError(400, "A driving licence number is required for driver invites.", "STAFF_LICENSE_REQUIRED");
    const licenseHolder = await prisma.driver.findUnique({ where: { licenseNo }, select: { userId: true } });
    if (licenseHolder && licenseHolder.userId !== existingUser?.id) {
      throw new HttpError(409, "That driving licence is already registered to another driver.", "DRIVER_LICENSE_IN_USE");
    }
  }

  const token = generateInviteToken(input.tokenLength);
  const invite = await prisma.staffInvite.create({
    data: {
      saccoId: input.saccoId,
      role: input.role,
      phoneEnc: encryptField(phone, "staff-invite"),
      phoneHash,
      displayName: input.displayName.trim(),
      licenseNo,
      tokenHash: hashInviteToken(token),
      expiresAt: new Date(now.getTime() + STAFF_INVITE_TTL_MS),
      invitedById: input.actorId
    }
  });

  await recordAudit({
    actorId: input.actorId,
    action: "STAFF_INVITE_CREATED",
    entity: "StaffInvite",
    entityId: invite.id,
    metadata: { saccoId: input.saccoId, role: input.role }
  });

  let smsQueued = false;
  if (input.queueSms !== false && isSmsConfigured()) {
    const sacco = await prisma.sacco.findUnique({ where: { id: input.saccoId }, select: { name: true } });
    const queued = await enqueueSms({
      to: phone,
      dedupeKey: `staff-invite:${invite.id}`,
      message: `${sacco?.name ?? "Matatu OS"}: you are invited as ${input.role.replace("_", " ")}. Open the app sign-in, choose "Activate staff invite", and enter ${token}. Expires ${invite.expiresAt.toLocaleDateString("en-KE")}.`
    });
    smsQueued = queued.queued || Boolean(queued.duplicate);
  }

  return { invite, token, smsQueued };
}

export function inviteSummary(invite: StaffInvite, invitedByName: string | null) {
  return {
    id: invite.id,
    role: invite.role as StaffRole,
    displayName: invite.displayName,
    phoneMasked: maskPhone(invitePhone(invite)),
    licenseNo: invite.licenseNo,
    createdAt: invite.createdAt.toISOString(),
    expiresAt: invite.expiresAt.toISOString(),
    invitedByName
  };
}
