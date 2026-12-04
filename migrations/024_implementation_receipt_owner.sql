ALTER TABLE plugin_polyforge_graph_ff7d84e8bb.adlc_implementation_receipts
  ADD COLUMN owner_company_id uuid;

-- A PR is one external operation. Retain ownership even after a company is
-- removed. Legacy receipts without a unique source run stay unavailable.
UPDATE plugin_polyforge_graph_ff7d84e8bb.adlc_implementation_receipts r
SET owner_company_id=owner.company_id
FROM (
  SELECT entry AS run_id, min(company_id::text)::uuid AS company_id
  FROM plugin_polyforge_graph_ff7d84e8bb.graph_state
  WHERE section='runs' AND document->>'id'=entry
    AND document#>>'{input,paperclipCompanyId}'=company_id::text
  GROUP BY entry HAVING count(*)=1
) owner
WHERE r.receipt->>'runId'=owner.run_id;
