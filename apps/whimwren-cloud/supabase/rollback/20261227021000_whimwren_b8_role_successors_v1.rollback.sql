-- Rollback for 20261227021000_whimwren_b8_role_successors_v1.sql.
-- Use it only while nothing logs in or switches in as a new role yet: once the new gateway token or the new
-- release login is in use, put the old token or login back first. It restores the five gateway functions and
-- the policy role lists from their saved copies, then drops the two new roles (they own nothing, so DROP OWNED
-- only revokes what the migration granted). The old roles are not touched.
-- DROP OWNED needs the role's privileges: the hosted postgres is not a superuser and holds the roles it created with
-- admin but without inherit, so it first grants itself inherit (PostgreSQL 16 and later; scripts/drill-test-sync.mjs
-- does the same). Dropping the role removes that grant again.
begin;
set local lock_timeout = '5s';
set local search_path = '';
do $$
declare
  r record;
begin
  for r in select row_key, old_value from whimwren_private.b8_fn14_backup_v1 where kind = 'b8role_gateway_fn' loop
    execute r.old_value #>> '{}';
  end loop;
  for r in select row_key, old_value from whimwren_private.b8_fn14_backup_v1 where kind = 'b8role_policy' loop
    execute pg_catalog.format('alter policy %I on %s to %s',
      pg_catalog.substr(r.row_key, pg_catalog.length(pg_catalog.split_part(r.row_key, ' ', 1)) + 2),
      pg_catalog.split_part(r.row_key, ' ', 1),
      (select pg_catalog.string_agg(pg_catalog.quote_ident(x), ', ') from pg_catalog.jsonb_array_elements_text(r.old_value) x));
  end loop;
  delete from whimwren_private.b8_fn14_backup_v1 where kind in ('b8role_gateway_fn', 'b8role_policy');
  for r in select n from pg_catalog.unnest(array['whimwren_worker_gateway', 'whimwren_release_turing']) n
            where pg_catalog.to_regrole(n) is not null loop
    if pg_catalog.current_setting('server_version_num')::int >= 160000 then
      execute pg_catalog.format('grant %I to current_user with inherit true', r.n);
    end if;
    execute pg_catalog.format('drop owned by %I', r.n);
    execute pg_catalog.format('drop role %I', r.n);
  end loop;
end
$$;
notify pgrst, 'reload schema';
commit;
