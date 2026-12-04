// Optional reviewed schema: explicit local migration only, never runtime DDL.
export const APPLE_GRANT_TABLES = ['apple_grant_operations', 'apple_refresh_grants', 'apple_revocation_jobs'] as const;
export const APPLE_GRANT_SCHEMA = `
CREATE TABLE ghost_signal.apple_grant_operations (
  operation_hash text PRIMARY KEY CHECK(operation_hash ~ '^[0-9a-f]{64}$'),
  owner_binding text NOT NULL CHECK(owner_binding ~ '^[0-9a-f]{64}$'),
  account_id text CHECK(account_id ~ '^supabase:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  phase text NOT NULL CHECK(phase IN ('reserved','may_have_sent','attached','compensated','uncertain','abandoned')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK(expires_at=created_at+interval '24 hours'),
  sent_at timestamptz CHECK(sent_at>=created_at AND sent_at<expires_at),
  settled_at timestamptz CHECK(settled_at>=created_at),
  grant_id text CHECK(grant_id ~ '^[A-Za-z0-9_-]{43}$'),
  CHECK((phase='reserved' AND sent_at IS NULL AND settled_at IS NULL AND grant_id IS NULL)
    OR (phase='may_have_sent' AND sent_at IS NOT NULL AND settled_at IS NULL AND grant_id IS NULL)
    OR (phase='attached' AND account_id IS NOT NULL AND sent_at IS NOT NULL AND settled_at IS NOT NULL AND grant_id IS NOT NULL)
    OR (phase='compensated' AND settled_at IS NOT NULL AND grant_id IS NOT NULL)
    OR (phase='uncertain' AND sent_at IS NOT NULL AND settled_at IS NOT NULL AND grant_id IS NULL)
    OR (phase='abandoned' AND sent_at IS NULL AND settled_at IS NOT NULL AND grant_id IS NULL))
);
CREATE INDEX apple_grant_operations_account ON ghost_signal.apple_grant_operations(account_id) WHERE account_id IS NOT NULL;
CREATE INDEX apple_grant_operations_expiry ON ghost_signal.apple_grant_operations(expires_at,operation_hash);
CREATE TABLE ghost_signal.apple_refresh_grants (
  grant_id text PRIMARY KEY CHECK(grant_id ~ '^[A-Za-z0-9_-]{43}$'),
  operation_hash text NOT NULL UNIQUE CHECK(operation_hash ~ '^[0-9a-f]{64}$'),
  account_id text NOT NULL CHECK(account_id ~ '^supabase:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  client_id text NOT NULL CHECK(length(client_id) BETWEEN 5 AND 255),
  owner_binding text NOT NULL CHECK(owner_binding ~ '^[0-9a-f]{64}$'),
  ciphertext text NOT NULL CHECK(length(ciphertext) BETWEEN 44 AND 5600 AND ciphertext ~ '^ags1[.][A-Za-z0-9_-]+$'),
  created_at timestamptz NOT NULL
);
CREATE INDEX apple_refresh_grants_account ON ghost_signal.apple_refresh_grants(account_id,grant_id);
CREATE TABLE ghost_signal.apple_revocation_jobs (
  grant_id text PRIMARY KEY CHECK(grant_id ~ '^[A-Za-z0-9_-]{43}$'),
  client_id text NOT NULL CHECK(length(client_id) BETWEEN 5 AND 255),
  owner_binding text NOT NULL CHECK(owner_binding ~ '^[0-9a-f]{64}$'),
  ciphertext text NOT NULL CHECK(length(ciphertext) BETWEEN 44 AND 5600 AND ciphertext ~ '^ags1[.][A-Za-z0-9_-]+$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK(expires_at>created_at AND expires_at<=created_at+interval '7 days'),
  next_attempt_at timestamptz NOT NULL CHECK(next_attempt_at>=created_at AND next_attempt_at<=expires_at),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 1000),
  lease_id uuid,
  lease_until timestamptz,
  CHECK((lease_id IS NULL AND lease_until IS NULL) OR (lease_id IS NOT NULL AND lease_until>created_at AND lease_until<=expires_at))
);
CREATE INDEX apple_revocation_jobs_ready ON ghost_signal.apple_revocation_jobs(next_attempt_at,grant_id);
CREATE INDEX apple_revocation_jobs_expiry ON ghost_signal.apple_revocation_jobs(expires_at,grant_id);
${APPLE_GRANT_TABLES.map(name => `ALTER TABLE ghost_signal.${name} OWNER TO postgres;
ALTER TABLE ghost_signal.${name} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ghost_signal.${name} FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ghost_signal.${name} FROM PUBLIC,anon,authenticated,service_role,ghost_signal_owner;
GRANT SELECT,INSERT,UPDATE,DELETE ON ghost_signal.${name} TO ghost_signal_owner;
CREATE POLICY ${name}_runtime ON ghost_signal.${name} TO ghost_signal_owner USING(true) WITH CHECK(true);`).join('\n')}
`;
