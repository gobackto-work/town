import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { ApiError } from "../shared/errors.ts";
import type { AccountSessions } from "./accountSessions.ts";
import { cookieName, overTLS } from "./cookies.ts";
import type { AppEnv, Deps } from "./deps.ts";
import { HANDOFF_PARAM, HEADER_ASSERTION, HEADER_USER, originalUri, workspaceHost } from "./edge.ts";
import type { ControlPlane } from "./pestilence.ts";

export const ACCOUNT_EDGE_COOKIE = "town_account_edge";

interface AccountEdge {
  deps: Deps;
  sessions: AccountSessions;
  tenantId: string;
}

export function registerAccountEdge(app: Hono<AppEnv>, edge: AccountEdge, gate: MiddlewareHandler<AppEnv>): void {
  app.all("/authz", (c) => authorise(c, edge));
  app.get("/workspaces/open", gate, (c) => open(c, edge));
}

async function open(c: Context<AppEnv>, { deps, tenantId }: AccountEdge): Promise<Response> {
  privateRedirect(c);
  const host = c.req.query("host")?.toLowerCase() ?? "";
  if (!validHost(host)) return c.redirect(`${deps.config.publicUrl}/?edge_error=malformed`);
  const owner = c.get("session").ownerId;
  if (!(await permits(c.get("controlPlane"), host, owner, tenantId))) {
    return c.redirect(`${deps.config.publicUrl}/?edge_error=forbidden`);
  }
  const next = workspaceURL(host, c.req.query("next"));
  next.searchParams.set(HANDOFF_PARAM, await deps.edge.issueAccount(c.get("workspaceSessionId"), tenantId, host, "handoff"));
  return c.redirect(next.href);
}

async function authorise(c: Context<AppEnv>, { deps, sessions, tenantId }: AccountEdge): Promise<Response> {
  privateRedirect(c);
  const host = workspaceHost(c);
  if (host === null || !validHost(host)) return c.text("invalid workspace host", 400);
  const secure = overTLS(deps.config.publicUrl);
  const name = cookieName(ACCOUNT_EDGE_COOKIE, secure);
  const next = workspaceURL(host, originalUri(c));
  const handoff = next.searchParams.get(HANDOFF_PARAM);
  const token = handoff ?? getCookie(c, name);
  if (token === undefined) return startHandoff(c, deps, host, next);
  const sessionId = await deps.edge.verifyAccount(token, tenantId, host, handoff === null ? "cookie" : "handoff");
  if (sessionId === null) return handoff === null
    ? startHandoff(c, deps, host, next)
    : c.text("workspace access denied", 403);
  const session = await sessions.verifyWorkspaceSession(sessionId, tenantId);
  // An authenticated grant with no current access must not redirect API requests to Town.
  if (session === null) return c.text("workspace access denied", 403);
  const owner = session.user.ownerId;
  const control = deps.controlPlaneFor(await deps.assertions.mint(owner, tenantId));
  if (!(await permits(control, host, owner, tenantId))) return c.text("workspace access denied", 403);
  if (handoff !== null) {
    setCookie(c, name, await deps.edge.issueAccount(session.sessionId, tenantId, host, "cookie"), {
      path: "/", httpOnly: true, secure, sameSite: "Lax", maxAge: deps.config.sessionTtlSeconds,
    });
    next.searchParams.delete(HANDOFF_PARAM);
    return c.redirect(next.href);
  }
  c.header(HEADER_USER, owner);
  c.header(HEADER_ASSERTION, await deps.assertions.mintFor(owner, host, tenantId));
  return c.body(null, 200);
}

function startHandoff(c: Context<AppEnv>, deps: Deps, host: string, next: URL): Response {
  const url = new URL("/workspaces/open", deps.config.publicUrl);
  url.searchParams.set("host", host);
  url.searchParams.set("next", next.pathname + next.search);
  return c.redirect(url.href);
}

async function permits(control: ControlPlane, host: string, owner: string, tenantId: string): Promise<boolean> {
  try {
    const result = await control.authorize(host);
    return result.user === owner && result.tenantId === tenantId;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return false;
    throw err;
  }
}

function validHost(host: string): boolean {
  const labels = host.split(".");
  return host.length <= 253 && labels.length >= 2 && labels.every((label) =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
  );
}

function workspaceURL(host: string, path: string | undefined): URL {
  const base = new URL(`https://${host}/`);
  if (path === undefined || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return base;
  const url = new URL(path, base);
  url.hash = "";
  return url.origin === base.origin ? url : base;
}

function privateRedirect(c: Context<AppEnv>): void {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
}
