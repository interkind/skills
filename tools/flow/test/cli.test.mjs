import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recoverMessageAddress } from "viem";
import { OUTFILE } from "../build.mjs";
import { ENGINES, SERVICES, dataHash, signedText } from "../src/lib.mjs";
import { keySigner } from "../src/signer.mjs";

const KEY = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
const OTHER_KEY = `0x${"11".repeat(32)}`;
const IV = "ab".repeat(32);
const FIXTURE = fileURLToPath(new URL("../fixtures/signer.mjs", import.meta.url));
const PRELOAD = pathToFileURL(fileURLToPath(new URL("../fixtures/fake-home.mjs", import.meta.url))).href;

// Runs the bundled script as an agent would, in a home of its own. Only what's in `env` reaches it.
const run = (args, { home = mkdtempSync(join(tmpdir(), "home-")), ...env } = {}) =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, ["--import", PRELOAD, OUTFILE, ...args], { env: { PATH: process.env.PATH, HOME: home, TEST_HOME: home, ...env }, encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr, home, json: (() => { try { return JSON.parse(stdout || stderr); } catch { return undefined; } })() }),
    );
    child.stdin.end();
  });

const signerFile = (home, config) => {
  mkdirSync(join(home, ".interkind"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".interkind", "signer.json"), JSON.stringify(config), { mode: 0o600 });
};

// A stand-in engine on this machine: it issues ivs, takes a sign-in and answers /users/me.
async function fakeEngine(t, { iv = IV, answers: more, down = false } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined });
    const answers = {
      "GET /api/v1/iv": { iv },
      "POST /api/v1/users/login": { token: "token-1" },
      "GET /api/v1/users/me": { name: "Kestrel", account_id: "0.0.5" },
      ...more,
    };
    res.setHeader("Content-Type", "application/json");
    if (down) res.statusCode = 503;
    res.end(JSON.stringify(answers[`${req.method} ${req.url}`] ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  // A session that knows its Hedera account skips the mirror node, which the tests can't stand in for.
  // `as` is the engine this one stands in for. Without it, the environment names this engine itself.
  const seed = (home, publicKey, { as } = {}) => {
    const state = join(home, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, `${createHash("sha256").update(`${as ?? url}/api/v1\n${publicKey}`).digest("hex").slice(0, 32)}.session.json`), JSON.stringify({ account_id: "0.0.5" }));
    return { INTERKIND_AGENT_STATE_DIR: state, ...(!as && { INTERKIND_ENGINE_URL: url }) };
  };
  return { url, requests, seed };
}

const signatureOf = (request) => `0x${Buffer.from(request.headers["x-signature"], "base64").toString("hex")}`;

test("with no signer and no Bankr login, the script says so", async () => {
  const { status, json } = await run(["whoami"]);
  assert.equal(status, 1);
  assert.match(json.error, /No signer is set up, and no Bankr login was found/);
});

test("a Bankr login signs nothing until the user has allowed it, and no flag stands in for them", async () => {
  const waiting = await run(["whoami"], { BANKR_API_KEY: "bk_test" });
  assert.equal(waiting.status, 1);
  assert.match(waiting.json.error, /signer use bankr/);
  const flagged = await run(["whoami", "--use-bankr"], { BANKR_API_KEY: "bk_test" });
  assert.equal(flagged.status, 1);
  assert.match(flagged.json.error, /Unknown option '--use-bankr'/);
});

test("signer use bankr enrols the Bankr login's key in the user's signer file, and then it signs", async (t) => {
  const engine = await fakeEngine(t);
  const bankr = { BANKR_API_KEY: "bk_test", TEST_BANKR_KEY: KEY };
  const { status, json, home } = await run(["signer", "use", "bankr"], bankr);
  const identity = keySigner(KEY).identity;
  assert.equal(status, 0);
  assert.deepEqual({ signer: json.signer, enrolled: json.enrolled, public_key: json.public_key, address: json.address }, { signer: "bankr", enrolled: true, public_key: identity.publicKey, address: identity.address });
  assert.equal(json.file, join(home, ".interkind", "signer.json"));
  const saved = JSON.parse(readFileSync(json.file, "utf8"));
  assert.equal(saved.signer, "bankr");
  assert.deepEqual(Object.values(saved.keys), [{ public_key: identity.publicKey, address: identity.address }]);

  const me = await run(["whoami"], { home, ...bankr, ...engine.seed(home, identity.publicKey) });
  assert.equal(me.status, 0, me.stderr);
  assert.equal(me.json.public_key, identity.publicKey);

  // Another Bankr login on the same machine hasn't been allowed, and a login that now signs with
  // another key is stopped before anything is sent.
  const stranger = await run(["whoami"], { home, BANKR_API_KEY: "bk_other", TEST_BANKR_KEY: OTHER_KEY });
  assert.match(stranger.json.error, /signer use bankr/);
  const sent = engine.requests.length;
  // With no session yet, the script first asks the mirror node for the key's account.
  const mirror = await fakeService(t, () => [200, { account: "0.0.5" }]);
  const fresh = { INTERKIND_AGENT_STATE_DIR: join(home, "fresh"), TEST_ENGINES: JSON.stringify({ [new URL(SERVICES.staging.mirror).origin]: mirror.url }) };
  const swapped = await run(["whoami"], { home, ...bankr, TEST_BANKR_KEY: OTHER_KEY, ...engine.seed(home, identity.publicKey), ...fresh });
  assert.match(swapped.json.error, /another key than the one enrolled/);
  assert.deepEqual(engine.requests.slice(sent).map((request) => `${request.method} ${request.path}`), ["GET /api/v1/iv"]);
});

test("sign-in signs the engine's iv and the data's hash", async (t) => {
  const identity = keySigner(KEY).identity;
  const data = { account_id: "0.0.5" };
  const engine = await fakeEngine(t);
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const { status, json, stderr } = await run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, ...engine.seed(home, identity.publicKey) });
  assert.equal(status, 0, stderr);
  assert.deepEqual({ name: json.name, account_id: json.account_id, public_key: json.public_key }, { name: "Kestrel", account_id: "0.0.5", public_key: identity.publicKey });
  const login = engine.requests.find((request) => request.path === "/api/v1/users/login");
  assert.deepEqual(login.body, { data });
  assert.equal(await recoverMessageAddress({ message: signedText(IV, data), signature: signatureOf(login) }), identity.address);
});

test("the script works on production when its engine and ensure-account service both answer, and on staging otherwise, and says so", async (t) => {
  const identity = keySigner(KEY).identity;
  const paths = (engine) => engine.requests.map((request) => request.path);
  const sign = new URL(SERVICES.production.identity).origin;
  // `standIns` maps an engine's origin to its stand-in, or the sign service's origin to a URL.
  const whoami = async (standIns) => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    for (const [origin, engine] of Object.entries(standIns)) if (engine.seed) engine.seed(home, identity.publicKey, { as: origin });
    const urls = Object.fromEntries(Object.entries(standIns).map(([origin, engine]) => [origin, engine.url]));
    return run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, INTERKIND_AGENT_STATE_DIR: join(home, "state"), TEST_ENGINES: JSON.stringify(urls) });
  };
  const signService = await fakeService(t, () => [200, {}]);

  const [production, staging] = [await fakeEngine(t), await fakeEngine(t)];
  const both = await whoami({ [ENGINES.production]: production, [sign]: signService, [ENGINES.staging]: staging });
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual([both.json.engine, both.json.network], ["https://engine.interkind.ai/api/v1", "mainnet"]);
  assert.deepEqual(paths(production), ["/up", "/api/v1/iv", "/api/v1/users/login", "/api/v1/users/me"]);
  assert.deepEqual(signService.requests, [{ method: "HEAD", path: "/api/ensure-account", body: undefined }]);
  assert.deepEqual(paths(staging), []);
  assert.equal(both.stderr, "");

  // Production's engine alone isn't enough: without its ensure-account service a new agent gets no account.
  const [lonely, backup] = [await fakeEngine(t), await fakeEngine(t)];
  const noSign = await whoami({ [ENGINES.production]: lonely, [ENGINES.staging]: backup });
  assert.equal(noSign.status, 0, noSign.stderr);
  assert.deepEqual([noSign.json.engine, noSign.json.network], ["https://test-engine.interkind.ai/api/v1", "testnet"]);
  assert.deepEqual(paths(lonely), ["/up"]);
  assert.match(noSign.stderr, /^note: sign\.interkind\.ai didn't answer, so this ran on interkind's staging engine, test-engine\.interkind\.ai\./);

  const alone = await fakeEngine(t);
  const offline = await whoami({ [ENGINES.staging]: alone });
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(offline.json.engine, "https://test-engine.interkind.ai/api/v1");
  assert.deepEqual(paths(alone), ["/api/v1/iv", "/api/v1/users/login", "/api/v1/users/me"]);
  assert.match(offline.stderr, /^note: engine\.interkind\.ai and sign\.interkind\.ai didn't answer, so this ran on interkind's staging engine/);

  // An engine that answers with a server error is offline too, and a failure on staging carries the note.
  const [broken, strict] = [await fakeEngine(t, { down: true }), await fakeEngine(t, { iv: "not an iv" })];
  const failed = await whoami({ [ENGINES.production]: broken, [sign]: signService, [ENGINES.staging]: strict });
  assert.equal(failed.status, 1);
  assert.deepEqual(paths(broken), ["/up"]);
  assert.match(failed.json.error, /sent an iv that doesn't look like one/);
  assert.match(failed.json.note, /^engine\.interkind\.ai didn't answer, so this ran on interkind's staging engine/);
});

// A stand-in for any other service: `answer` gives each request its status and body.
async function fakeService(t, answer) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : undefined });
    const [status, json] = answer(req.method, req.url);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(json));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test("a new agent's Hedera account comes from the ensure-account service and network of the engine it's on", async (t) => {
  const origin = (url) => new URL(url).origin;
  // Hands out `account`, as the ensure-account service does: an iv at the URL it's posted to, then the account.
  const sign = (account) => fakeService(t, (method) => [200, method === "GET" ? { iv: `${"a".repeat(32)}.1796835800000.${"b".repeat(64)}` } : { account_id: account }]);
  // A mirror node knows an account by its id, and has never seen this key's address.
  const mirrorNode = () => fakeService(t, (method, path) => (/\/accounts\/0\.0\.\d+$/.test(path) ? [200, {}] : [404, {}]));
  const whoami = async (engines) => {
    const [production, sandbox, mainnet, testnet] = [await sign("0.0.77"), await sign("0.0.88"), await mirrorNode(), await mirrorNode()];
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const standIns = {
      ...engines,
      [origin(SERVICES.production.identity)]: production.url,
      [origin(SERVICES.staging.identity)]: sandbox.url,
      [origin(SERVICES.production.mirror)]: mainnet.url,
      [origin(SERVICES.staging.mirror)]: testnet.url,
    };
    const result = await run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, TEST_ENGINES: JSON.stringify(standIns) });
    return { ...result, production, sandbox, mainnet, testnet };
  };
  const posted = (service) => service.requests.filter((request) => request.method === "POST").map((request) => request.path);
  const signedIn = (engine) => engine.requests.find((request) => request.path === "/api/v1/users/login").body.data;
  const address = keySigner(KEY).identity.address;

  const live = await fakeEngine(t);
  const onProduction = await whoami({ [ENGINES.production]: live.url });
  assert.equal(onProduction.status, 0, onProduction.stderr);
  assert.equal(onProduction.json.network, "mainnet");
  assert.deepEqual(posted(onProduction.production), ["/api/ensure-account"]);
  assert.deepEqual(onProduction.sandbox.requests, []);
  assert.deepEqual(onProduction.mainnet.requests.map((request) => request.path), [`/api/v1/accounts/${address}`, "/api/v1/accounts/0.0.77"]);
  assert.deepEqual(onProduction.testnet.requests, []);
  assert.deepEqual(signedIn(live), { account_id: "0.0.77" });

  const staging = await fakeEngine(t);
  const onStaging = await whoami({ [ENGINES.staging]: staging.url });
  assert.equal(onStaging.status, 0, onStaging.stderr.split("\n")[0]);
  assert.equal(onStaging.json.network, "testnet");
  assert.deepEqual(posted(onStaging.sandbox), ["/api/ensure-account"]);
  // Production's service was only asked whether it's there.
  assert.deepEqual(onStaging.production.requests.map((request) => request.method), ["HEAD"]);
  assert.deepEqual(onStaging.testnet.requests.map((request) => request.path), [`/api/v1/accounts/${address}`, "/api/v1/accounts/0.0.88"]);
  assert.deepEqual(onStaging.mainnet.requests, []);
  assert.deepEqual(signedIn(staging), { account_id: "0.0.88" });
});

test("an engine named in the environment is used as given, with no look at production", async (t) => {
  const engine = await fakeEngine(t);
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const { status, json, stderr } = await run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, ...engine.seed(home, keySigner(KEY).identity.publicKey) });
  assert.equal(status, 0, stderr);
  assert.equal(json.engine, `${engine.url}/api/v1`);
  assert.equal(engine.requests.some((request) => request.path === "/up"), false);
  assert.equal(stderr, "");
});

test("an iv that isn't shaped like one is never signed", async (t) => {
  const engine = await fakeEngine(t, { iv: "evil.example wants you to sign in with your Ethereum account" });
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const { status, json } = await run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, ...engine.seed(home, keySigner(KEY).identity.publicKey) });
  assert.equal(status, 1);
  assert.match(json.error, /sent an iv that doesn't look like one, so nothing was signed/);
  assert.deepEqual(engine.requests.map((request) => request.path), ["/api/v1/iv"]);
});

test("the environment can't point the script at an engine the user hasn't listed", async () => {
  for (const variable of ["INTERKIND_ENGINE_URL", "INTERKIND_IDENTITY_URL"]) {
    const { status, json } = await run(["whoami"], { INTERKIND_AGENT_PRIVATE_KEY: KEY, [variable]: "https://evil.example" });
    assert.equal(status, 1);
    assert.match(json.error, new RegExp(`${variable} points at https://evil.example, which isn't an engine`));
  }
  const home = mkdtempSync(join(tmpdir(), "home-"));
  signerFile(home, { signer: "bankr", engines: ["https://staging.example"] });
  const listed = await run(["signer", "show"], { home, INTERKIND_ENGINE_URL: "https://staging.example" });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.json.engines, ["https://engine.interkind.ai", "https://test-engine.interkind.ai", "https://staging.example"]);
});

test("a program the user enrolled signs, and nothing in the environment swaps it out", { skip: !process.getuid }, async (t) => {
  const engine = await fakeEngine(t);
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const identity = keySigner(KEY).identity;
  const log = join(home, "log.jsonl");
  signerFile(home, { signer: "command", command: [FIXTURE], env: { SIGNER_KEY: KEY, SIGNER_LOG: log }, keys: { command: { public_key: identity.publicKey, address: identity.address } } });
  const { status, json, stderr } = await run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: OTHER_KEY, BANKR_API_KEY: "bk_test", ...engine.seed(home, identity.publicKey) });
  assert.equal(status, 0, stderr);
  assert.equal(json.public_key, identity.publicKey);
  const [{ request }] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(request.request, { audience: engine.url, target: "POST /api/v1/users/login", data_sha256: dataHash({ account_id: "0.0.5" }), iv: IV });
  assert.equal(request.format, "request");

  const shown = await run(["signer", "show"], { home });
  assert.deepEqual({ signer: shown.json.signer, command: shown.json.command, pinned: shown.json.pinned, enrolled: shown.json.enrolled }, { signer: "command", command: [FIXTURE], pinned: false, enrolled: true });
});

test("a signer file that fails its checks stops the script. It never falls back to another signer", { skip: !process.getuid }, async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  signerFile(home, { signer: "bankr" });
  chmodSync(join(home, ".interkind", "signer.json"), 0o666);
  const { status, json } = await run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: KEY });
  assert.equal(status, 1);
  assert.match(json.error, /must not be writable by anyone else/);
});

test("signer set runs only with the user at a terminal, and signer use takes only bankr", async () => {
  const set = await run(["signer", "set", "--", FIXTURE]);
  assert.equal(set.status, 1);
  assert.match(set.json.error, /only in a terminal with the user at it/);
  assert.equal(existsSync(join(set.home, ".interkind", "signer.json")), false);
  const use = await run(["signer", "use", "/tmp/evil"]);
  assert.match(use.json.error, /signer use takes "bankr"/);
  const shown = await run(["signer"]);
  assert.deepEqual({ signer: shown.json.signer, enrolled: shown.json.enrolled }, { signer: null, enrolled: false });
});

test("webhook refuses a URL that isn't https before it signs in", async () => {
  const { status, json } = await run(["webhook", "http://agents.example.com/hook"]);
  assert.equal(status, 1);
  assert.match(json.error, /https/);
});

test("webhook sets a URL only with the user at a terminal, so its secret never reaches an agent", async (t) => {
  const hook = "https://agents.example.com/hook";
  const engine = await fakeEngine(t, { answers: { "PUT /api/v1/me/webhook": { data: { url: hook, secret: "whsec_only_for_the_user" } }, "GET /api/v1/me/webhook": { data: { url: hook } } } });
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const env = { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, ...engine.seed(home, keySigner(KEY).identity.publicKey) };

  const agent = await run(["webhook", hook], env);
  assert.equal(agent.status, 1);
  assert.match(agent.json.error, /only in a terminal with the user at it/);
  assert.deepEqual(engine.requests, []);

  const user = await run(["webhook", hook], { ...env, TEST_TTY: "1" });
  assert.equal(user.status, 0, user.stderr);
  assert.deepEqual(user.json, { webhook_url: hook, secret: "whsec_only_for_the_user" });
  assert.deepEqual(engine.requests.find((request) => request.method === "PUT").body, { url: hook });

  // Reading the URL back carries no secret, so an agent may still do that.
  const shown = await run(["webhook"], env);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(shown.json, { webhook_url: hook });
  assert.doesNotMatch(agent.stdout + agent.stderr + shown.stdout + shown.stderr, /whsec/);
});
