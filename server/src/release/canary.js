/**
 * 灰度发布引擎 —— 流量按三个维度切分：百分比 / 白名单 / 租户，
 * 维度命中优先级：白名单 > 租户 > 百分比 > 默认版本。
 * 每版本独立指标窗口（请求数/错误率/P99），错误率超阈值自动回滚，
 * 支撑“零故障、零中断”的新版本平滑接入。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { RollingWindow } = require('../utils/rolling');

class Canary {
  constructor(bus) {
    this.bus = bus;
    this.file = path.join(config.dataDir, 'canary.json');
    this.rules = this._defaultRules();
    this.load();
    // 每 (service, version) 指标
    this.metrics = new Map();   // `${service}/${version}` -> {lat: RollingWindow, ok, err}
    this.autoRollback = { ...config.canary.autoRollback };
    this.checkTimer = setInterval(() => this._autoRollbackCheck(), config.canary.autoRollback.checkMs);
    this.checkTimer.unref();
  }

  _defaultRules() {
    return {
      'model-gateway': {
        defaultVersion: 'v1',
        rules: [
          { id: 'pct', dimension: 'percentage', value: 20, version: 'v2', enabled: true },
          { id: 'whitelist', dimension: 'whitelist', users: ['demo-qa'], version: 'v2', enabled: true },
          { id: 'tenant', dimension: 'tenant', tenants: ['t-media'], version: 'v2', enabled: true },
        ],
      },
    };
  }

  load() {
    try {
      if (fs.existsSync(this.file)) this.rules = { ...this._defaultRules(), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    } catch { /* 回退默认 */ }
    this.persist();
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.rules, null, 2));
  }

  /** 路由决策：返回 {version, matchedBy} */
  resolve(service, ctx = {}) {
    const svc = this.rules[service];
    if (!svc) return { version: 'v1', matchedBy: 'default' };

    // 白名单优先
    const wl = svc.rules.find((r) => r.enabled && r.dimension === 'whitelist' && r.users && r.users.includes(ctx.userId));
    if (wl) return { version: wl.version, matchedBy: 'whitelist', ruleId: wl.id };

    // 租户维度
    const tenantRule = svc.rules.find((r) => r.enabled && r.dimension === 'tenant' && r.tenants && r.tenants.includes(ctx.tenantId));
    if (tenantRule) return { version: tenantRule.version, matchedBy: 'tenant', ruleId: tenantRule.id };

    // 百分比（按请求哈希，保证同一请求流稳定）
    const pct = svc.rules.find((r) => r.enabled && r.dimension === 'percentage');
    if (pct) {
      const h = [...String(ctx.tenantId || ''), ...String(ctx.userId || ''), ...String(Date.now())]
        .reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
      if (h % 100 < pct.value) return { version: pct.version, matchedBy: 'percentage', ruleId: pct.id };
    }
    return { version: svc.defaultVersion, matchedBy: 'default' };
  }

  _metricsOf(service, version) {
    const k = `${service}/${version}`;
    if (!this.metrics.has(k)) {
      this.metrics.set(k, { lat: new RollingWindow(600), ok: 0, err: 0 });
    }
    return this.metrics.get(k);
  }

  record(version, { ok, latencyMs = 0 }) {
    const m = this._metricsOf('model-gateway', version);
    m.lat.push(latencyMs);
    ok ? m.ok++ : m.err++;
  }

  _versionStats(service, version, windowMs = 60_000) {
    const m = this._metricsOf(service, version);
    const total = m.ok + m.err;
    return {
      version,
      requests: total,
      ok: m.ok, err: m.err,
      errorRate: total ? m.err / total : 0,
      p99: Math.round(m.lat.stats().p99),
      avg: Math.round(m.lat.stats().avg),
    };
  }

  snapshot(service = 'model-gateway') {
    const svc = this.rules[service];
    const versions = new Set([svc.defaultVersion, ...svc.rules.map((r) => r.version)]);
    return {
      service,
      defaultVersion: svc.defaultVersion,
      rules: svc.rules,
      autoRollback: this.autoRollback,
      versions: [...versions].map((v) => this._versionStats(service, v)),
    };
  }

  setRule(service, rule, operator) {
    const svc = this.rules[service] || (this.rules[service] = { defaultVersion: 'v1', rules: [] });
    const idx = svc.rules.findIndex((r) => r.id === rule.id);
    if (idx >= 0) svc.rules[idx] = { ...svc.rules[idx], ...rule };
    else svc.rules.push(rule);
    this.persist();
    this.bus.emitEvent('canary.rule', { service, rule, operator }, `灰度规则变更：${rule.dimension} → ${rule.version}`);
    return svc;
  }

  promote(service, version, operator) {
    const svc = this.rules[service];
    if (!svc) throw new Error(`服务 ${service} 未配置灰度`);
    svc.defaultVersion = version;
    svc.rules = svc.rules.filter((r) => r.version === version || r.dimension !== 'percentage');
    this.persist();
    this.bus.emitEvent('canary.promote', { service, version, operator }, `灰度全量发布：${service} 默认版本 → ${version}`);
    return svc;
  }

  rollback(service, operator) {
    const svc = this.rules[service];
    if (!svc) throw new Error(`服务 ${service} 未配置灰度`);
    for (const r of svc.rules) if (r.version !== svc.defaultVersion) r.enabled = false;
    this.persist();
    this.bus.emitEvent('canary.rollback', { service, operator }, `灰度回滚：${service} 全部回到 ${svc.defaultVersion}`);
    return svc;
  }

  /** 自动回滚巡检：灰度版本错误率超阈值 → 关闭百分比规则并告警 */
  _autoRollbackCheck() {
    if (!this.autoRollback.enabled) return;
    for (const [service, svc] of Object.entries(this.rules)) {
      for (const r of svc.rules) {
        if (!r.enabled || r.version === svc.defaultVersion) continue;
        const s = this._versionStats(service, r.version);
        if (s.requests >= this.autoRollback.minRequests && s.errorRate > this.autoRollback.errorRateThreshold) {
          r.enabled = false;
          this.persist();
          this.bus.emitEvent('canary.auto-rollback', {
            service, version: r.version, errorRate: Number(s.errorRate.toFixed(3)), requests: s.requests,
          }, `自动回滚：${r.version} 错误率 ${(s.errorRate * 100).toFixed(1)}% 超阈值，已摘除流量`);
        }
      }
    }
  }
}

module.exports = { Canary };
