#!/usr/bin/env node
// The bin entry. A plain script, so npm's Windows shim can start it (a "npx tsx" shebang cannot be).
import { register } from "tsx/esm/api";

register();
await import("../src/cli.ts");
