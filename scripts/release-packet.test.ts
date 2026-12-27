import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "town-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The test runs Git from the same toolchain as the verifier.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const file = (name: string, contents: string) => writeFileSync(join(root, "db/migrations", name), contents);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(root, "scripts/release-packet.ts"), ...args], {
    cwd: tmpdir(), encoding: "utf8",
  });
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "db/migrations"), { recursive: true });
  cpSync(join(import.meta.dirname, "release-packet.ts"), join(root, "scripts/release-packet.ts"));
  const planPath = join(root, "scripts/release-plan.ts");
  const writePlan = (overrides = {}) => writeFileSync(planPath, `export const gateNames = ["smoke"];\nexport const plan = ${JSON.stringify({
    version: "v1.3.0", previous: "v1.2.0", summary: "Test release", platform: "1.0.5", pestilence: "1.3.0", scarab: "1.1.0",
    migrations: [{ file: "003_workspace_sessions.sql", target: "Test database", change: "Test", apply: "Test", rollback: "Test" }],
    config: ["Configure"], order: ["Deploy"], rollback: ["Restore"], gates: { smoke: "Verify ingress" }, limits: ["Test only"],
    ...overrides,
  })};\n`);
  writePlan();
  git("init");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgSign", "false");
  file("001_accounts.sql", "SELECT 1;\n");
  git("add", ".");
  git("commit", "-qm", "baseline");
  git("tag", "v1.2.0");
  file("003_workspace_sessions.sql", "SELECT 3;\n");
  git("add", ".");
  git("commit", "-qm", "release");
  git("tag", "-am", "release", "v1.3.0");
  return { file, git, run, writePlan };
}

test("renders a stable packet without passing deployment gates", (t) => {
  const { run } = fixture(t);
  const first = run("render", "v1.3.0");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(run("render", "v1.3.0").stdout, first.stdout);
  assert.match(first.stdout, /Deployment gates are \*\*unverified\*\*/);
  assert.match(first.stdout, /- \[ \] \*\*smoke:\*\*/);
});

test("rejects an unlisted migration even if it is untracked", (t) => {
  const { file, run } = fixture(t);
  file("004_unlisted.sql", "SELECT 4;\n");
  const result = run("verify");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /List every new migration/);
});

test("protects migrations from both the previous and current release tags", (t) => {
  const { file, run } = fixture(t);
  file("001_accounts.sql", "SELECT 0;\n");
  assert.match(run("verify").stderr, /Do not edit or remove a released migration: db\/migrations\/001/);
  file("001_accounts.sql", "SELECT 1;\n");
  file("003_workspace_sessions.sql", "SELECT 9;\n");
  assert.match(run("verify").stderr, /Do not edit or remove a released migration: db\/migrations\/003/);
});

test("rejects a mismatched tag or a tag that does not point to HEAD", (t) => {
  const { git, run } = fixture(t);
  assert.match(run("render", "v1.3.1").stderr, /Expected tag v1.3.0 at HEAD/);
  git("commit", "--allow-empty", "-qm", "after release");
  assert.match(run("render", "v1.3.0").stderr, /Expected tag v1.3.0 at HEAD/);
});

test("rejects dirty tagged renders while permitting a working-tree draft", (t) => {
  const { file, run, writePlan } = fixture(t);
  file("004_unlisted.sql", "SELECT 4;\n");
  assert.match(run("render", "v1.3.0").stderr, /must match tag v1.3.0/);
  writePlan({ migrations: ["003_workspace_sessions.sql", "004_unlisted.sql"].map((name) => ({
    file: name, target: "Test", change: "Test", apply: "Test", rollback: "Test",
  })) });
  assert.match(run("render").stdout, /Working-tree draft/);
  assert.match(run("render", "v1.3.0").stderr, /must match tag v1.3.0/);
});

test("rejects missing evidence checks and invalid artifact versions", (t) => {
  const { run, writePlan } = fixture(t);
  writePlan({ gates: {} });
  assert.match(run("verify").stderr, /Missing deployment evidence check: smoke/);
  writePlan({ platform: "latest" });
  assert.match(run("verify").stderr, /Missing or invalid platform version/);
});

test("classifies stable and prerelease tags before the build", (t) => {
  const { run } = fixture(t);
  assert.equal(run("classify", "v1.3.0").stdout.trim(), "stable");
  assert.equal(run("classify", "v1.3.0-rc.1").stdout.trim(), "prerelease");
  for (const tag of ["v1.3.0+build-7", "v1.03.0", "v1.3.0-rc.01", "v1.3.0-"]) {
    assert.equal(run("classify", tag).status, 1, tag);
  }
});

test("rejects a stale baseline when a newer stable tag is reachable", (t) => {
  const { git, run } = fixture(t);
  git("tag", "v1.2.1", "v1.2.0");
  assert.match(run("verify").stderr, /Expected the latest prior stable tag v1.2.1/);
});

test("fails closed when the baseline tag is missing", (t) => {
  const { git, run } = fixture(t);
  git("tag", "-d", "v1.2.0");
  const result = run("verify");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refs\/tags\/v1.2.0/);
});
