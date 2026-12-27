BEGIN;

-- The labels are for display. The user ID remains the identity.
ALTER TABLE sessions ADD COLUMN login text;
ALTER TABLE sessions ADD COLUMN display_name text;

CREATE OR REPLACE VIEW active_sessions AS
    SELECT s.token_digest, s.user_id, s.expires_at, s.login, s.display_name
    FROM sessions AS s
    JOIN users AS u ON u.id = s.user_id
    WHERE u.disabled_at IS NULL AND s.expires_at > statement_timestamp();

COMMIT;
