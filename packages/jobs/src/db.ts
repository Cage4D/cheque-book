import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.ts";
import { env } from "./env.ts";

export { Prisma, PrismaClient } from "./generated/prisma/client.ts";
export type { ChequeStatus } from "./generated/prisma/enums.ts";

// One client per function instance: a connection pool, not application state (spec §7.1).
const g = globalThis as unknown as { __chequebookPrisma?: PrismaClient };

export function db(): PrismaClient {
  if (!g.__chequebookPrisma) {
    const adapter = new PrismaPg({ connectionString: env().DATABASE_URL, max: env().PG_POOL_MAX });
    g.__chequebookPrisma = new PrismaClient({ adapter });
  }
  return g.__chequebookPrisma;
}

export async function closeDb() {
  await g.__chequebookPrisma?.$disconnect();
  g.__chequebookPrisma = undefined;
}
