import { allowedUrl } from "./lib.mjs";
import { keySigner } from "./signer.mjs";

// Where the staging build works: interkind's staging engine, its ensure-account service and Hedera
// testnet. Accounts and Runs there are separate from production's. build.mjs swaps this module in for
// ./target.mjs with `npm run build:staging`; production's bundle never contains it.
export const TARGET = {
  name: "staging",
  engine: "https://test-engine.interkind.ai",
  identity: "https://sandbox-accounts.interkind.ai/api/ensure-account",
  network: "testnet",
  mirror: "https://testnet.mirrornode.hedera.com",
};

// The engine and ensure-account service a command uses, and the engines the script may sign for. A
// maintainer points the staging build at another engine, such as one running locally, with
// INTERKIND_ENGINE_URL and INTERKIND_IDENTITY_URL. allowedUrl holds them to staging, this machine and
// the engines the user listed in their signer file. Any engine keeps staging's network and mirror node.
export function endpoints(env, config) {
  const engines = [TARGET.engine, ...(config?.engines ?? [])];
  const allowed = [...engines, TARGET.identity];
  const named = (name, fallback) => (env(name) ? allowedUrl(env(name), allowed, name) : fallback);
  return {
    engine: named("INTERKIND_ENGINE_URL", TARGET.engine).replace(/\/+$/, ""),
    identity: named("INTERKIND_IDENTITY_URL", TARGET.identity),
    engines,
  };
}

// A maintainer's raw secp256k1 key, for tests and local engines, used when there's no signer file. 64 hex
// characters, or Hedera's DER-encoded ECDSA key. The skill never mentions it.
export function maintainerSigner(env) {
  const raw = env.INTERKIND_AGENT_PRIVATE_KEY?.trim();
  return raw ? keySigner(raw) : undefined;
}
