BEGIN;

DO $$
DECLARE
    person uuid;
    other_person uuid;
    first_tenant uuid;
    second_tenant uuid;
    first_token bytea := decode(repeat('11', 32), 'hex');
    second_token bytea := decode(repeat('22', 32), 'hex');
    expired_token bytea := decode(repeat('33', 32), 'hex');
BEGIN
    INSERT INTO users DEFAULT VALUES RETURNING id INTO person;
    INSERT INTO users DEFAULT VALUES RETURNING id INTO other_person;
    INSERT INTO tenants (name) VALUES ('First') RETURNING id INTO first_tenant;
    INSERT INTO tenants (name) VALUES ('Second') RETURNING id INTO second_tenant;
    INSERT INTO memberships (tenant_id, user_id, role) VALUES
        (first_tenant, person, 'admin'), (second_tenant, person, 'member'),
        (second_tenant, other_person, 'member');

    INSERT INTO oauth_credentials (provider, subject, user_id) VALUES
        ('github', '123', person), ('google', '123', person);
    INSERT INTO passkey_credentials (credential_id, user_id, public_key) VALUES
        (decode('01', 'hex'), person, decode('02', 'hex'));
    BEGIN
        INSERT INTO oauth_credentials (provider, subject, user_id) VALUES
            ('github', '123', other_person);
        RAISE EXCEPTION 'OAuth credential accepted a second owner';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO passkey_credentials (credential_id, user_id, public_key) VALUES
            (decode('01', 'hex'), other_person, decode('03', 'hex'));
        RAISE EXCEPTION 'Passkey accepted a second owner';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    IF EXISTS (SELECT FROM platform_admins WHERE user_id = person) THEN
        RAISE EXCEPTION 'Tenant admin received a platform grant';
    END IF;

    INSERT INTO sessions (token_digest, user_id, created_at, expires_at) VALUES
        (first_token, person, now(), now() + interval '1 hour'),
        (second_token, other_person, now(), now() + interval '1 hour'),
        (expired_token, person, now() - interval '2 hours', now() - interval '1 hour');
    IF (SELECT count(*) FROM active_sessions WHERE user_id = person) <> 1 THEN
        RAISE EXCEPTION 'Session expiry did not filter the expired session';
    END IF;

    UPDATE memberships SET revoked_at = now() WHERE tenant_id = first_tenant AND user_id = person;
    IF EXISTS (SELECT FROM active_memberships WHERE tenant_id = first_tenant AND user_id = person)
        OR NOT EXISTS (SELECT FROM active_memberships WHERE tenant_id = second_tenant AND user_id = person)
        OR NOT EXISTS (SELECT FROM active_sessions WHERE token_digest = first_token) THEN
        RAISE EXCEPTION 'Membership revocation did not preserve access outside its scope';
    END IF;

    UPDATE users SET disabled_at = now() WHERE id = person;
    IF EXISTS (SELECT FROM active_sessions WHERE user_id = person)
        OR EXISTS (SELECT FROM active_memberships WHERE user_id = person)
        OR NOT EXISTS (SELECT FROM active_sessions WHERE token_digest = second_token) THEN
        RAISE EXCEPTION 'User disable did not revoke only the affected user';
    END IF;

    DELETE FROM sessions WHERE user_id = person;
    UPDATE users SET disabled_at = NULL WHERE id = person;
    IF EXISTS (SELECT FROM active_sessions WHERE token_digest = first_token) THEN
        RAISE EXCEPTION 'Account restore revived an old session';
    END IF;

    UPDATE tenants SET deleted_at = now() WHERE id = second_tenant;
    IF EXISTS (SELECT FROM active_memberships WHERE tenant_id = second_tenant)
        OR NOT EXISTS (SELECT FROM active_sessions WHERE token_digest = second_token) THEN
        RAISE EXCEPTION 'Tenant deletion did not revoke memberships independently of sessions';
    END IF;

    DELETE FROM sessions WHERE token_digest = second_token;
    IF EXISTS (SELECT FROM active_sessions WHERE token_digest = second_token) THEN
        RAISE EXCEPTION 'Session is still active after sign-out';
    END IF;
END;
$$;

ROLLBACK;
