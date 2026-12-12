/**
 * 动态上下文缓存 —— 成本治理三大支柱之一：
 * 1) 精确缓存：相同 (模型+系统提示+用户输入) 命中后直接返回，token 计费为零；
 * 2) 前缀缓存：Agent 多轮对话共享系统前缀，命中后仅计增量 token（模拟 prefix-caching）。
 */
const crypto = require('crypto');
const config = require('../config');

const key = (s) => crypto.createHash('sha256').update(s).digest('hex');

class ContextCache {
  constructor(bus) {
    this.bus = bus;
    this.map = new Map();       // key -> {value, ts, hits}
    this.stats = { hits: 0, misses: 0, tokensSaved: 0, costSaved: 0 };
  }

  _evict() {
    const now = Date.now();
    for (const [k, v] of this.map) {
      if (now - v.ts > config.contextCache.ttlMs) this.map.delete(k);
    }
    // LRU 淘汰
    while (this.map.size > config.contextCache.maxEntries) {
      this.map.delete(this.map.keys().next().value);
    }
  }

  exactKey(model, system, user) { return 'exact:' + key(`${model}|${system}|${user}`); }
  prefixKey(tenantId, agentId) { return 'prefix:' + key(`${tenantId}|${agentId}`); }

  get(k) {
    this._evict();
    const v = this.map.get(k);
    if (!v) { this.stats.misses++; return null; }
    v.hits++;
    this.stats.hits++;
    return v.value;
  }

  set(k, value) {
    this._evict();
    this.map.set(k, { value, ts: Date.now(), hits: 0 });
  }

  /** 记录一次缓存命中带来的成本节约（节省 = 应计费价格） */
  recordSaving(kind, tokens, cost) {
    this.stats.tokensSaved += tokens;
    this.stats.costSaved += cost;
    this.bus.emitEvent('cache.hit', { kind, tokens, cost: Number(cost.toFixed(6)) }, `缓存命中（${kind}）节省 $${cost.toFixed(4)}`);
  }

  snapshot() {
    this._evict();
    return { entries: this.map.size, ...this.stats };
  }
}

module.exports = { ContextCache };
