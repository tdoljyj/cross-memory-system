-- B8 rename (489152fa): new-name copies of the two storage-source roles, side by side with the old ones.
--
-- whimwren_storage_source_reader_v2 copies clued_storage_source_reader_v2 exactly: NOLOGIN NOINHERIT, USAGE on
-- schema whimwren_storage_source and EXECUTE on whimwren_storage_source.authorization_request_snapshot_v2(uuid),
-- nothing else (the old role's USAGE on the empty shim schema clued_storage_source is not copied).
--
-- whimwren_storage_source_runtime_v2 copies the LOGIN role clued_storage_source_runtime_v2: INHERIT, connection
-- limit 2, read-only transactions and the same timeouts, and its only privilege is membership in the reader role.
-- It is created with PASSWORD NULL, so nobody can log in as it until its password is set outside this file; no
-- password, verifier or connection string belongs here. The old roles stay as they are and keep working; the
-- release secret moves to the new role later, and the old roles are dropped only after that.
--
-- Rollback: drop role whimwren_storage_source_runtime_v2; drop role whimwren_storage_source_reader_v2
-- (after revoking their grants). Nothing else changes.

-- A database built only up to before the rename expand (some test replays) still has the old names, where these
-- copies would be the old roles themselves; there is nothing to copy then. The schema name is built so that a
-- whole-word whimwren_ to clued_ translation of this file does not change it.
do $$
declare
  v_old text;
  v_new text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then
    return;
  end if;
  if exists(select 1 from pg_catalog.pg_roles where rolname in ('whimwren_storage_source_reader_v2','whimwren_storage_source_runtime_v2')) then
    raise exception 'whimwren_storage_source_role_already_exists' using errcode='42501';
  end if;
  create role whimwren_storage_source_reader_v2 nologin
    nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;
  create role whimwren_storage_source_runtime_v2 login
    nosuperuser nocreatedb nocreaterole inherit noreplication nobypassrls
    connection limit 2 password null;

  grant usage on schema whimwren_storage_source to whimwren_storage_source_reader_v2;
  grant execute on function whimwren_storage_source.authorization_request_snapshot_v2(uuid) to whimwren_storage_source_reader_v2;
  grant whimwren_storage_source_reader_v2 to whimwren_storage_source_runtime_v2;

  alter role whimwren_storage_source_runtime_v2 set default_transaction_read_only = on;
  alter role whimwren_storage_source_runtime_v2 set statement_timeout = '15s';
  alter role whimwren_storage_source_runtime_v2 set idle_in_transaction_session_timeout = '15s';
  alter role whimwren_storage_source_runtime_v2 set lock_timeout = '5s';

  -- Readback: the new pair grants exactly what the old pair grants (the shim schema excepted).
  select string_agg(x, ',' order by x) into v_old from (
    select 'fn:' || p.oid::regprocedure::text x from pg_proc p, aclexplode(p.proacl) a
      where a.grantee = 'clued_storage_source_reader_v2'::regrole
    union all select 'schema:' || n.nspname from pg_namespace n, aclexplode(n.nspacl) a
      where a.grantee = 'clued_storage_source_reader_v2'::regrole and n.nspname <> 'clued_storage_source'
    union all select 'table:' || c.oid::regclass::text from pg_class c, aclexplode(c.relacl) a
      where a.grantee = 'clued_storage_source_reader_v2'::regrole) s;
  select string_agg(x, ',' order by x) into v_new from (
    select 'fn:' || p.oid::regprocedure::text x from pg_proc p, aclexplode(p.proacl) a
      where a.grantee = 'whimwren_storage_source_reader_v2'::regrole
    union all select 'schema:' || n.nspname from pg_namespace n, aclexplode(n.nspacl) a
      where a.grantee = 'whimwren_storage_source_reader_v2'::regrole
    union all select 'table:' || c.oid::regclass::text from pg_class c, aclexplode(c.relacl) a
      where a.grantee = 'whimwren_storage_source_reader_v2'::regrole) s;
  if v_old is distinct from v_new then
    raise exception 'whimwren_storage_source_reader_grants_differ old=% new=%', v_old, v_new;
  end if;
  -- The old LOGIN role was made outside the migrations, so it is compared only where it exists (production).
  if (select array_agg(c order by c) from unnest((select rolconfig from pg_roles where rolname = 'whimwren_storage_source_runtime_v2')) c)
     is distinct from array['default_transaction_read_only=on','idle_in_transaction_session_timeout=15s',
                            'lock_timeout=5s','statement_timeout=15s']
     or (exists(select 1 from pg_roles where rolname = 'clued_storage_source_runtime_v2')
         and (select array_agg(c order by c) from unnest((select rolconfig from pg_roles where rolname = 'whimwren_storage_source_runtime_v2')) c)
             is distinct from
             (select array_agg(c order by c) from unnest((select rolconfig from pg_roles where rolname = 'clued_storage_source_runtime_v2')) c)) then
    raise exception 'whimwren_storage_source_runtime_settings_differ';
  end if;
  if (select rolconnlimit from pg_roles where rolname = 'whimwren_storage_source_runtime_v2') <> 2
     or not pg_has_role('whimwren_storage_source_runtime_v2', 'whimwren_storage_source_reader_v2', 'usage') then
    raise exception 'whimwren_storage_source_runtime_shape_wrong';
  end if;
end $$;
