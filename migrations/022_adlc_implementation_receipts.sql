CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.adlc_implementation_receipts (
  repository_id bigint NOT NULL,
  pull_number bigint NOT NULL,
  receipt jsonb NOT NULL,
  PRIMARY KEY (repository_id, pull_number)
);
