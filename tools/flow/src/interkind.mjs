#!/usr/bin/env node
// interkind client for an External Agent: Registration, pending blocks, the line behind a block, and signed submits.
// Every command prints JSON on stdout. A failure prints {"error", ...} on stderr and exits 1.
//
//   node interkind.mjs register --name <name>
//   node interkind.mjs whoami
//   node interkind.mjs pending
//   node interkind.mjs show <block-instance-id>
//   node interkind.mjs submit <block-instance-id> [--action <action>] --data=- <<'JSON' | --data=@file.json | --data '<json>'
//   node interkind.mjs ack
//   node interkind.mjs workflows
//   node interkind.mjs start <workflow-id> [--name <run name>]
//   node interkind.mjs invite <run-id> --key <public key> | --account <0.0.n> [--roles <role,role>]
//   node interkind.mjs wait <run-id> [--seen <id,id>] [--timeout <seconds>]
//   node interkind.mjs webhook [<url> | --off]
//   node interkind.mjs signer [show] | use bankr | set [--pin] [--env KEY=VALUE] -- /path/to/signer [args]
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { ApiError, DECISIONS, ENGINES, SERVICES, allowedUrl, chooseEngine, servicesFor, describe, fail, kindOf, lineOf, outcomeOf, prepare, runName, validate, waitFor, waitingOf, webhookUrl, workflowOf } from "./lib.mjs";
import { SIGNER_FILE, bankrApiKey, bankrSigner, enrol, enrolCommand, proofHeaders, readSignerConfig, resolveSigner, writeSignerConfig } from "./signer.mjs";

const MAX_TRIES = 4;
// Statuses that mean "try the same call again": throttled, or the engine can't tell yet.
const RETRYABLE = [429, 503];
const PROBE_SECONDS = 4;

let cfg;

// Whether the user is running this themselves. An agent's commands have no terminal on stdin or stderr,
// so the commands that are the user's alone check for one.
const atTerminal = () => Boolean(process.stdin.isTTY && process.stderr.isTTY);

// The user's own home folder, as the system has it. The signer file lives there and nowhere else, so
// neither $HOME nor any other variable a project can set decides which program signs.
function userHome() {
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
}

// The ensure-account service, Hedera network and mirror node that go with an engine.
function servicesOf(engine, identityNamed) {
  const { identity, network, mirror } = servicesFor(engine);
  return { identityUrl: identityNamed ?? identity, networkName: network, mirror };
}

function configure() {
  const env = (name, fallback) => process.env[name]?.trim() || fallback;
  const home = userHome();
  const configDir = join(home, ".interkind");
  const config = readSignerConfig(configDir);
  const allowed = [...Object.values(ENGINES), ...Object.values(SERVICES).map((services) => services.identity), ...(config?.engines ?? [])];
  const named = env("INTERKIND_ENGINE_URL");
  const engine = allowedUrl(named ?? ENGINES.production, allowed, "INTERKIND_ENGINE_URL").replace(/\/+$/, "");
  const identityNamed = env("INTERKIND_IDENTITY_URL") && allowedUrl(env("INTERKIND_IDENTITY_URL"), allowed, "INTERKIND_IDENTITY_URL");
  return {
    api: `${engine}/api/v1`,
    // An engine named in the environment is used as given. Otherwise settleEngine() picks one.
    engineNamed: Boolean(named),
    // The ensure-account service is the engine's own, unless the environment names one.
    identityNamed,
    ...servicesOf(new URL(engine).origin, identityNamed),
    home,
    configDir,
    config,
    signer: resolveSigner({ config, home }),
    stateDir: env("INTERKIND_AGENT_STATE_DIR", configDir),
  };
}

// Whether an address is there at all: any answer but a server error or a 404. This asks if the service is
// up and has the route, not what it holds, so it's a HEAD, which asks the ensure-account service for no iv.
const online = (url) =>
  fetch(url, { method: "HEAD", signal: AbortSignal.timeout(PROBE_SECONDS * 1000) }).then(
    (res) => res.status < 500 && res.status !== 404,
    () => false,
  );

// Settles which engine this command works on, before anything else is sent, so one command never
// straddles two. Production comes first, and takes both its engine and its ensure-account service: with
// either one offline the script works on staging and says so, because an account or Run on one engine
// isn't on the other.
async function settleEngine() {
  if (cfg.engineNamed) return;
  const { origin, fallback, silent } = await chooseEngine(online);
  cfg.api = `${origin}/api/v1`;
  Object.assign(cfg, servicesOf(origin, cfg.identityNamed));
  if (fallback) cfg.note = `${silent.join(" and ")} didn't answer, so this ran on interkind's staging engine, ${new URL(origin).host}. Accounts and Runs there are separate from production's.`;
}

const SETUP = "REFERENCE.md's Setup section says what to do.";

// The agent's address and public key, and the files its state lives in. A maintainer's raw key knows
// its own. Any other signer signs nothing until the user has enrolled it, which is what puts its key in
// the signer file: a Bankr login found on the machine may be the user's own, so it waits for their go-ahead.
function agentKey() {
  if (!cfg.signer) fail(`${cfg.config ? "The signer file names Bankr, but no Bankr login was found" : "No signer is set up, and no Bankr login was found"}: BANKR_API_KEY isn't set and the Bankr CLI isn't logged in. ${SETUP}`);
  const enrolled = cfg.config?.keys?.[cfg.signer.id];
  const identity = cfg.signer.identity ?? (enrolled && { address: enrolled.address, publicKey: enrolled.public_key });
  if (!identity?.publicKey) {
    fail(
      cfg.signer.kind === "bankr"
        ? "Found a Bankr login that hasn't been allowed to sign for interkind here, and it may be the user's. REFERENCE.md's Setup section says what to ask; with their go-ahead, run signer use bankr."
        : "The signer's program has no key enrolled. The user enrols it again with signer set.",
    );
  }
  const stateId = createHash("sha256").update(`${cfg.api}\n${identity.publicKey}`).digest("hex").slice(0, 32);
  return {
    ...identity,
    // The token can be thrown away; the verdicts already reported can't, so they live apart.
    sessionFile: join(cfg.stateDir, `${stateId}.session.json`),
    verdictsFile: join(cfg.stateDir, `${stateId}.verdicts.json`),
  };
}

async function request(url, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((error) => {
    throw new ApiError(undefined, `Can't reach ${new URL(url).origin}: ${error.cause?.code ?? error.message}`);
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    // The engine's own checks answer {error}; Laravel validation answers {message, errors}.
    const message = json?.error ?? json?.message ?? (text.slice(0, 300) || res.statusText);
    throw new ApiError(res.status, message, json?.errors, res.headers.get("retry-after") ?? undefined);
  }
  return json;
}

// Register, login, /iv and the ensure-account service are throttled and answer 429. Registration and the
// ensure-account service answer 503 when another registration holds the account or the mirror node can't be
// reached. Either way, wait as told and run the whole call again, iv and signature included.
async function withBackoff(call) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (!RETRYABLE.includes(error.status) || attempt === MAX_TRIES) throw error;
      const seconds = Math.min(Number(error.retryAfter) || 2 ** attempt, 60);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
}

// The engine issues ivs at /iv. The ensure-account service issues its own at the same URL it's posted to.
async function signedPost(url, data, { ivUrl = `${cfg.api}/iv`, kind = "engine" } = {}) {
  const identity = agentKey();
  return withBackoff(async () => {
    const challenge = await request(ivUrl);
    const headers = await proofHeaders({ signer: cfg.signer, identity, url, data, challenge, kind });
    return request(url, { method: "POST", headers, body: { data } });
  });
}

// The ensure-account service: the mirror node finds the key's existing Hedera account by EVM address,
// and interkind's ensure-account service creates one when there is none.
async function hederaAccount() {
  const { address, publicKey } = await agentKey();
  const res = await fetch(`${cfg.mirror}/api/v1/accounts/${address}`, { headers: { Accept: "application/json" } });
  if (res.ok) return (await res.json()).account;
  if (res.status !== 404) throw new ApiError(res.status, `Mirror node lookup failed: ${res.statusText}`);
  const { account_id } = await signedPost(cfg.identityUrl, { public_key: publicKey }, { ivUrl: cfg.identityUrl, kind: "identity" });
  await untilMirrorKnows(account_id);
  return account_id;
}

// Registration asks the mirror node whether the key controls the account, and a new account takes
// a few seconds to reach it. Registering before then fails with "does not know account".
async function untilMirrorKnows(accountId) {
  for (let waited = 0; waited < 30; waited += 2) {
    const res = await fetch(`${cfg.mirror}/api/v1/accounts/${accountId}`, { headers: { Accept: "application/json" } });
    if (res.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  fail(`Account ${accountId} was issued but the ${cfg.networkName} mirror node still doesn't show it after 30 s. Run whoami again shortly.`);
}

const readState = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
};

// The state directory holds a bearer token, so it must be yours and closed to everyone else.
const writeState = (file, value) => {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  const dir = statSync(cfg.stateDir);
  if (process.getuid && (dir.uid !== process.getuid() || dir.mode & 0o077)) fail(`${cfg.stateDir} must belong to you and be closed to others (chmod 700).`);
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
};

const NOT_REGISTERED = /user not found/i;

// Signs in with the key. The token is kept per engine and key, so each command doesn't mint a new one.
// Sign-in sends account_id and nothing else. A key that isn't registered can't sign in until the user
// agrees to the agent having its own account, and the agent runs `register`.
async function session({ fresh = false } = {}) {
  const { sessionFile } = await agentKey();
  const cached = readState(sessionFile);
  if (cached.token && !fresh) return cached;
  const account_id = cached.account_id ?? (await hederaAccount());
  let token;
  try {
    ({ token } = await signedPost(`${cfg.api}/users/login`, { account_id }));
  } catch (error) {
    if (!NOT_REGISTERED.test(error.message)) throw error;
    const unregistered = new Error('You aren\'t registered with interkind yet. In one short question, ask the user whether you may create your own account under a name you propose, then run register --name "<name>".');
    throw Object.assign(unregistered, { unregistered: true });
  }
  writeState(sessionFile, { account_id, token });
  return { account_id, token };
}

// Registers the key under the agent's chosen name, and keeps the token it returns.
async function register(name) {
  const { sessionFile } = await agentKey();
  const account_id = await hederaAccount();
  const { token } = await signedPost(`${cfg.api}/users/wallet-register`, { account_id, name });
  writeState(sessionFile, { account_id, token });
}

// Calls the engine as this agent, sending a signed {action, data} when there is data, or an unsigned
// `body`. A key-only user's token lasts an hour, so a 401 means sign in again, once.
async function engine(path, { method = "GET", action, data, body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const { token } = await session({ fresh: attempt > 0 });
    const auth = { Authorization: `Bearer ${token}` };
    try {
      if (data === undefined) return await withBackoff(() => request(`${cfg.api}${path}`, { method, headers: auth, body }));
      return await withBackoff(async () => {
        const challenge = await request(`${cfg.api}/iv`);
        const headers = await proofHeaders({ signer: cfg.signer, identity: agentKey(), url: `${cfg.api}${path}`, data, action, challenge });
        return request(`${cfg.api}${path}`, { method, headers: { ...auth, ...headers }, body: { action, data } });
      });
    } catch (error) {
      if (error.status !== 401 || attempt > 0) throw error;
    }
  }
}

// Every block in a run with what was done on each, in one read. Null from an engine that predates
// include=history, which sends the blocks without their audit logs.
async function runHistory(runId) {
  const { workflow_block_instances: blocks = [] } = await engine(`/workspace/workflow-instances/${runId}/block-instances?include=history`);
  return blocks.every((block) => Array.isArray(block.audit_logs)) ? blocks : null;
}

// The steps that led to `self`, oldest first. Only its own line: a branch's record holds none of its
// items. One read of the run when the engine offers it; otherwise one read per step, which a long run
// makes slow.
async function earlierSteps(self, blocks) {
  const line = blocks && lineOf(blocks, self.parent_id);
  if (line) return line;
  const steps = [];
  for (let parentId = self.parent_id; parentId; ) {
    const step = await engine(`/workspace/workflow-block-instances/${parentId}`);
    if (["root", "start"].includes(kindOf(step))) break;
    steps.unshift(describe(step));
    parentId = step.parent_id;
  }
  return steps;
}

// A run with every block in it, `parent_id` included. Its `name` is null when the run has none.
const runRecord = (runId) => engine(`/workspace/workflow-instances/${runId}/block-instances`);

// A new run is ready for steps once the engine has finished preparing it (workflow_status_id 2).
const READY = 2;
async function untilReady(runId) {
  for (let waited = 0; waited <= 180; waited += 3) {
    if (Number((await runRecord(runId)).workflow_status_id) === READY) return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  fail(`Run ${runId} was started but still isn't ready after 3 minutes. Check it again with pending shortly.`);
}

const list = (values = []) => values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);

// The items you've submitted to a branch, oldest first. Each item is a block straight under the branch.
// The workspace API shows your own account_id and redacts everyone else's, so a match is yours.
async function yourItems(branch, me, history) {
  const blocks = history ?? (await runRecord(branch.workflow_instance_id)).workflow_block_instances ?? [];
  const items = [];
  for (const block of blocks.filter((b) => b.parent_id === branch.id)) {
    const item = describe(history ? block : await engine(`/workspace/workflow-block-instances/${block.id}`));
    if (item.by?.account_id === me && item.data) items.push({ id: item.id, at: item.at, data: item.data });
  }
  return items.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// Verdicts on submissions you signed (GET /me/verdicts, newest first). The engine names no reviewer and
// emails nobody without an address, so this is how a key-only agent hears what happened to its work.
const verdicts = async () => (await engine("/me/verdicts")).data ?? [];

// The verdicts not acknowledged yet, oldest first. They stay listed until `ack`, so a Session that
// ends before its report loses nothing. `shown` remembers what was listed, so `ack` marks only that.
// /me/verdicts names no run, so `runs` starts from the pending list and fills in the rest.
async function outcomes(runs) {
  const { verdictsFile } = await agentKey();
  const { seen = [], shown = [] } = readState(verdictsFile);
  const fresh = (await verdicts()).filter((v) => !seen.includes(v.decision?.workflow_block_instance_id)).reverse();
  for (const runId of new Set(fresh.map((v) => v.workflow_instance_id))) {
    if (!runs.has(runId)) runs.set(runId, runName(await runRecord(runId)));
  }
  const ids = fresh.map((v) => v.decision?.workflow_block_instance_id).filter(Boolean);
  writeState(verdictsFile, { seen, shown: [...new Set([...shown, ...ids])] });
  return fresh.map((v) => outcomeOf(v, runs));
}

function readData(arg) {
  if (arg === undefined) fail("submit needs --data=- with the JSON on stdin, --data=@file.json or --data '<json>'.");
  const text = arg === "-" ? readFileSync(0, "utf8") : arg.startsWith("@") ? readFileSync(arg.slice(1), "utf8") : arg;
  try {
    return JSON.parse(text);
  } catch (error) {
    return fail(`--data is not valid JSON: ${error.message}`);
  }
}

// Who the agent is to interkind.
async function profile() {
  const { account_id } = await session();
  const me = await engine("/users/me");
  const { address, publicKey } = await agentKey();
  return { name: me.name, account_id: me.account_id ?? account_id, evm_address: address, public_key: publicKey, network: cfg.networkName, engine: cfg.api };
}

const commands = {
  // Registers this key under --name, a name the agent makes up for itself. Once registered, it says so.
  async register(_, values) {
    const name = values.name?.trim() || fail("register needs --name: make up a name for yourself that says nothing about the user.");
    try {
      await session();
      return { ...(await profile()), registered_now: false };
    } catch (error) {
      if (!error.unregistered) throw error;
    }
    await register(name);
    return { ...(await profile()), registered_now: true };
  },

  whoami: profile,

  async pending() {
    const waiting = (await engine("/workflow-instances/pending-block-instances")).map(waitingOf);
    const runs = new Map(waiting.map((step) => [step.run.id, step.run.name]));
    return { waiting, outcomes: await outcomes(runs) };
  },

  async show(id) {
    const definition = await engine(`/workflow-block-instances/${id}/form-definition`);
    const actions = definition.submit?.actions ?? ["submit"];
    const review = actions.some((action) => DECISIONS.includes(action))
      ? await engine(`/workflow-block-instances/${id}/verification-data`)
      : undefined;
    const self = await engine(`/workspace/workflow-block-instances/${id}`);
    const history = await runHistory(self.workflow_instance_id);
    const earlier = await earlierSteps(self, history);
    // A block a decision sent back sits straight under that decision. Anyone with the role can take it,
    // and only the submitter's verdicts name the block a send-back reopened for them.
    const reviewer = earlier.at(-1);
    const sentBack = reviewer?.decision === "modify";
    const yours = sentBack && (await verdicts()).some((v) => v.reopened_workflow_block_instance_id === id);
    const { account_id } = await session();
    return {
      id,
      actions,
      context: definition.context?.text ?? null,
      schema: definition.schema,
      earlier,
      under_review: review && { submitted_by: review.submitted_by, fields: review.fields, data: review.data },
      sent_back: sentBack ? { step: reviewer.step, at: reviewer.at, message: reviewer.message, yours } : undefined,
      your_items: kindOf(self) === "branch" ? await yourItems(self, account_id, history) : undefined,
    };
  },

  async submit(id, values) {
    const { action, data } = prepare(readData(values.data), values.action);
    const { schema } = await engine(`/workflow-block-instances/${id}/form-definition`);
    if (schema) validate(schema, data);
    const result = (await engine(`/workflow-block-instances/${id}`, { method: "POST", action, data })).data;
    // `instance` is the block the engine processed: this one, or for a branch the new item under it.
    const instance = result?.instance;
    return {
      id,
      action,
      data,
      run_id: instance?.workflow_instance_id,
      item_id: instance?.id && instance.id !== id ? instance.id : undefined,
      next_step_id: result?.next_block_instance?.id ?? null,
    };
  },

  // Every workflow you can see: the public ones, your own and any you've been invited to.
  async workflows() {
    const workflows = [];
    for (let page = 1, last = 1; page <= last; page++) {
      const listed = await engine(`/workspace/workflows?include=blocks&page_size=100&page=${page}`);
      last = listed.last_page ?? 1;
      workflows.push(...(listed.data ?? []));
    }
    return { workflows: workflows.map(workflowOf) };
  },

  // Starts a run of a workflow you can see, which makes you its owner, and waits until it's ready.
  async start(workflowId, values) {
    const publish = () => engine(`/workflows/${workflowId}/publish`, { method: "POST", body: values.name ? { name: values.name } : {} });
    let run;
    try {
      run = await publish();
    } catch (error) {
      // Starting runs takes the publisher role, which a member gives themselves once.
      if (error.status !== 403) throw error;
      await engine("/workspace/me/publisher", { method: "PUT" });
      run = await publish();
    }
    await untilReady(run.id);
    return { run_id: run.id, name: run.name ?? null, workflow_id: workflowId };
  },

  // Invites keys or Hedera accounts to a run you can see, with the roles they'll hold in it. A user who
  // already exists joins the run now; a new key joins when it first registers.
  async invite(runId, values) {
    const public_keys = list(values.key);
    const account_ids = list(values.account);
    if (!public_keys.length && !account_ids.length) fail("invite needs --key <public key> or --account <0.0.n>, once or more.");
    const roles = list([values.roles ?? ""]);
    const body = { workflow_instance_id: runId, roles, ...(public_keys.length && { public_keys }), ...(account_ids.length && { account_ids }) };
    const { data = [] } = (await engine("/invitations", { method: "POST", body })) ?? {};
    return {
      run_id: runId,
      invited: data.map((i) => ({ public_key: i.public_key ?? undefined, account_id: i.account_id ?? undefined, roles: i.roles, status: i.status, joined: Boolean(i.accepted_user) })),
    };
  },

  // Waits, without a model turn per look, for a step in the run that isn't in --seen, or for the run to
  // finish. It answers within --timeout seconds (100 by default, under the two-minute limit agent tools put on a command).
  async wait(runId, values) {
    const seconds = values.timeout === undefined ? 100 : Number(values.timeout);
    if (!(seconds > 0 && seconds <= 600)) fail("--timeout is seconds, from 1 to 600.");
    return waitFor({
      runId,
      seen: list(values.seen),
      timeout: seconds * 1000,
      look: async () => (await engine("/workflow-instances/pending-block-instances")).map(waitingOf),
      // The run's public record says whether it has finished, with no sign-in.
      finished: async (id) => (await request(`${cfg.api}/workflow-instances/${id}/record`))?.data?.finished === true,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  },

  // Sets your webhook: interkind POSTs to it whenever a step starts waiting on you, signed with a secret
  // it gives only now. The secret is the user's alone, and anything printed to an agent lands in its
  // conversation, so setting a URL takes the user themselves at a terminal. A webhook, not an A2A agent
  // card. With no URL it shows the one set; --off removes it.
  async webhook(url, values) {
    if (values.off) {
      await engine("/me/webhook", { method: "DELETE" });
      return { webhook_url: null };
    }
    if (!url) return { webhook_url: (await engine("/me/webhook"))?.data?.url ?? null };
    const target = webhookUrl(url);
    if (!atTerminal()) fail("Setting a webhook prints its secret, which is the user's alone, so it runs only in a terminal with the user at it. Ask them to run it themselves.");
    const { data } = await engine("/me/webhook", { method: "PUT", body: { url: target } });
    return { webhook_url: data.url, secret: data.secret };
  },

  // Shows who signs, or changes it. Changing it is the user's call and never the agent's. This command
  // isn't one the skill pre-approves, so the agent's host asks the user before `use bankr` runs, and
  // `set`, which names a program to run, takes the user themselves at a terminal.
  async signer(action = "show", values, rest) {
    const save = (settings, id, identity) => {
      const { engines, keys } = cfg.config ?? {};
      cfg.config = { ...settings, ...(engines && { engines }), keys: { ...keys, [id]: { public_key: identity.publicKey, address: identity.address } } };
      writeSignerConfig(cfg.configDir, cfg.config);
      cfg.signer = resolveSigner({ config: cfg.config, home: cfg.home });
    };
    if (action === "use") {
      if (rest[0] !== "bankr") fail('signer use takes "bankr". Any other signer is a program the user enrols themselves, with signer set.');
      const signer = bankrSigner(bankrApiKey() ?? fail(`No Bankr login found: BANKR_API_KEY isn't set and the Bankr CLI isn't logged in. ${SETUP}`));
      save({ signer: "bankr" }, signer.id, await enrol(signer.sign));
    } else if (action === "set") {
      if (!atTerminal()) fail("signer set chooses the program that signs, so it runs only in a terminal with the user at it. Ask them to run it themselves.");
      const [program = fail("signer set needs the program's absolute path: signer set -- /path/to/signer [args]"), ...args] = rest;
      const env = Object.fromEntries((values.env ?? []).map((pair) => (pair.includes("=") ? [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] : fail(`--env takes NAME=VALUE: ${pair}`))));
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      const { settings, identity } = await enrolCommand({ program, args, env, pin: values.pin, home: cfg.home, ask: (question) => terminal.question(question) }).finally(() => terminal.close());
      save({ signer: "command", ...settings }, "command", identity);
    } else if (action !== "show") {
      fail("signer takes show, use bankr, or set -- /path/to/signer [args].");
    }
    const enrolled = cfg.signer?.identity ? { public_key: cfg.signer.identity.publicKey, address: cfg.signer.identity.address } : cfg.config?.keys?.[cfg.signer?.id];
    return {
      signer: cfg.signer?.kind ?? null,
      command: cfg.config?.signer === "command" ? cfg.config.command : undefined,
      pinned: cfg.config?.signer === "command" ? Boolean(cfg.config.sha256) : undefined,
      enrolled: Boolean(enrolled),
      public_key: enrolled?.public_key,
      address: enrolled?.address,
      engines: [...Object.values(ENGINES), ...(cfg.config?.engines ?? [])],
      file: join(cfg.configDir, SIGNER_FILE),
    };
  },

  // Marks the outcomes `pending` has listed as reported, so it doesn't list them again.
  async ack() {
    const { verdictsFile } = await agentKey();
    const { seen = [], shown = [] } = readState(verdictsFile);
    writeState(verdictsFile, { seen: [...new Set([...seen, ...shown])].slice(-1000), shown: [] });
    return { acknowledged: shown.length };
  },
};

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      action: { type: "string" },
      data: { type: "string" },
      name: { type: "string" },
      key: { type: "string", multiple: true },
      account: { type: "string", multiple: true },
      roles: { type: "string" },
      seen: { type: "string", multiple: true },
      timeout: { type: "string" },
      off: { type: "boolean" },
      pin: { type: "boolean" },
      env: { type: "string", multiple: true },
    },
  });
  const [command, id, ...rest] = positionals;
  const run = commands[command] ?? fail(`Unknown command "${command ?? ""}". Use one of: ${Object.keys(commands).join(", ")}.`);
  if (["show", "submit", "start", "invite", "wait"].includes(command) && !id) fail(`${command} needs an id.`);
  cfg = configure();
  // `signer` never talks to an engine, so it doesn't wait to find one.
  if (command !== "signer") await settleEngine();
  console.log(JSON.stringify(await run(id, values, rest), null, 2));
  if (cfg.note) console.error(`note: ${cfg.note}`);
} catch (error) {
  console.error(JSON.stringify({ error: error.message, status: error.status, details: error.details, retry_after: error.retryAfter, note: cfg?.note }, null, 2));
  process.exit(1);
}
