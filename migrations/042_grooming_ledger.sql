-- Project codebase-grooming ledger. One row per company, Paperclip project and canonical
-- repository. The append-only event list is replaced with one compare-and-set UPDATE on
-- revision, so a multi-event append is atomic and a concurrent writer must reconcile.
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.grooming_ledgers (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  project_id text NOT NULL CHECK (length(project_id) > 0),
  repository text NOT NULL CHECK (repository = lower(repository) AND length(repository) > 0),
  revision bigint NOT NULL CHECK (revision >= 0),
  events jsonb NOT NULL CHECK (jsonb_typeof(events) = 'array' AND jsonb_array_length(events) = revision),
  events_digest text NOT NULL CHECK (events_digest ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, project_id, repository)
);

-- Reminders sent for due grooming work. The due key already includes the due date, so a
-- retried or concurrent job sends each reminder once.
CREATE TABLE plugin_polyforge_graph_ff7d84e8bb.grooming_reminders (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  project_id text NOT NULL,
  repository text NOT NULL,
  due_key text NOT NULL,
  kind text NOT NULL,
  issue_id text,
  state text NOT NULL CHECK (state IN ('claimed','sent','unroutable')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, project_id, repository, due_key)
);
