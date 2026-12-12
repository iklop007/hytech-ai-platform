// 滚动统计窗口与环形缓冲：QPS / 分位数 / SLA / 成本曲线等指标的基础数据结构
class RollingWindow {
  constructor(maxSize = 600, timeWindowMs = null) {
    this.maxSize = maxSize;
    this.timeWindowMs = timeWindowMs;
    this.items = [];
  }

  push(v) {
    if (this.timeWindowMs) this.prune(this.timeWindowMs);
    this.items.push({ v, ts: Date.now() });
    if (this.items.length > this.maxSize) this.items.splice(0, this.items.length - this.maxSize);
  }

  prune(olderThanMs) {
    const cut = Date.now() - olderThanMs;
    this.items = this.items.filter((i) => i.ts >= cut);
  }

  get count() { return this.items.length; }

  percentile(p) {
    if (!this.items.length) return 0;
    const vals = this.items.map((i) => i.v).sort((a, b) => a - b);
    const idx = Math.min(vals.length - 1, Math.floor((p / 100) * vals.length));
    return vals[idx];
  }

  stats() {
    const n = this.items.length;
    if (!n) return { count: 0, sum: 0, avg: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0 };
    let sum = 0, min = Infinity, max = -Infinity;
    for (const i of this.items) { sum += i.v; if (i.v < min) min = i.v; if (i.v > max) max = i.v; }
    return {
      count: n, sum, avg: sum / n, min, max,
      p50: this.percentile(50), p95: this.percentile(95), p99: this.percentile(99),
    };
  }
}

class RingBuffer {
  constructor(size = 180) {
    this.size = size;
    this.buf = [];
  }
  push(v) {
    this.buf.push(v);
    if (this.buf.length > this.size) this.buf.shift();
  }
  toArray() { return [...this.buf]; }
}

// 1 秒粒度计数器 → 每分钟快照聚合
class MinuteAggregator {
  constructor(maxMinutes = 60) {
    this.maxMinutes = maxMinutes;
    this.cur = { key: null, ok: 0, err: 0, latSum: 0, cost: 0, baselineCost: 0, tokens: 0 };
    this.history = [];   // [{minute, ok, err, p99...}]
  }

  _roll() {
    const m = Math.floor(Date.now() / 60000);
    if (this.cur.key === m) return;
    if (this.cur.key !== null) this.history.push({ ...this.cur });
    if (this.history.length > this.maxMinutes) this.history.shift();
    this.cur = { key: m, ok: 0, err: 0, latSum: 0, cost: 0, baselineCost: 0, tokens: 0 };
  }

  record({ ok, latencyMs = 0, cost = 0, baselineCost = 0, tokens = 0 }) {
    this._roll();
    ok ? this.cur.ok++ : this.cur.err++;
    this.cur.latSum += latencyMs;
    this.cur.cost += cost;
    this.cur.baselineCost += baselineCost;
    this.cur.tokens += tokens;
  }

  // 最近 windowMs 的汇总（含当前未完结分钟的实时数据）
  summary(windowMs = 3600_000) {
    this._roll();
    const cut = Date.now() - windowMs;
    const rows = [
      ...this.history,
      ...(this.cur.key !== null && this.cur.key * 60000 >= cut ? [{ ...this.cur }] : []),
    ].filter((r) => r.key * 60000 >= cut);
    let ok = 0, err = 0, latSum = 0, cost = 0, baselineCost = 0, tokens = 0, minutes = 0;
    for (const r of rows) {
      ok += r.ok; err += r.err; latSum += r.latSum; cost += r.cost; baselineCost += r.baselineCost; tokens += r.tokens;
      minutes = Math.max(minutes, r.key);
    }
    const total = ok + err;
    return {
      ok, err, total,
      successRate: total ? ok / total : 1,
      avgLatency: total ? latSum / total : 0,
      cost, baselineCost, tokens,
      minutes: this.history.length,
      lastMinuteKey: minutes,
    };
  }

  historyArray() { this._roll(); return this.history.map((r) => ({ ...r })); }
}

module.exports = { RollingWindow, RingBuffer, MinuteAggregator };
