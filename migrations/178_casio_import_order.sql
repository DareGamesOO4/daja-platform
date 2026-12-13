-- Only ordered Casio spreadsheets set a display key. Publication history stays intact.
ALTER TABLE products ADD COLUMN IF NOT EXISTS casio_import_sort_at timestamptz;
