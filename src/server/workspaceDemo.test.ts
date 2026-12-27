import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import type { Server } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { exportPKCS8, exportSPKI, generateKeyPair } from "jose";
import { Pool } from "pg";
import { ApiError } from "../shared/errors.ts";
import type { Identity, Workspace } from "../shared/types.ts";
import { DatabaseAccountSessions } from "./accountSessions.ts";
import { createApp } from "./app.ts";
import { Assertions } from "./assertion.ts";
import { loadConfig } from "./config.ts";
import { HANDOFF_PARAM } from "./edge.ts";
import { ControlPlaneClient, controlPlaneHealthy } from "./pestilence.ts";
import { fakeGitHub, TEST_PUBLIC_URL, TEST_USER, testDeps } from "./test-support.ts";

const dir = process.env.TOWN_DEMO_DIR;
const tenant = "11111111-1111-4111-8111-111111111111";
const owner = "22222222-2222-4222-8222-222222222222";
const audience = "pestilence-accounts-api";
const suffix = "workspaces.test";

async function listener(t: TestContext, server: Server): Promise<number> {
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

function start(t: TestContext, binary: string, args: string[], env: NodeJS.ProcessEnv): void {
  const child = spawn(binary, args, { env, stdio: "inherit" });
  child.on("error", () => t.diagnostic(`Could not start ${binary}`));
  t.after(async () => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    child.kill();
    try { await exited; } finally { clearTimeout(timer); }
  });
}

async function waitFor(url: string, status: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: "manual" }).catch(() => null);
    await response?.body?.cancel();
    if (response?.status === status) return;
    await delay(50);
  }
  assert.fail(`Expected HTTP ${status} from ${url}`);
}

function responseCookie(response: Response, name: string): string {
  const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  assert.ok(header !== undefined, `missing ${name} cookie`);
  assert.ok(/; Secure(?:;|$)/iu.test(header) && !/; Domain=/iu.test(header));
  return header.split(";", 1)[0] ?? "";
}

// Node fetch replaces Host with the loopback address. Forward the browser's host verbatim.
function ingressRequest(url: string, host: string, cookie?: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    get(url, { headers: { host, ...(cookie ? { cookie } : {}) }, signal: AbortSignal.timeout(3000) }, (res) => {
      const headers = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        headers.append(res.rawHeaders[i] ?? "", res.rawHeaders[i + 1] ?? "");
      }
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve(new Response(body, { status: res.statusCode ?? 500, headers })));
    }).on("error", reject);
  });
}

async function startPestilence(t: TestContext, work: string, database: string) {
  let kubeRequests = 0;
  const kubePort = await listener(t, createServer((_request, response) => {
    kubeRequests += 1;
    response.writeHead(503).end();
  }).listen(0, "127.0.0.1"));
  t.after(() => assert.equal(kubeRequests, 0, "the API demo must not depend on Kubernetes"));
  const kubeconfig = join(work, "kubeconfig");
  await writeFile(kubeconfig, JSON.stringify({
    apiVersion: "v1", kind: "Config", "current-context": "demo",
    clusters: [{ name: "demo", cluster: { server: `http://127.0.0.1:${kubePort}` } }],
    contexts: [{ name: "demo", context: { cluster: "demo", user: "demo" } }],
    users: [{ name: "demo", user: {} }],
  }));
  const userKey = await generateKeyPair("EdDSA", { extractable: true });
  const serviceKey = await generateKeyPair("EdDSA", { extractable: true });
  const publicKey = join(work, "user.pub");
  const servicePublicKey = join(work, "revocation.pub");
  await writeFile(publicKey, await exportSPKI(userKey.publicKey));
  await writeFile(servicePublicKey, await exportSPKI(serviceKey.publicKey));
  const port = await freePort();
  const api = `http://127.0.0.1:${port}`;
  start(t, process.env.PESTILENCE_BIN ?? "", [
    `-addr=127.0.0.1:${port}`, `-kubeconfig=${kubeconfig}`, `-hostname-suffix=${suffix}`,
    "-interval=24h", "-town-accounts", `-assertion-audience=${audience}`,
    `-assertion-pubkey=${publicKey}`, `-town-revocation-pubkey=${servicePublicKey}`,
  ], { PESTILENCE_POSTGRES_URL: database });
  await waitFor(`${api}/healthz`, 200);
  return { api, publicKey, assertions: await Assertions.fromPem(await exportPKCS8(userKey.privateKey), audience, 120) };
}

async function startIngress(t: TestContext, work: string, townPort: number, publicKey: string) {
  let forwarded = 0;
  const backend = await listener(t, createServer((request, response) => {
    forwarded += 1;
    const assertion = request.headers["x-scarab-assertion"];
    const host = request.headers.host;
    if (typeof assertion !== "string" || host === undefined) { response.writeHead(401).end(); return; }
    const verified = spawnSync(process.env.SCARAB_VERIFY_BIN ?? "", ["-key", publicKey, "-audience", host], {
      input: assertion, timeout: 3000, encoding: "utf8",
    });
    const admitted = verified.status === 0 && verified.stdout.trim() === `accepted: subject=${owner} audience=${host}`
      && request.headers["x-auth-user"] === owner;
    response.writeHead(admitted ? 200 : 401).end(admitted ? request.url : "");
  }).listen(0, "127.0.0.1"));
  const dynamic = join(work, "traefik.yml");
  await writeFile(dynamic, `http:
  routers:
    workspace:
      rule: 'PathPrefix(\x60/\x60)'
      service: workspace
      middlewares: [strip-untrusted-user, security-headers, forwardauth]
  middlewares:
    strip-untrusted-user:
      headers:
        customRequestHeaders: { X-Auth-User: '', X-Scarab-Assertion: '' }
    security-headers:
      headers:
        contentTypeNosniff: true
    forwardauth:
      forwardAuth:
        address: http://127.0.0.1:${townPort}/authz
        trustForwardHeader: true
        authResponseHeaders: [X-Auth-User, X-Scarab-Assertion]
  services:
    workspace:
      loadBalancer:
        servers: [{ url: 'http://127.0.0.1:${backend}' }]
`);
  const port = await freePort();
  const staticConfig = join(work, "traefik-static.yml");
  await writeFile(staticConfig, JSON.stringify({
    entryPoints: { web: { address: `127.0.0.1:${port}` } },
    providers: { file: { filename: dynamic } },
    global: { checkNewVersion: false, sendAnonymousUsage: false },
  }));
  start(t, process.env.TRAEFIK_BIN ?? "", [`--configFile=${staticConfig}`], { HOME: work });
  await waitFor(`http://127.0.0.1:${port}/`, 302);
  return { url: `http://127.0.0.1:${port}`, forwarded: () => forwarded };
}

test("account workspace demo with Pestilence v1.3.0, PostgreSQL and Traefik", {
  skip: dir === undefined && "run scripts/workspace-demo.sh to start disposable dependencies",
  timeout: 30_000,
}, async (t) => {
  assert.ok(dir);
  const port = Number(process.env.TOWN_DEMO_PG_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65_535);
  const database = (role: string, name: string) => `postgresql://${role}@127.0.0.1:${port}/${name}?sslmode=disable`;
  const admin = new Pool({ connectionString: database("demo_admin", "town") });
  const runtime = new Pool({ connectionString: database("town_runtime", "town") });
  const store = new Pool({ connectionString: database("pestilence_runtime", "pestilence") });
  t.after(async () => { await Promise.all([admin.end(), runtime.end(), store.end()]); });
  await admin.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1, 'Demo')", [tenant]);
  await admin.query("INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')", [tenant, owner]);
  await admin.query("INSERT INTO oauth_credentials (provider, subject, user_id) VALUES ('github', $1, $2)", [String(TEST_USER.id), owner]);

  const { api, publicKey, assertions } = await startPestilence(t, dir, database("pestilence_runtime", "pestilence"));
  const deps = await testDeps({ github: fakeGitHub() });
  const config = loadConfig({
    TOWN_AUTH_MODE: "accounts", TOWN_WORKSPACE_TENANT_ID: tenant, PESTILENCE_URL: api,
    TOWN_URL: TEST_PUBLIC_URL, ASSERTION_AUDIENCE: audience, GITHUB_CLIENT_ID: "demo", GITHUB_CLIENT_SECRET: "demo",
    SESSION_SECRET: deps.config.sessionSecret, DATABASE_URL: database("town_runtime", "town"),
  });
  const app = createApp({
    ...deps, config, assertions,
    accountSessions: new DatabaseAccountSessions(async (sql, values) => (await runtime.query<Record<string, unknown>>(sql, values)).rows,
      config.sessionTtlSeconds),
    controlPlaneFor: (assertion) => new ControlPlaneClient(api, assertion), healthy: () => controlPlaneHealthy(api),
  });
  const townPort = await listener(t, serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }));
  const ingress = await startIngress(t, dir, townPort, publicKey);
  const town = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${townPort}${path}`, { ...init, redirect: "manual" });

  assert.equal((await town("/readyz")).status, 200);
  const login = await town("/auth/login");
  const state = new URL(login.headers.get("location") ?? "").searchParams.get("state");
  assert.ok(state);
  const callback = await town(`/auth/callback?code=demo&state=${state}`, {
    headers: { cookie: responseCookie(login, "__Host-town_oauth_state") },
  });
  const cookie = responseCookie(callback, "__Host-town_account_session");
  const identity = await (await town("/api/me", { headers: { cookie } })).json() as { user: Identity };
  assert.equal(identity.user.ownerId, owner);
  const create = await town("/api/workspaces", { method: "POST", headers: { cookie, origin: TEST_PUBLIC_URL } });
  assert.equal(create.status, 201);
  const workspace = await create.json() as Workspace;
  assert.equal(workspace.tenantId, tenant);
  assert.equal(workspace.ownerId, owner);
  assert.equal(workspace.stopRequested, false);
  assert.equal(workspace.state, "PROVISIONING");
  const list = await town("/api/workspaces", { headers: { cookie } });
  assert.deepEqual(await list.json(), { workspaces: [workspace] });
  t.diagnostic("Provisioned account signed in; real Pestilence created and listed a tenant workspace.");

  const edge = (path: string, edgeCookie?: string) => ingressRequest(ingress.url + path, workspace.hostname, edgeCookie);
  const path = "/view?theme=dark";
  const first = await edge(path);
  assert.equal(first.status, 302);
  const open = new URL(first.headers.get("location") ?? "");
  assert.equal(open.origin, TEST_PUBLIC_URL);
  const openWorkspace = () => town(open.pathname + open.search, { headers: { cookie } });
  const notRunning = await openWorkspace();
  assert.equal(notRunning.status, 302);
  assert.equal(new URL(notRunning.headers.get("location") ?? "").origin, TEST_PUBLIC_URL);
  assert.equal(ingress.forwarded(), 0);

  // Replace Kubernetes reconciliation only. The real API still reads and authorises the row.
  const transition = await store.query("UPDATE workspaces SET state = 'RUNNING' WHERE id = $1 AND state = 'PROVISIONING'", [workspace.id]);
  assert.equal(transition.rowCount, 1);
  const unrelated = "33333333-3333-4333-8333-333333333333";
  for (const [user, selectedTenant] of [[owner, unrelated], [unrelated, tenant]] as const) {
    const client = new ControlPlaneClient(api, await assertions.mint(user, selectedTenant));
    assert.deepEqual(await client.list(), []);
    await assert.rejects(client.authorize(workspace.hostname), (err) => err instanceof ApiError && err.status === 404);
  }
  const legacyAudience = await assertions.mintFor(owner, "pestilence-api", tenant);
  await assert.rejects(new ControlPlaneClient(api, legacyAudience).list(), (err) => err instanceof ApiError && err.status === 401);
  const handoff = new URL((await openWorkspace()).headers.get("location") ?? "");
  assert.equal(handoff.hostname, workspace.hostname);
  assert.ok(handoff.searchParams.has(HANDOFF_PARAM));
  const exchange = await edge(handoff.pathname + handoff.search);
  assert.equal(exchange.status, 302);
  assert.equal(exchange.headers.get("location"), `https://${workspace.hostname}${path}`);
  const grant = responseCookie(exchange, "__Host-town_account_edge");
  const admitted = await edge(path, grant);
  assert.equal(admitted.status, 200);
  assert.equal(await admitted.text(), path);
  assert.equal(ingress.forwarded(), 1);
  t.diagnostic("Traefik passed the handoff and host cookie; the backend ran Scarab's verifier on Town's assertion.");

  await admin.query("UPDATE memberships SET revoked_at = now() WHERE tenant_id = $1", [tenant]);
  assert.equal((await edge(path, grant)).status, 403);
  assert.equal((await town("/api/workspaces", { headers: { cookie } })).status, 403);
  assert.equal((await town("/api/me", { headers: { cookie } })).status, 200);
  assert.equal(ingress.forwarded(), 1);
  await admin.query("UPDATE memberships SET revoked_at = NULL WHERE tenant_id = $1", [tenant]);
  assert.equal((await edge(path, grant)).status, 200);
  assert.equal((await town("/auth/logout", { method: "POST", headers: { cookie, origin: TEST_PUBLIC_URL } })).status, 303);
  assert.equal((await town("/api/me", { headers: { cookie } })).status, 401);
  assert.equal((await edge(path, grant)).status, 403);
  assert.equal(ingress.forwarded(), 2);
  t.diagnostic("Membership loss and sign-out denied new requests before the backend.");
});
