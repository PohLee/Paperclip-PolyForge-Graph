ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry
 ADD COLUMN transition_proof jsonb;

ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry
 DROP CONSTRAINT graph_capacity_entry_state_check;
ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry
 ADD CONSTRAINT graph_capacity_entry_state_check CHECK
 (state IN ('reserved','sent','started','exit_confirmed','never_started_proved','cancel_requested','unknown','settled-abandoned','released'));

CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_delivery_evidence_change()
 RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
   RAISE EXCEPTION 'delivery evidence is immutable';
 END $$;
CREATE TRIGGER graph_vote_immutable BEFORE UPDATE OR DELETE
 ON plugin_polyforge_graph_ff7d84e8bb.graph_vote FOR EACH ROW
 EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_delivery_evidence_change();
CREATE TRIGGER graph_finding_restricted_immutable BEFORE UPDATE OR DELETE
 ON plugin_polyforge_graph_ff7d84e8bb.graph_finding_restricted FOR EACH ROW
 EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_delivery_evidence_change();
CREATE TRIGGER graph_sched_event_immutable BEFORE UPDATE OR DELETE
 ON plugin_polyforge_graph_ff7d84e8bb.graph_sched_event FOR EACH ROW
 EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_delivery_evidence_change();
