CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_sched_policy (
 company_id uuid NOT NULL, scope_kind text NOT NULL, scope_id text NOT NULL, revision bigint NOT NULL,
 policy jsonb NOT NULL, digest text NOT NULL, actor text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,scope_kind,scope_id,revision));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_sched_policy_head (
 company_id uuid NOT NULL, scope_kind text NOT NULL, scope_id text NOT NULL, revision bigint NOT NULL,
 PRIMARY KEY(company_id,scope_kind,scope_id), FOREIGN KEY(company_id,scope_kind,scope_id,revision)
 REFERENCES plugin_polyforge_graph_ff7d84e8bb.graph_sched_policy(company_id,scope_kind,scope_id,revision));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_capacity_scope (
 company_id uuid NOT NULL, scope_key text NOT NULL, revision bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,scope_key));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry (
 company_id uuid NOT NULL, entry_id text NOT NULL, delivery_key text NOT NULL, project_id text NOT NULL, wave_id text,
 role_class text NOT NULL, pool_id text NOT NULL, resources jsonb NOT NULL DEFAULT '[]',
 state text NOT NULL CHECK(state IN ('reserved','sent','started','exit_confirmed','never_started_proved','cancel_requested','unknown','released')),
 execution_id text, reserved_at timestamptz NOT NULL, sent_at timestamptz, started_at timestamptz, released_at timestamptz,
 release_cause text, fence bigint NOT NULL DEFAULT 0, request jsonb NOT NULL, PRIMARY KEY(company_id,entry_id));
CREATE UNIQUE INDEX graph_capacity_execution ON plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry(company_id,execution_id) WHERE execution_id IS NOT NULL;
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_capacity_resource_hold (
 company_id uuid NOT NULL, resource_kind text NOT NULL, resource_id text NOT NULL, entry_id text NOT NULL,
 mode text NOT NULL CHECK(mode IN ('shared','exclusive')), PRIMARY KEY(company_id,resource_kind,resource_id,entry_id),
 FOREIGN KEY(company_id,entry_id) REFERENCES plugin_polyforge_graph_ff7d84e8bb.graph_capacity_entry(company_id,entry_id));
CREATE UNIQUE INDEX graph_capacity_resource_exclusive ON plugin_polyforge_graph_ff7d84e8bb.graph_capacity_resource_hold(company_id,resource_kind,resource_id) WHERE mode='exclusive';
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_pool (pool_id text PRIMARY KEY, config jsonb NOT NULL, state jsonb NOT NULL, revision bigint NOT NULL DEFAULT 0);
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_pool_share (pool_id text NOT NULL REFERENCES plugin_polyforge_graph_ff7d84e8bb.graph_pool(pool_id), company_id uuid NOT NULL, project_id text NOT NULL, host_id text NOT NULL, max_agents integer NOT NULL CHECK(max_agents>=0), max_starts_per_minute integer NOT NULL CHECK(max_starts_per_minute>=0), PRIMARY KEY(pool_id,company_id,project_id,host_id));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_pool_start (pool_id text NOT NULL REFERENCES plugin_polyforge_graph_ff7d84e8bb.graph_pool(pool_id), started_at timestamptz NOT NULL, entry_id text NOT NULL, kind text NOT NULL, PRIMARY KEY(pool_id,entry_id));
CREATE INDEX graph_pool_start_window ON plugin_polyforge_graph_ff7d84e8bb.graph_pool_start(pool_id,started_at);
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_sched_delivery (company_id uuid NOT NULL, delivery_key text NOT NULL, revision bigint NOT NULL, doc jsonb NOT NULL, PRIMARY KEY(company_id,delivery_key));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_sched_event (company_id uuid NOT NULL, delivery_key text NOT NULL, seq bigint NOT NULL, type text NOT NULL, payload jsonb NOT NULL, at timestamptz NOT NULL, PRIMARY KEY(company_id,delivery_key,seq));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_promotion_queue (company_id uuid NOT NULL, repository_id text NOT NULL, target_branch text NOT NULL, seq bigint NOT NULL, candidate_id text NOT NULL, state text NOT NULL, promotion_key text NOT NULL UNIQUE, PRIMARY KEY(company_id,repository_id,target_branch,seq));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_finding_original (company_id uuid NOT NULL, delivery_key text NOT NULL, finding_id text NOT NULL, seat_id text NOT NULL, binding jsonb NOT NULL, original jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,delivery_key,finding_id));
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_finding_original_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'finding originals are immutable'; END $$;
CREATE TRIGGER graph_finding_original_immutable BEFORE UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_finding_original FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_finding_original_change();
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_finding_restricted (company_id uuid NOT NULL, delivery_key text NOT NULL, finding_id text NOT NULL, revision bigint NOT NULL, disposition jsonb NOT NULL, actor text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,delivery_key,finding_id,revision), FOREIGN KEY(company_id,delivery_key,finding_id) REFERENCES plugin_polyforge_graph_ff7d84e8bb.graph_finding_original(company_id,delivery_key,finding_id));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_vote (company_id uuid NOT NULL, delivery_key text NOT NULL, seat_id text NOT NULL, binding_id text NOT NULL, vote jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,delivery_key,seat_id,binding_id));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_unit_dispatch (company_id uuid NOT NULL, graph_run_id text NOT NULL, node_id text NOT NULL, attempt integer NOT NULL, unit_id text NOT NULL, issue_id uuid REFERENCES public.issues(id) ON DELETE SET NULL, agent_id uuid REFERENCES public.agents(id) ON DELETE SET NULL, agent_run_id uuid, state text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,graph_run_id,node_id,attempt,unit_id));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_sched_quarantine (
 company_id uuid NOT NULL, quarantine_id text NOT NULL, reason text NOT NULL, record jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,quarantine_id));
