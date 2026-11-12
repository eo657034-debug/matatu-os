import assert from "node:assert/strict";
import test from "node:test";
import { MetricsRegistry } from "./metrics.js";

test("counters and gauges render Prometheus exposition with sorted, escaped labels", () => {
  const registry = new MetricsRegistry();
  const counter = registry.counter("example_total", "Example counter.");
  const gauge = registry.gauge("example_current", "Example gauge.");

  counter.inc({ route: "/api/v1/items/:id", method: "GET" });
  counter.inc({ route: "/api/v1/items/:id", method: "GET" });
  counter.inc({ label: 'quote " and \\ slash' });
  gauge.set(7);

  const output = registry.render();
  assert.match(output, /# TYPE example_total counter/);
  assert.match(output, /example_total\{method="GET",route="\/api\/v1\/items\/:id"\} 2/);
  assert.match(output, /example_total\{label="quote \\" and \\\\ slash"\} 1/);
  assert.match(output, /# TYPE example_current gauge/);
  assert.match(output, /example_current 7/);
});

test("histograms accumulate cumulative buckets, sum and count", () => {
  const registry = new MetricsRegistry();
  const histogram = registry.histogram("example_seconds", "Example duration.", [1, 5, 10]);

  histogram.observe({ method: "GET" }, 0.5);
  histogram.observe({ method: "GET" }, 3);
  histogram.observe({ method: "GET" }, 20);

  const output = histogram.render();
  assert.match(output, /example_seconds_bucket\{le="1",method="GET"\} 1/);
  assert.match(output, /example_seconds_bucket\{le="5",method="GET"\} 2/);
  assert.match(output, /example_seconds_bucket\{le="10",method="GET"\} 2/);
  assert.match(output, /example_seconds_bucket\{le="\+Inf",method="GET"\} 3/);
  assert.match(output, /example_seconds_sum\{method="GET"\} 23\.5/);
  assert.match(output, /example_seconds_count\{method="GET"\} 3/);
  assert.ok(registry.render().includes("example_seconds"));
});

test("process metrics are always present in the exposition", async () => {
  const { renderMetrics } = await import("./metrics.js");
  const output = renderMetrics();
  assert.match(output, /matatu_process_uptime_seconds \d+/);
  assert.match(output, /matatu_process_resident_memory_bytes \d+/);
  assert.match(output, /matatu_nodejs_heap_used_bytes \d+/);
});
