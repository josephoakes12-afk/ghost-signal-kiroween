// Finite essential runtime metadata check only. Full exact predeployment checks
// remain in the explicit CLI. No pool, timer, schema/data/identity operation.
import assert from 'node:assert/strict';
import type { PostgresQuery } from './postgres-database.js';
import { APPLE_NOTIFICATION_FENCE_INDEX } from './apple-notification-bridge-schema.js';

const tables: Readonly<Record<string, readonly string[]>> = {
  apple_grant_operations: ['operation_hash','owner_binding','account_id','phase','created_at','expires_at','sent_at','settled_at','grant_id'],
  apple_refresh_grants: ['grant_id','operation_hash','account_id','client_id','owner_binding','ciphertext','created_at'],
  apple_revocation_jobs: ['grant_id','client_id','owner_binding','ciphertext','created_at','expires_at','next_attempt_at','attempts','lease_id','lease_until'],
  apple_grant_responses: ['grant_id','operation_hash','capture_hash','client_id','owner_binding','ciphertext','staged_at','recover_after','expires_at'],
  apple_notification_inbox: ['event_hash','payload_digest','subject_hash','client_id','kind','issued_at','event_at','received_at','expires_at','outcome','conflicted_at'],
  apple_notification_state: ['subject_hash','client_id','security_at','security_kind','security_event_hash','security_conflicted','security_expires_at','relay_at','relay_enabled','relay_event_hash','relay_conflicted','relay_expires_at'],
  provider_auth_intents: ['intent_hash','context_hash','provider','audience','configuration_hash','challenge_hash','kind','phase','user_id','session_id','subject_hash','scope','epoch','evidence_hash','created_at','commit_expires_at','expires_at','completed_at','identity_binding_hash'],
  provider_security_fences: ['provider','scope','subject_hash','epoch','event_at','event_kind','event_hash','barrier_at','conflicted','expires_at'],
  provider_session_attestations: ['user_id','session_id','provider','audience','configuration_hash','subject_hash','scope','epoch','intent_hash','evidence_hash','verified_at','expires_at','identity_binding_hash'],
};
const routines = [
  ['account_session_exists(uuid,uuid)','boolean','sql','s',false],
  ['lock_account_identity(uuid)','boolean','plpgsql','v',false],
  ['erase_account_identity(uuid)','boolean','plpgsql','v',false],
  ['provider_session_facts(uuid,uuid)','TABLE(user_id uuid, session_id uuid, live boolean, confirmed boolean, methods text[])','sql','v',true],
  ['provider_pkce_preflight(text,text)','TABLE(flow_id uuid, user_id uuid, provider text, subject text, identity_id uuid)','sql','v',true],
  ['provider_account_authority(uuid,uuid,text)','TABLE(user_id uuid, session_id uuid, account_active boolean, confirmed boolean, live boolean, methods text[], identity_id uuid, subject text)','plpgsql','v',true],
] as const;
export class AppleRuntimeSchemaUnavailable extends Error {
  constructor() { super('The required private Apple schema is unavailable.'); this.name = 'AppleRuntimeSchemaUnavailable'; }
}

/** Caller provides the SAME bounded transaction and original <=8s health
 * budget, then checks that budget again. Four finite metadata statements, no
 * protected data rows and no successful-schema cache/async bootstrap here. */
export async function assertAppleRuntimeSchema(tx: PostgresQuery): Promise<void> {
  try {
    const role = await tx.query(`SELECT r.rolname AS name,r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,r.rolreplication,
      has_schema_privilege(current_user,'ghost_signal','USAGE') AS private_usage,
      EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='auth'
        AND c.relkind IN ('r','p','v','m','f') AND has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')) AS auth_tables,
      EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='auth' AND c.relkind='S'
        AND has_sequence_privilege(current_user,c.oid,'USAGE,SELECT,UPDATE')) AS auth_sequences
      FROM pg_roles r WHERE r.rolname=current_user`);
    assert.deepEqual(role, [{ name:'ghost_signal_owner',rolsuper:false,rolbypassrls:false,rolcreaterole:false,rolcreatedb:false,rolreplication:false,private_usage:true,auth_tables:false,auth_sequences:false }]);
    const found = await tx.query(`SELECT c.relname AS name,c.relkind AS kind,c.relpersistence AS persistence,pg_get_userbyid(c.relowner) AS owner,
      c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls,c.relispartition AS partition,
      ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns,
      has_table_privilege(current_user,c.oid,'SELECT') AS select_allowed,has_table_privilege(current_user,c.oid,'INSERT') AS insert_allowed,
      has_table_privilege(current_user,c.oid,'UPDATE') AS update_allowed,has_table_privilege(current_user,c.oid,'DELETE') AS delete_allowed,
      has_table_privilege(current_user,c.oid,'TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') AS extra_allowed,
      (SELECT COALESCE(jsonb_agg(jsonb_build_array(pg_get_userbyid(a.grantor),pg_get_userbyid(a.grantee),a.privilege_type,a.is_grantable)
        ORDER BY a.grantee,a.privilege_type),'[]'::jsonb) FROM aclexplode(c.relacl) a WHERE a.grantee<>c.relowner) AS acl,
      (SELECT COALESCE(jsonb_agg(jsonb_build_array(p.policyname,p.permissive,p.roles::text,p.cmd,p.qual,p.with_check) ORDER BY p.policyname),'[]'::jsonb)
        FROM pg_policies p WHERE p.schemaname='ghost_signal' AND p.tablename=c.relname) AS policies,
      (SELECT COALESCE(jsonb_agg(jsonb_build_array(k.conname,rn.nspname,r.relname,k.confupdtype,k.confdeltype,k.confmatchtype,k.convalidated,k.condeferrable,k.condeferred,
        ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY key(num,ord) JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=key.num ORDER BY key.ord),
        ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY key(num,ord) JOIN pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=key.num ORDER BY key.ord)) ORDER BY k.conname),'[]'::jsonb)
        FROM pg_constraint k JOIN pg_class r ON r.oid=k.confrelid JOIN pg_namespace rn ON rn.oid=r.relnamespace WHERE k.conrelid=c.oid AND k.contype='f') AS foreign_keys,
      (c.relname<>'apple_grant_operations' OR (SELECT count(*)=2 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='c' AND k.convalidated
        AND k.conname IN ('apple_grant_operations_phase_check','apple_grant_operations_check3') AND position('''response_staged''' in pg_get_expr(k.conbin,k.conrelid))>0)) AS custody_phase
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='ghost_signal' AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [Object.keys(tables)]);
    assert.equal(found.length, Object.keys(tables).length);
    for (const name of Object.keys(tables)) {
      const row = found.find(r => r.name === name); assert.ok(row);
      assert.deepEqual(row, { name,kind:'r',persistence:'p',owner:'postgres',rls:true,force_rls:true,partition:false,columns:tables[name],
        select_allowed:true,insert_allowed:true,update_allowed:true,delete_allowed:true,extra_allowed:false,
        acl:['DELETE','INSERT','SELECT','UPDATE'].map(p => ['postgres','ghost_signal_owner',p,false]),
        policies:[[name+'_runtime','PERMISSIVE','{ghost_signal_owner}','ALL','true','true']],custody_phase:true,
        foreign_keys:['provider_auth_intents','provider_session_attestations'].includes(name)
          ?[[name+'_user_fkey','auth','users','a','c','s',true,false,false,['user_id'],['id']]]:[] });
    }
    const functions = await tx.query(`SELECT expected.name,pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS definer,p.provolatile AS volatility,
      l.lanname AS language,p.proconfig AS configuration,pg_get_function_result(p.oid) AS result,
      has_function_privilege(current_user,p.oid,'EXECUTE') AS executable,
      (SELECT COALESCE(jsonb_agg(jsonb_build_array(pg_get_userbyid(a.grantor),pg_get_userbyid(a.grantee),a.privilege_type,a.is_grantable)
        ORDER BY a.grantee,a.privilege_type),'[]'::jsonb) FROM aclexplode(p.proacl) a WHERE a.grantee<>p.proowner) AS acl
      FROM unnest($1::text[]) expected(name) LEFT JOIN pg_proc p ON p.oid=to_regprocedure('ghost_signal.'||expected.name)
      LEFT JOIN pg_language l ON l.oid=p.prolang ORDER BY expected.name`, [routines.map(r => r[0])]);
    assert.equal(functions.length, routines.length);
    for (const [name,result,language,volatility,utc] of routines) {
      const row = functions.find(r => r.name === name); assert.ok(row);
      assert.deepEqual({ ...row,configuration:Array.isArray(row.configuration)?[...row.configuration].sort():row.configuration },
        { name,owner:'postgres',definer:true,volatility,language,result,executable:true,
          configuration:['search_path=pg_catalog, pg_temp',...(utc?['TimeZone=UTC']:[])].sort(),acl:[['postgres','ghost_signal_owner','EXECUTE',false]] });
    }
    const indexes = await tx.query(`SELECT c.relname AS name,c.relkind AS kind,c.relpersistence AS persistence,pg_get_userbyid(c.relowner) AS owner,c.relacl::text AS acl,c.reloptions AS options,
      n.nspname AS namespace,t.relname AS table_name,am.amname AS method,i.indisunique AS unique,i.indisprimary AS primary,i.indisexclusion AS exclusion,
      i.indisvalid AS valid,i.indisready AS ready,i.indislive AS live,i.indnkeyatts::int AS keys,i.indnatts::int AS total,
      (i.indexprs IS NULL) AS no_expression,i.indoption::text AS sort,i.indcheckxmin AS snapshot_guard,pg_get_expr(i.indpred,i.indrelid) AS predicate,
      ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num ORDER BY k.ord) AS columns,
      ARRAY(SELECT ns.nspname||'.'||op.opcname FROM unnest(i.indclass) WITH ORDINALITY k(num,ord) JOIN pg_opclass op ON op.oid=k.num JOIN pg_namespace ns ON ns.oid=op.opcnamespace ORDER BY k.ord) AS operators,
      ARRAY(SELECT ns.nspname||'.'||co.collname FROM unnest(i.indcollation) WITH ORDINALITY k(num,ord) JOIN pg_collation co ON co.oid=k.num JOIN pg_namespace ns ON ns.oid=co.collnamespace ORDER BY k.ord) AS collations
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_index i ON i.indexrelid=c.oid LEFT JOIN pg_class t ON t.oid=i.indrelid LEFT JOIN pg_am am ON am.oid=c.relam
      WHERE n.nspname='ghost_signal' AND c.relname=$1`, [APPLE_NOTIFICATION_FENCE_INDEX]);
    assert.equal(indexes.length,1); const { predicate,snapshot_guard,...index } = indexes[0];
    assert.equal(typeof snapshot_guard,'boolean');assert.equal(typeof predicate,'string');
    assert.match(predicate as string,/^\s*(?:event_hash\s+IS\s+NOT\s+NULL|\(\s*event_hash\s+IS\s+NOT\s+NULL\s*\))\s*$/i);
    assert.deepEqual(index,{name:APPLE_NOTIFICATION_FENCE_INDEX,kind:'i',persistence:'p',owner:'postgres',acl:null,options:null,namespace:'ghost_signal',table_name:'provider_security_fences',method:'btree',
      unique:false,primary:false,exclusion:false,valid:true,ready:true,live:true,keys:3,total:3,no_expression:true,sort:'0 0 0',columns:['provider','scope','event_hash'],
      operators:['pg_catalog.text_ops','pg_catalog.text_ops','pg_catalog.text_ops'],collations:['pg_catalog.default','pg_catalog.default','pg_catalog.default']});
  } catch { throw new AppleRuntimeSchemaUnavailable(); }
}
