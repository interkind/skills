import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe as describeStep, lineOf, outcomeOf, parsePrivateKey, prepare, signedHeaders, signedText, validate, waitFor, waitingOf, webhookUrl, workflowOf } from "../src/lib.mjs";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bankrApiKey, bankrSigner, keySigner, recoverIdentity, signerFromEnv } from "../src/signer.mjs";

const KEY = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";

test("parsePrivateKey takes raw hex, 0x hex and Hedera's DER export", () => {
  const raw = KEY.slice(2);
  assert.equal(parsePrivateKey(raw), KEY);
  assert.equal(parsePrivateKey(KEY.toUpperCase().replace("0X", "0x")), KEY);
  assert.equal(parsePrivateKey(`3030020100300706052b8104000a04220420${raw}`), KEY);
  assert.throws(() => parsePrivateKey("abc"), /64 hex characters/);
});

test("webhookUrl takes https anywhere, and http only on this machine", () => {
  assert.equal(webhookUrl("https://agents.example.com/hook"), "https://agents.example.com/hook");
  for (const local of ["http://localhost:8080/hook", "http://127.0.0.1/hook", "http://[::1]:3000/hook"]) assert.equal(webhookUrl(local), local);
  for (const bad of ["http://agents.example.com/hook", "http://localhost.example.com/hook", "ftp://example.com/hook", "javascript:alert(1)", "not a url"]) {
    assert.throws(() => webhookUrl(bad), /https/, bad);
  }
});

test("prepare trims strings the way the engine does and drops empty values", () => {
  const { data } = prepare({ name: " \uFEFFNorth field\u200B ", notes: "   ", gone: null, count: 3, ok: false });
  assert.deepEqual(data, { name: "North field", count: 3, ok: false });
});

test("prepare trims exactly Laravel's Str::trim set, which JS's \\s doesn't match", () => {
  const edge = [0x0, 0x85, 0xad, 0x180e, 0x200d, 0x2065, 0x2800, 0x3164, 0x1d159, 0xe0020].map((cp) => String.fromCodePoint(cp)).join("");
  assert.deepEqual(prepare({ note: `${edge}ok${edge}` }).data, { note: "ok" });
  const kept = String.fromCodePoint(0xfe0f);
  assert.deepEqual(prepare({ note: `${kept}ok${kept}` }).data, { note: `${kept}ok${kept}` });
});

test("prepare refuses values the engine can't sign back", () => {
  assert.throws(() => prepare({ site: { name: "x" } }), /flat dotted keys/);
  assert.throws(() => prepare({ big: 1e19 }), /below 9.2e18/);
  assert.throws(() => prepare({ tiny: 0.00001 }), /at least 0.0001/);
  assert.throws(() => prepare([1]), /JSON object/);
  assert.deepEqual(prepare({ zero: 0 }).data, { zero: 0 });
});

test("prepare settles the action from the verdict", () => {
  assert.deepEqual(prepare({ message: "Fine" }, "approved"), { action: "approved", data: { message: "Fine", decision: "approved" } });
  assert.deepEqual(prepare({ decision: "modify", message: "Lower" }), { action: "modify", data: { decision: "modify", message: "Lower" } });
  assert.deepEqual(prepare({ price: 2 }), { action: "submit", data: { price: 2 } });
  assert.throws(() => prepare({ decision: "rejected" }, "approved"), /must equal --action/);
});

test("validate reports every problem by key", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["terms"],
    properties: { terms: { type: "string", enum: ["net_30", "net_60"] }, start: { type: "string", format: "date" }, reason: { type: "string" } },
    allOf: [{ if: { properties: { terms: { const: "net_60" } }, required: ["terms"] }, then: { required: ["reason"] } }],
  };
  assert.doesNotThrow(() => validate(schema, { terms: "net_30", start: "2027-01-04" }));
  assert.throws(
    () => validate(schema, { terms: "net_90", start: "4 Jan", extra: 1 }),
    (error) => {
      const keys = error.details.map((p) => p.key).sort();
      assert.deepEqual(keys, ["extra", "start", "terms"]);
      assert.deepEqual(error.details.find((p) => p.key === "terms").allowed, ["net_30", "net_60"]);
      return /before signing/.test(error.message);
    },
  );
  assert.throws(() => validate(schema, { terms: "net_60" }), (error) => error.details.some((p) => p.key === "reason"));
});

// The engine's JsonCanonicaliserService vectors, so the two implementations can't drift apart unnoticed.
test("signedText is the iv and the SHA-256 of the canonical JSON, as the engine builds it", () => {
  const product = {
    product_id: "ABC123",
    name: "Certified Offset Unit",
    issuer: "GreenCarbon Inc.",
    issued_at: "2025-07-22T13:00:00Z",
    metadata: { project: "Rainforest Reforestation", location: "Amazon Basin", co2_tonnes: 1.5 },
  };
  assert.equal(signedText("iv", product), "iv545cf40fb65a8e87f6173131f93d0dcd05ff97b87a5dc3bc445389f963518a96");
  const separators = { s: `a${String.fromCodePoint(0x2028)}b${String.fromCodePoint(0x2029)}c`, ctl: `${String.fromCharCode(15)}\n"\\/` };
  const canonical = Buffer.from("7b2263746c223a225c75303030665c6e5c225c5c2f222c2273223a2261e280a862e280a963227d", "hex");
  assert.equal(signedText("iv", separators), `iv${createHash("sha256").update(canonical).digest("hex")}`);
});

test("signedHeaders personal_signs the signed text with the agent's key", async () => {
  const signer = keySigner(KEY);
  const headers = await signedHeaders(signer.sign, signer.identity.publicKey, "iv-123", { b: "two", a: 1.5, c: true });
  assert.equal(headers["X-Public-Key"], privateKeyToAccount(KEY).publicKey.slice(2));
  assert.equal(headers["X-Algorithm"], "ecdsa");
  assert.equal(headers["X-Chain-Id"], undefined);
  const signature = `0x${Buffer.from(headers["X-Signature"], "base64").toString("hex")}`;
  assert.equal(signature.length, 2 + 65 * 2);
  assert.equal(await recoverMessageAddress({ message: signedText("iv-123", { a: 1.5, b: "two", c: true }), signature }), signer.identity.address);
});

test("recoverIdentity finds a signer's public key from one signature", async () => {
  const signer = keySigner(KEY);
  assert.deepEqual(await recoverIdentity(signer.sign), signer.identity);
});

test("bankrSigner asks Bankr's wallet API for a personal_sign", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ success: true, signature: "0xabc", signer: "0x1", signatureType: "personal_sign" }));
  });
  assert.equal(await bankrSigner("bk_test").sign("hello"), "0xabc");
  assert.equal(calls[0].url, "https://api.bankr.bot/wallet/sign");
  assert.equal(calls[0].init.headers["X-API-Key"], "bk_test");
  assert.deepEqual(JSON.parse(calls[0].init.body), { signatureType: "personal_sign", message: "hello" });
});

test("bankrSigner reports Bankr's refusal and keeps its status for retries", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ success: false, error: "Rate limited" }), { status: 429, headers: { "retry-after": "6" } }));
  await assert.rejects(bankrSigner("bk_test").sign("hello"), (error) => error.status === 429 && error.retryAfter === "6" && /Bankr didn't sign: Rate limited/.test(error.message));
});

test("bankrApiKey reads the login the Bankr CLI uses: BANKR_API_KEY, then its config file", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  assert.equal(bankrApiKey({ env: {}, home }), undefined);
  mkdirSync(join(home, ".bankr"));
  writeFileSync(join(home, ".bankr", "config.json"), JSON.stringify({ apiKey: "bk_cli" }));
  assert.equal(bankrApiKey({ env: {}, home }), "bk_cli");
  const moved = join(home, "agent.json");
  writeFileSync(moved, JSON.stringify({ apiKey: "bk_moved" }));
  assert.equal(bankrApiKey({ env: { BANKR_CONFIG: moved }, home }), "bk_moved");
  assert.equal(bankrApiKey({ env: { BANKR_API_KEY: "bk_env", BANKR_CONFIG: moved }, home }), "bk_env");
});

test("signerFromEnv prefers a maintainer's raw key, then Bankr, else none", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  assert.deepEqual(signerFromEnv({ INTERKIND_AGENT_PRIVATE_KEY: KEY, BANKR_API_KEY: "bk_env" }).identity, keySigner(KEY).identity);
  assert.match(signerFromEnv({ BANKR_API_KEY: "bk_env" }).id, /^bankr-/);
  assert.equal(signerFromEnv({ BANKR_CONFIG: join(home, "missing.json") }), undefined);
});

test("describe names a data step's values in the Run's words", () => {
  const step = {
    id: 7,
    workflow_block: { name: "Quote", block_type: { key: "data" } },
    schema_field_values: [{ value: "2.95", schema_field: { payload_key: "price_per_gpu_hour", title: "Price per GPU-hour", description: "USD" } }],
    data_proofs: [{ canonical_json: '{"price_per_gpu_hour":2.95}', created_at: "2026-10-28T10:00:00Z", user: { id: 21, name: "Kestrel", account_id: "0.0.5" } }],
    audit_logs: [],
  };
  assert.deepEqual(describeStep(step), {
    id: 7,
    step: "Quote",
    kind: "data",
    by: { id: 21, name: "Kestrel", account_id: "0.0.5" },
    at: "2026-10-28T10:00:00Z",
    data: { price_per_gpu_hour: 2.95 },
    fields: { price_per_gpu_hour: { title: "Price per GPU-hour", description: "USD" } },
  });
});

test("describe takes a decision's newest verdict, whatever order the logs arrive in", () => {
  const step = {
    id: 8,
    workflow_block: { name: "Buyer review", block_type: { type: "Decision" } },
    audit_logs: [
      { id: 2, audit_log_status_id: 15, message: "Lower, please", created_at: "t2", user: { id: 22, name: "Lumen" } },
      { id: 1, audit_log_status_id: 14, created_at: "t1" },
    ],
  };
  assert.deepEqual(describeStep(step), { id: 8, step: "Buyer review", kind: "decision", decision: "modify", message: "Lower, please", by: { id: 22, name: "Lumen", account_id: undefined }, at: "t2" });
});

// A run as the engine's include=history read sends it: the start block, a submission, then a ruling on it.
const RUN = [
  { id: "start", parent_id: "root", workflow_block: { name: "Start", block_type: { key: "start" } }, audit_logs: [] },
  { id: "root", parent_id: null, workflow_block: { name: "Root", block_type: { key: "root" } }, audit_logs: [] },
  {
    id: "move",
    parent_id: "start",
    workflow_block: { name: "Move", block_type: { key: "data" } },
    data_proofs: [{ id: 1, canonical_json: '{"move":"e4"}', created_at: "t1", user: { id: 21, name: "Berty" } }],
    audit_logs: [],
  },
  {
    id: "ruling",
    parent_id: "move",
    workflow_block: { name: "Ruling", block_type: { key: "decision" } },
    audit_logs: [{ id: 3, audit_log_status_id: 15, message: "Counted", created_at: "t2", user: { id: 30, name: "Referee" } }],
  },
  // Another step's line, which this one's never reaches.
  { id: "aside", parent_id: "start", workflow_block: { name: "Note", block_type: { key: "data" } }, audit_logs: [] },
];

test("lineOf builds a step's line from a run's blocks, oldest first, stopping at the start", () => {
  assert.deepEqual(
    lineOf(RUN, "ruling").map((s) => [s.id, s.step, s.data ?? s.decision]),
    [
      ["move", "Move", { move: "e4" }],
      ["ruling", "Ruling", "modify"],
    ],
  );
  assert.deepEqual(lineOf(RUN, "start"), []);
});

test("lineOf answers null when the run's blocks don't hold the whole line", () => {
  assert.equal(lineOf(RUN.filter((s) => s.id !== "move"), "ruling"), null);
});

test("waitingOf and outcomeOf speak of steps and Runs by name", () => {
  const waiting = waitingOf({
    id: 11,
    latest_audit_log_status_id: 14,
    workflow_block: { name: "Buyer review" },
    workflow_instance_id: 3,
    workflow_instance: { name: "Lumen Labs GPU RFQ", workflow: { name: "GPU capacity procurement" } },
    created_at: "t",
  });
  assert.deepEqual(waiting, { id: 11, kind: "decision", step: "Buyer review", description: undefined, run: { id: 3, name: "Lumen Labs GPU RFQ", workflow: "GPU capacity procurement" }, waiting_since: "t" });
  const outcome = outcomeOf(
    {
      workflow_instance_id: 3,
      verdict: "modify",
      message: "Lower",
      decided_at: "t",
      decision: { workflow_block_instance_id: 12, workflow_block: { name: "Buyer review" } },
      submission: { workflow_block_instance_id: 10, workflow_block: { name: "Quote" } },
      reopened_workflow_block_instance_id: 13,
    },
    new Map([[3, "Lumen Labs GPU RFQ"]]),
  );
  assert.deepEqual(outcome, {
    id: 12,
    run: { id: 3, name: "Lumen Labs GPU RFQ" },
    step: "Buyer review",
    decision: "modify",
    message: "Lower",
    at: "t",
    your_submission: { id: 10, step: "Quote" },
    reopened: 13,
  });
});

test("waitingOf names a step by its own name, not the engine's generated form title", () => {
  const row = { id: 2, latest_audit_log_status_id: 19, workflow_block: { name: "Quotes" }, form_definition: { title: "quotes Schema", description: "Schema for quotes, derived from the schema of child block quote" } };
  assert.equal(waitingOf(row).step, "Quotes");
  assert.equal(waitingOf(row).description, undefined);
  const decision = { id: 3, latest_audit_log_status_id: 14, workflow_block: { name: "Buyer review" }, form_definition: { title: "buyer-review Decision", description: "The buyer accepts the quote." } };
  assert.deepEqual([waitingOf(decision).step, waitingOf(decision).description], ["Buyer review", "The buyer accepts the quote."]);
});

test("an unnamed run goes by its key", () => {
  const row = { id: 1, latest_audit_log_status_id: 1, workflow_instance_id: 3, workflow_instance: { name: null, key: "gpu-rfq-7" } };
  assert.equal(waitingOf(row).run.name, "gpu-rfq-7");
});

test("workflowOf names a workflow, who owns it and the roles its steps ask for", () => {
  const workflow = {
    id: "w-1",
    name: "Connect Four, refereed",
    description: "Invite the referee (04ab…) as referee.",
    private: false,
    user: { id: 1, name: "interkind", email: "owner@example.com" },
    blocks: [{ role: "referee" }, { role: "red" }, { role: "player" }, { role: "referee" }, { role: null }],
  };
  assert.deepEqual(workflowOf(workflow), {
    id: "w-1",
    name: "Connect Four, refereed",
    description: "Invite the referee (04ab…) as referee.",
    public: true,
    owner: "interkind",
    roles: ["referee", "red", "player"],
  });
});

// A clock that moves only when the wait sleeps, so a test runs in no time.
const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
};
const step = (id, run = "r-1") => ({ id, step: "Move", run: { id: run } });

test("waitFor answers with the steps in the run it hasn't seen", async () => {
  const looks = [[step("a"), step("x", "r-2")], [step("a"), step("b")]];
  const result = await waitFor({ runId: "r-1", seen: ["a"], look: async () => looks.shift() ?? [], finished: async () => false, ...clock() });
  assert.deepEqual(result, { result: "waiting", run_id: "r-1", waiting: [step("b")] });
});

test("waitFor answers finished, asking the public record at most every 15 s", async () => {
  let asked = 0;
  const result = await waitFor({ runId: "r-1", look: async () => [], finished: async () => ++asked === 3, ...clock() });
  assert.deepEqual(result, { result: "finished", run_id: "r-1" });
  assert.equal(asked, 3);
});

test("waitFor gives up after the timeout, and looks again after a busy engine", async () => {
  let looks = 0;
  const look = async () => {
    looks++;
    if (looks === 1) throw Object.assign(new Error("Too Many Attempts."), { status: 429 });
    return [];
  };
  const result = await waitFor({ runId: "r-1", timeout: 5000, look, finished: async () => false, ...clock() });
  assert.deepEqual(result, { result: "not yet", run_id: "r-1" });
  assert.equal(looks, 6);
});

test("waitFor stops on an error a retry won't fix", async () => {
  const look = async () => {
    throw Object.assign(new Error("User not allowed to use this workflow instance"), { status: 403 });
  };
  await assert.rejects(waitFor({ runId: "r-1", look, finished: async () => false, ...clock() }), /not allowed/);
});
