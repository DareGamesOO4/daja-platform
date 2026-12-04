CREATE TABLE brand_label_templates (
  brand_id uuid PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  revision integer NOT NULL CHECK (revision > 0),
  document jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX brand_label_templates_org_idx ON brand_label_templates (organization_id);
