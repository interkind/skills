import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { OUTFILE, bundle, toPrintableAscii } from "../build.mjs";

test("the skill's bundled script matches a fresh build of src", async () => {
  assert.ok(readFileSync(OUTFILE, "utf8") === (await bundle()), "skills/…/scripts/interkind.mjs is stale. Run `npm run build` in tools/flow.");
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
