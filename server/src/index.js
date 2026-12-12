/**
 * AI Platform 启动入口 —— 装配全部平台模块：
 * 核心域（鉴权/租户/审计/追踪）→ 稳定性（熔断/降级/缓存/削峰/成本）
 * → 模型网关 → Agent Runtime（沙箱/调度/生命周期）→ 灰度 → 地域 → API/SSE
 */
const fs = require('fs');
const config = require('./config');
const logger = require('./utils/logger');
const { App } = require('./utils/http');

// 核心域
const { EventBus } = require('./core/bus');
const { TenantStore } = require('./core/tenant');
const { AuditStore } = require('./core/audit');
const { Tracer } = require('./core/trace');
const auth = require('./core/auth');

// 稳定性与成本
const { ContextCache } = require('./stability/contextCache');
const { DegradationManager } = require('./stability/degradation');
const { PeakShaping } = require('./stability/peakShaping');
const { CostEngine } = require('./cost/costEngine');

// 推理与网关
const { WorkerRegistry } = require('./inference/workerRegistry');
const { ProviderPool } = require('./inference/providers');
const { ModelGateway } = require('./gateway/modelGateway');

// Agent Runtime
const { SandboxManager } = require('./runtime/sandbox');
const { Scheduler } = require('./runtime/scheduler');
const { LifecycleManager } = require('./runtime/lifecycle');

// 发布与地域
const { Canary } = require('./release/canary');
const { RegionManager } = require('./region');

// 演示流量 & API
const { LoadGenerator } = require('./demo/loadgen');
const { MetricsSnapshotter } = require('./api/events');
const { registerRoutes } = require('./api/routes');

function boot() {
  fs.mkdirSync(config.dataDir, { recursive: true });

  const bus = new EventBus();
  const tenants = new TenantStore(bus);
  const audit = new AuditStore(bus);
  const tracer = new Tracer();

  const cache = new ContextCache(bus);
  const degradation = new DegradationManager(bus);
  const shaping = new PeakShaping(config, bus);
  const cost = new CostEngine();
  const workerRegistry = new WorkerRegistry(bus);
  const pool = new ProviderPool(bus, workerRegistry);

  const canary = new Canary(bus);
  const region = new RegionManager(bus, tenants);

  const gateway = new ModelGateway({ pool, workerRegistry, cache, degradation, shaping, canary, cost, tenants, tracer, bus });
  const sandbox = new SandboxManager({ gateway, tracer, bus, tenants });
  const scheduler = new Scheduler({ tenants, shaping, bus });
  const lifecycle = new LifecycleManager({ scheduler, sandbox, tracer, bus, tenants, gateway, audit });

  const loadgen = new LoadGenerator({ gateway, lifecycle, tenants, bus });

  const app = new App();
  const sse = app.sseGroup();
  registerRoutes(app, {
    auth, tenants, gateway, lifecycle, tracer, audit, scheduler,
    canary, cost, region, loadgen, pool, bus, sse, sandbox, workerRegistry,
  });

  const snapshotter = new MetricsSnapshotter({ gateway, scheduler, lifecycle, cost, canary, region, tenants, bus, sandbox, shaping, sse });

  const server = app.listen(config.port, () => {
    logger.info('AI Platform 已启动', {
      region: config.regionId,
      url: `http://localhost:${config.port}`,
      loadgen: loadgen.snapshot(),
      regions: config.regions.map((r) => r.id),
    });
    console.log(`
┌─────────────────────────────────────────────────────────────┐
│  🏛  HyTech 企业级 AI Platform · 控制台                        │
│  地址:   http://localhost:${String(config.port).padEnd(5)}                               │
│  地域:   ${region.local.id.padEnd(32)}  │
│  账号:   admin / admin123（管理员）· dev / dev123 · viewer     │
│  演示流量已开启，指标实时刷新；API 文档见 README.md            │
└─────────────────────────────────────────────────────────────┘
`);
  });

  const shutdown = () => {
    logger.info('shutting down...');
    snapshotter.stop();
    loadgen.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { app, server, gateway, lifecycle, scheduler };
}

if (require.main === module) boot();
module.exports = { boot };
