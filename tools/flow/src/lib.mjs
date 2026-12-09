// The parts of the interkind client that don't touch the network or the disk, so tests can reach them.
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import canonicalize from "canonicalize";
import { createHash } from "node:crypto";

// interkind's engines. The script works on production, and on staging while production is offline. The
// two hold separate accounts and Runs. A maintainer points the client at one engine, or another one, with
// INTERKIND_ENGINE_URL; agents never set it.
export const ENGINES = { production: "https://engine.interkind.ai", staging: "https://test-engine.interkind.ai" };
// What goes with each engine: the ensure-account service that issues an agent's Hedera account, the
// Hedera network that account is on, and that network's mirror node, where the script looks accounts up.
// Production is on mainnet and staging on testnet. A maintainer names another ensure-account service with
// INTERKIND_IDENTITY_URL.
export const SERVICES = {
  production: { identity: "https://sign.interkind.ai/api/ensure-account", network: "mainnet", mirror: "https://mainnet.mirrornode.hedera.com" },
  staging: { identity: "https://sandbox-sign.interkind.ai/api/ensure-account", network: "testnet", mirror: "https://testnet.mirrornode.hedera.com" },
};
// The services that go with an engine: production's for production, and staging's for staging and for
// any other engine, such as one a maintainer runs locally.
export const servicesFor = (engine) => (engine === ENGINES.production ? SERVICES.production : SERVICES.staging);
// What has to answer before a command works on production: the engine, and its ensure-account service,
// without which a new agent can't get an account there.
export const PRODUCTION_NEEDS = [`${ENGINES.production}/up`, SERVICES.production.identity];
// Which engine a command works on: production when everything it needs answers, staging otherwise.
// `online` asks one address whether it's there. `silent` names the hosts that weren't.
export const chooseEngine = async (online) => {
  const answers = await Promise.all(PRODUCTION_NEEDS.map((url) => online(url)));
  const silent = PRODUCTION_NEEDS.filter((_, at) => !answers[at]).map((url) => new URL(url).host);
  return { origin: silent.length ? ENGINES.staging : ENGINES.production, fallback: silent.length > 0, silent };
};
// What a pending block asks of you, by the status the pending list returns it in.
export const KINDS = { 1: "data", 19: "branch", 14: "decision" };
export const DECISIONS = ["approved", "modify", "rejected"];
// A decision block's verdict, by the audit log status it records.
export const VERDICTS = { 3: "approved", 15: "modify", 9: "rejected" };
// Laravel's TrimStrings (Str::trim) strips these from both ends of every string before the signature
// is checked: PCRE's Unicode \s plus Str::INVISIBLE_CHARACTERS. They're listed outright because JS's \s
// is a different set.
const TRIMMED = String.raw`\u0000\u0009-\u000D\u0020\u0085\u00A0\u00AD\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028\u2029\u202F\u205F\u2060-\u2065\u206A-\u206F\u2800\u3000\u3164\uFEFF\uFFA0\u{1D159}\u{1D173}-\u{1D17A}\u{E0020}`;
const EDGE_SPACE = new RegExp(`^[${TRIMMED}]+|[${TRIMMED}]+$`, "gu");
const DER_PREFIX = "3030020100300706052b8104000a04220420";

export class ApiError extends Error {
  constructor(status, message, details, retryAfter) {
    super(message);
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

export const fail = (message) => {
  throw new Error(message);
};

// This machine, where a local engine runs.
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

// interkind POSTs the step and run to a webhook, signed with its secret, so the URL must be https.
// Plain http is for a local engine calling this machine.
export function webhookUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {}
  const ok = url?.protocol === "https:" || (url?.protocol === "http:" && LOOPBACK.includes(url.hostname));
  return ok ? raw : fail(`A webhook URL must be https, or http on this machine (localhost) for a local engine: ${raw}`);
}

// Raw 32-byte hex, with or without 0x, or the DER encoding Hedera's tools export.
export function parsePrivateKey(raw) {
  let hex = raw.replace(/^0x/i, "").toLowerCase();
  if (hex.startsWith(DER_PREFIX)) hex = hex.slice(DER_PREFIX.length);
  if (!/^[0-9a-f]{64}$/.test(hex)) fail("INTERKIND_AGENT_PRIVATE_KEY must be a secp256k1 private key: 64 hex characters, or Hedera's DER-encoded ECDSA key.");
  return `0x${hex}`;
}

// The hex SHA-256 of the RFC 8785 canonical JSON of `data`, which every signed text carries.
export const dataHash = (data) => createHash("sha256").update(canonicalize(data)).digest("hex");

// The signed text: the iv, then the data's hash. An iv is single use, even on failure.
export const signedText = (iv, data) => iv + dataHash(data);

// What an iv looks like from each service. The iv is the one part of a signed text the server chooses,
// so it's held to its shape before anything is signed: all hex (and digits and dots from the
// ensure-account service), which spells nothing another site would take for a message of its own.
const IV_SHAPE = { engine: /^[0-9a-f]{32,128}$/, identity: /^[0-9a-f]{32}\.[0-9]{10,16}\.[0-9a-f]{64}$/ };
export const checkIv = (iv, kind) => (typeof iv === "string" && IV_SHAPE[kind].test(iv) ? iv : fail(`The ${kind === "engine" ? "engine" : "ensure-account service"} sent an iv that doesn't look like one, so nothing was signed.`));

// The engines the script may talk to and sign for: interkind's own two, this machine (a local engine),
// and any the user listed in their signer file. The environment can pick among them and no further, so
// a project's settings can't point the signer at a server of their own.
export function allowedUrl(raw, allowed, name) {
  const parse = (value) => {
    try {
      return new URL(value);
    } catch {}
  };
  const url = parse(raw);
  const local = url && LOOPBACK.includes(url.hostname);
  const listed = url?.protocol === "https:" && allowed.some((origin) => parse(origin)?.origin === url.origin);
  return local || listed ? raw : fail(`${name} points at ${raw}, which isn't an engine this script may sign for. The user lists it under "engines" in their signer file to allow it.`);
}

// Makes `data` survive the engine's checks unchanged, and settles the action. The engine trims strings
// and turns "" into null before it verifies the signature, so both are settled here, before signing.
// PHP writes a float under 1e-4, or one past the 64-bit integers, in exponent form where JSON
// canonicalisation doesn't, so those would fail the signature check. A decision's verdict is its
// action, so a missing --action follows `data.decision`.
export function prepare(data, action) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) fail("--data must be a JSON object of field keys to values.");
  const out = {};
  for (const [key, raw] of Object.entries(data)) {
    const value = typeof raw === "string" ? raw.replace(EDGE_SPACE, "") : raw;
    if (value === null || value === "") continue;
    if (typeof value === "object") fail(`${key}: values must be strings, numbers or booleans. Nested fields are flat dotted keys, such as "address.street".`);
    if (typeof value === "number" && !(Math.abs(value) < 9.2e18)) fail(`${key}: numbers must be finite and below 9.2e18.`);
    if (typeof value === "number" && value !== 0 && Math.abs(value) < 1e-4) fail(`${key}: numbers must be 0 or at least 0.0001. Send a smaller amount in a smaller unit.`);
    out[key] = value;
  }
  action ??= DECISIONS.includes(out.decision) ? out.decision : "submit";
  if (DECISIONS.includes(action)) {
    out.decision ??= action;
    if (out.decision !== action) fail(`data.decision (${out.decision}) must equal --action (${action}).`);
  }
  return { action, data: out };
}

// Checks prepared data against the block's JSON Schema before anything is signed, and reports every
// problem at once. The engine checks it again; this only saves a round trip and an iv.
export function validate(schema, data) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv, ["date", "date-time", "time", "uuid"]);
  if (ajv.validate(schema, data)) return;
  // An if/then rule reports its own failure beside the property it requires, which says it better.
  const problems = ajv.errors.filter((e) => e.keyword !== "if").map((e) => ({
    key: e.params.missingProperty ?? e.params.additionalProperty ?? (e.instancePath.slice(1) || undefined),
    message: e.keyword === "additionalProperties" ? "isn't in the schema" : e.message,
    ...(e.params.allowedValues ? { allowed: e.params.allowedValues } : {}),
  }));
  throw new ApiError(undefined, "Schema validation failed before signing. Nothing was submitted.", problems);
}

// `id` is the user's id in the engine, which everyone on the run sees; `account_id` is redacted for anyone but you.
export const who = (user) => user && { id: user.id, name: user.name, account_id: user.account_id };
// The block type's key is lower case ("decision"); its type is a display name ("Decision").
export const kindOf = (step) => (step.workflow_block?.block_type?.key ?? step.workflow_block?.block_type?.type ?? "").toLowerCase();
// The newest audit log that matches. The workspace API sends them newest first, so don't trust order.
export const latest = (logs, match) => (logs ?? []).filter(match).sort((a, b) => a.id - b.id).at(-1);

// One earlier step as an agent needs it: what was submitted, or what was decided and why.
export function describe(step) {
  const kind = kindOf(step);
  const base = { id: step.id, step: step.workflow_block?.name, kind };
  if (kind === "branch") return base;
  if (kind === "decision") {
    const verdict = latest(step.audit_logs, (log) => VERDICTS[log.audit_log_status_id]);
    if (!verdict) return base;
    return { ...base, decision: VERDICTS[verdict.audit_log_status_id], message: verdict.message ?? undefined, by: who(verdict.user), at: verdict.created_at };
  }
  // A schema field's `key` is an internal id. Its `payload_key`, or failing that its `name`, is the data's key.
  const values = (step.schema_field_values ?? []).map((v) => [v.schema_field?.payload_key || v.schema_field?.name, v]);
  // The engine doesn't order data_proofs, so take the newest by id.
  const proof = [...(step.data_proofs ?? [])].sort((a, b) => a.id - b.id).at(-1);
  const data = proof ? JSON.parse(proof.canonical_json) : Object.fromEntries(values.map(([key, v]) => [key, v.value]));
  // Each field's title and description, so an agent can speak of the data in the Run's own words.
  const fields = Object.fromEntries(values.map(([key, v]) => [key, { title: v.schema_field?.title, description: v.schema_field?.description ?? undefined }]));
  const validated = latest(step.audit_logs, (log) => Number(log.audit_log_status_id) === 5);
  return { ...base, by: who(proof?.user ?? validated?.user), at: proof?.created_at ?? validated?.created_at, data, fields };
}

// The steps that led to `parentId`, oldest first, from a run's blocks as the engine's include=history read
// sends them, stopping at the root or start block. Only that step's own line. Null when the blocks don't
// hold the whole line, so the caller reads the line step by step instead.
export function lineOf(blocks, parentId) {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const steps = [];
  while (parentId) {
    const step = byId.get(parentId);
    if (!step) return null;
    if (["root", "start"].includes(kindOf(step))) break;
    steps.unshift(describe(step));
    parentId = step.parent_id;
  }
  return steps;
}

// A run's name. A run can be unnamed, and then its key names it.
export const runName = (run) => run?.name ?? run?.key;

// One row of the pending list, named in the Run's words. The step's own name comes first, because the
// engine generates form titles for decisions and branches ("buyer-review Decision", "quotes Schema"). A
// branch's form description is generated too, so a branch has none.
export function waitingOf(row) {
  const kind = KINDS[row.latest_audit_log_status_id] ?? row.status?.status;
  return {
    id: row.id,
    kind,
    step: row.workflow_block?.name ?? row.form_definition?.title,
    description: kind === "branch" ? undefined : (row.form_definition?.description ?? undefined),
    run: { id: row.workflow_instance_id, name: runName(row.workflow_instance), workflow: row.workflow_instance?.workflow?.name },
    waiting_since: row.created_at,
  };
}

const blockName = (block) => block?.name ?? block?.key;

// One verdict from GET /me/verdicts, named in the Run's words. `runs` maps a run id to its name.
export const outcomeOf = (verdict, runs) => ({
  id: verdict.decision?.workflow_block_instance_id,
  run: { id: verdict.workflow_instance_id, name: runs.get(verdict.workflow_instance_id) },
  step: blockName(verdict.decision?.workflow_block),
  decision: verdict.verdict,
  message: verdict.message ?? undefined,
  at: verdict.decided_at,
  your_submission: { id: verdict.submission?.workflow_block_instance_id, step: blockName(verdict.submission?.workflow_block) },
  reopened: verdict.reopened_workflow_block_instance_id ?? undefined,
});

// One workflow from GET /workspace/workflows?include=blocks. `roles` are the roles its steps ask for,
// which are the roles `invite` can give in its runs.
export const workflowOf = (workflow) => ({
  id: workflow.id,
  name: workflow.name,
  description: workflow.description ?? null,
  public: !workflow.private,
  owner: workflow.user?.name ?? null,
  roles: [...new Set((workflow.blocks ?? []).map((block) => block.role).filter(Boolean))],
});

// A look that failed because the engine was busy or out of reach, so the next one may work.
const transient = (error) => error.status === undefined || error.status === 429 || error.status >= 500;

// Looks every `every` ms for a step waiting on you in `runId` that isn't in `seen`, until one waits,
// the run has finished, or `timeout` ms pass. `finished` is asked at most every 15 s, because the
// engine allows 60 public reads a minute from one address.
export async function waitFor({ runId, seen = [], timeout = 100_000, every = 1000, look, finished, now = Date.now, sleep }) {
  const until = now() + timeout;
  let askedAt = -Infinity;
  for (;;) {
    try {
      const waiting = (await look()).filter((step) => step.run.id === runId && !seen.includes(String(step.id)));
      if (waiting.length) return { result: "waiting", run_id: runId, waiting };
      if (now() - askedAt >= 15_000) {
        askedAt = now();
        if (await finished(runId)) return { result: "finished", run_id: runId };
      }
    } catch (error) {
      if (!transient(error)) throw error;
    }
    if (now() >= until) return { result: "not yet", run_id: runId };
    await sleep(every);
  }
}
