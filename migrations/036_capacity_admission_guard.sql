ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry
 ADD COLUMN scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
 ADD COLUMN commitment jsonb,
 ADD COLUMN cost_settlement jsonb,
 ADD COLUMN cost_reconciled boolean NOT NULL DEFAULT false;

-- Derive guards from durable columns, including rows created by older writers.
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.capacity_entry_scopes(e plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry)
RETURNS TABLE(company_id uuid, scope_key text) LANGUAGE sql AS $$
 SELECT '00000000-0000-0000-0000-000000000000'::uuid, 'instance'
 UNION SELECT e.company_id, 'company'
 UNION SELECT e.company_id, 'project:' || e.project_id
 UNION SELECT e.company_id, 'delivery:' || e.delivery_key
 UNION SELECT e.company_id, 'wave:' || e.wave_id WHERE e.wave_id IS NOT NULL
 UNION SELECT e.company_id, 'role:review:' || e.project_id WHERE e.role_class='review'
 UNION SELECT e.company_id, 'provider:' || e.project_id || ':' || e.pool_id
 UNION SELECT '00000000-0000-0000-0000-000000000000'::uuid, 'pool:' || e.pool_id
 UNION SELECT '00000000-0000-0000-0000-000000000000'::uuid, 'resource:' || (r->>'kind')
 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.resources)='array' THEN e.resources ELSE '[]'::jsonb END) r WHERE r->>'kind' IS NOT NULL
$$;
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_entry_revisions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s record;
BEGIN
 FOR s IN SELECT DISTINCT company_id,scope_key FROM (
  SELECT * FROM plugin_polyforge_graph_ff7d84e8bb.capacity_entry_scopes(OLD) WHERE TG_OP <> 'INSERT'
  UNION ALL SELECT * FROM plugin_polyforge_graph_ff7d84e8bb.capacity_entry_scopes(NEW) WHERE TG_OP <> 'DELETE'
 ) q ORDER BY company_id,scope_key LOOP
  INSERT INTO plugin_polyforge_graph_ff7d84e8bb.graph_capacity_scope AS g (company_id,scope_key,revision)
  VALUES (s.company_id,s.scope_key,1)
  ON CONFLICT (company_id,scope_key) DO UPDATE SET revision=g.revision+1;
 END LOOP;
 RETURN NULL;
END $$;
CREATE TRIGGER graph_capacity_entry_revision AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry
 FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_entry_revisions();
-- Old resource-hold writers also invalidate every in-flight snapshot.
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO plugin_polyforge_graph_ff7d84e8bb.graph_capacity_scope AS g (company_id,scope_key,revision)
 VALUES ('00000000-0000-0000-0000-000000000000','instance',1)
 ON CONFLICT (company_id,scope_key) DO UPDATE SET revision=g.revision+1;
 RETURN NULL;
END $$;
CREATE TRIGGER graph_capacity_hold_revision AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_capacity_resource_hold
 FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();

-- Admission also depends on these protected snapshots. Any change after the
-- revision read must invalidate the pending insert.
CREATE TRIGGER capacity_policy_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_sched_policy_head FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_delivery_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_sched_delivery FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_owner_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_pool_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_pool FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_pool_share_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_pool_share FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_pool_start_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_pool_start FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_dispatch_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_dispatch FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_slot_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_dispatch_slot FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_policy_row_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_sched_policy FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_graph_state_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_state FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
CREATE TRIGGER capacity_graph_config_fence AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_config FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.bump_capacity_hold_revision();
