/**
 * 熔断器 —— 按 Provider（算力池）粒度：
 * 滑动窗口错误率超过阈值 → OPEN，冷却后进入 HALF_OPEN 放行探测流量，
 * 探测成功 → CLOSED；失败 → 重新 OPEN。防止故障算力池拖垮全链路。
 */
const config = require('../config');

const { failThreshold, minSamples, cooldownMs, windowMs } = config.circuitBreaker;

class CircuitBreaker {
  constructor(name, bus) {
    this.name = name;
    this.bus = bus;
    this.state = 'CLOSED';          // CLOSED / OPEN / HALF_OPEN
    this.samples = [];              // [{ts, ok}]
    this.openedAt = 0;
    this.probing = false;
  }

  _prune() {
    const cut = Date.now() - windowMs;
    this.samples = this.samples.filter((s) => s.ts >= cut);
  }

  _errorRate() {
    this._prune();
    if (this.samples.length < minSamples) return 0;
    const err = this.samples.filter((s) => !s.ok).length;
    return err / this.samples.length;
  }

  /** 是否放行本次请求 */
  allow() {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (Date.now() - this.openedAt >= cooldownMs && !this.probing) {
        this._transition('HALF_OPEN', '冷却完成，放行探测流量');
        this.probing = true;
        return true;
      }
      return false;
    }
    // HALF_OPEN：只允许单个探测
    if (!this.probing) { this.probing = true; return true; }
    return false;
  }

  record(ok, latencyMs) {
    this.samples.push({ ts: Date.now(), ok });
    const rate = this._errorRate();
    if (this.state === 'CLOSED' && rate >= failThreshold) {
      this._transition('OPEN', `错误率 ${(rate * 100).toFixed(1)}% 超过阈值，熔断`);
    } else if (this.state === 'HALF_OPEN') {
      this.probing = false;
      if (ok) this._transition('CLOSED', '探测成功，恢复');
      else this._transition('OPEN', '探测失败，重新熔断');
    }
  }

  _transition(state, reason) {
    this.state = state;
    if (state === 'OPEN') this.openedAt = Date.now();
    this.bus.emitEvent('breaker.' + state.toLowerCase(), { breaker: this.name, reason, errorRate: this._errorRate() }, `熔断器 ${this.name} → ${state}`);
  }

  snapshot() {
    return {
      name: this.name, state: this.state,
      errorRate: Number(this._errorRate().toFixed(3)),
      samples: this.samples.length,
      openedAt: this.openedAt || null,
    };
  }
}

module.exports = { CircuitBreaker };
