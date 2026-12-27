import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { jwtVerify } from "jose";
import { ACCOUNT_EDGE_COOKIE } from "./accountEdge.ts";
import { DatabaseAccountSessions } from "./accountSessions.ts";
import { createApp } from "./app.ts";
import { COOKIE_ACCOUNT_SESSION, COOKIE_EDGE, COOKIE_STATE, cookieName } from "./cookies.ts";
import { HANDOFF_PARAM, HEADER_ASSERTION } from "./edge.ts";
import { fakeControlPlane, fakeGitHub, sessionCookie, TEST_PUBLIC_URL, TEST_USER, testDeps, testKeys, TEST_WORKSPACE } from "./test-support.ts";

const USER_ID = "00000000-0000-4000-8000-000000000007";
const TENANT_ID = "00000000-0000-4000-8000-000000000012";
const OTHER_TENANT_ID = "00000000-0000-4000-8000-000000000013";
const WORKSPACE_AUDIENCE = "pestilence-accounts-api";
const STATE_COOKIE = cookieName(COOKIE_STATE, true);
const ACCOUNT_COOKIE = cookieName(COOKIE_ACCOUNT_SESSION, true);
const CALLBACK = "/auth/callback?code=abc&state=known";

type TestAccountTask = (database: PGlite, sessions: DatabaseAccountSessions) => Promise<void>;

async function withAccounts(run: TestAccountTask, beforeWorkspaceMigration?: TestAccountTask): Promise<void> {
  const database = new PGlite();
  try {
    const migrate = async (file: string) => {
      await database.exec(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
    };
    await migrate("001_accounts.sql");
    await migrate("002_github_sessions.sql");
    const sessions = new DatabaseAccountSessions(async (sql, values) => (await database.query<Record<string, unknown>>(sql, values)).rows, 600);
    await beforeWorkspaceMigration?.(database, sessions);
    await migrate("003_workspace_sessions.sql");
    await run(database, sessions);
  } finally {
    await database.close();
  }
}

async function provision(database: PGlite): Promise<void> {
  await database.query("INSERT INTO users (id) VALUES ($1)", [USER_ID]);
  await database.query("INSERT INTO oauth_credentials VALUES ('github', $1, $2)", [String(TEST_USER.id), USER_ID]);
}

function accountCookie(response: Response): string | undefined {
  return response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${ACCOUNT_COOKIE}=`));
}

test("account database constraints hold after the migrations", async () => {
  await withAccounts(async (database, sessions) => {
    assert.ok(await sessions.ready());
    await database.exec(await readFile(new URL("../../db/tests/accounts.sql", import.meta.url), "utf8"));
  });
});

test("the workspace migration preserves active sign-in preview sessions", async () => {
  let token: string | null = null;
  await withAccounts(async (_database, sessions) => {
    assert.ok(token);
    const session = await sessions.verifyInTenant(token, TENANT_ID);
    assert.ok(session);
    assert.notEqual(session.sessionId, token);
    assert.deepEqual(await sessions.verifyWorkspaceSession(session.sessionId, TENANT_ID), session);
  }, async (database, sessions) => {
    await provision(database);
    await database.query("INSERT INTO tenants (id, name) VALUES ($1, 'Personal')", [TENANT_ID]);
    await database.query("INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')", [TENANT_ID, USER_ID]);
    token = await sessions.issueGitHub(TEST_USER);
  });
});

test("an unavailable account database fails closed without exposing connection details", async () => {
  const sessions = new DatabaseAccountSessions(() => Promise.reject(new Error("private connection details")), 600);
  const deps = await testDeps();
  const app = createApp({ ...deps, accountSessions: sessions });
  assert.equal((await app.request("/readyz")).status, 503);
  const cookie = `${ACCOUNT_COOKIE}=${"a".repeat(43)}`;
  const response = await app.request("/api/me", { headers: { cookie } });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: "unavailable", message: "account store unavailable" } });
  assert.deepEqual(deps.assertionsUsed, []);
});

test("account preview signs in a provisioned GitHub identity and revokes its opaque session on logout", async () => {
  await withAccounts(async (database, accountSessions) => {
    await provision(database);
    const github = fakeGitHub({ membership: "none", user: { ...TEST_USER, login: "renamed" } });
    github.orgMembership = () => { throw new Error("account preview must not check GitHub org membership"); };
    const deps = await testDeps({ github });
    const app = createApp({ ...deps, accountSessions });
    const response = await app.request(CALLBACK, { headers: { cookie: `${STATE_COOKIE}=known` } });
    assert.equal(response.headers.get("location"), TEST_PUBLIC_URL);
    const setCookie = accountCookie(response);
    assert.ok(setCookie);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Lax/i);
    const cookie = setCookie.split(";", 1)[0] ?? "";
    const token = cookie.slice(ACCOUNT_COOKIE.length + 1);
    assert.equal(Buffer.from(token, "base64url").length, 32);
    const hash = createHash("sha256").update(token, "ascii").digest("hex");
    assert.deepEqual((await database.query("SELECT encode(token_digest, 'hex') AS digest FROM sessions")).rows, [{ digest: hash }]);
    const me = await app.request("/api/me", { headers: { cookie } });
    assert.deepEqual(await me.json(), {
      user: { ownerId: USER_ID, login: "renamed", name: TEST_USER.name, accountPreview: true },
    });
    assert.equal((await app.request("/api/me", { headers: { cookie: await sessionCookie(deps) } })).status, 401);
    assert.equal((await app.request("/api/workspaces", { headers: { cookie } })).status, 404);
    assert.equal((await app.request("/authz", { headers: { cookie } })).status, 503);
    assert.deepEqual(deps.assertionsUsed, []);

    const logout = (origin: string) => app.request("/auth/logout", { method: "POST", headers: { cookie, origin } });
    assert.equal((await logout("https://workspace.test")).status, 403);
    assert.ok(await accountSessions.verify(token));
    assert.equal((await logout(TEST_PUBLIC_URL)).status, 303);
    assert.equal((await app.request("/api/me", { headers: { cookie } })).status, 401);
  });
});

test("account preview rejects unknown or disabled users without creating accounts or sessions", async () => {
  await withAccounts(async (database, accountSessions) => {
    const app = createApp({ ...await testDeps(), accountSessions });
    const signIn = () => app.request(CALLBACK, { headers: { cookie: `${STATE_COOKIE}=known` } });
    const unknown = await signIn();
    assert.equal(unknown.headers.get("location"), `${TEST_PUBLIC_URL}/?auth_error=account_not_provisioned`);
    assert.equal(accountCookie(unknown), undefined);
    assert.deepEqual((await database.query("SELECT id FROM users")).rows, []);

    await provision(database);
    const token = await accountSessions.issueGitHub(TEST_USER);
    assert.ok(token);
    await database.query("UPDATE users SET disabled_at = now() WHERE id = $1", [USER_ID]);
    assert.equal(await accountSessions.verify(token), null);
    const disabled = await signIn();
    assert.equal(disabled.headers.get("location"), unknown.headers.get("location"));
    assert.equal(accountCookie(disabled), undefined);
    assert.equal((await database.query("SELECT user_id FROM sessions")).rows.length, 1);
  });
});

test("a workspace assertion binds a provisioned session to the configured active membership", async () => {
  await withAccounts(async (database, accountSessions) => {
    await provision(database);
    await database.query("INSERT INTO tenants (id, name) VALUES ($1, 'Personal'), ($2, 'Other')", [TENANT_ID, OTHER_TENANT_ID]);
    await database.query("INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')", [OTHER_TENANT_ID, USER_ID]);
    const real = await testKeys(WORKSPACE_AUDIENCE);
    const workspace = { ...TEST_WORKSPACE, ownerId: USER_ID, tenantId: TENANT_ID, stopRequested: false };
    const controlPlane = fakeControlPlane({ list: () => Promise.resolve([workspace]), create: () => Promise.resolve(workspace) });
    const deps = await testDeps({ controlPlane });
    const config = { ...deps.config, workspaceTenantId: TENANT_ID };
    const app = createApp({ ...deps, config, assertions: real.assertions, accountSessions });
    assert.equal((await app.request("/readyz")).status, 200);
    const unavailable = createApp({ ...deps, config, accountSessions, healthy: () => Promise.resolve(false) });
    assert.equal((await unavailable.request("/readyz")).status, 503);
    const token = await accountSessions.issueGitHub(TEST_USER);
    assert.ok(token);
    const cookie = `${ACCOUNT_COOKIE}=${token}`;
    const list = () => app.request("/api/workspaces", { headers: { cookie } });
    assert.equal((await list()).status, 403);
    assert.equal((await app.request("/api/workspaces", { headers: { cookie: await sessionCookie(deps) } })).status, 401);
    assert.deepEqual(deps.assertionsUsed, []);

    await database.query("INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')", [TENANT_ID, USER_ID]);
    const res = await list();
    assert.deepEqual(await res.json(), { workspaces: [workspace] });
    const create = (origin: string) => app.request("/api/workspaces", { method: "POST", headers: { cookie, origin } });
    assert.equal((await create("https://workspace.test")).status, 403);
    assert.equal((await create(TEST_PUBLIC_URL)).status, 201);
    assert.equal(deps.assertionsUsed.length, 2);
    for (const assertion of deps.assertionsUsed) {
      const { payload } = await jwtVerify(assertion, real.publicKey, {
        algorithms: ["EdDSA"], issuer: "town", audience: WORKSPACE_AUDIENCE,
      });
      assert.equal(payload.sub, USER_ID);
      assert.equal(payload.tenant_id, TENANT_ID);
    }
    assert.equal((await app.request("/authz", { headers: { "x-forwarded-host": workspace.hostname } })).status, 302);

    await database.query("UPDATE memberships SET revoked_at = now() WHERE tenant_id = $1", [TENANT_ID]);
    assert.equal((await list()).status, 403);
    assert.equal((await app.request("/api/me", { headers: { cookie } })).status, 200);
    assert.equal(deps.assertionsUsed.length, 2);
  });
});

test("workspace handoff, host grant and bridge assertion stay bound to an active account session", async () => {
  await withAccounts(async (database, accountSessions) => {
    await provision(database);
    await database.query("INSERT INTO tenants (id, name) VALUES ($1, 'Personal')", [TENANT_ID]);
    await database.query("INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')", [TENANT_ID, USER_ID]);
    const host = TEST_WORKSPACE.hostname;
    const target = { user: USER_ID, tenantId: TENANT_ID, slug: TEST_WORKSPACE.slug, namespace: TEST_WORKSPACE.namespace };
    let authorised = target;
    const controlPlane = fakeControlPlane({ authorize: () => Promise.resolve(authorised) });
    const deps = await testDeps({ controlPlane });
    const app = createApp({ ...deps, config: { ...deps.config, workspaceTenantId: TENANT_ID }, accountSessions });
    const token = await accountSessions.issueGitHub(TEST_USER);
    assert.ok(token);
    const browserCookie = `${ACCOUNT_COOKIE}=${token}`;
    const open = (next = "/view?theme=dark") => app.request(
      `/workspaces/open?${new URLSearchParams({ host, next }).toString()}`, { headers: { cookie: browserCookie } },
    );
    const forward = (uri: string, cookie?: string, forwardedHost = host) => app.request("/authz", {
      headers: { "x-forwarded-host": forwardedHost, "x-forwarded-uri": uri, ...(cookie === undefined ? {} : { cookie }) },
    });
    const grantCookieName = cookieName(ACCOUNT_EDGE_COOKIE, true);
    const initial = await open();
    const redirect = new URL(initial.headers.get("location") ?? "");
    assert.equal(redirect.hostname, host);
    assert.equal(redirect.searchParams.get("theme"), "dark");
    const handoff = redirect.searchParams.get(HANDOFF_PARAM);
    assert.ok(handoff);
    assert.ok(!handoff.includes(token));
    assert.equal(await deps.edge.verify(handoff, host), null, "legacy key must not verify an account grant");
    assert.equal((await forward("/", `${grantCookieName}=${handoff}`)).status, 302);
    assert.equal((await forward(redirect.pathname + redirect.search, undefined, "other.example.com")).status, 403);
    const exchange = await forward(redirect.pathname + redirect.search);
    assert.equal(exchange.headers.get("location"), `https://${host}/view?theme=dark`);
    const cookieHeader = exchange.headers.getSetCookie().find((value) => value.startsWith(`${grantCookieName}=`));
    assert.ok(cookieHeader);
    assert.match(cookieHeader, /HttpOnly/i);
    assert.match(cookieHeader, /Secure/i);
    const cookie = cookieHeader.split(";", 1)[0];
    assert.ok(cookie);
    const allowed = await forward("/view", cookie);
    assert.equal(allowed.status, 200);
    const { payload } = await jwtVerify(allowed.headers.get(HEADER_ASSERTION) ?? "", deps.keys.publicKey, { audience: host });
    assert.equal(payload.sub, USER_ID);
    assert.equal(payload.tenant_id, TENANT_ID);

    authorised = { ...target, tenantId: OTHER_TENANT_ID };
    assert.equal((await forward("/view", cookie)).status, 403);
    authorised = target;
    await database.query("UPDATE memberships SET revoked_at = now() WHERE tenant_id = $1", [TENANT_ID]);
    assert.equal((await forward("/view", cookie)).status, 403);
    assert.equal((await open()).status, 403);
    await database.query("UPDATE memberships SET revoked_at = NULL WHERE tenant_id = $1", [TENANT_ID]);
    await accountSessions.revoke(token);
    assert.equal((await forward("/view", cookie)).status, 403);
    assert.equal((await forward(redirect.pathname + redirect.search)).status, 403);
    const legacyGrant = await deps.edge.issue("github#123", host);
    assert.equal((await forward("/", `${cookieName(COOKIE_EDGE, true)}=${legacyGrant}`)).status, 302);
  });
});

test("expired sessions fail and malformed cookies do not query PostgreSQL", async () => {
  await withAccounts(async (database, accountSessions) => {
    await provision(database);
    const token = await accountSessions.issueGitHub(TEST_USER);
    assert.ok(token);
    await database.exec("UPDATE sessions SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'");
    assert.equal(await accountSessions.verify(token), null);
  });
  const sessions = new DatabaseAccountSessions(() => { throw new Error("unexpected query"); }, 600);
  assert.equal(await sessions.verify("not-a-token"), null);
  await sessions.revoke("not-a-token");
});
