import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

// Installers such as `npx skills` parse SKILL.md's frontmatter as strict YAML and skip the skill on any error.
test("SKILL.md's frontmatter is valid YAML that meets the Agent Skills spec", () => {
  const text = readFileSync(new URL("../../../skills/flow/SKILL.md", import.meta.url), "utf8");
  const [, frontmatter] = text.match(/^---\n([\s\S]*?)\n---\n/) ?? [];
  assert.ok(frontmatter, "SKILL.md has no frontmatter");
  const meta = parse(frontmatter, { strict: true, uniqueKeys: true });
  assert.equal(meta.name, "flow");
  assert.match(meta.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(typeof meta.description === "string" && meta.description.length > 0 && meta.description.length <= 1024);
  assert.ok(typeof meta.compatibility === "string" && meta.compatibility.length <= 500);
});
