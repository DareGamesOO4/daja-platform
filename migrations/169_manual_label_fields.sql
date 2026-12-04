-- Legacy variant names and warehouse SKUs do not identify manual label entries.
ALTER TABLE product_variants
  ADD COLUMN pos_name text,
  ADD COLUMN label_sku text;
