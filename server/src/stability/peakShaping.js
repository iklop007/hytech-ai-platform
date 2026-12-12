/**
 * 流量削峰 —— 令牌桶限流：
 * 突发流量超过桶容量即排队等待（配合调度器有界队列），
 * 拒绝“打爆算力池”的尖峰，把波峰摊平到波谷时段执行。
 */
class TokenBucket {
  constructor(ratePerSec, burst) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.last = Date.now();
  }

  _refill() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }

  tryTake(n = 1) {
    this._refill();
    if (this.tokens >= n) { this.tokens -= n; return true; }
    return false;
  }

  get available() { this._refill(); return this.tokens; }
}

class PeakShaping {
  constructor(config, bus) {
    this.bus = bus;
    this.buckets = {
      chat: new TokenBucket(config.peakShaping.chatBurst, config.peakShaping.chatBurst),
      agent: new TokenBucket(config.peakShaping.agentBurst, config.peakShaping.agentBurst),
    };
    this.stats = { queued: 0, rejected: 0, shaped: 0 };
    this.activeWaiters = 0;   // 当前真实等待中的请求数（chat 链路）
  }

  /**
   * 返回 'pass' | 'queue' | 'reject'
   *  - queueLen 显式传入时（如 Agent 调度器）使用真实队列长度；
   *  - 否则使用 chat 链路的 activeWaiters 实时计数。
   */
  admit(kind, { queueLen = null, highWatermark = Infinity } = {}) {
    const bucket = this.buckets[kind];
    if (bucket.tryTake()) return 'pass';
    const q = queueLen !== null ? queueLen : this.activeWaiters;
    if (q < highWatermark) {
      if (queueLen === null) this.activeWaiters++;
      this.stats.queued++; this.stats.shaped++;
      return 'queue';
    }
    this.stats.rejected++;
    return 'reject';
  }

  releaseWaiter() { if (this.activeWaiters > 0) this.activeWaiters--; }

  snapshot() {
    return {
      ...this.stats,
      activeWaiters: this.activeWaiters,
      chatAvailable: Math.round(this.buckets.chat.available),
      agentAvailable: Math.round(this.buckets.agent.available),
    };
  }
}

module.exports = { PeakShaping, TokenBucket };
