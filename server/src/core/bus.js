/**
 * 平台事件总线 —— 生命周期/审计/降级/灰度等关键事件统一汇聚，
 * 供实时看板（SSE）订阅，也是审计与告警系统的数据源。
 */
const { RingBuffer } = require('../utils/rolling');

class EventBus {
  constructor(max = 200) {
    this.ring = new RingBuffer(max);
    this.seq = 0;
    this.listeners = new Set();
  }

  emitEvent(type, payload, title) {
    this.seq += 1;
    const evt = {
      seq: this.seq,
      ts: new Date().toISOString(),
      type, title: title || type, payload,
    };
    this.ring.push(evt);
    for (const fn of this.listeners) { try { fn(evt); } catch { } }
    return evt;
  }

  /** 返回 seq > since 的新事件，供 SSE 增量/快照推送 */
  since(seq) { return this.ring.toArray().filter((e) => e.seq > seq); }

  recent(n = 30) { return this.ring.toArray().slice(-n).reverse(); }
}

module.exports = { EventBus };
