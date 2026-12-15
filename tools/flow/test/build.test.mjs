import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { OUTFILE, bundle, toPrintableAscii, writeStagingPlugin } from "../build.mjs";
import { TARGET as PRODUCTION } from "../src/target.production.mjs";
import { TARGET as STAGING } from "../src/target.staging.mjs";

// Whole origins, since one target's host can end another's (test-engine.interkind.ai, engine.interkind.ai).
const originsOf = ({ engine, identity, mirror }) => [engine, identity, mirror].map((url) => `"${new URL(url).origin}`);

test("the skill's bundled script matches a fresh production build of src", async () => {
  assert.ok(readFileSync(OUTFILE, "utf8") === (await bundle("production")), "skills/…/scripts/interkind.mjs is stale. Run `npm run build` in tools/flow.");
});

test("each build holds only its own target's addresses, and only staging takes an engine from the environment", async () => {
  const builds = { production: await bundle("production"), staging: await bundle("staging") };
  for (const host of originsOf(PRODUCTION)) assert.ok(builds.production.includes(host) && !builds.staging.includes(host), host);
  for (const host of originsOf(STAGING)) assert.ok(builds.staging.includes(host) && !builds.production.includes(host), host);
  // Production reads INTERKIND_AGENT_PRIVATE_KEY only when the signer file says so (cli.test.mjs).
  for (const variable of ["INTERKIND_ENGINE_URL", "INTERKIND_IDENTITY_URL"]) {
    assert.ok(!builds.production.includes(variable) && builds.staging.includes(variable), variable);
  }
});

test("the staging plugin installs beside production's under its own name, and says it's staging", async () => {
  const dir = await writeStagingPlugin(join(mkdtempSync(join(tmpdir(), "staging-plugin-")), "staging"));
  assert.equal(JSON.parse(readFileSync(join(dir, ".claude-plugin/plugin.json"), "utf8")).name, "interkind-staging");
  const skill = readFileSync(join(dir, "skills/flow/SKILL.md"), "utf8");
  const [, frontmatter] = skill.match(/^---\n([\s\S]*?)\n---\n/);
  assert.equal(parse(frontmatter, { strict: true }).name, "flow");
  assert.match(skill, /\n---\n\n> \*\*Staging build\.\*\*/);
  assert.equal(readFileSync(join(dir, "skills/flow/scripts/interkind.mjs"), "utf8"), await bundle("staging"));
  assert.match(readFileSync(join(dir, "skills/flow/scripts/interkind.mjs"), "utf8"), /^[\t\n\r\x20-\x7E]*$/);
});

test("the skill's bundled script is printable ASCII, so no scanner finds hidden characters in it", () => {
  const hidden = [...readFileSync(OUTFILE, "utf8").matchAll(/[^\t\n\r\x20-\x7E]/gu)].map(([char]) => `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
  assert.deepEqual(hidden, [], "Run `npm run build` in tools/flow.");
});

test("toPrintableAscii escapes a string's characters without changing its value", () => {
  const source = '"\x19Ethereum Signed Message:\\n 2^(𝑊−1) (x, y, z) ∋ é"';
  const escaped = toPrintableAscii(source);
  assert.match(escaped, /^[\t\n\r\x20-\x7E]*$/);
  assert.equal(runInNewContext(escaped), runInNewContext(source));
});

test("toPrintableAscii escapes a regular expression's characters without changing what it matches", () => {
  for (const flags of ["", "u"]) {
    assert.ok(new RegExp(toPrintableAscii("^\x19𝑊∋$"), flags).test("\x19𝑊∋"), `flags "${flags}"`);
  }
});
