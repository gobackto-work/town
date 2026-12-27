# Account store

Town uses this PostgreSQL schema in the accounts preview. Legacy sign-in does not use it.
Use a town database. Do not apply this schema to the pestilence database.

## Identity and access

| Record | Contract |
|---|---|
| `users` | Town assigns each user an immutable UUID. A user can belong to more than one tenant. |
| `tenants` | Each tenant has its own UUID. A tenant does not own user records. |
| `memberships` | Each tenant and user pair has one `member` or `admin` role. |
| `platform_admins` | A platform grant does not come from a tenant role. |
| `oauth_credentials` | A provider key and stable subject identify one user. Do not match accounts by email or login name. |
| `passkey_credentials` | A credential ID identifies one user. The public key contains the WebAuthn COSE encoding. |
| `sessions` | Each session belongs to one user and has an expiry. The database stores only the token digest. |

Use a distinct key for each trusted provider configuration. For Google, use the validated subject from the identity token.
For GitHub, use the numeric user ID as text. A provider identity without a credential row cannot sign in.
Do not create a user on an OAuth callback. Credential enrolment and account recovery are separate from this schema.

## Manual provision

Create the tenant first. Use its UUID as `tenant_id` below.
Get the stable subject from the trusted provider. Do not infer the subject from an email address.

```sql
BEGIN;
WITH account AS (INSERT INTO users DEFAULT VALUES RETURNING id),
     credential AS (
         INSERT INTO oauth_credentials (provider, subject, user_id)
         SELECT 'github', '123456', id FROM account
         RETURNING user_id
     )
INSERT INTO memberships (tenant_id, user_id, role)
SELECT '00000000-0000-0000-0000-000000000001', user_id, 'member'
FROM credential;
COMMIT;
```

Replace the example tenant UUID and GitHub subject with the intended values before you run the transaction.
This gives the user sign-in access in the accounts preview only.

## Session and membership checks

Generate a session token from 32 random bytes. Store its SHA-256 digest in `sessions`.
Send the token only in the session cookie. Resolve it through `active_sessions` on each protected request.
Delete the session row on sign-out. Remove expired session rows independently of account retention.
Check `active_memberships` for tenant-scoped operations. Check `platform_admins` only after the active session check.

Set `memberships.revoked_at` to revoke access to one tenant. Set `tenants.deleted_at` to revoke access to that tenant.
Neither operation revokes sessions or membership in other tenants. Disable a user through `users.disabled_at`.
Delete all of that user's sessions in the same transaction. Old tokens must not work if an operator restores the account.
These checks do not stop existing workspace connections or Pods. The workspace revocation contract covers that work.

## Accounts preview

Set `TOWN_AUTH_MODE=accounts` and `DATABASE_URL` to enable the preview on a separate instance.
Keep `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_SECRET` set. Use a test assertion key on the preview instance.
Set `TOWN_URL` to the preview address. Register its `/auth/callback` URL on the corresponding GitHub OAuth app.
The preview does not check `GITHUB_ORG` or ask for organisation scope. It accepts only provisioned GitHub credentials.
It uses a separate account cookie. Leave the workspace tenant unset for sign-in only.
Without a workspace tenant, the preview serves account routes only. Legacy sign-in remains the default.

## Account workspaces preview

Set `TOWN_WORKSPACE_TENANT_ID` to the UUID of one tenant. Use `TOWN_AUTH_MODE=accounts`.
Grant the runtime database role `SELECT` on `active_memberships`.
Town checks the active session and the selected membership before it contacts pestilence.
Clients cannot choose the tenant in a workspace request. There is no tenant picker in this preview.

Set `ASSERTION_AUDIENCE=pestilence-accounts-api`. Keep `ASSERTION_TTL_SECONDS` at or below `120`.
Set `PESTILENCE_URL` to the private accounts API. Town does not use the legacy default in this mode.
Set `-assertion-audience=pestilence-accounts-api` on pestilence. Use a separate signing key and a fresh workspace database.
Do not point this preview at legacy pestilence.
See the [demo and cutover checklist](workspace-demo.md) for release flags, database grants and rollback.

Town signs the user ID as `sub` and the selected tenant ID as `tenant_id`.
The preview exposes the workspace UI and API. Run streams remain off.

### Workspace ingress

The account session cookie stays on town's hostname. Do not forward it to workspace hosts.
Town uses a separate workspace cookie that binds the session reference to one tenant and hostname.
The handoff expires after 120 seconds. It cannot serve as the workspace cookie.
Town checks the active session, membership and pestilence ownership on each new workspace request.
The bridge assertion uses the workspace hostname as its audience. It carries the town user ID and tenant ID.
These checks return `403` for a valid grant whose session or membership is no longer active.
Open the workspace again from Town after a new sign-in to obtain a new grant.
These checks do not disconnect open connections.
See the [pestilence contract](https://github.com/gobackto-work/pestilence/blob/v1.3.0/docs/workspace-revocation.md) for identity and deployment requirements.

## Apply and verify

Run these commands against an empty development database. Set `DATABASE_URL` to its connection string first.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_accounts.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/002_github_sessions.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/003_workspace_sessions.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/tests/accounts.sql
```

The test rolls back its fixtures. Run each migration once per database.
