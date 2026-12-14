import assert from "node:assert/strict";
import { test } from "node:test";
import * as production from "../src/target.production.mjs";
import * as staging from "../src/target.staging.mjs";

// What configure() passes in: a variable from the environment, trimmed, or undefined.
const envOf = (vars) => (name) => vars[name]?.trim() || undefined;

test("production's endpoints are fixed: the environment and the signer file change nothing", () => {
  const fixed = { engine: "https://engine.interkind.ai", identity: "https://accounts.interkind.ai/api/ensure-account", engines: ["https://engine.interkind.ai"] };
  assert.deepEqual(production.endpoints(envOf({}), null), fixed);
  const env = envOf({ INTERKIND_ENGINE_URL: "http://127.0.0.1:8000", INTERKIND_IDENTITY_URL: "https://evil.example" });
  assert.deepEqual(production.endpoints(env, { engines: ["https://staging.example"] }), fixed);
  assert.deepEqual([production.TARGET.network, production.TARGET.mirror], ["mainnet", "https://mainnet.mirrornode.hedera.com"]);
});

test("staging's endpoints default to staging, and take a local engine or one the user listed", () => {
  assert.deepEqual(staging.endpoints(envOf({}), null), {
    engine: "https://test-engine.interkind.ai",
    identity: "https://sandbox-accounts.interkind.ai/api/ensure-account",
    engines: ["https://test-engine.interkind.ai"],
  });
  const local = staging.endpoints(envOf({ INTERKIND_ENGINE_URL: "http://127.0.0.1:8000/", INTERKIND_IDENTITY_URL: "http://localhost:3000/api/ensure-account" }), null);
  assert.deepEqual([local.engine, local.identity], ["http://127.0.0.1:8000", "http://localhost:3000/api/ensure-account"]);
  const listed = staging.endpoints(envOf({ INTERKIND_ENGINE_URL: "https://staging.example" }), { engines: ["https://staging.example"] });
  assert.deepEqual([listed.engine, listed.engines], ["https://staging.example", ["https://test-engine.interkind.ai", "https://staging.example"]]);
  assert.deepEqual([staging.TARGET.network, staging.TARGET.mirror], ["testnet", "https://testnet.mirrornode.hedera.com"]);
});

test("staging can't be pointed at production, or anywhere the user hasn't listed", () => {
  for (const url of ["https://engine.interkind.ai", "https://evil.example"]) {
    assert.throws(() => staging.endpoints(envOf({ INTERKIND_ENGINE_URL: url }), null), /INTERKIND_ENGINE_URL points at .* isn't an engine/);
  }
  assert.throws(() => staging.endpoints(envOf({ INTERKIND_IDENTITY_URL: "https://accounts.interkind.ai/api/ensure-account" }), null), /INTERKIND_IDENTITY_URL points at/);
});
