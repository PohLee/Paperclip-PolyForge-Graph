-- Durable PR branch synchronization. One row is one refresh generation for a
-- repository PR. The host verifies each result against GitHub before it records
-- the pure-sync mapping, so the mapping is server-authored evidence only.
ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.adlc_merge_requests
  DROP CONSTRAINT adlc_merge_requests_execution_state_check,
  ADD CONSTRAINT adlc_merge_requests_execution_state_check CHECK
    (execution_state IN ('verified','verification-failed','recorded','merged-unverified','ownership-conflict',
      'sync-pending','superseded'));

CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.adlc_branch_syncs (
  sync_id text PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  project_id text NOT NULL,
  repository_id bigint NOT NULL,
  repository text NOT NULL,
  pull_number bigint NOT NULL CHECK (pull_number > 0),
  generation bigint NOT NULL CHECK (generation > 0),
  source_run_id text NOT NULL,
  request_ref jsonb NOT NULL,
  original_head_sha text NOT NULL CHECK (original_head_sha ~ '^[a-f0-9]{40}$'),
  authorized_head_sha text NOT NULL CHECK (authorized_head_sha ~ '^[a-f0-9]{40}$'),
  base_sha text NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  target_base_sha text CHECK (target_base_sha ~ '^[a-f0-9]{40}$'),
  state text NOT NULL CHECK (state IN ('queued','updating','awaiting-readback','synced','retry-wait',
    'completed','handed-off','blocked')),
  reason text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  fence bigint NOT NULL DEFAULT 0,
  claim_owner text,
  claim_expires_at timestamptz,
  next_attempt_at timestamptz,
  result_head_sha text CHECK (result_head_sha ~ '^[a-f0-9]{40}$'),
  result_base_sha text CHECK (result_base_sha ~ '^[a-f0-9]{40}$'),
  mapping jsonb,
  successor_run_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK ((result_head_sha IS NULL) = (mapping IS NULL)),
  CHECK (state <> 'synced' OR result_head_sha IS NOT NULL)
);

-- One active refresh per PR, and each generation number is used once.
CREATE UNIQUE INDEX adlc_branch_syncs_active ON plugin_polyforge_graph_ff7d84e8bb.adlc_branch_syncs
  (repository_id, pull_number) WHERE state IN ('queued','updating','awaiting-readback','synced','retry-wait');
CREATE UNIQUE INDEX adlc_branch_syncs_generation ON plugin_polyforge_graph_ff7d84e8bb.adlc_branch_syncs
  (repository_id, pull_number, generation);
CREATE INDEX adlc_branch_syncs_due ON plugin_polyforge_graph_ff7d84e8bb.adlc_branch_syncs
  (updated_at) WHERE state IN ('queued','updating','awaiting-readback','synced','retry-wait');
CREATE INDEX adlc_branch_syncs_result ON plugin_polyforge_graph_ff7d84e8bb.adlc_branch_syncs
  (company_id, repository_id, pull_number, result_head_sha) WHERE result_head_sha IS NOT NULL;
CREATE INDEX adlc_branch_syncs_successor ON plugin_polyforge_graph_ff7d84e8bb.adlc_branch_syncs
  (company_id, successor_run_id) WHERE successor_run_id IS NOT NULL;
