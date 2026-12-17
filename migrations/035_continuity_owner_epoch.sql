-- Upgrade valid legacy epoch-zero ownership; refuse ambiguous documents.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner
   WHERE writer_instance_id IS NULL OR writer_instance_id = '' OR epoch < 0 OR revision < 0
      OR state->'activeOwner'->>'instanceId' IS DISTINCT FROM writer_instance_id
      OR state->'activeOwner'->>'epoch' IS DISTINCT FROM epoch::text
      OR state->'activeOwner'->>'state' NOT IN ('active','frozen')
      OR state->'activeOwner'->>'state' IS NULL
      OR (("freeze" IS NULL) IS DISTINCT FROM (state->'activeOwner'->>'state' = 'active')))
 THEN RAISE EXCEPTION 'invalid legacy continuity ownership'; END IF;
 UPDATE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner
 SET epoch=1, state=jsonb_set(state,'{activeOwner,epoch}','1'::jsonb)
 WHERE epoch=0;
END $$;
ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner
 DROP CONSTRAINT IF EXISTS graph_delivery_owner_epoch_check;
ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner
 ADD CONSTRAINT graph_delivery_owner_epoch_check CHECK (epoch >= 1);
