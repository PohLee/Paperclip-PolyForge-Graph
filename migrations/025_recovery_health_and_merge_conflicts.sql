ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.adlc_merge_requests
  DROP CONSTRAINT adlc_merge_requests_execution_state_check,
  ADD CONSTRAINT adlc_merge_requests_execution_state_check CHECK
    (execution_state IN ('verified','verification-failed','recorded','merged-unverified','ownership-conflict'));

ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_state ADD COLUMN recovery_warned_at timestamptz;
CREATE INDEX graph_state_recovery_health ON plugin_polyforge_graph_ff7d84e8bb.graph_state
  (recovery_warned_at NULLS FIRST, company_id) WHERE section='';
CREATE INDEX graph_state_recovery_status ON plugin_polyforge_graph_ff7d84e8bb.graph_state
  (company_id,(document->>'status'),last_recovery_check NULLS FIRST,entry) WHERE section='runs';
