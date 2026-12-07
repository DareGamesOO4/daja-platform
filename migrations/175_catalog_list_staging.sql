-- Batches for an unfinished rebuild are private until the lease owner publishes them.
CREATE TABLE IF NOT EXISTS public_catalog_list_staging (
  organization_id uuid NOT NULL,
  generation uuid NOT NULL,
  department text NOT NULL,
  params text NOT NULL,
  lease uuid NOT NULL,
  ids uuid[] NOT NULL,
  facets jsonb NOT NULL,
  PRIMARY KEY (organization_id, generation, department, params),
  FOREIGN KEY (organization_id, generation, department)
    REFERENCES public_catalog_list_state (organization_id, generation, department) ON DELETE CASCADE
);
