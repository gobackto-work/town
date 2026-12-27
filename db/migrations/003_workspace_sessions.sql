BEGIN;

-- Workspace grants refer to a session without carrying its login token.
ALTER TABLE sessions ADD COLUMN session_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;

CREATE OR REPLACE VIEW active_sessions AS
    SELECT s.token_digest, s.user_id, s.expires_at, s.login, s.display_name, s.session_id
    FROM sessions AS s
    JOIN users AS u ON u.id = s.user_id
    WHERE u.disabled_at IS NULL AND s.expires_at > statement_timestamp();

COMMIT;
