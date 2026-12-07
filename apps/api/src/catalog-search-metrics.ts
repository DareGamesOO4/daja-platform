import { createHistogram } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import type { Logger } from '@daja/observability';

// Fixed series per API process. Histograms keep counts without retaining requests.
const histograms = {
  suggestions: createHistogram(),
  results: createHistogram(),
  indexFreshness: createHistogram(),
  matching: createHistogram(),
  suggestionBuild: createHistogram(),
  cards: createHistogram(),
  firstSuggestion: createHistogram(),
  firstProduct: createHistogram()
};

export function recordSearchTiming(metric: keyof typeof histograms, ms: number) {
  if (Number.isFinite(ms)) histograms[metric].record(Math.max(1, Math.round(ms * 1000)));
}

export function catalogProcessMemory() {
  const { heapUsed, rss, external } = process.memoryUsage();
  return {
    heapUsedBytes: heapUsed,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
    residentBytes: rss,
    externalBytes: external
  };
}

export function startSearchMetrics(logger: Logger) {
  function report() {
    if (Object.values(histograms).some((histogram) => histogram.count > 0)) {
      logger.info(catalogProcessMemory(), 'API process memory during catalog search activity');
    }
    for (const [metric, histogram] of Object.entries(histograms)) {
      if (!histogram.count) continue;
      logger.info(
        {
          metric,
          count: histogram.count,
          p50Ms: histogram.percentile(50) / 1000,
          p95Ms: histogram.percentile(95) / 1000,
          p99Ms: histogram.percentile(99) / 1000,
          maxMs: histogram.max / 1000
        },
        'Catalog search timings'
      );
      histogram.reset();
    }
  }

  const timer = setInterval(report, 60_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    report();
  };
}
