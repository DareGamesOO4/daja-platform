-- The public group query supplies the eyewear department ID and the exact family key.
CREATE INDEX IF NOT EXISTS products_public_eyewear_group_idx
  ON products (organization_id, department_id, catalog_eyewear_group_key(name, 'naocare', brand_id::text))
  WHERE active AND published AND deleted_at IS NULL;
