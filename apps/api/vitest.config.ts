import { defineConfig } from "vitest/config";
// Decorators: oxc reads experimentalDecorators from tsconfig.json.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 60_000, hookTimeout: 300_000 } });
