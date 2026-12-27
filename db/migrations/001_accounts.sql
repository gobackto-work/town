BEGIN;

CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    disabled_at timestamptz
);

CREATE TABLE tenants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (btrim(name) <> ''),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    deleted_at timestamptz
);

CREATE TABLE memberships (
    tenant_id uuid NOT NULL REFERENCES tenants (id),
    user_id uuid NOT NULL REFERENCES users (id),
    role text NOT NULL CHECK (role IN ('member', 'admin')),
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id, user_id)
);

CREATE INDEX memberships_by_user ON memberships (user_id);

CREATE TABLE platform_admins (
    user_id uuid PRIMARY KEY REFERENCES users (id)
);

CREATE TABLE oauth_credentials (
    provider text NOT NULL CHECK (btrim(provider) <> ''),
    subject text NOT NULL CHECK (btrim(subject) <> ''),
    user_id uuid NOT NULL REFERENCES users (id),
    PRIMARY KEY (provider, subject)
);

CREATE INDEX oauth_credentials_by_user ON oauth_credentials (user_id);

CREATE TABLE passkey_credentials (
    credential_id bytea PRIMARY KEY CHECK (octet_length(credential_id) > 0),
    user_id uuid NOT NULL REFERENCES users (id),
    public_key bytea NOT NULL CHECK (octet_length(public_key) > 0),
    sign_count bigint NOT NULL DEFAULT 0 CHECK (sign_count BETWEEN 0 AND 4294967295)
);

CREATE INDEX passkey_credentials_by_user ON passkey_credentials (user_id);

CREATE TABLE sessions (
    token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest) = 32),
    user_id uuid NOT NULL REFERENCES users (id),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    expires_at timestamptz NOT NULL CHECK (expires_at > created_at)
);

CREATE INDEX sessions_by_user ON sessions (user_id);
CREATE INDEX sessions_by_expiry ON sessions (expires_at);

CREATE VIEW active_sessions AS
    SELECT s.token_digest, s.user_id, s.expires_at
    FROM sessions AS s
    JOIN users AS u ON u.id = s.user_id
    WHERE u.disabled_at IS NULL AND s.expires_at > statement_timestamp();

CREATE VIEW active_memberships AS
    SELECT m.tenant_id, m.user_id, m.role
    FROM memberships AS m
    JOIN users AS u ON u.id = m.user_id
    JOIN tenants AS t ON t.id = m.tenant_id
    WHERE m.revoked_at IS NULL AND u.disabled_at IS NULL AND t.deleted_at IS NULL;

COMMIT;
