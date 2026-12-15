import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
const p = (s: string) => fileURLToPath(new URL(s, import.meta.url));
export default defineConfig({
  resolve: { alias: {
    "@pennyweight/core": p("./packages/core/src/index.ts"),
    "@pennyweight/buyer": p("./packages/buyer/src/index.ts"),
    "@pennyweight/seller": p("./packages/seller/src/index.ts"),
    "@pennyweight/tools-coingecko": p("./packages/tools-coingecko/src/index.ts"),
    "@pennyweight/vault": p("./packages/vault/src/index.ts"),
  } },
  test: { include: ["packages/*/test/**/*.test.ts"], testTimeout: 20000 },
});
