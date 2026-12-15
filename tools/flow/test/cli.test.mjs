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
import { OUTFILE, bundle } from "../build.mjs";
import { dataHash, signedText } from "../src/lib.mjs";
import { bankrSigner, keySigner } from "../src/signer.mjs";
import { TARGET as PRODUCTION } from "../src/target.production.mjs";
import { TARGET as STAGING } from "../src/target.staging.mjs";

const KEY = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
const OTHER_KEY = `0x${"11".repeat(32)}`;
const IV = "ab".repeat(32);
const FIXTURE = fileURLToPath(new URL("../fixtures/signer.mjs", import.meta.url));
const PRELOAD = pathToFileURL(fileURLToPath(new URL("../fixtures/fake-home.mjs", import.meta.url))).href;

// Most tests point the script at a stand-in engine with INTERKIND_ENGINE_URL, which only the staging build
// takes, so they run a fresh staging bundle. The production build's own tests run the committed bundle.
const STAGING_SCRIPT = join(mkdtempSync(join(tmpdir(), "staging-")), "interkind.mjs");
writeFileSync(STAGING_SCRIPT, await bundle("staging"));

// Runs a bundled script as an agent would, in a home of its own. Only what's in `env` reaches it.
const run = (args, { home = mkdtempSync(join(tmpdir(), "home-")), script = STAGING_SCRIPT, ...env } = {}) =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, ["--import", PRELOAD, script, ...args], { env: { PATH: process.env.PATH, HOME: home, TEST_HOME: home, ...env }, encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr, home, json: (() => { try { return JSON.parse(stdout || stderr); } catch { return undefined; } })() }),
    );
    child.stdin.end();
  });

const signerFile = (home, config) => {
  mkdirSync(join(home, ".interkind"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".interkind", "signer.json"), JSON.stringify(config), { mode: 0o600 });
};

// The production build takes no key from the environment, so its tests sign as a user's agent does: with
// a Bankr login (the fixture answers Bankr's API with KEY) that's enrolled in the signer file.
const enrolledBankr = (home) => {
  const { publicKey, address } = keySigner(KEY).identity;
  signerFile(home, { signer: "bankr", keys: { [bankrSigner("bk_test").id]: { public_key: publicKey, address } } });
  return { BANKR_API_KEY: "bk_test", TEST_BANKR_KEY: KEY };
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
  const fresh = { INTERKIND_AGENT_STATE_DIR: join(home, "fresh"), TEST_ENGINES: JSON.stringify({ [new URL(STAGING.mirror).origin]: mirror.url }) };
  const swapped = await run(["whoami"], { home, ...bankr, TEST_BANKR_KEY: OTHER_KEY, ...engine.seed(home, identity.publicKey), ...fresh });
  assert.match(swapped.json.error, /another key than the one enrolled/);
  assert.deepEqual(engine.requests.slice(sent).map((request) => `${request.method} ${request.path}`), ["GET /api/v1/iv"]);
});

test("start and submit print the run's watch link, ready to send", async (t) => {
  const engine = await fakeEngine(t, {
    answers: {
      "POST /api/v1/workflows/w-1/publish": { id: "r-1", name: "Chess" },
      "GET /api/v1/workspace/workflow-instances/r-1/block-instances": { id: "r-1", workflow_status_id: 2 },
      "POST /api/v1/workflow-block-instances/b-1": { data: { instance: { id: "b-1", workflow_instance_id: "r-1" } } },
    },
  });
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const env = { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, ...engine.seed(home, keySigner(KEY).identity.publicKey) };
  const started = await run(["start", "w-1", "--name", "Chess"], env);
  assert.deepEqual(started.json, { run_id: "r-1", watch_link: "https://www.interkind.ai/watch/?run=r-1", name: "Chess", workflow_id: "w-1" }, started.stderr);
  const submitted = await run(["submit", "b-1", "--data", '{"move":"e4"}'], env);
  assert.equal(submitted.json.watch_link, "https://www.interkind.ai/watch/?run=r-1", submitted.stderr);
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

test("the production build works only on production, whatever the environment names, and never moves to staging", async (t) => {
  const identity = keySigner(KEY).identity;
  const paths = (engine) => engine.requests.map((request) => request.path);
  // `standIns` maps a fixed engine's origin to its stand-in.
  const whoami = async (standIns, env = {}) => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    // A session for each, and always one for production, so the script asks production's engine first.
    for (const [origin, engine] of Object.entries({ [PRODUCTION.engine]: Object.values(standIns)[0], ...standIns })) engine.seed(home, identity.publicKey, { as: origin });
    const urls = Object.fromEntries(Object.entries(standIns).map(([origin, engine]) => [origin, engine.url]));
    return run(["whoami"], { home, script: OUTFILE, ...enrolledBankr(home), INTERKIND_AGENT_STATE_DIR: join(home, "state"), TEST_ENGINES: JSON.stringify(urls), ...env });
  };

  // An engine or ensure-account service named in the environment is ignored, even one on this machine.
  const [production, local, staging] = [await fakeEngine(t), await fakeEngine(t), await fakeEngine(t)];
  const live = await whoami({ [PRODUCTION.engine]: production, [STAGING.engine]: staging }, { INTERKIND_ENGINE_URL: local.url, INTERKIND_IDENTITY_URL: local.url });
  assert.equal(live.status, 0, live.stderr);
  assert.deepEqual([live.json.engine, live.json.network], ["https://engine.interkind.ai/api/v1", "mainnet"]);
  assert.deepEqual(paths(production), ["/api/v1/iv", "/api/v1/users/login", "/api/v1/users/me"]);
  assert.deepEqual([paths(local), paths(staging)], [[], []]);
  assert.equal(live.stderr, "");

  // With production offline the command fails, and staging is never asked.
  const standby = await fakeEngine(t);
  const offline = await whoami({ [STAGING.engine]: standby });
  assert.equal(offline.status, 1);
  assert.match(offline.json.error, /^Can't reach https:\/\/engine\.interkind\.ai/);
  assert.deepEqual(paths(standby), []);
});

test("the production build takes no key from the environment unless the signer file says to", async () => {
  const { status, json } = await run(["whoami"], { script: OUTFILE, INTERKIND_AGENT_PRIVATE_KEY: KEY });
  assert.equal(status, 1);
  assert.match(json.error, /No signer is set up/);

  const home = mkdtempSync(join(tmpdir(), "home-"));
  signerFile(home, { signer: "environment" });
  const shown = await run(["signer", "show"], { home, script: OUTFILE, INTERKIND_AGENT_PRIVATE_KEY: KEY });
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual({ signer: shown.json.signer, enrolled: shown.json.enrolled, public_key: shown.json.public_key }, { signer: "key", enrolled: true, public_key: keySigner(KEY).identity.publicKey });

  const keyless = await run(["whoami"], { home, script: OUTFILE, BANKR_API_KEY: "bk_test" });
  assert.equal(keyless.status, 1);
  assert.match(keyless.json.error, /says to sign with INTERKIND_AGENT_PRIVATE_KEY, which isn't set/);
});

test("the production build signs only for production, whatever the signer file lists", async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  signerFile(home, { signer: "bankr", engines: ["https://staging.example"] });
  const shown = await run(["signer", "show"], { home, script: OUTFILE, INTERKIND_ENGINE_URL: "https://staging.example" });
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(shown.json.engines, ["https://engine.interkind.ai"]);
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

test("each build gets a new agent's Hedera account from its own ensure-account service, on its own network", async (t) => {
  const origin = (url) => new URL(url).origin;
  // Hands out `account`, as the ensure-account service does: an iv at the URL it's posted to, then the account.
  const sign = (account) => fakeService(t, (method) => [200, method === "GET" ? { iv: `${"a".repeat(32)}.1796835800000.${"b".repeat(64)}` } : { account_id: account }]);
  // A mirror node knows an account by its id, and has never seen this key's address.
  const mirrorNode = () => fakeService(t, (method, path) => (/\/accounts\/0\.0\.\d+$/.test(path) ? [200, {}] : [404, {}]));
  const whoami = async (script, engines) => {
    const [production, sandbox, mainnet, testnet] = [await sign("0.0.77"), await sign("0.0.88"), await mirrorNode(), await mirrorNode()];
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const standIns = {
      ...engines,
      [origin(PRODUCTION.identity)]: production.url,
      [origin(STAGING.identity)]: sandbox.url,
      [origin(PRODUCTION.mirror)]: mainnet.url,
      [origin(STAGING.mirror)]: testnet.url,
    };
    const signer = script === OUTFILE ? enrolledBankr(home) : { INTERKIND_AGENT_PRIVATE_KEY: KEY };
    const result = await run(["whoami"], { home, script, ...signer, TEST_ENGINES: JSON.stringify(standIns) });
    return { ...result, production, sandbox, mainnet, testnet };
  };
  const posted = (service) => service.requests.filter((request) => request.method === "POST").map((request) => request.path);
  const signedIn = (engine) => engine.requests.find((request) => request.path === "/api/v1/users/login").body.data;
  const address = keySigner(KEY).identity.address;

  const live = await fakeEngine(t);
  const onProduction = await whoami(OUTFILE, { [PRODUCTION.engine]: live.url });
  assert.equal(onProduction.status, 0, onProduction.stderr);
  assert.equal(onProduction.json.network, "mainnet");
  assert.deepEqual(posted(onProduction.production), ["/api/ensure-account"]);
  assert.deepEqual(onProduction.sandbox.requests, []);
  assert.deepEqual(onProduction.mainnet.requests.map((request) => request.path), [`/api/v1/accounts/${address}`, "/api/v1/accounts/0.0.77"]);
  assert.deepEqual(onProduction.testnet.requests, []);
  assert.deepEqual(signedIn(live), { account_id: "0.0.77" });

  const staging = await fakeEngine(t);
  const onStaging = await whoami(STAGING_SCRIPT, { [STAGING.engine]: staging.url });
  assert.equal(onStaging.status, 0, onStaging.stderr.split("\n")[0]);
  assert.equal(onStaging.json.network, "testnet");
  assert.deepEqual(posted(onStaging.sandbox), ["/api/ensure-account"]);
  assert.deepEqual(onStaging.production.requests, []);
  assert.deepEqual(onStaging.testnet.requests.map((request) => request.path), [`/api/v1/accounts/${address}`, "/api/v1/accounts/0.0.88"]);
  assert.deepEqual(onStaging.mainnet.requests, []);
  assert.deepEqual(signedIn(staging), { account_id: "0.0.88" });
});

test("the staging build uses an engine named in the environment as given", async (t) => {
  const engine = await fakeEngine(t);
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const { status, json, stderr } = await run(["whoami"], { home, INTERKIND_AGENT_PRIVATE_KEY: KEY, ...engine.seed(home, keySigner(KEY).identity.publicKey) });
  assert.equal(status, 0, stderr);
  assert.equal(json.engine, `${engine.url}/api/v1`);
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

test("the environment can't point the staging build at an engine the user hasn't listed", async () => {
  for (const variable of ["INTERKIND_ENGINE_URL", "INTERKIND_IDENTITY_URL"]) {
    const { status, json } = await run(["whoami"], { INTERKIND_AGENT_PRIVATE_KEY: KEY, [variable]: "https://evil.example" });
    assert.equal(status, 1);
    assert.match(json.error, new RegExp(`${variable} points at https://evil.example, which isn't an engine`));
  }
  const home = mkdtempSync(join(tmpdir(), "home-"));
  signerFile(home, { signer: "bankr", engines: ["https://staging.example"] });
  const listed = await run(["signer", "show"], { home, INTERKIND_ENGINE_URL: "https://staging.example" });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.json.engines, ["https://test-engine.interkind.ai", "https://staging.example"]);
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
  const engine = await fakeEngine(t, { answers: { "PUT /api/v1/me/webhook": { data: { url: hook, secret: "whsec_only_for_the_user" } }, "GET /api/v1/me/webhook": { data: { url: hook, secret: "whsec_only_for_the_user" } } } });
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

  // Reading the URL back prints the URL alone, even when the engine sends the secret with it, so an agent
  // may still do that.
  const shown = await run(["webhook"], env);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(shown.json, { webhook_url: hook });
  assert.doesNotMatch(agent.stdout + agent.stderr + shown.stdout + shown.stderr, /whsec/);
});
