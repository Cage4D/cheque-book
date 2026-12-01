// Bundles the API (Nest + @chequebook/shared + @chequebook/jobs + Prisma client) into one ESM file for Vercel.
import { build } from "esbuild";
import { readdirSync, statSync, copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

await build({
  entryPoints: ["src/vercel.ts"],
  outfile: "dist/vercel.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  minify: false,
  tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
  // optional Nest/pg peers we never use (loaded lazily inside try/catch)
  external: ["pg-native", "@nestjs/microservices", "@nestjs/microservices/*", "@nestjs/websockets", "@nestjs/websockets/*", "class-transformer", "class-validator", "@fastify/*"],
  banner: { js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);" },
  logLevel: "warning",
  metafile: false,
});

// Prisma's query compiler ships as .wasm next to the runtime; copy any it needs beside the bundle.
const rt = join("node_modules", "@prisma", "client", "runtime");
try {
  for (const f of readdirSync(rt)) if (f.endsWith(".wasm") && statSync(join(rt, f)).isFile()) { mkdirSync("dist", { recursive: true }); copyFileSync(join(rt, f), join("dist", f)); }
} catch {}
console.log("built dist/vercel.mjs");
