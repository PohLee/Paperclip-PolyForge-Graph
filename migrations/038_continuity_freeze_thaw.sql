-- Serialize freezes with every capacity entry and legacy resource-hold mutation.
INSERT INTO plugin_polyforge_graph_ff7d84e8bb.graph_capacity_scope (company_id,scope_key,revision)
 VALUES ('00000000-0000-0000-0000-000000000000','instance',0) ON CONFLICT DO NOTHING;
CREATE UNIQUE INDEX graph_cont_freeze_once ON plugin_polyforge_graph_ff7d84e8bb.graph_cont_event
 (company_id,delivery_id,((body->'freeze'->>'handoffId'))) WHERE type='owner.freeze';

CREATE OR REPLACE FUNCTION plugin_polyforge_graph_ff7d84e8bb.advance_cont_projection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner%ROWTYPE;
BEGIN
 SELECT * INTO o FROM plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner
 WHERE company_id=NEW.company_id AND delivery_id=NEW.delivery_id FOR UPDATE;
 IF NOT FOUND OR o.epoch<>NEW.epoch THEN RAISE EXCEPTION 'stale continuity owner'; END IF;
 IF NEW.type='owner.freeze' THEN
  IF o."freeze" IS NOT NULL OR o.state->'activeOwner'->>'state' IS DISTINCT FROM 'active'
    OR NEW.body->'owner'->>'writerInstanceId' IS DISTINCT FROM o.writer_instance_id
    OR NEW.body->'owner'->>'epoch' IS DISTINCT FROM o.epoch::text
    OR NEW.body->'owner'->>'revision' IS DISTINCT FROM o.revision::text
    OR NEW.body->'freeze'->'freezeKey'->>'writeEpoch' IS DISTINCT FROM o.epoch::text
    OR NEW.body->'freeze'->'freezeKey'->>'writeRevision' IS DISTINCT FROM o.revision::text
    OR NEW.body->'freeze'->'freezeKey'->>'sourceInstanceId' IS DISTINCT FROM o.writer_instance_id
    OR NEW.body->'freeze'->>'handoffId' IS NULL
    OR NEW.projection->'activeOwner'->>'state' IS DISTINCT FROM 'frozen'
    OR NEW.projection->'activeOwner'->'freeze' IS DISTINCT FROM NEW.body->'freeze'
    OR NEW.projection->'activeOwner'->>'epoch' IS DISTINCT FROM o.epoch::text
    OR NEW.projection->'activeOwner'->>'instanceId' IS DISTINCT FROM o.writer_instance_id
  THEN RAISE EXCEPTION 'invalid continuity freeze'; END IF;
  UPDATE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner
  SET revision=revision+1,state=NEW.projection,"freeze"=NEW.body->'freeze'
  WHERE company_id=NEW.company_id AND delivery_id=NEW.delivery_id;
 ELSIF NEW.type='owner.thaw' THEN
  IF o."freeze" IS NULL OR o.state->'activeOwner'->>'state' IS DISTINCT FROM 'frozen'
    OR NEW.body->'owner'->>'writerInstanceId' IS DISTINCT FROM o.writer_instance_id
    OR NEW.body->'owner'->>'epoch' IS DISTINCT FROM o.epoch::text
    OR NEW.body->'owner'->>'revision' IS DISTINCT FROM o.revision::text
    OR NEW.body->'freeze' IS DISTINCT FROM o."freeze"
    OR NEW.projection->'activeOwner'->>'state' IS DISTINCT FROM 'active'
    OR NEW.projection->'activeOwner'->>'epoch' IS DISTINCT FROM (o.epoch+1)::text
    OR NEW.projection->'activeOwner'->>'instanceId' IS DISTINCT FROM o.writer_instance_id
    OR (NEW.projection->'activeOwner'->'freeze' IS NOT NULL AND NEW.projection->'activeOwner'->'freeze'<>'null'::jsonb)
  THEN RAISE EXCEPTION 'invalid continuity thaw'; END IF;
  UPDATE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner
  SET epoch=epoch+1,revision=revision+1,state=NEW.projection,"freeze"=NULL
  WHERE company_id=NEW.company_id AND delivery_id=NEW.delivery_id;
 ELSE
  IF o."freeze" IS NOT NULL OR o.state->'activeOwner'->>'state' IS DISTINCT FROM 'active' OR NEW.type LIKE 'owner.%' OR NEW.type LIKE 'handoff.%' THEN RAISE EXCEPTION 'continuity writer frozen'; END IF;
  UPDATE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner SET revision=revision+1,state=NEW.projection
  WHERE company_id=NEW.company_id AND delivery_id=NEW.delivery_id;
 END IF;
 RETURN NEW;
END $$;

-- The 036 revision trigger executes first and holds the global capacity scope.
-- This check therefore runs after a competing freeze has committed or aborted.
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_frozen_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c uuid; old_c uuid; d text; old_d text;
BEGIN
 IF TG_TABLE_NAME='graph_capacity_entry' THEN
  c:=NEW.company_id; old_c:=OLD.company_id; d:=NEW.delivery_key; old_d:=OLD.delivery_key;
 ELSE
  c:=NEW.company_id; old_c:=OLD.company_id;
  SELECT delivery_key INTO d FROM plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry
   WHERE company_id=c AND entry_id=NEW.entry_id;
  SELECT delivery_key INTO old_d FROM plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry
   WHERE company_id=old_c AND entry_id=OLD.entry_id;
 END IF;
 IF EXISTS (SELECT 1 FROM plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner o
  WHERE ((o.company_id=c AND o.state->'delivery'->'ref'->>'deliveryKey'=d)
    OR (o.company_id=old_c AND o.state->'delivery'->'ref'->>'deliveryKey'=old_d))
   AND (o."freeze" IS NOT NULL OR EXISTS (
    SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(o.state->'handoff')='object' THEN o.state->'handoff' ELSE '{}'::jsonb END) h
    WHERE h.value ? 'voided')))
 THEN RAISE EXCEPTION 'delivery capacity frozen or fenced'; END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER graph_capacity_entry_z_frozen AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_frozen_capacity();
CREATE TRIGGER graph_capacity_hold_z_frozen AFTER INSERT OR UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_capacity_resource_hold FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_frozen_capacity();
