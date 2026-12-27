import assert from "node:assert/strict";
import { test } from "node:test";
import { callbackUrl, loadConfig } from "./config.ts";

const REQUIRED_ENV: NodeJS.ProcessEnv = {
  GITHUB_CLIENT_ID: "client-id",
  GITHUB_CLIENT_SECRET: "client-secret",
  GITHUB_ORG: "gobackto-work",
  SESSION_SECRET: "s".repeat(40),
};

test("refuses to start without authentication configured", () => {
  // The load-bearing property: a town that cannot identify anyone is an unauthenticated
  // workspace-provisioning API, and the surest way never to deploy one is to make it
  // impossible to start.
  assert.throws(() => loadConfig({}), /refuses to start without authentication/);
});

test("names every missing variable at once, not one per attempt", () => {
  assert.throws(() => loadConfig({}), /GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_ORG, SESSION_SECRET/);
});

test("treats an empty variable as missing", () => {
  // An unset value in a manifest frequently arrives as an empty string.
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, SESSION_SECRET: "" }), /SESSION_SECRET/);
});

test("defaults everything that is not authentication", () => {
  const config = loadConfig(REQUIRED_ENV);
  assert.equal(config.port, 8080);
  assert.equal(config.staticDir, "dist/client");
  assert.equal(config.publicUrl, "https://town.gobackto.work");
  assert.match(config.controlPlaneUrl, /^http/);
  assert.equal(config.sessionTtlSeconds, 12 * 60 * 60);
  assert.equal(config.assertion.audience, "pestilence-api");
  assert.equal(config.assertion.ttlSeconds, 120);
  assert.equal(config.assertion.keyFile, "/var/run/town/assertion-key.pem");
});

test("accounts mode requires its own database instead of a GitHub organisation", () => {
  const env = { ...REQUIRED_ENV, TOWN_AUTH_MODE: "accounts", GITHUB_ORG: "", DATABASE_URL: "postgresql://db/town" };
  assert.equal(loadConfig(env).accountDatabaseUrl, env.DATABASE_URL);
  assert.throws(() => loadConfig({ ...env, DATABASE_URL: "" }), /DATABASE_URL/);
  assert.equal(loadConfig({ ...REQUIRED_ENV, DATABASE_URL: env.DATABASE_URL }).accountDatabaseUrl, undefined);
  assert.throws(() => loadConfig({ ...env, TOWN_AUTH_MODE: "unknown" }), /TOWN_AUTH_MODE/);
});

test("account workspace access requires an explicit tenant and a non-legacy assertion audience", () => {
  const tenant = "00000000-0000-4000-8000-000000000012";
  const env = { ...REQUIRED_ENV, TOWN_AUTH_MODE: "accounts", DATABASE_URL: "postgresql://db/town",
    TOWN_WORKSPACE_TENANT_ID: tenant, ASSERTION_AUDIENCE: "pestilence-accounts-api" };
  assert.throws(() => loadConfig(env), /PESTILENCE_URL/);
  const config = loadConfig({ ...env, PESTILENCE_URL: "https://accounts-api.test" });
  assert.equal(config.workspaceTenantId, tenant);
  assert.equal(config.controlPlaneUrl, "https://accounts-api.test");
  assert.throws(() => loadConfig({ ...env, PESTILENCE_URL: " " }), /PESTILENCE_URL/);
  assert.throws(() => loadConfig({ ...env, TOWN_AUTH_MODE: "legacy" }), /TOWN_AUTH_MODE=accounts/);
  assert.throws(() => loadConfig({ ...env, TOWN_WORKSPACE_TENANT_ID: "Personal" }), /UUID/);
  assert.throws(() => loadConfig({ ...env, ASSERTION_AUDIENCE: "pestilence-api" }), /pestilence-accounts-api/);
  assert.throws(() => loadConfig({ ...env, ASSERTION_TTL_SECONDS: "121" }), /120 seconds/);
});

test("org names are normalised, because GitHub's are case-insensitive", () => {
  // Comparing two casings of the same org is a bug waiting to happen.
  assert.equal(loadConfig({ ...REQUIRED_ENV, GITHUB_ORG: "GoBackTo-Work" }).github.org, "gobackto-work");
});

test("a trailing slash on the public URL does not double up in the callback", () => {
  const config = loadConfig({ ...REQUIRED_ENV, TOWN_URL: "https://town.test/" });
  assert.equal(callbackUrl(config), "https://town.test/auth/callback");
});

test("the callback URL is what must be registered on the GitHub app", () => {
  assert.equal(callbackUrl(loadConfig(REQUIRED_ENV)), "https://town.gobackto.work/auth/callback");
});

test("PORT is honoured, and a blank one means the default rather than zero", () => {
  assert.equal(loadConfig({ ...REQUIRED_ENV, PORT: "3000" }).port, 3000);
  assert.equal(loadConfig({ ...REQUIRED_ENV, PORT: "" }).port, 8080);
});

test("an unparseable PORT stops the process instead of picking another port", () => {
  for (const bad of ["abc", "0", "-1", "70000", "80.5"]) {
    assert.throws(() => loadConfig({ ...REQUIRED_ENV, PORT: bad }), /PORT must be an integer/);
  }
});

test("an unparseable TTL is refused rather than defaulted", () => {
  for (const bad of ["abc", "0", "-5"]) {
    assert.throws(() => loadConfig({ ...REQUIRED_ENV, SESSION_TTL_SECONDS: bad }), /SESSION_TTL_SECONDS/);
    assert.throws(() => loadConfig({ ...REQUIRED_ENV, ASSERTION_TTL_SECONDS: bad }), /ASSERTION_TTL_SECONDS/);
  }
});
