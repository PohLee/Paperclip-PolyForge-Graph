CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_execution_observation (
 company_id uuid NOT NULL, entry_id text NOT NULL, execution_id text NOT NULL,
 graph_run_id text NOT NULL, node_id text NOT NULL, attempt integer NOT NULL, unit_id text NOT NULL,
 agent_id uuid NOT NULL, issue_id uuid NOT NULL, fence bigint NOT NULL,
 kind text NOT NULL CHECK (kind IN ('start','finish')), event_type text NOT NULL,
 actual jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,entry_id,execution_id,kind));
