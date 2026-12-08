import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OUTFILE } from "../build.mjs";

const run = (args, env) => spawnSync(process.execPath, [OUTFILE, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });

test("a Bankr login the script hasn't used here before waits for the user's go-ahead", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const { status, stderr } = run(["whoami"], { HOME: home, BANKR_API_KEY: "bk_test", INTERKIND_AGENT_STATE_DIR: join(home, "state") });
  assert.equal(status, 1);
  assert.match(JSON.parse(stderr).error, /--use-bankr/);
});

test("with no Bankr login, the script says so", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const { status, stderr } = run(["whoami"], { HOME: home, INTERKIND_AGENT_STATE_DIR: join(home, "state") });
  assert.equal(status, 1);
  assert.match(JSON.parse(stderr).error, /No Bankr login found/);
});

test("webhook refuses a URL that isn't https before it signs in", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const { status, stderr } = run(["webhook", "http://agents.example.com/hook"], { HOME: home, INTERKIND_AGENT_STATE_DIR: join(home, "state") });
  assert.equal(status, 1);
  assert.match(JSON.parse(stderr).error, /https/);
});
