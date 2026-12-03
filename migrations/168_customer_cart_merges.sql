CREATE TABLE customer_cart_merges (
  organization_id uuid NOT NULL REFERENCES organizations (id),
  customer_id uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  merge_id uuid NOT NULL,
  PRIMARY KEY (organization_id, customer_id, merge_id)
);
