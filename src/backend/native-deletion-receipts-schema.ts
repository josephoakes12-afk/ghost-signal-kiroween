// Reviewed additive schema; explicit migration only. Not part of hosted startup.
export const NATIVE_DELETION_RECEIPTS_SCHEMA = `
CREATE TABLE ghost_signal.native_deletion_receipts (
  receipt_hash text PRIMARY KEY CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
  operation_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  CHECK (expires_at=created_at+interval '24 hours'),
  CHECK (completed_at IS NULL OR (completed_at>=created_at AND completed_at<created_at+interval '15 minutes'))
);
ALTER TABLE ghost_signal.native_deletion_receipts OWNER TO postgres;
ALTER TABLE ghost_signal.native_deletion_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ghost_signal.native_deletion_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ghost_signal.native_deletion_receipts FROM PUBLIC,anon,authenticated,service_role,ghost_signal_owner;
GRANT SELECT,INSERT,UPDATE,DELETE ON ghost_signal.native_deletion_receipts TO ghost_signal_owner;
CREATE POLICY native_deletion_receipts_runtime ON ghost_signal.native_deletion_receipts TO ghost_signal_owner
  USING (true) WITH CHECK (true);
CREATE INDEX native_deletion_receipts_expiry ON ghost_signal.native_deletion_receipts(expires_at,receipt_hash);
`;
