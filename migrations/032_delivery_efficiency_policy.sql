CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_eff_policy (
 company_id uuid NOT NULL, project_id text NOT NULL, revision bigint NOT NULL,
 doc jsonb NOT NULL, digest text NOT NULL, actor jsonb NOT NULL, authority_ref text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,project_id,revision));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_eff_policy_head (
 company_id uuid NOT NULL, project_id text NOT NULL, revision bigint NOT NULL, digest text NOT NULL,
 PRIMARY KEY(company_id,project_id), FOREIGN KEY(company_id,project_id,revision)
 REFERENCES plugin_polyforge_graph_ff7d84e8bb.graph_eff_policy(company_id,project_id,revision));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_eff_reco (
 company_id uuid NOT NULL, project_id text NOT NULL, reco_key text NOT NULL, state text NOT NULL,
 doc jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,project_id,reco_key));
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_eff_policy_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'efficiency policy revisions are immutable'; END $$;
CREATE TRIGGER graph_eff_policy_immutable BEFORE UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_eff_policy FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_eff_policy_change();
