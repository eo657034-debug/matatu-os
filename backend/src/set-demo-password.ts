import { prisma } from "./db/prisma.js";
import { hashPassword } from "./modules/auth/passwords.js";
import { blindIndexPhone } from "./security/fieldCrypto.js";

const phones = ["+254700000001", "+254700000002", "+254700000003", "+254700000004"];
const password = process.argv[2];
if (!password) throw new Error("usage: tsx src/set-demo-password.ts <password>");

const hash = await hashPassword(password);
for (const phone of phones) {
  const result = await prisma.user.updateMany({
    where: { phoneHash: blindIndexPhone(phone) },
    data: { passwordHash: hash }
  });
  console.log(phone, result.count === 1 ? "updated" : `no match (${result.count})`);
}
await prisma.$disconnect();
