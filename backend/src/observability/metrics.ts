export type MetricLabels = Record<string, string>;

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatLabels(labels: MetricLabels): string {
  const entries = Object.entries(labels).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return "";
  return `{${entries.map(([name, value]) => `${name}="${escapeLabelValue(value)}"`).join(",")}}`;
}

function seriesKey(labels: MetricLabels): string {
  return JSON.stringify(labels);
}

export class Counter {
  private readonly values = new Map<string, { labels: MetricLabels; value: number }>();

  constructor(
    private readonly name: string,
    private readonly help: string
  ) {}

  inc(labels: MetricLabels = {}, amount = 1): void {
    const key = seriesKey(labels);
    const existing = this.values.get(key);
    if (existing) existing.value += amount;
    else this.values.set(key, { labels, value: amount });
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.values.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines.join("\n");
  }
}

export class Gauge {
  private readonly values = new Map<string, { labels: MetricLabels; value: number }>();

  constructor(
    private readonly name: string,
    private readonly help: string
  ) {}

  set(value: number, labels: MetricLabels = {}): void {
    this.values.set(seriesKey(labels), { labels, value });
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const { labels, value } of this.values.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines.join("\n");
  }
}

export class Histogram {
  private readonly buckets: number[];
  private readonly series = new Map<string, { labels: MetricLabels; counts: number[]; sum: number; count: number }>();

  constructor(
    private readonly name: string,
    private readonly help: string,
    buckets: number[]
  ) {
    this.buckets = [...buckets].sort((left, right) => left - right);
  }

  observe(labels: MetricLabels, value: number): void {
    const key = seriesKey(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { labels, counts: new Array<number>(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(key, entry);
    }
    for (let index = 0; index < this.buckets.length; index += 1) {
      const bucket = this.buckets[index]!;
      if (value <= bucket) entry.counts[index] = (entry.counts[index] ?? 0) + 1;
    }
    entry.sum += value;
    entry.count += 1;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const { labels, counts, sum, count } of this.series.values()) {
      this.buckets.forEach((bucket, index) => {
        lines.push(`${this.name}_bucket${formatLabels({ ...labels, le: String(bucket) })} ${counts[index]}`);
      });
      lines.push(`${this.name}_bucket${formatLabels({ ...labels, le: "+Inf" })} ${count}`);
      lines.push(`${this.name}_sum${formatLabels(labels)} ${sum}`);
      lines.push(`${this.name}_count${formatLabels(labels)} ${count}`);
    }
    return lines.join("\n");
  }
}

export class MetricsRegistry {
  private readonly metrics: Array<{ render(): string }> = [];

  counter(name: string, help: string): Counter {
    const counter = new Counter(name, help);
    this.metrics.push(counter);
    return counter;
  }

  gauge(name: string, help: string): Gauge {
    const gauge = new Gauge(name, help);
    this.metrics.push(gauge);
    return gauge;
  }

  histogram(name: string, help: string, buckets: number[]): Histogram {
    const histogram = new Histogram(name, help, buckets);
    this.metrics.push(histogram);
    return histogram;
  }

  render(extraSections: string[] = []): string {
    const sections = this.metrics.map((metric) => metric.render());
    return [...sections, ...extraSections].filter(Boolean).join("\n") + "\n";
  }
}

export const metrics = new MetricsRegistry();

export const httpRequestsTotal = metrics.counter(
  "matatu_http_requests_total",
  "HTTP requests handled, by method, route and status code."
);

export const httpRequestDurationSeconds = metrics.histogram(
  "matatu_http_request_duration_seconds",
  "HTTP request duration in seconds.",
  [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
);

export const dbUp = metrics.gauge("matatu_db_up", "1 when the database answered the last metrics probe, 0 otherwise.");

export const outboxSmsTotal = metrics.counter(
  "matatu_outbox_sms_total",
  "SMS outbox messages resolved, by outcome (sent, retried, failed)."
);

export const outboxPending = metrics.gauge(
  "matatu_outbox_pending",
  "SMS outbox messages still waiting to be delivered."
);

export const outboxOldestPendingSeconds = metrics.gauge(
  "matatu_outbox_oldest_pending_seconds",
  "Age in seconds of the oldest undelivered SMS outbox message."
);

export const jobsRunsTotal = metrics.counter(
  "matatu_jobs_runs_total",
  "Background job executions, by job and outcome."
);

export const jobsLastSuccessTimestamp = metrics.gauge(
  "matatu_jobs_last_success_timestamp_seconds",
  "Unix timestamp of the last successful run, by job."
);

export const stalePaymentsClosed = metrics.counter(
  "matatu_stale_payments_closed_total",
  "Pending M-Pesa STK payments closed because no result arrived."
);

export const stalePaymentsReconciliationRequired = metrics.counter(
  "matatu_stale_payments_reconciliation_total",
  "Stale M-Pesa STK attempts closed as unconfirmed because Daraja reported no terminal failure."
);

export const stalePayoutsFlagged = metrics.counter(
  "matatu_stale_payouts_flagged_total",
  "Submitted live payouts moved to reconciliation because no B2C result arrived."
);

export const maintenanceDeleted = metrics.counter(
  "matatu_maintenance_deleted_total",
  "Expired rows removed by the maintenance job, by table."
);

function gaugeSection(name: string, help: string, value: number): string {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`].join("\n");
}

/** Prometheus text exposition (version 0.0.4) for the whole process. */
export function renderMetrics(): string {
  const memory = process.memoryUsage();
  return metrics.render([
    gaugeSection("matatu_process_uptime_seconds", "Seconds since the Node.js process started.", Math.round(process.uptime())),
    gaugeSection("matatu_process_resident_memory_bytes", "Resident set size in bytes.", memory.rss),
    gaugeSection("matatu_nodejs_heap_used_bytes", "V8 heap used in bytes.", memory.heapUsed),
    gaugeSection("matatu_nodejs_external_memory_bytes", "Memory used by C++ objects bound to V8 in bytes.", memory.external)
  ]);
}
