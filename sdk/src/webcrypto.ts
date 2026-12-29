// Node 18 has no global `crypto` in modules; @noble takes randomness from it.
import { webcrypto } from "node:crypto";

if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
