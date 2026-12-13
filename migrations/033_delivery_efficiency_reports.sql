CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_eff_report (
 company_id uuid NOT NULL, project_id text NOT NULL, revision bigint NOT NULL, audience text NOT NULL,
 basis jsonb NOT NULL, policy_revision bigint NOT NULL, report_digest text NOT NULL, attachment_ref text NOT NULL,
 supersedes bigint, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,project_id,revision,audience));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_eff_cache (
 company_id uuid NOT NULL, project_id text NOT NULL, cache_key text NOT NULL, role text NOT NULL,
 visibility text NOT NULL, version text NOT NULL, digest text NOT NULL, pack jsonb NOT NULL,
 PRIMARY KEY(company_id,project_id,cache_key));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_eff_access_log (
 company_id uuid NOT NULL, project_id text NOT NULL, report_revision bigint NOT NULL,
 viewer text NOT NULL, ref text NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_eff_report_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'efficiency reports are immutable'; END $$;
CREATE TRIGGER graph_eff_report_immutable BEFORE UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_eff_report FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_eff_report_change();
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_eff_access_log_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'efficiency access log is append-only'; END $$;
CREATE TRIGGER graph_eff_access_log_immutable BEFORE UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_eff_access_log FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_eff_access_log_change();
