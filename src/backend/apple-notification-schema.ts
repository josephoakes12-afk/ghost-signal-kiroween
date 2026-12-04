// Separate optional group. Explicit local migration only, no runtime DDL/actions.
export const APPLE_NOTIFICATION_TABLES = ['apple_notification_inbox', 'apple_notification_state'] as const;
export const APPLE_NOTIFICATION_SCHEMA = `
CREATE TABLE ghost_signal.apple_notification_inbox (
  event_hash text PRIMARY KEY CHECK(event_hash ~ '^[0-9a-f]{64}$'),
  payload_digest text NOT NULL CHECK(payload_digest ~ '^[0-9a-f]{64}$'),
  subject_hash text NOT NULL CHECK(subject_hash ~ '^[0-9a-f]{64}$'),
  client_id text NOT NULL CHECK(length(client_id) BETWEEN 5 AND 255),
  kind text NOT NULL CHECK(kind IN ('email-enabled','email-disabled','consent-revoked','account-deleted')),
  issued_at timestamptz NOT NULL,event_at timestamptz NOT NULL,received_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK(expires_at=issued_at+interval '8 days'),
  outcome text NOT NULL CHECK(outcome IN ('pending','applied','stale','equal','conflict')),
  conflicted_at timestamptz
);
CREATE INDEX apple_notification_inbox_subject ON ghost_signal.apple_notification_inbox(subject_hash,event_hash);
CREATE INDEX apple_notification_inbox_expiry ON ghost_signal.apple_notification_inbox(expires_at,event_hash);
CREATE TABLE ghost_signal.apple_notification_state (
  subject_hash text PRIMARY KEY CHECK(subject_hash ~ '^[0-9a-f]{64}$'),
  client_id text NOT NULL CHECK(length(client_id) BETWEEN 5 AND 255),
  security_at timestamptz,security_kind text CHECK(security_kind IN ('consent-revoked','account-deleted')),
  security_event_hash text CHECK(security_event_hash ~ '^[0-9a-f]{64}$'),security_conflicted boolean NOT NULL DEFAULT false,security_expires_at timestamptz,
  relay_at timestamptz,relay_enabled boolean,relay_event_hash text CHECK(relay_event_hash ~ '^[0-9a-f]{64}$'),
  relay_conflicted boolean NOT NULL DEFAULT false,relay_expires_at timestamptz,
  CHECK((security_at IS NULL AND security_kind IS NULL AND security_event_hash IS NULL AND security_expires_at IS NULL AND NOT security_conflicted)
    OR (security_at IS NOT NULL AND security_kind IS NOT NULL AND security_event_hash IS NOT NULL AND security_expires_at IS NOT NULL AND security_expires_at=security_at+interval '30 days')),
  CHECK((relay_at IS NULL AND relay_enabled IS NULL AND relay_event_hash IS NULL AND relay_expires_at IS NULL AND NOT relay_conflicted)
    OR (relay_at IS NOT NULL AND relay_enabled IS NOT NULL AND relay_event_hash IS NOT NULL AND relay_expires_at IS NOT NULL AND relay_expires_at=relay_at+interval '30 days')),
  CHECK(security_at IS NOT NULL OR relay_at IS NOT NULL)
);
CREATE INDEX apple_notification_state_expiry ON ghost_signal.apple_notification_state(security_expires_at,relay_expires_at,subject_hash);
${APPLE_NOTIFICATION_TABLES.map(name => `ALTER TABLE ghost_signal.${name} OWNER TO postgres;
ALTER TABLE ghost_signal.${name} ENABLE ROW LEVEL SECURITY;ALTER TABLE ghost_signal.${name} FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ghost_signal.${name} FROM PUBLIC,anon,authenticated,service_role,ghost_signal_owner;
GRANT SELECT,INSERT,UPDATE,DELETE ON ghost_signal.${name} TO ghost_signal_owner;
CREATE POLICY ${name}_runtime ON ghost_signal.${name} TO ghost_signal_owner USING(true) WITH CHECK(true);`).join('\n')}
`;
