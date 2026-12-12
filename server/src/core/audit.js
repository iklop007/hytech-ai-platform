/**
 * 审计日志 —— Agent 执行过程“可评测、可审计”的落点之一：
 * 所有关键动作（登录、Agent 创建/运行、灰度变更、故障注入）留痕，携带操作主体。
 */
const { RingBuffer } = require('../utils/rolling');

class AuditStore {
  constructor(bus, max = 500) {
    this.bus = bus;
    this.ring = new RingBuffer(max);
  }

  record(action, { subject = 'anonymous', tenantId = null, target = null, detail = null, result = 'ok' } = {}) {
    const entry = {
      seq: this.ring.toArray().length + 1,
      ts: new Date().toISOString(),
      action, subject, tenantId, target, detail, result,
    };
    this.ring.push(entry);
    this.bus.emitEvent('audit', entry, `${action} · ${subject}`);
    return entry;
  }

  list(limit = 200) {
    const arr = this.ring.toArray();
    return arr.slice(-limit).reverse();
  }
}

module.exports = { AuditStore };
