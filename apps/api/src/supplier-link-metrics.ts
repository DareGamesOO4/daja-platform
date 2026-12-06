export const SUPPLIER_METRICS = [
  'active',
  'disabled',
  'unverified',
  'problems',
  'confirmations',
  'initial',
  'running',
  'in_stock',
  'out_of_stock',
  'near_cycle_limit',
  'cycle_limit',
  'recent_access'
] as const;
export type SupplierMetric = (typeof SUPPLIER_METRICS)[number];

// Both the cards and their drill-down lists evaluate these conditions against the same links.
export const supplierMetricCondition: Record<SupplierMetric, string> = {
  active: 'l.checks_enabled',
  disabled: 'NOT l.checks_enabled',
  unverified: "l.check_status='unverified'",
  problems: '(l.last_error IS NOT NULL OR l.negative_count>0 OR l.missing_count>0)',
  confirmations: 'l.checks_enabled AND l.confirmation_due_at IS NOT NULL',
  initial: 'l.initial_requested_at IS NOT NULL',
  running:
    'EXISTS (SELECT 1 FROM supplier_check_leases live WHERE live.link_id=l.id AND live.expires_at>now())',
  in_stock:
    "l.checks_enabled AND l.stock_status='in_stock' AND l.negative_count=0 AND l.last_error IS NULL",
  out_of_stock:
    "l.checks_enabled AND l.stock_status='out_of_stock' AND l.negative_count=0 AND l.last_error IS NULL",
  cycle_limit: 'NOT l.checks_enabled AND l.out_of_stock_cycles=10',
  near_cycle_limit: 'l.checks_enabled AND l.out_of_stock_cycles BETWEEN 8 AND 9',
  recent_access: "l.window_bad AND l.window_observed_at>now()-interval '2 hours'"
};
