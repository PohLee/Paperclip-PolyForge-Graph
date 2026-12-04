ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.graph_state
  ADD COLUMN section text NOT NULL DEFAULT '',
  ADD COLUMN last_recovery_check timestamptz,
  ADD COLUMN entry text NOT NULL DEFAULT '',
  DROP CONSTRAINT graph_state_pkey,
  ADD PRIMARY KEY (company_id, section, entry);

INSERT INTO plugin_polyforge_graph_ff7d84e8bb.graph_state
    (company_id, revision, updated_at, section, entry, document)
SELECT s.company_id, s.revision, s.updated_at, part.name, item.key, item.value
FROM plugin_polyforge_graph_ff7d84e8bb.graph_state s
CROSS JOIN (VALUES ('packs'), ('runs'), ('deliveries'), ('idempotency')) part(name)
CROSS JOIN LATERAL jsonb_each(s.document -> part.name) item
WHERE s.section='';

INSERT INTO plugin_polyforge_graph_ff7d84e8bb.graph_state
    (company_id, revision, updated_at, section, entry, document)
SELECT s.company_id, s.revision, s.updated_at, part.name, (item.ordinality-1)::text, item.value
FROM plugin_polyforge_graph_ff7d84e8bb.graph_state s
CROSS JOIN (VALUES ('decisions'), ('audit')) part(name)
CROSS JOIN LATERAL jsonb_array_elements(s.document -> part.name) WITH ORDINALITY item
WHERE s.section='';

UPDATE plugin_polyforge_graph_ff7d84e8bb.graph_state
SET document=document - ARRAY['packs','runs','deliveries','idempotency','decisions','audit']
WHERE section='';

-- Keep the shape of company control metadata. Store growing control histories by ordinal.
INSERT INTO plugin_polyforge_graph_ff7d84e8bb.graph_state
    (company_id,revision,updated_at,section,entry,document)
SELECT s.company_id,s.revision,s.updated_at,'control.' || part.key,(item.ordinality-1)::text,item.value
FROM plugin_polyforge_graph_ff7d84e8bb.graph_state s
CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(s.document->'control')='object' THEN s.document->'control' ELSE '{}'::jsonb END) part
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(part.value)='array' THEN part.value ELSE '[]'::jsonb END)
  WITH ORDINALITY item
WHERE s.section='' AND part.key IN ('audit','outbox','intake','plans','goalHistory','knowledge','feedback',
  'evidenceReceipts','handoffs','shadowContexts','shadows','reviews','adjustments','escalations');

UPDATE plugin_polyforge_graph_ff7d84e8bb.graph_state s SET document=jsonb_set(s.document,'{control}',(
  SELECT jsonb_object_agg(part.key, CASE WHEN jsonb_typeof(part.value)='array' AND part.key IN
    ('audit','outbox','intake','plans','goalHistory','knowledge','feedback','evidenceReceipts','handoffs',
     'shadowContexts','shadows','reviews','adjustments','escalations') THEN '[]'::jsonb ELSE part.value END)
  FROM jsonb_each(CASE WHEN jsonb_typeof(s.document->'control')='object' THEN s.document->'control' ELSE '{}'::jsonb END) part))
WHERE s.section='' AND jsonb_typeof(s.document->'control')='object' AND s.document->'control'<>'{}'::jsonb;

CREATE INDEX graph_state_run_audit ON plugin_polyforge_graph_ff7d84e8bb.graph_state (company_id, (document->>'runId')) WHERE section='audit';
CREATE INDEX graph_state_control_run_audit ON plugin_polyforge_graph_ff7d84e8bb.graph_state (company_id, (document#>>'{newRef,runId}')) WHERE section='control.audit';
CREATE INDEX graph_state_changed_parts ON plugin_polyforge_graph_ff7d84e8bb.graph_state (company_id, revision);
CREATE INDEX graph_state_recoverable_runs ON plugin_polyforge_graph_ff7d84e8bb.graph_state (company_id, last_recovery_check NULLS FIRST, entry)
WHERE section='runs' AND document->>'status' IN ('running','paused');
CREATE INDEX graph_state_delivery_runs ON plugin_polyforge_graph_ff7d84e8bb.graph_state (company_id, (document->>'deliveryKey'))
WHERE section='runs' AND document->>'status' IN ('running','paused');
CREATE INDEX graph_state_products ON plugin_polyforge_graph_ff7d84e8bb.graph_state (company_id, (document->>'proposalId'))
WHERE section='decisions' AND document->>'type'='product';
