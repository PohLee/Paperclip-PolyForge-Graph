CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner (
 company_id uuid NOT NULL, delivery_id text NOT NULL, writer_instance_id text NOT NULL,
 epoch bigint NOT NULL CHECK (epoch >= 1), revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
 state jsonb NOT NULL, "freeze" jsonb, PRIMARY KEY (company_id, delivery_id));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_cont_event (
 company_id uuid NOT NULL, delivery_id text NOT NULL, seq bigint NOT NULL CHECK (seq > 0),
 event_id text NOT NULL, type text NOT NULL, epoch bigint NOT NULL, actor jsonb NOT NULL,
 body jsonb NOT NULL, prev text NOT NULL, digest text NOT NULL, at timestamptz NOT NULL,
 projection jsonb NOT NULL,
 PRIMARY KEY (company_id, delivery_id, seq), UNIQUE (company_id, delivery_id, event_id),
 FOREIGN KEY (company_id, delivery_id) REFERENCES plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner(company_id, delivery_id));
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.graph_cont_quarantine (
 company_id uuid NOT NULL, delivery_id text NOT NULL, quarantine_id text NOT NULL,
 reason text NOT NULL, record jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (company_id, delivery_id, quarantine_id));
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_cont_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'continuity events are immutable'; END $$;
CREATE TRIGGER graph_cont_event_immutable BEFORE UPDATE OR DELETE ON plugin_polyforge_graph_ff7d84e8bb.graph_cont_event FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.reject_cont_event_change();
-- The insert holds the owner row lock; advancing its projection in this trigger keeps
-- the fence, event and projection in the same database statement and transaction.
CREATE FUNCTION plugin_polyforge_graph_ff7d84e8bb.advance_cont_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE plugin_polyforge_graph_ff7d84e8bb.graph_delivery_owner SET revision=revision+1, state=NEW.projection
 WHERE company_id=NEW.company_id AND delivery_id=NEW.delivery_id AND epoch=NEW.epoch;
 IF NOT FOUND THEN RAISE EXCEPTION 'stale continuity owner'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER graph_cont_event_projection AFTER INSERT ON plugin_polyforge_graph_ff7d84e8bb.graph_cont_event FOR EACH ROW EXECUTE FUNCTION plugin_polyforge_graph_ff7d84e8bb.advance_cont_projection();
