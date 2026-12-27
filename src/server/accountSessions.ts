import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";
import type { Identity } from "../shared/types.ts";
import { AccountStoreUnavailable } from "./errors.ts";
import type { GitHubUser } from "./github.ts";

const SESSION_BYTES = 32;
const QUERY_TIMEOUT_MS = 3_000;

export interface WorkspaceSession {
  user: Identity;
  sessionId: string;
}

export interface AccountSessions {
  issueGitHub(user: GitHubUser): Promise<string | null>;
  verify(token: string): Promise<Identity | null>;
  verifyInTenant(token: string, tenantId: string): Promise<WorkspaceSession | null>;
  verifyWorkspaceSession(sessionId: string, tenantId: string): Promise<WorkspaceSession | null>;
  revoke(token: string): Promise<void>;
  ready(tenantId?: string): Promise<boolean>;
}

type Query = (sql: string, values: (string | number | Buffer | null)[]) => Promise<readonly Record<string, unknown>[]>;

export function connectAccountSessions(connectionString: string, ttlSeconds: number): AccountSessions {
  const pool = new Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: QUERY_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
  });
  // The pool can report errors on idle connections outside a request.
  pool.on("error", () => console.error("account database idle connection failed"));
  return new DatabaseAccountSessions(async (sql, values) => (await pool.query<Record<string, unknown>>(sql, values)).rows, ttlSeconds);
}

export class DatabaseAccountSessions implements AccountSessions {
  readonly #query: Query;
  readonly #ttlSeconds: number;

  constructor(query: Query, ttlSeconds: number) {
    this.#query = query;
    this.#ttlSeconds = ttlSeconds;
  }

  async issueGitHub(user: GitHubUser): Promise<string | null> {
    const token = randomBytes(SESSION_BYTES).toString("base64url");
    // Lock the user row so a concurrent disable can revoke every issued session.
    const rows = await this.#run(`
      WITH account AS (
        SELECT u.id FROM oauth_credentials AS c JOIN users AS u ON u.id = c.user_id
        WHERE c.provider = 'github' AND c.subject = $1 AND u.disabled_at IS NULL
        FOR SHARE OF u
      )
      INSERT INTO sessions (token_digest, user_id, expires_at, login, display_name)
      SELECT $2, id, statement_timestamp() + $3::double precision * interval '1 second', $4, $5 FROM account
      RETURNING user_id`, [String(user.id), tokenDigest(token), this.#ttlSeconds, user.login, user.name]);
    return rows.length === 1 ? token : null;
  }

  async verify(token: string): Promise<Identity | null> {
    const digest = digestIfValid(token);
    if (digest === null) return null;
    const [row] = await this.#run(
      "SELECT user_id, login, display_name FROM active_sessions WHERE token_digest = $1", [digest],
    );
    return toIdentity(row);
  }

  async verifyInTenant(token: string, tenantId: string): Promise<WorkspaceSession | null> {
    const digest = digestIfValid(token);
    return digest === null ? null : this.#findWorkspaceSession("token_digest", digest, tenantId);
  }

  async verifyWorkspaceSession(sessionId: string, tenantId: string): Promise<WorkspaceSession | null> {
    return this.#findWorkspaceSession("session_id", sessionId, tenantId);
  }

  async #findWorkspaceSession(
    key: "token_digest" | "session_id", value: Buffer | string, tenantId: string,
  ): Promise<WorkspaceSession | null> {
    const [row] = await this.#run(`
      SELECT s.user_id, s.login, s.display_name, s.session_id FROM active_sessions AS s
      JOIN active_memberships AS m ON m.user_id = s.user_id
      WHERE s.${key} = $1 AND m.tenant_id = $2`, [value, tenantId]);
    const user = toIdentity(row);
    return user !== null && typeof row?.session_id === "string" ? { user, sessionId: row.session_id } : null;
  }

  async revoke(token: string): Promise<void> {
    const digest = digestIfValid(token);
    if (digest !== null) await this.#run("DELETE FROM sessions WHERE token_digest = $1", [digest]);
  }

  async ready(tenantId?: string): Promise<boolean> {
    try {
      if (tenantId === undefined) {
        await this.#query("SELECT user_id, login FROM active_sessions LIMIT 0", []);
      } else {
        await this.#query(`SELECT s.user_id, s.login, s.session_id FROM active_sessions AS s
          JOIN active_memberships AS m ON m.user_id = s.user_id WHERE m.tenant_id = $1 LIMIT 0`, [tenantId]);
      }
      return true;
    } catch {
      return false;
    }
  }

  async #run(sql: string, values: Parameters<Query>[1]): ReturnType<Query> {
    try {
      return await this.#query(sql, values);
    } catch {
      console.error("account database query failed");
      throw new AccountStoreUnavailable();
    }
  }
}

function toIdentity(row: Record<string, unknown> | undefined): Identity | null {
  if (typeof row?.user_id !== "string" || typeof row.login !== "string") return null;
  return { ownerId: row.user_id, login: row.login, name: typeof row.display_name === "string" ? row.display_name : null };
}

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "ascii").digest();
}

function digestIfValid(token: string): Buffer | null {
  return /^[\w-]{43}$/u.test(token) ? tokenDigest(token) : null;
}
