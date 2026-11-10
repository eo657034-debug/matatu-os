import { PrismaClient } from "@prisma/client";
import { withFieldSecurity } from "../security/fieldSecurity.js";

// The exported client transparently encrypts User.phone at rest and maintains
// the blind index used for lookups. Raw SQL access (prisma.$queryRaw) bypasses
// the extension by design, which is how the at-rest guarantee is verified.
export const prisma = withFieldSecurity(new PrismaClient());
