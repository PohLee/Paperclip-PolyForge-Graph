-- Private plugin storage. Do not mirror mixed decision history into issue docs.
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_cont_export (
 company_id uuid NOT NULL REFERENCES public.companies(id), delivery_id text NOT NULL,
 epoch bigint NOT NULL CHECK (epoch >= 1), revision bigint NOT NULL CHECK (revision >= 0),
 filter_digest text NOT NULL, writer_instance_id text NOT NULL,
 event_head text NOT NULL, bytes text NOT NULL, sidecar jsonb NOT NULL,
 generation bigint NOT NULL DEFAULT 1 CHECK (generation >= 1),
 PRIMARY KEY (company_id,delivery_id,epoch,revision,filter_digest)
);
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_cont_export_quarantine (
 seq bigserial PRIMARY KEY, company_id uuid NOT NULL, delivery_id text NOT NULL,
 reason text NOT NULL, record jsonb NOT NULL
);
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.archive_cont_export() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO plugin_polyforge_graph_ff7d84e8bb.graph_cont_export_quarantine (company_id,delivery_id,reason,record)
 VALUES (OLD.company_id,OLD.delivery_id,'export_rebuilt',to_jsonb(OLD));
 RETURN NEW;
END $$;
CREATE TRIGGER graph_cont_export_archive BEFORE UPDATE ON plugin_polyforge_graph_ff7d84e8bb.graph_cont_export
 FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.archive_cont_export();
