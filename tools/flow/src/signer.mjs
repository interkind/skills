// Who signs for the agent. Every signer signs text with EIP-191 personal_sign and returns the 65-byte
// signature as 0x hex. The engine and interkind's ensure-account service both accept that scheme.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hashMessage, recoverPublicKey } from "viem";
import { privateKeyToAccount, publicKeyToAddress } from "viem/accounts";
import { ApiError, parsePrivateKey } from "./lib.mjs";

const BANKR_API = "https://api.bankr.bot";
// What a Bankr signer signs once to learn its own public key, which Bankr doesn't hand out.
export const PROBE = "interkind: read this wallet's public key";

// A Bankr wallet, through Bankr's wallet API, unlocked by a Bankr API key.
export function bankrSigner(apiKey) {
  return {
    // Names the cached public key, so another Bankr account on the same machine gets its own.
    id: `bankr-${createHash("sha256").update(apiKey).digest("hex").slice(0, 32)}`,
    async sign(message) {
      const res = await fetch(`${BANKR_API}/wallet/sign`, {
        method: "POST",
        headers: { "X-API-Key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ signatureType: "personal_sign", message }),
      }).catch((error) => {
        throw new ApiError(undefined, `Can't reach Bankr: ${error.cause?.code ?? error.message}`);
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.success && body.signature) return body.signature;
      const reason = body?.error?.message ?? body?.error ?? body?.message ?? res.statusText;
      throw new ApiError(res.status, `Bankr didn't sign: ${reason}`, undefined, res.headers.get("retry-after") ?? undefined);
    },
  };
}

// A raw secp256k1 key, for maintainers: tests and local engines. Its public key is known up front.
export function keySigner(raw) {
  const account = privateKeyToAccount(parsePrivateKey(raw));
  return {
    identity: { address: account.address, publicKey: account.publicKey.slice(2) },
    sign: (message) => account.signMessage({ message }),
  };
}

// Signs PROBE and recovers the uncompressed public key from the signature.
export async function recoverIdentity(sign) {
  const signature = await sign(PROBE);
  const publicKey = await recoverPublicKey({ hash: hashMessage(PROBE), signature });
  return { address: publicKeyToAddress(publicKey), publicKey: publicKey.slice(2) };
}

const readApiKey = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8")).apiKey?.trim() || undefined;
  } catch {
    return undefined;
  }
};

// The agent's own Bankr login: a Bankr CLI config file in the state directory, kept apart from any
// login the user has, so creating it never replaces theirs.
export const ownBankrConfig = (stateDir) => join(stateDir, "bankr.json");

// Bankr logins already on this machine, which may be the user's: BANKR_API_KEY, the file BANKR_CONFIG
// names, and the Bankr CLI's own config. The agent signs with one only after the user agrees.
export function existingBankrLogins({ env = process.env, home = homedir() } = {}) {
  const logins = [];
  const fromEnv = env.BANKR_API_KEY?.trim();
  if (fromEnv) logins.push({ source: "BANKR_API_KEY", apiKey: fromEnv });
  for (const file of new Set([env.BANKR_CONFIG?.trim(), join(home, ".bankr", "config.json")].filter(Boolean))) {
    const apiKey = readApiKey(file);
    if (apiKey && !logins.some((login) => login.apiKey === apiKey)) logins.push({ source: file, apiKey });
  }
  return logins;
}

// INTERKIND_AGENT_PRIVATE_KEY for maintainers, else the agent's own Bankr login, else none.
export function signerFor(stateDir, env = process.env) {
  const raw = env.INTERKIND_AGENT_PRIVATE_KEY?.trim();
  if (raw) return keySigner(raw);
  const apiKey = readApiKey(ownBankrConfig(stateDir));
  return apiKey ? bankrSigner(apiKey) : undefined;
}
