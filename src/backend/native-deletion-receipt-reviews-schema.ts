// Optional SOURCE ONLY. Explicit reviewed migration required before readiness;
// never execute at request/startup or change the five-column v1 receipt table.
export const NATIVE_DELETION_RECEIPT_REVIEWS_SCHEMA = `
CREATE TABLE ghost_signal.native_deletion_receipt_reviews (
  receipt_hash text PRIMARY KEY CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
  purpose text NOT NULL CHECK (purpose IN ('member','guest','unclaimed-account')),
  retired_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at=retired_at+interval '24 hours')
);
ALTER TABLE ghost_signal.native_deletion_receipt_reviews OWNER TO postgres;
ALTER TABLE ghost_signal.native_deletion_receipt_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE ghost_signal.native_deletion_receipt_reviews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ghost_signal.native_deletion_receipt_reviews FROM PUBLIC,anon,authenticated,service_role,ghost_signal_owner;
-- Locking SELECT/FOR UPDATE (also used by cleanup) requires UPDATE privilege.
GRANT SELECT,INSERT,UPDATE,DELETE ON ghost_signal.native_deletion_receipt_reviews TO ghost_signal_owner;
CREATE POLICY native_deletion_receipt_reviews_runtime ON ghost_signal.native_deletion_receipt_reviews TO ghost_signal_owner
  USING (true) WITH CHECK (true);
CREATE INDEX native_deletion_receipt_reviews_expiry ON ghost_signal.native_deletion_receipt_reviews(expires_at,receipt_hash);
`;
