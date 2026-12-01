import { defineConfig } from "prisma/config";

// Migrations use the DIRECT (non-pooled) URL; runtime queries use DATABASE_URL via @prisma/adapter-pg.
export default defineConfig({
  schema: "../../prisma/schema.prisma",
  migrations: { path: "../../prisma/migrations" },
  datasource: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? "" },
});
