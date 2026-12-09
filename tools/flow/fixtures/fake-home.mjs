// Preloaded by the CLI tests (node --import). The script finds the user's home through os.userInfo(),
// which no environment variable moves, so the tests move it here. With TEST_BANKR_KEY set, Bankr's
// wallet API is answered by that key, so nothing leaves the machine. With TEST_TTY set, the script sees a
// terminal on stdin and stderr, as it does when the user runs it themselves.
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const real = os.userInfo;
os.userInfo = (...args) => ({ ...real(...args), homedir: process.env.TEST_HOME });
syncBuiltinESMExports();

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
