import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../../db/prisma.js";

export interface AuditInput {
  actorId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  metadata?: Prisma.InputJsonValue;
}

type AuditClient = PrismaClient | Prisma.TransactionClient;

/**
 * Records a durable audit event. Pass the surrounding transaction client for
 * financial mutations so the audit entry commits atomically with the change.
 */
export async function recordAudit(input: AuditInput, client: AuditClient = prisma): Promise<void> {
  await client.auditEvent.create({
    data: {
      action: input.action,
      entity: input.entity,
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.entityId ? { entityId: input.entityId } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    }
  });
}
