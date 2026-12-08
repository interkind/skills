#!/usr/bin/env node
// A signer program for the tests: answers the contract in docs/signers.md with a raw key from its own
// environment. SIGNER_MODE picks the answer's shape, or a refusal.
import { appendFileSync, readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";

const request = JSON.parse(readFileSync(0, "utf8"));
const mode = process.env.SIGNER_MODE ?? "signature";
if (process.env.SIGNER_LOG) appendFileSync(process.env.SIGNER_LOG, `${JSON.stringify({ request, env: Object.keys(process.env).sort(), cwd: process.cwd() })}\n`);
if (mode === "denied") {
  console.log(JSON.stringify({ interkind_signer: 1, error: { code: "denied", message: "Not allowed\u0007 by policy" } }));
  process.exit(2);
}
if (mode === "hang") await new Promise((resolve) => setTimeout(resolve, 60_000));
const signature = await privateKeyToAccount(process.env.SIGNER_KEY).signMessage({ message: request.message });
const [r, s] = [`0x${signature.slice(2, 66)}`, `0x${signature.slice(66, 130)}`];
console.log(JSON.stringify(mode === "rs" ? { interkind_signer: 1, r, s } : { interkind_signer: 1, signature }));
