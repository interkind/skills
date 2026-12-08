import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { hashMessage, recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { allowedUrl, checkIv, dataHash, describe as describeStep, lineOf, outcomeOf, parsePrivateKey, prepare, signedRequestText, signedText, validate, waitFor, waitingOf, webhookUrl, workflowOf } from "../src/lib.mjs";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bankrApiKey, bankrSigner, checkedSignature, commandSigner, enrol, enrolCommand, keySigner, proofHeaders, readSignerConfig, resolveSigner, writeSignerConfig } from "../src/signer.mjs";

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

const IV = "ab".repeat(32);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const FIXTURE = fileURLToPath(new URL("../fixtures/signer.mjs", import.meta.url));
const signatureOf = (headers) => `0x${Buffer.from(headers["X-Signature"], "base64").toString("hex")}`;

test("proofHeaders personal_signs the iv and data hash with the agent's key", async () => {
  const signer = keySigner(KEY);
  const data = { b: "two", a: 1.5, c: true };
  const headers = await proofHeaders({ signer, identity: signer.identity, url: "https://engine.example/api/v1/workflow-block-instances/7", data, action: "submit", challenge: { iv: IV } });
  assert.equal(headers["X-IV"], IV);
  assert.equal(headers["X-Public-Key"], privateKeyToAccount(KEY).publicKey.slice(2));
  assert.equal(headers["X-Algorithm"], "ecdsa");
  assert.equal(headers["X-Chain-Id"], undefined);
  assert.equal(headers["X-Signature-Format"], undefined);
  assert.equal(signatureOf(headers).length, 2 + 65 * 2);
  assert.equal(await recoverMessageAddress({ message: signedText(IV, { a: 1.5, b: "two", c: true }), signature: signatureOf(headers) }), signer.identity.address);
});

test("proofHeaders names the engine and the request once the engine's challenge says it takes that", async () => {
  const signer = keySigner(KEY);
  const data = { account_id: "0.0.5" };
  const ask = { signer, identity: signer.identity, url: "https://engine.example/api/v1/users/login", data, named: true };
  const named = await proofHeaders({ ...ask, challenge: { iv: IV, signature_formats: ["interkind-v1"] } });
  assert.equal(named["X-Signature-Format"], "interkind-v1");
  const message = `interkind signed request v1\naudience: https://engine.example\ntarget: POST /api/v1/users/login\ndata-sha256: ${dataHash(data)}\niv: ${IV}`;
  assert.equal(await recoverMessageAddress({ message, signature: signatureOf(named) }), signer.identity.address);
  // An engine that doesn't offer it yet still gets the older text, and a step submit always does.
  const older = await proofHeaders({ ...ask, challenge: { iv: IV } });
  assert.equal(older["X-Signature-Format"], undefined);
  assert.equal(await recoverMessageAddress({ message: signedText(IV, data), signature: signatureOf(older) }), signer.identity.address);
  const step = await proofHeaders({ ...ask, named: false, challenge: { iv: IV, signature_formats: ["interkind-v1"] } });
  assert.equal(step["X-Signature-Format"], undefined);
});

test("proofHeaders signs nothing when the iv isn't shaped like one", async () => {
  const signed = [];
  const signer = { sign: async (message) => signed.push(message) };
  const identity = keySigner(KEY).identity;
  for (const iv of [undefined, "", "iv-123", `example.com wants you to sign in with your Ethereum account:\n0x${"a".repeat(40)}`, IV.toUpperCase(), `${IV} `]) {
    await assert.rejects(proofHeaders({ signer, identity, url: "https://engine.example/api/v1/users/login", data: {}, challenge: { iv } }), /doesn't look like one/, String(iv));
  }
  assert.deepEqual(signed, []);
});

test("checkIv knows the engine's iv and the ensure-account service's", () => {
  const stamped = `${"0f".repeat(16)}.1796745600000.${"c3".repeat(32)}`;
  assert.equal(checkIv(IV, "engine"), IV);
  assert.equal(checkIv(stamped, "identity"), stamped);
  assert.throws(() => checkIv(stamped, "engine"), /engine sent an iv/);
  assert.throws(() => checkIv(IV, "identity"), /ensure-account service sent an iv/);
});

test("signedRequestText is the text the engine rebuilds, line for line", () => {
  const fields = { audience: "https://engine.example", target: "POST /api/v1/workflow-block-instances/7", dataHash: "d".repeat(64), iv: IV };
  assert.equal(signedRequestText({ ...fields, action: "approved" }), `interkind signed request v1\naudience: https://engine.example\ntarget: POST /api/v1/workflow-block-instances/7\naction: approved\ndata-sha256: ${"d".repeat(64)}\niv: ${IV}`);
  assert.equal(signedRequestText(fields).split("\n").length, 5);
  assert.throws(() => signedRequestText({ ...fields, action: "approved\niv: other" }), /can't be signed/);
  assert.throws(() => signedRequestText({ ...fields, target: "POST /café" }), /printable ASCII/);
});

test("allowedUrl takes the testnet, this machine and engines the user listed, and nothing else", () => {
  const allowed = ["https://test-os.dovu.earth", "https://sandbox-sign.interkind.ai/api/ensure-account"];
  assert.equal(allowedUrl("https://test-os.dovu.earth", allowed, "X"), "https://test-os.dovu.earth");
  assert.equal(allowedUrl("https://sandbox-sign.interkind.ai/api/ensure-account", allowed, "X"), "https://sandbox-sign.interkind.ai/api/ensure-account");
  assert.equal(allowedUrl("http://localhost:8000", allowed, "X"), "http://localhost:8000");
  assert.equal(allowedUrl("https://staging.example", [...allowed, "not a url", 7, "https://staging.example"], "X"), "https://staging.example");
  for (const bad of ["https://evil.example", "http://test-os.dovu.earth", "https://test-os.dovu.earth.evil.example", "https://localhost.evil.example", "not a url"]) {
    assert.throws(() => allowedUrl(bad, allowed, "INTERKIND_ENGINE_URL"), /INTERKIND_ENGINE_URL points at .* isn't an engine/, bad);
  }
});

test("checkedSignature takes r||s||v, bare r and s, or DER, and sends one form", async () => {
  const signer = keySigner(KEY);
  const { signature } = await signer.sign("hello");
  const [r, s] = [signature.slice(2, 66), signature.slice(66, 130)];
  const der = (...parts) => {
    const ints = parts.map((hex) => Buffer.from(parseInt(hex.slice(0, 2), 16) & 0x80 ? `00${hex}` : hex, "hex")).map((bytes) => Buffer.concat([Buffer.from([0x02, bytes.length]), bytes]));
    return Buffer.concat([Buffer.from([0x30, ints[0].length + ints[1].length]), ...ints]).toString("hex");
  };
  for (const answer of [{ signature }, { signature: `0x${r}${s}` }, { r: `0x${r}`, s: `0x${s}` }, { r: `0x${r}`, s: `0x${s}`, v: parseInt(signature.slice(130), 16) - 27 }, { der: der(r, s) }]) {
    assert.equal(await checkedSignature(answer, "hello", signer.identity.publicKey), signature, JSON.stringify(answer));
  }
  // A high s is the same signature written the other way. It goes out in the low form.
  const high = (N - BigInt(`0x${s}`)).toString(16).padStart(64, "0");
  const flipped = (parseInt(signature.slice(130), 16) === 27 ? 28 : 27).toString(16);
  assert.equal(await checkedSignature({ signature: `0x${r}${high}${flipped}` }, "hello", signer.identity.publicKey), signature);
  assert.equal(await checkedSignature({ der: der(r, high) }, "hello", signer.identity.publicKey), signature);
});

test("checkedSignature stops a signature from any key but the enrolled one", async () => {
  const signer = keySigner(KEY);
  const other = keySigner(`0x${"11".repeat(32)}`);
  await assert.rejects(checkedSignature(await other.sign("hello"), "hello", signer.identity.publicKey), /another key/);
  await assert.rejects(checkedSignature(await signer.sign("hello"), "other text", signer.identity.publicKey), /another key/);
  for (const junk of [{}, { signature: "0x1234" }, { r: "0x0", s: "0x1" }, { der: "3000" }, { signature: `0x${"00".repeat(64)}1b` }]) {
    await assert.rejects(checkedSignature(junk, "hello", signer.identity.publicKey), Error, JSON.stringify(junk));
  }
});

test("enrol finds a signer's public key, in two signatures when the signer doesn't say which key signed", async () => {
  const signer = keySigner(KEY);
  let asked = 0;
  const counted = (shape) => async (message) => (asked++, shape(await signer.sign(message)));
  assert.deepEqual(await enrol(counted((answer) => answer)), signer.identity);
  assert.equal(asked, 1);
  asked = 0;
  assert.deepEqual(await enrol(counted(({ signature }) => ({ r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}` }))), signer.identity);
  assert.equal(asked, 2);
});

test("enrol refuses a signer whose signatures don't recover to the address it names, as a contract wallet's don't", async () => {
  const signer = keySigner(KEY);
  await assert.rejects(enrol(async (message) => ({ ...(await signer.sign(message)), address: `0x${"12".repeat(20)}` })), /contract wallet/);
});

test("bankrSigner asks Bankr's wallet API for a personal_sign, and gives up after 30 s", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ success: true, signature: "0xabc", signer: "0x1", signatureType: "personal_sign" }));
  });
  assert.deepEqual(await bankrSigner("bk_test").sign("hello"), { signature: "0xabc", address: "0x1" });
  assert.equal(calls[0].url, "https://api.bankr.bot/wallet/sign");
  assert.equal(calls[0].init.headers["X-API-Key"], "bk_test");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(calls[0].init.body), { signatureType: "personal_sign", message: "hello" });
  t.mock.method(globalThis, "fetch", async () => Promise.reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })));
  await assert.rejects(bankrSigner("bk_test").sign("hello"), /Bankr didn't answer in 30 s/);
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

test("resolveSigner goes by the signer file, and without one by a maintainer's raw key, then Bankr", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const none = { BANKR_CONFIG: join(home, "missing.json") };
  assert.deepEqual(resolveSigner({ env: { ...none, INTERKIND_AGENT_PRIVATE_KEY: KEY, BANKR_API_KEY: "bk_env" } }).identity, keySigner(KEY).identity);
  assert.match(resolveSigner({ env: { BANKR_API_KEY: "bk_env" } }).id, /^bankr-/);
  assert.equal(resolveSigner({ env: none }), undefined);
  // The file decides when there is one: no variable swaps the signer the user chose.
  const everything = { INTERKIND_AGENT_PRIVATE_KEY: KEY, BANKR_API_KEY: "bk_env" };
  assert.equal(resolveSigner({ env: everything, config: { signer: "command", command: [FIXTURE] }, home }).kind, "command");
  assert.equal(resolveSigner({ env: everything, config: { signer: "bankr" }, home }).kind, "bankr");
  assert.equal(resolveSigner({ env: { ...none, INTERKIND_AGENT_PRIVATE_KEY: KEY }, config: { signer: "bankr" }, home }), undefined);
});

test("the signer file is read only when it and its folder are the user's alone", { skip: !process.getuid }, () => {
  const dir = join(mkdtempSync(join(tmpdir(), "home-")), ".interkind");
  assert.equal(readSignerConfig(dir), null);
  writeSignerConfig(dir, { signer: "bankr", keys: { "bankr-1": { public_key: "04ab", address: "0x1" } } });
  assert.deepEqual(readSignerConfig(dir), { version: 1, signer: "bankr", keys: { "bankr-1": { public_key: "04ab", address: "0x1" } } });
  assert.equal(statMode(join(dir, "signer.json")), 0o600);
  chmodSync(join(dir, "signer.json"), 0o666);
  assert.throws(() => readSignerConfig(dir), /must not be writable by anyone else/);
  chmodSync(join(dir, "signer.json"), 0o600);
  chmodSync(dir, 0o777);
  assert.throws(() => readSignerConfig(dir), /must not be writable by anyone else/);
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "signer.json"), "{");
  assert.throws(() => readSignerConfig(dir), /isn't valid JSON/);
  for (const unknown of [{}, { signer: "skill" }, { signer: "command" }, { signer: "command", command: "rm -rf" }, { signer: "command", command: [] }]) {
    writeFileSync(join(dir, "signer.json"), JSON.stringify(unknown));
    assert.throws(() => readSignerConfig(dir), /names no signer/, JSON.stringify(unknown));
  }
});

const statMode = (file) => statSync(file).mode & 0o777;

test("commandSigner hands the program one JSON request and reads its signature, in an environment of its own", async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const log = join(home, "log.jsonl");
  const signer = commandSigner({ command: [FIXTURE], env: { SIGNER_KEY: KEY, SIGNER_LOG: log } }, { home });
  process.env.SECRET_IN_THE_AGENTS_ENVIRONMENT = "leak";
  const identity = keySigner(KEY).identity;
  const data = { account_id: "0.0.5" };
  const headers = await proofHeaders({ signer, identity, url: "https://engine.example/api/v1/users/login", data, challenge: { iv: IV, signature_formats: ["interkind-v1"] }, named: true });
  delete process.env.SECRET_IN_THE_AGENTS_ENVIRONMENT;
  assert.equal(headers["X-Signature-Format"], "interkind-v1");
  const [{ request, env, cwd }] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(env.filter((name) => !name.startsWith("__")), ["HOME", "PATH", "SIGNER_KEY", "SIGNER_LOG"]);
  assert.equal(realpathSync(cwd), realpathSync(home));
  assert.deepEqual(
    { ...request, message: undefined, digest: undefined },
    {
      interkind_signer: 1,
      op: "sign",
      scheme: "eip191",
      message: undefined,
      digest: undefined,
      format: "interkind-v1",
      request: { audience: "https://engine.example", target: "POST /api/v1/users/login", data_sha256: dataHash(data), iv: IV },
      data,
      key: { public_key: identity.publicKey, address: identity.address },
    },
  );
  assert.equal(request.digest, hashMessage(request.message));
  assert.equal(await recoverMessageAddress({ message: request.message, signature: signatureOf(headers) }), identity.address);
});

test("commandSigner reports a refusal in plain text, and cuts off a program that hangs", async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const sign = (settings) => commandSigner({ command: [FIXTURE], ...settings }, { home }).sign("hello");
  await assert.rejects(sign({ env: { SIGNER_KEY: KEY, SIGNER_MODE: "denied" } }), (error) => error.status === undefined && error.message === "The signer didn't sign (denied): Not allowed  by policy");
  await assert.rejects(sign({ env: { SIGNER_KEY: KEY, SIGNER_MODE: "hang" }, timeout_seconds: 1 }), /didn't answer in 1 s/);
  await assert.rejects(sign({ env: {} }), /failed \(exit 1\) without an answer/);
});

test("commandSigner runs only a program that's still the one the user enrolled", { skip: !process.getuid }, async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const program = join(home, "signer.mjs");
  copyFileSync(FIXTURE, program);
  chmodSync(program, 0o755);
  const sign = (settings) => commandSigner({ command: [program], env: { SIGNER_KEY: KEY }, ...settings }, { home }).sign("hello");
  assert.throws(() => commandSigner({ command: ["signer.mjs"] }, { home }).sign("hello"), /absolute path/);
  assert.throws(() => sign({ sha256: "0".repeat(64) }), /has changed since it was enrolled/);
  chmodSync(program, 0o777);
  assert.throws(() => sign({}), /must not be writable by anyone else/);
  assert.throws(() => commandSigner({ command: [join(home, "gone")] }, { home }).sign("hello"), /isn't there any more/);
  assert.throws(() => commandSigner({ command: [home] }, { home }).sign("hello"), /must be a file/);
});

test("enrolCommand runs a program only after a yes, and keeps its key only after another", { skip: !process.getuid }, async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const log = join(home, "log.jsonl");
  const env = { SIGNER_KEY: KEY, SIGNER_LOG: log };
  const asked = [];
  const answers = (...list) => async (question) => (asked.push(question), list.shift());
  await assert.rejects(enrolCommand({ program: FIXTURE, env, home, ask: answers("no") }), /Nothing was changed/);
  assert.equal(existsSync(log), false);
  assert.match(asked[0], /sha256 [0-9a-f]{64}/);
  assert.ok(asked[0].includes(JSON.stringify([realpathSync(FIXTURE)])));
  await assert.rejects(enrolCommand({ program: FIXTURE, env, home, ask: answers("yes", "") }), /Nothing was changed/);
  const { settings, identity } = await enrolCommand({ program: FIXTURE, args: ["--profile", "agent"], env, pin: true, home, ask: answers("yes", "YES") });
  assert.deepEqual(identity, keySigner(KEY).identity);
  assert.ok(asked.at(-1).includes(identity.address));
  assert.deepEqual(settings, { command: [realpathSync(FIXTURE), "--profile", "agent"], env, sha256: createHash("sha256").update(readFileSync(FIXTURE)).digest("hex") });
  await assert.rejects(enrolCommand({ program: "signer.mjs", home, ask: answers("yes", "yes") }), /absolute path/);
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
