-- Use the date Ekka's product page was actually seen for existing checks.
UPDATE supplier_product_links
SET stock_status = 'in_stock',
    out_of_stock_cycles = 0,
    last_good_result = COALESCE(last_good_result, jsonb_build_object('checkedAt', last_seen_at))
        || jsonb_build_object('stockStatus', 'in_stock', 'stockCheckedAt', last_seen_at)
WHERE provider_code = 'ekka' AND check_status = 'available' AND stock_status IS NULL
  AND checks_enabled AND NOT removed AND url IS NOT NULL AND last_seen_at IS NOT NULL
  AND last_error IS NULL AND missing_count = 0 AND negative_count = 0;
