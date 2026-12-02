import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OUTFILE, bundle } from "../build.mjs";

test("the skill's bundled script matches a fresh build of src", async () => {
  const { outputFiles } = await bundle({ write: false, outfile: OUTFILE });
  assert.ok(readFileSync(OUTFILE, "utf8") === outputFiles[0].text, "skills/…/scripts/interkind.mjs is stale. Run `npm run build` in tools/flow.");
});
