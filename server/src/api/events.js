/**
 * 实时指标快照 —— 每 2 秒聚合一次平台全貌，经 SSE 推送给控制台：
 * QPS / P99 / SLA / 降级等级 / 调度队列 / 成本与节省率 / 熔断器 / 灰度 / 算力结构 / 事件流
 */
const { RingBuffer } = require('../utils/rolling');

class MetricsSnapshotter {
  constructor(deps) {
    Object.assign(this, deps);   // gateway, scheduler, lifecycle, cost, canary, region, tenants, bus, sandbox, shaping
    this.series = {
      qps: new RingBuffer(180),
      p99: new RingBuffer(180),
      cost: new RingBuffer(180),
      baselineCost: new RingBuffer(180),
      savings: new RingBuffer(180),
      queue: new RingBuffer(180),
      running: new RingBuffer(180),
      cacheHit: new RingBuffer(180),
    };
    this.timer = setInterval(() => this._tick(), 2000);
    this.timer.unref();
  }

  _tick() {
    const g = this.gateway.snapshot();
    const cost = this.cost.report(3600_000);
    const ts = Date.now();

    const qps = g.qps;
    const p99 = g.latency.p99;
    this.series.qps.push({ ts, v: qps });
    this.series.p99.push({ ts, v: p99 });
    this.series.cost.push({ ts, v: Number(cost.actualCost.toFixed(4)) });
    this.series.baselineCost.push({ ts, v: Number(cost.baselineCost.toFixed(4)) });
    this.series.savings.push({ ts, v: Number((cost.savingsRate * 100).toFixed(1)) });
    this.series.queue.push({ ts, v: this.scheduler.queue.length });
    this.series.running.push({ ts, v: this.scheduler.running.size });
    this.series.cacheHit.push({ ts, v: g.cache.hits });

    const computeMix = {};
    for (const p of g.providers) computeMix[p.compute] = (computeMix[p.compute] || 0) + p.totalCalls;

    const snapshot = {
      type: 'snapshot',
      ts,
      region: this.region.local.id,
      qps, p99: Math.round(p99),
      degradation: g.degradation,
      sla: {
        total: g.reqs.total,
        ok: g.reqs.ok,
        err: g.reqs.err,
        successRate: g.reqs.total ? g.reqs.ok / g.reqs.total : 1,
      },
      queue: { len: this.scheduler.queue.length, running: this.scheduler.running.size },
      cost: {
        actualCost: cost.actualCost,
        baselineCost: cost.baselineCost,
        savingsRate: cost.savingsRate,
        byPath: cost.byPath,
      },
      breakers: g.breakers,
      providers: g.providers.map((p) => ({ name: p.name, compute: p.compute, load: p.load, fault: p.fault })),
      cache: g.cache,
      shaping: g.shaping,
      canary: this.canary.snapshot('model-gateway'),
      regions: this.region.snapshot(),
      agents: this.lifecycle.summary(),
      computeMix,
      series: {
        qps: this.series.qps.toArray(), p99: this.series.p99.toArray(),
        cost: this.series.cost.toArray(), baselineCost: this.series.baselineCost.toArray(),
        savings: this.series.savings.toArray(), queue: this.series.queue.toArray(),
        running: this.series.running.toArray(), cacheHit: this.series.cacheHit.toArray(),
      },
      events: this.bus.recent(12),
    };
    this.sse.broadcast(snapshot);
  }

  stop() { clearInterval(this.timer); }
}

module.exports = { MetricsSnapshotter };
