// Explicit optional upgrade only. No startup/hosted factory applies this SQL.
export const APPLE_RESPONSE_PHASES = "phase IN ('reserved','may_have_sent','response_staged','attached','compensated','uncertain','abandoned')";
export const APPLE_RESPONSE_OWNER_CHECK = `(phase='reserved' AND sent_at IS NULL AND settled_at IS NULL AND grant_id IS NULL)
 OR (phase='may_have_sent' AND sent_at IS NOT NULL AND settled_at IS NULL AND grant_id IS NULL)
 OR (phase='response_staged' AND account_id IS NOT NULL AND sent_at IS NOT NULL AND settled_at IS NULL AND grant_id IS NOT NULL)
 OR (phase='attached' AND account_id IS NOT NULL AND sent_at IS NOT NULL AND settled_at IS NOT NULL AND grant_id IS NOT NULL)
 OR (phase='compensated' AND settled_at IS NOT NULL AND grant_id IS NOT NULL)
 OR (phase='uncertain' AND sent_at IS NOT NULL AND settled_at IS NOT NULL AND grant_id IS NULL)
 OR (phase='abandoned' AND sent_at IS NULL AND settled_at IS NOT NULL AND grant_id IS NULL)`;
export const APPLE_RESPONSE_TABLE = 'apple_grant_responses';
export const APPLE_RESPONSE_SCHEMA = `
ALTER TABLE ghost_signal.apple_grant_operations DROP CONSTRAINT apple_grant_operations_phase_check;
ALTER TABLE ghost_signal.apple_grant_operations ADD CONSTRAINT apple_grant_operations_phase_check CHECK(${APPLE_RESPONSE_PHASES});
ALTER TABLE ghost_signal.apple_grant_operations DROP CONSTRAINT apple_grant_operations_check3;
ALTER TABLE ghost_signal.apple_grant_operations ADD CONSTRAINT apple_grant_operations_check3 CHECK(${APPLE_RESPONSE_OWNER_CHECK});
CREATE TABLE ghost_signal.apple_grant_responses (
 grant_id text PRIMARY KEY CHECK(grant_id ~ '^[A-Za-z0-9_-]{43}$'),
 operation_hash text NOT NULL UNIQUE CHECK(operation_hash ~ '^[0-9a-f]{64}$'),
 capture_hash text NOT NULL CHECK(capture_hash ~ '^[0-9a-f]{64}$'),
 client_id text NOT NULL CHECK(length(client_id) BETWEEN 5 AND 255),
 owner_binding text NOT NULL CHECK(owner_binding ~ '^[0-9a-f]{64}$'),
 ciphertext text NOT NULL CHECK(length(ciphertext) BETWEEN 44 AND 5600 AND ciphertext ~ '^ags1[.][A-Za-z0-9_-]+$'),
 staged_at timestamptz NOT NULL,
 recover_after timestamptz NOT NULL CHECK(recover_after=staged_at+interval '60 seconds'),
 expires_at timestamptz NOT NULL CHECK(expires_at>recover_after AND expires_at<=staged_at+interval '7 days')
);
CREATE INDEX apple_grant_responses_ready ON ghost_signal.apple_grant_responses(recover_after,operation_hash);
ALTER TABLE ghost_signal.apple_grant_responses OWNER TO postgres;
ALTER TABLE ghost_signal.apple_grant_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE ghost_signal.apple_grant_responses FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ghost_signal.apple_grant_responses FROM PUBLIC,anon,authenticated,service_role,ghost_signal_owner;
GRANT SELECT,INSERT,UPDATE,DELETE ON ghost_signal.apple_grant_responses TO ghost_signal_owner;
CREATE POLICY apple_grant_responses_runtime ON ghost_signal.apple_grant_responses TO ghost_signal_owner USING(true) WITH CHECK(true);
`;
