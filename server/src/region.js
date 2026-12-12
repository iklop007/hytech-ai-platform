/**
 * 多地域管理 —— To B 商业化的部署基座：
 * 同一份镜像/配置 + REGION 环境变量即可拉起任意地域节点（见 scripts/deploy-region.sh）。
 * 本模块负责：地域注册表、租户归属地域路由（就近接入，跨域请求打标并模拟跨域时延）、
 * 跨域流量统计 —— 演示“海外多地域节点快速部署 + 就近路由”。
 */
const config = require('./config');
const { RollingWindow } = require('./utils/rolling');

class RegionManager {
  constructor(bus, tenants) {
    this.bus = bus;
    this.tenants = tenants;
    this.local = config.regions.find((r) => r.id === config.regionId) || config.regions[0];
    this.crossRegion = new RollingWindow(600);
    this.routed = new RollingWindow(600);
  }

  /** 请求地域路由：租户归属地域与本地不同 → 打标 + 追加跨域时延 */
  route(ctx) {
    const tenant = ctx.tenantId ? this.tenants.get(ctx.tenantId) : null;
    const home = tenant ? config.regions.find((r) => r.id === tenant.homeRegion) : this.local;
    if (!home || home.id === this.local.id) {
      this.routed.push(Date.now());
      return { region: this.local.id, crossRegion: false };
    }
    this.crossRegion.push(Date.now());
    const latency = this.local.peerLatency[home.id] || 60;
    return { region: home.id, crossRegion: true, extraLatencyMs: latency };
  }

  list() {
    const local = this.local;
    return config.regions.map((r) => ({
      ...r,
      isLocal: r.id === local.id,
      crossRegionTrafficPerMin: Math.round(this.crossRegion.count / 60),
    }));
  }

  snapshot() {
    return {
      localRegion: this.local.id,
      regions: this.list(),
      routedPerMin: Math.round(this.routed.count / 60),
      crossRegionPerMin: Math.round(this.crossRegion.count / 60),
    };
  }
}

module.exports = { RegionManager };
