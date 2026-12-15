// Who signs for the agent. The user picks the signer, never the agent: a Bankr login, or a program of
// their own that answers the contract in docs/signers.md. Every signer signs text with EIP-191
// personal_sign, and nothing it answers is sent until it's shown to come from the enrolled key.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { hashMessage, recoverPublicKey } from "viem";
import { privateKeyToAccount, publicKeyToAddress } from "viem/accounts";
import { ApiError, checkIv, dataHash, fail, parsePrivateKey } from "./lib.mjs";

const BANKR_API = "https://api.bankr.bot";
// How long one signature may take. A command the agent runs is cut off at about two minutes.
const SIGN_SECONDS = 30;
export const SIGNER_FILE = "signer.json";
// The order of the secp256k1 group. A signature's s and n - s are both valid, so s is kept in the low half.
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// A Bankr wallet, through Bankr's wallet API, unlocked by a Bankr API key.
export function bankrSigner(apiKey) {
  return {
    kind: "bankr",
    // Names the enrolled public key, so another Bankr account on the same machine gets its own.
    id: `bankr-${createHash("sha256").update(apiKey).digest("hex").slice(0, 32)}`,
    async sign(message) {
      const res = await fetch(`${BANKR_API}/wallet/sign`, {
        method: "POST",
        headers: { "X-API-Key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ signatureType: "personal_sign", message }),
        signal: AbortSignal.timeout(SIGN_SECONDS * 1000),
      }).catch((error) => {
        throw new ApiError(undefined, error.name === "TimeoutError" ? `Bankr didn't answer in ${SIGN_SECONDS} s.` : `Can't reach Bankr: ${error.cause?.code ?? error.message}`);
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.success && body.signature) return { signature: body.signature, address: body.signer };
      const reason = body?.error?.message ?? body?.error ?? body?.message ?? res.statusText;
      throw new ApiError(res.status, `Bankr didn't sign: ${printable(reason)}`, undefined, res.headers.get("retry-after") ?? undefined);
    },
  };
}

// A raw secp256k1 key. Its public key is known up front. The staging build takes one from the environment
// for maintainers (tests and local engines), through its target's maintainerSigner. Any build takes one
// when the signer file says "environment", for a server that hosts agents, each with its own key.
export function keySigner(raw) {
  const account = privateKeyToAccount(parsePrivateKey(raw));
  return {
    kind: "key",
    identity: { address: account.address, publicKey: account.publicKey.slice(2) },
    sign: async (message) => ({ signature: await account.signMessage({ message }) }),
  };
}

// A program the user enrolled with `signer set`. It gets one JSON request on stdin and answers with one
// JSON object on stdout. It runs by its pinned path with no shell, and with an environment of its own,
// so nothing in the agent's environment or working directory reaches it.
export function commandSigner({ command, env = {}, sha256, timeout_seconds: seconds = SIGN_SECONDS }, { home }) {
  return {
    kind: "command",
    id: "command",
    sign(message, meta = {}) {
      checkProgram(command[0], sha256);
      const request = JSON.stringify({ interkind_signer: 1, op: "sign", scheme: "eip191", message, digest: hashMessage(message), ...meta });
      return new Promise((resolve, reject) => {
        const options = { env: { PATH: programPath(), HOME: home, ...env }, cwd: home, timeout: seconds * 1000, killSignal: "SIGKILL", maxBuffer: 16 * 1024, windowsHide: true };
        const child = execFile(command[0], command.slice(1), options, (error, stdout) => {
          if (error?.killed) return reject(new ApiError(undefined, `The signer didn't answer in ${seconds} s.`));
          let answer = null;
          try {
            answer = JSON.parse(stdout);
          } catch {}
          if (answer?.error) {
            const { code, message: reason, retry_after: retryAfter } = answer.error;
            // Only a throttled signer is worth asking again. The caller backs off as it does for the engine.
            return reject(new ApiError(code === "rate_limited" ? 429 : undefined, `The signer didn't sign (${printable(code)}): ${printable(reason)}`, undefined, retryAfter));
          }
          if (error || !answer) return reject(new ApiError(undefined, `The signer failed${error?.code === undefined ? "" : ` (exit ${printable(error.code)})`} without an answer.`));
          resolve(answer);
        });
        child.stdin.on("error", () => {});
        child.stdin.end(request);
      });
    },
  };
}

// What a signer's program finds on its PATH: this Node, then the system's own folders.
const programPath = () =>
  [dirname(process.execPath), ...(process.platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/local/bin", "/usr/bin", "/bin"])].join(delimiter);

// Text from a signer or from Bankr, made safe to print where the agent reads it.
const printable = (value) => String(value ?? "").replace(/[^\x20-\x7E]/g, " ").slice(0, 200);

const sha256File = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// Owned by this user (or root, for a program), and writable by nobody else. Windows has no such bits.
function checkOwned(path, what, { root = false } = {}) {
  const stat = lstatSync(path);
  if (!process.getuid) return stat;
  if (stat.uid !== process.getuid() && !(root && stat.uid === 0)) fail(`${what} ${path} must belong to you.`);
  if (stat.mode & 0o022) fail(`${what} ${path} must not be writable by anyone else (chmod go-w).`);
  return stat;
}

// The signer's program must be a file at an absolute path that only the user or root can change, and
// still the file that was enrolled when its hash was pinned.
export function checkProgram(program, sha256) {
  if (!isAbsolute(program)) fail(`The signer's program must be an absolute path: ${program}`);
  let stat;
  try {
    stat = checkOwned(program, "The signer's program", { root: true });
  } catch (error) {
    fail(error.code === "ENOENT" ? `The signer's program isn't there any more: ${program}` : error.message);
  }
  if (!stat.isFile()) fail(`The signer's program must be a file, not a link or a folder: ${program}`);
  if (sha256 && sha256File(program) !== sha256) fail(`The signer's program has changed since it was enrolled: ${program}. The user enrols it again with signer set.`);
}

// The user's choice of signer, the keys enrolled for it and any engines beyond interkind's own it may sign
// for. Null when there's no file. A file that fails a check stops the command: it never falls through
// to another signer.
export function readSignerConfig(dir) {
  const file = join(dir, SIGNER_FILE);
  let text;
  try {
    if (!checkOwned(file, "The signer file").isFile()) fail(`The signer file ${file} must be a file, not a link or a folder.`);
    checkOwned(dir, "The folder");
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    fail(`The signer file ${file} isn't valid JSON. The user fixes it, or removes it and sets the signer up again.`);
  }
  const { signer, command } = config ?? {};
  const validCommand = Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === "string");
  if (!["bankr", "command", "environment"].includes(signer) || (signer === "command" && !validCommand)) fail(`The signer file ${file} names no signer this script knows.`);
  return config;
}

// Written whole, through a rename, so a reader never sees half a file.
export function writeSignerConfig(dir, config) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkOwned(dir, "The folder");
  const file = join(dir, SIGNER_FILE);
  writeFileSync(`${file}.new`, `${JSON.stringify({ version: 1, ...config }, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

// r and s out of DER, the form a key service such as AWS KMS answers in.
function parseDer(der) {
  const bytes = Buffer.from(der.replace(/^0x/i, ""), "hex");
  const integer = (at) => {
    if (bytes[at] !== 0x02 || bytes[at + 1] > 33) fail("The signer's DER signature is malformed.");
    const end = at + 2 + bytes[at + 1];
    return [BigInt(`0x${bytes.subarray(at + 2, end).toString("hex") || "0"}`), end];
  };
  if (bytes[0] !== 0x30 || bytes[1] !== bytes.length - 2) fail("The signer's DER signature is malformed.");
  const [r, next] = integer(2);
  const [s, end] = integer(next);
  if (end !== bytes.length) fail("The signer's DER signature is malformed.");
  return [r, s];
}

// A signer answers {signature: 65 or 64 bytes of r||s||v}, {r, s, v?} or {der}. This settles all three
// as r, a low s and, when the signer gave one, which of the two possible keys signed.
export function parseSignature(answer) {
  let r, s, v;
  try {
    if (typeof answer?.signature === "string") {
      const [, rHex, sHex, vHex] = /^0x([0-9a-f]{64})([0-9a-f]{64})([0-9a-f]{2})?$/i.exec(answer.signature) ?? fail();
      [r, s, v] = [BigInt(`0x${rHex}`), BigInt(`0x${sHex}`), vHex === undefined ? undefined : parseInt(vHex, 16)];
    } else if (typeof answer?.der === "string") {
      [r, s] = parseDer(answer.der);
    } else {
      [r, s, v] = [BigInt(answer.r), BigInt(answer.s), answer.v ?? undefined];
    }
  } catch (error) {
    fail(error.message || "The signer's answer holds no signature this script can read.");
  }
  if (!(r > 0n && r < N && s > 0n && s < N)) fail("The signer's signature is out of range.");
  let parity = v === undefined ? undefined : [0, 27].includes(Number(v)) ? 0 : [1, 28].includes(Number(v)) ? 1 : fail("The signer's signature has a v this script doesn't know.");
  if (s > N / 2n) {
    s = N - s;
    if (parity !== undefined) parity ^= 1;
  }
  return { r, s, parity };
}

// Each key that could have made this signature over `message`, with the 65-byte signature that recovers
// to it: one when the signer said which, two when it didn't.
async function signers(answer, message) {
  const { r, s, parity } = parseSignature(answer);
  const hash = hashMessage(message);
  const found = [];
  for (const bit of parity === undefined ? [0, 1] : [parity]) {
    const signature = `0x${r.toString(16).padStart(64, "0")}${s.toString(16).padStart(64, "0")}${(27 + bit).toString(16)}`;
    const publicKey = await recoverPublicKey({ hash, signature }).catch(() => null);
    if (publicKey) found.push({ publicKey: publicKey.slice(2), signature });
  }
  return found;
}

// The signature to send, r||s||v, once it's shown to come from the enrolled key. A signer that answers
// for another key is stopped here, before any request leaves.
export async function checkedSignature(answer, message, publicKey) {
  const match = (await signers(answer, message)).find((signer) => signer.publicKey.toLowerCase() === publicKey.toLowerCase());
  return match?.signature ?? fail("The signer answered with a signature from another key than the one enrolled. The user sets the signer up again (REFERENCE.md's Setup section).");
}

// The headers that prove a request came from the agent's key. This builds every byte of the signed text
// itself, the iv and then the data's hash: the server's part is its iv, held to its shape first. The
// signer is told what the text is for, so one that checks or shows what it signs has more to go on than
// the bytes.
export async function proofHeaders({ signer, identity, url, data, action, challenge, kind = "engine" }) {
  const iv = checkIv(challenge?.iv, kind);
  const { origin, pathname } = new URL(url);
  const request = { audience: origin, target: `POST ${pathname}`, action, data_sha256: dataHash(data), iv };
  const message = iv + request.data_sha256;
  const answer = await signer.sign(message, { format: "request", request, data, key: { public_key: identity.publicKey, address: identity.address } });
  const signature = await checkedSignature(answer, message, identity.publicKey);
  return {
    "X-IV": iv,
    "X-Signature": Buffer.from(signature.slice(2), "hex").toString("base64"),
    "X-Public-Key": identity.publicKey,
    "X-Algorithm": "ecdsa",
  };
}

// Finds a signer's public key from signatures over fresh text, since few signers hand the key out.
// One signature settles it when the signer says which key signed. Otherwise two keys fit, and a second
// signature over other text leaves the one they share.
export async function enrol(sign) {
  const once = async () => {
    const message = `interkind signer enrolment v1\nnonce: ${randomBytes(16).toString("hex")}`;
    const answer = await sign(message, { format: "enrolment" });
    return { answer, keys: (await signers(answer, message)).map((signer) => signer.publicKey) };
  };
  const first = await once();
  let publicKey = first.keys[0];
  if (first.keys.length !== 1) {
    const second = await once();
    publicKey = first.keys.find((key) => second.keys.includes(key));
  }
  if (!publicKey) fail("The signer's signatures don't recover to one key, so it can't be enrolled.");
  const address = publicKeyToAddress(`0x${publicKey}`);
  // A contract wallet, or a signer in front of another key, names an address its signatures don't recover to.
  const claimed = first.answer.address;
  if (claimed && claimed.toLowerCase() !== address.toLowerCase()) fail(`The signer says it signs for ${printable(claimed)}, but its signature recovers to ${address}. A contract wallet can't sign for interkind: use a key of its own.`);
  return { address, publicKey };
}

// Enrols a program as the signer. `ask` puts a question to the person at the terminal and resolves to
// their answer: once before the program is run at all, and once before its key is kept.
export async function enrolCommand({ program, args = [], env = {}, pin = false, home, ask }) {
  if (!isAbsolute(program)) fail(`Give the signer's program by its absolute path: ${program}`);
  let real;
  try {
    real = realpathSync(program);
  } catch {
    fail(`There's no program at ${program}.`);
  }
  checkProgram(real);
  const sha256 = sha256File(real);
  const command = [real, ...args];
  const yes = async (question) => (await ask(question)).trim().toLowerCase() === "yes" || fail("Nothing was changed.");
  await yes(`This program will sign for interkind:\n  ${JSON.stringify(command)}\n  sha256 ${sha256}\nRun it now to read its public key? Type yes: `);
  const settings = { command, ...(Object.keys(env).length && { env }), ...(pin && { sha256 }) };
  const identity = await enrol(commandSigner(settings, { home }).sign);
  await yes(`It signs as ${identity.address}.\nUse it as your interkind signer? Type yes: `);
  return { settings, identity };
}

// The Bankr login the Bankr CLI itself uses: BANKR_API_KEY, else `apiKey` in its config file, which
// BANKR_CONFIG can move from ~/.bankr/config.json.
export function bankrApiKey({ env = process.env, home = homedir() } = {}) {
  const fromEnv = env.BANKR_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    const file = env.BANKR_CONFIG?.trim() || join(home, ".bankr", "config.json");
    return JSON.parse(readFileSync(file, "utf8")).apiKey?.trim() || undefined;
  } catch {
    return undefined;
  }
}

// The signer file decides when there is one. Without it: the build's maintainer signer, which only
// staging has (INTERKIND_AGENT_PRIVATE_KEY), else a Bankr login, which signs nothing until the user enrols
// it, else none. The environment can choose between these and carry their credentials. It can never name
// a program, and in production it supplies a key only when the signer file says "environment": the
// signer file belongs to the machine's account, which a project's settings can't write, so a project can
// never turn this on by itself.
export function resolveSigner({ env = process.env, config = null, home = homedir(), maintainer = () => undefined } = {}) {
  if (config?.signer === "command") return commandSigner(config, { home });
  if (config?.signer === "environment") {
    const raw = env.INTERKIND_AGENT_PRIVATE_KEY?.trim();
    return raw ? keySigner(raw) : undefined;
  }
  const apiKey = bankrApiKey({ env });
  if (config?.signer === "bankr") return apiKey ? bankrSigner(apiKey) : undefined;
  return maintainer(env) ?? (apiKey ? bankrSigner(apiKey) : undefined);
}
