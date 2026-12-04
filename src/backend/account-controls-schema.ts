// Explicit, reviewed Supabase migration. Never executed by request handling.
// Runtime owns only Ghost Signal's private schema; Auth access is constrained to
// these fixed operations instead of broad auth-table grants or an admin API key.
export const ACCOUNT_CONTROLS_MIGRATION = `
CREATE OR REPLACE FUNCTION ghost_signal.account_session_exists(target_user uuid,target_session uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
  SELECT (session_user='ghost_signal_owner' OR pg_catalog.current_setting('role',true)='ghost_signal_owner')
    AND (auth.uid() IS NULL OR auth.uid()=target_user)
    AND EXISTS(SELECT 1 FROM auth.sessions s JOIN auth.users u ON u.id=s.user_id
    WHERE s.id=target_session AND s.user_id=target_user
      AND (s.not_after IS NULL OR s.not_after>pg_catalog.now()))
$function$;
CREATE OR REPLACE FUNCTION ghost_signal.lock_account_identity(target_user uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
  IF target_user IS NULL THEN RETURN false; END IF;
  IF session_user<>'ghost_signal_owner' AND pg_catalog.current_setting('role',true)<>'ghost_signal_owner' THEN RETURN false; END IF;
  IF auth.uid() IS NOT NULL AND auth.uid()<>target_user THEN RETURN false; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gs-account:supabase:'||target_user::text,0));
  PERFORM 1 FROM auth.users WHERE id=target_user FOR KEY SHARE;
  RETURN FOUND;
END
$function$;
CREATE OR REPLACE FUNCTION ghost_signal.erase_account_identity(target_user uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE removed integer;
BEGIN
  IF target_user IS NULL THEN RETURN false; END IF;
  IF session_user<>'ghost_signal_owner' AND pg_catalog.current_setting('role',true)<>'ghost_signal_owner' THEN RETURN false; END IF;
  IF auth.uid() IS NOT NULL AND auth.uid()<>target_user THEN RETURN false; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('gs-account:supabase:'||target_user::text,0));
  PERFORM 1 FROM auth.users WHERE id=target_user FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM auth.sessions WHERE user_id=target_user;
  DELETE FROM auth.users WHERE id=target_user;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed=1;
END
$function$;
ALTER FUNCTION ghost_signal.account_session_exists(uuid,uuid) OWNER TO postgres;
ALTER FUNCTION ghost_signal.lock_account_identity(uuid) OWNER TO postgres;
ALTER FUNCTION ghost_signal.erase_account_identity(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION ghost_signal.account_session_exists(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION ghost_signal.lock_account_identity(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION ghost_signal.erase_account_identity(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION ghost_signal.account_session_exists(uuid,uuid) TO ghost_signal_owner;
GRANT EXECUTE ON FUNCTION ghost_signal.lock_account_identity(uuid) TO ghost_signal_owner;
GRANT EXECUTE ON FUNCTION ghost_signal.erase_account_identity(uuid) TO ghost_signal_owner;
`;
