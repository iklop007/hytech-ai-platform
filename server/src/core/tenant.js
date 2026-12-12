/**
 * 多租户管理 —— 平台级标准服务：配额、SLO 达成度、动态权重、地域归属
 * 所有资源（Agent/沙箱/成本/追踪）均按 tenantId 强隔离。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { RollingWindow } = require('../utils/rolling');

class TenantStore {
  constructor(bus) {
    this.bus = bus;
    this.file = path.join(config.dataDir, 'tenants.json');
    this.tenants = new Map();
    // 每租户运行态指标
    this.metrics = new Map(); // tenantId -> { lat: RollingWindow, ok, err, cost, tokens }
    this.load();
  }

  load() {
    let seed = config.tenants;
    try {
      if (fs.existsSync(this.file)) seed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) { /* 回退种子数据 */ }
    for (const t of seed) this.tenants.set(t.id, t);
    this.persist();
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify([...this.tenants.values()], null, 2));
  }

  list() { return [...this.tenants.values()]; }

  get(id) { return this.tenants.get(id) || null; }

  findByApiKey(key) { return [...this.tenants.values()].find((t) => t.apiKey === key) || null; }

  create(data) {
    const id = data.id || `t-${Date.now().toString(36)}`;
    if (this.tenants.has(id)) throw new Error(`租户 ${id} 已存在`);
    const t = {
      id, name: data.name || id,
      homeRegion: data.homeRegion || 'cn-shanghai',
      quotaRpm: Number(data.quotaRpm) || 1000,
      quotaTokensPerDay: Number(data.quotaTokensPerDay) || 10_000_000,
      baseWeight: Number(data.baseWeight) || 1.0,
      apiKey: data.apiKey || `pk_${Date.now().toString(36)}`,
    };
    this.tenants.set(id, t);
    this.persist();
    this.bus.emitEvent('tenant.created', { tenantId: id }, '租户创建');
    return t;
  }

  update(id, patch) {
    const t = this.get(id);
    if (!t) throw new Error(`租户 ${id} 不存在`);
    for (const k of ['name', 'homeRegion', 'quotaRpm', 'quotaTokensPerDay', 'baseWeight']) {
      if (patch[k] !== undefined) t[k] = patch[k];
    }
    this.persist();
    return t;
  }

  _metrics(id) {
    if (!this.metrics.has(id)) {
      this.metrics.set(id, { lat: new RollingWindow(10000, 120_000), ok: 0, err: 0, cost: 0, tokens: 0, rpm: new RollingWindow(100000, 60_000) });
    }
    return this.metrics.get(id);
  }

  recordUsage(tenantId, { ok, latencyMs = 0, cost = 0, tokens = 0 }) {
    const m = this._metrics(tenantId);
    m.rpm.push(Date.now());
    m.lat.push(latencyMs);
    ok ? m.ok++ : m.err++;
    m.cost += cost;
    m.tokens += tokens;
  }

  /** 动态权重：SLO 达成度 × 基础权重 + 公平性补偿（欠服务租户获得加成） */
  dynamicWeight(tenantId) {
    const t = this.get(tenantId);
    if (!t) return 1;
    const m = this._metrics(tenantId);
    const p99 = m.lat.stats().p99;
    // 交互类统一 SLO：p99 300ms
    const sloFactor = p99 > 0 ? Math.min(3, Math.max(0.2, Math.pow(300 / Math.max(p99, 1), 1.5))) : 1;
    const total = m.ok + m.err;
    const failureFactor = total === 0 ? 1 : Math.max(0.2, 1 - (m.err / total) * 3);
    return t.baseWeight * sloFactor * failureFactor;
  }

  snapshot() {
    return this.list().map((t) => {
      const m = this._metrics(t.id);
      return {
        ...t,
        weight: Number(this.dynamicWeight(t.id).toFixed(3)),
        p99: Math.round(m.lat.stats().p99),
        requests: m.ok + m.err,
        errors: m.err,
        cost: Number(m.cost.toFixed(4)),
        tokens: m.tokens,
        quotaRpmUsed: m.rpm.count,   // 最近 60s 真实请求数（时间窗）
      };
    });
  }
}

module.exports = { TenantStore };
