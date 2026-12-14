// Preloaded by the CLI tests (node --import). The script finds the user's home through os.userInfo(),
// which no environment variable moves, so the tests move it here. With TEST_BANKR_KEY set, Bankr's
// wallet API is answered by that key, so nothing leaves the machine. With TEST_TTY set, the script sees a
// terminal on stdin and stderr, as it does when the user runs it themselves. Each build's engine, its
// ensure-account service and its mirror node are fixed addresses, so TEST_ENGINES maps each one's origin
// to a stand-in on this machine, and one it leaves out is offline: no test reaches the real ones.
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { TARGET as PRODUCTION } from "../src/target.production.mjs";
import { TARGET as STAGING } from "../src/target.staging.mjs";

const real = os.userInfo;
os.userInfo = (...args) => ({ ...real(...args), homedir: process.env.TEST_HOME });
syncBuiltinESMExports();

const standIns = JSON.parse(process.env.TEST_ENGINES ?? "{}");
const fixed = [PRODUCTION, STAGING].flatMap(({ engine, identity, mirror }) => [engine, identity, mirror]).map((url) => new URL(url).origin);
const networkFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const { origin, pathname, search } = new URL(String(url));
  if (!fixed.includes(origin)) return networkFetch(url, init);
  if (!standIns[origin]) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  return networkFetch(`${standIns[origin]}${pathname}${search}`, init);
};

if (process.env.TEST_TTY) for (const stream of [process.stdin, process.stderr]) stream.isTTY = true;

if (process.env.TEST_BANKR_KEY) {
  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(process.env.TEST_BANKR_KEY);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://api.bankr.bot/")) return realFetch(url, init);
    const { message } = JSON.parse(init.body);
    return new Response(JSON.stringify({ success: true, signature: await account.signMessage({ message }), signer: account.address }));
  };
}
