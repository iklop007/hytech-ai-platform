/**
 * REST API —— AI Platform 控制面与数据面：
 *  - 控制面（管理员/研发）：Agent 全生命周期、灰度规则、租户、故障注入、流量生成
 *  - 数据面（业务方）：/api/v1/chat/completions（API-Key 租户鉴权，走完整网关链路）
 *  - 观测面：SLA / 成本 / 追踪 / 审计 / 网关状态 / SSE 实时流
 */
const config = require('../config');
const { sendJson, HttpError } = require('../utils/http');
const acl = require('../legacy/acl');

function registerRoutes(app, deps) {
  const {
    auth, tenants, gateway, lifecycle, tracer, audit, scheduler,
    canary, cost, region, loadgen, pool, bus, sse, sandbox, workerRegistry,
  } = deps;

  const admin = auth.authRequired('admin');
  const write = auth.authRequired('admin', 'developer');
  const read = auth.authRequired('admin', 'developer', 'viewer');

  // ---------- 元信息 & 健康 ----------
  app.get('/api/health', (ctx) => sendJson(ctx.res, 200, {
    status: 'UP', region: region.local.id, ts: Date.now(),
    version: 'ai-platform/1.0.0',
    uptimeSec: Math.round(process.uptime()),
  }));
  app.get('/api/meta', (ctx) => sendJson(ctx.res, 200, {
    regions: region.list(),
    models: config.models,
    legacy: { capabilities: acl.capabilities() },
    defaults: { sandbox: config.sandbox, scheduler: config.scheduler },
  }));

  // ---------- 鉴权 ----------
  app.post('/api/auth/login', (ctx) => {
    const { username, password } = ctx.body;
    const r = auth.login(username, password);
    audit.record('auth.login', { subject: username, detail: { role: r.user.role } });
    sendJson(ctx.res, 200, r);
  });
  app.get('/api/auth/me', read, (ctx) => sendJson(ctx.res, 200, { user: ctx.user }));

  // ---------- 模型网关（数据面，API-Key 鉴权） ----------
  app.post('/api/v1/chat/completions', auth.apiKeyRequired(tenants), async (ctx) => {
    const { model, messages, max_tokens: maxTokens, user } = ctx.body || {};
    if (!model || !messages) throw new HttpError(400, 'model 与 messages 必填');
    const result = await gateway.chat({
      tenantId: ctx.tenant.id, userId: user || 'api',
      modelId: model, messages, maxTokens: maxTokens || 128,
    });
    sendJson(ctx.res, 200, result);
  });

  // ---------- 租户（平台标准服务） ----------
  app.get('/api/tenants', read, (ctx) => sendJson(ctx.res, 200, { tenants: tenants.snapshot() }));
  app.post('/api/tenants', admin, (ctx) => {
    const t = tenants.create(ctx.body);
    audit.record('tenant.create', { subject: ctx.user.sub, tenantId: t.id, target: t.name });
    sendJson(ctx.res, 201, { tenant: t });
  });
  app.put('/api/tenants/:id', admin, (ctx) => {
    const t = tenants.update(ctx.params.id, ctx.body);
    audit.record('tenant.update', { subject: ctx.user.sub, tenantId: t.id });
    sendJson(ctx.res, 200, { tenant: t });
  });

  // ---------- Agent 生命周期 ----------
  app.get('/api/agents', read, (ctx) => sendJson(ctx.res, 200, { agents: lifecycle.list() }));
  app.post('/api/agents', write, (ctx) => {
    const a = lifecycle.create({ ...ctx.body, createdBy: ctx.user.sub });
    audit.record('agent.create', { subject: ctx.user.sub, tenantId: a.tenantId, target: a.name });
    sendJson(ctx.res, 201, { agent: a });
  });
  app.put('/api/agents/:id', write, (ctx) => {
    const a = lifecycle.update(ctx.params.id, ctx.body, ctx.user.sub);
    audit.record('agent.update', { subject: ctx.user.sub, tenantId: a.tenantId, target: a.name });
    sendJson(ctx.res, 200, { agent: a });
  });
  app.delete('/api/agents/:id', admin, (ctx) => {
    lifecycle.remove(ctx.params.id, ctx.user.sub);
    audit.record('agent.delete', { subject: ctx.user.sub, target: ctx.params.id });
    sendJson(ctx.res, 200, { ok: true });
  });
  app.post('/api/agents/:id/run', write, (ctx) => {
    const run = lifecycle.startRun(ctx.params.id, ctx.body?.input || {}, { operator: ctx.user.sub, priority: ctx.body?.priority });
    audit.record('agent.run', { subject: ctx.user.sub, tenantId: run.tenantId, target: `run:${run.id}` });
    sendJson(ctx.res, 202, { run });
  });
  app.get('/api/agents/:id/runs', read, (ctx) => {
    sendJson(ctx.res, 200, { runs: lifecycle.listRuns(ctx.params.id, 50) });
  });
  app.get('/api/runs', read, (ctx) => sendJson(ctx.res, 200, { runs: lifecycle.listRuns(null, 50) }));
  app.get('/api/runs/:id', read, (ctx) => {
    const run = lifecycle.getRun(ctx.params.id);
    if (!run) throw new HttpError(404, 'run 不存在');
    sendJson(ctx.res, 200, { run });
  });

  // ---------- 调度 ----------
  app.get('/api/scheduler', read, (ctx) => sendJson(ctx.res, 200, scheduler.snapshot()));

  // ---------- 网关状态 ----------
  app.get('/api/gateway/status', read, (ctx) => sendJson(ctx.res, 200, gateway.snapshot()));

  // ---------- 故障注入（混沌工程演示：本地算力池 + Python Worker 双通道下发） ----------
  app.post('/api/demo/fault', admin, async (ctx) => {
    const { provider, errorRate, latencyMs, version } = ctx.body;
    const p = pool.injectFault(provider, { errorRate: errorRate || 0, latencyMs: latencyMs || 0, version: version || null });
    // 跨语言传播：按算力池计算类型向 Python Worker 下发（支持仅针对某模型版本）
    const workerApplied = workerRegistry
      ? await workerRegistry.injectFault(p.cfg.compute, { errorRate: errorRate || 0, latencyMs: latencyMs || 0, version: version || null })
      : 0;
    audit.record('fault.inject', { subject: ctx.user.sub, target: provider, detail: { errorRate, latencyMs, version, workerApplied } });
    sendJson(ctx.res, 200, { provider: p.snapshot(), pythonWorkersApplied: workerApplied });
  });
  app.post('/api/demo/fault/clear', admin, async (ctx) => {
    pool.clearFaults();
    if (workerRegistry) await workerRegistry.clearFaults();
    audit.record('fault.clear', { subject: ctx.user.sub });
    sendJson(ctx.res, 200, { ok: true });
  });

  // ---------- 演示流量 ----------
  app.get('/api/loadgen', read, (ctx) => sendJson(ctx.res, 200, loadgen.snapshot()));
  app.post('/api/loadgen', admin, (ctx) => {
    const { enabled, rps, agentsPerMin } = ctx.body;
    let r;
    if (enabled === false) r = loadgen.stop();
    else r = loadgen.start({ rps, agentsPerMin });
    audit.record('loadgen.' + (r.enabled ? 'start' : 'stop'), { subject: ctx.user.sub, detail: { rps, agentsPerMin } });
    sendJson(ctx.res, 200, r);
  });

  // ---------- 灰度发布 ----------
  app.get('/api/canary', read, (ctx) => sendJson(ctx.res, 200, canary.snapshot('model-gateway')));
  app.post('/api/canary/rules', admin, (ctx) => {
    const svc = canary.setRule(ctx.body.service || 'model-gateway', ctx.body.rule, ctx.user.sub);
    audit.record('canary.rule', { subject: ctx.user.sub, target: ctx.body.rule.id, detail: ctx.body.rule });
    sendJson(ctx.res, 200, { service: svc });
  });
  app.post('/api/canary/promote', admin, (ctx) => {
    const svc = canary.promote('model-gateway', ctx.body.version, ctx.user.sub);
    audit.record('canary.promote', { subject: ctx.user.sub, detail: { version: ctx.body.version } });
    sendJson(ctx.res, 200, { service: svc });
  });
  app.post('/api/canary/rollback', admin, (ctx) => {
    const svc = canary.rollback('model-gateway', ctx.user.sub);
    audit.record('canary.rollback', { subject: ctx.user.sub });
    sendJson(ctx.res, 200, { service: svc });
  });

  // ---------- 成本 ----------
  app.get('/api/cost/report', read, (ctx) => {
    const windowMs = Number(ctx.query.windowMs) || 3600_000;
    sendJson(ctx.res, 200, cost.report(windowMs));
  });

  // ---------- SLA ----------
  app.get('/api/sla', read, (ctx) => {
    const r = cost.report(3600_000);
    const g = gateway.snapshot();
    sendJson(ctx.res, 200, {
      target: '99.99%',
      successRate: g.reqs.total ? g.reqs.ok / g.reqs.total : 1,
      requests: g.reqs.total,
      p99: Math.round(g.latency.p99),
      p95: Math.round(g.latency.p95),
      degradationLevel: g.degradation.currentLevel,
      cost: { actual: r.actualCost, baseline: r.baselineCost, savingsRate: r.savingsRate },
    });
  });

  // ---------- 追踪 & 审计 ----------
  app.get('/api/traces', read, (ctx) => sendJson(ctx.res, 200, { traces: tracer.list(Number(ctx.query.limit) || 30) }));
  app.get('/api/traces/:id', read, (ctx) => {
    const t = tracer.get(ctx.params.id);
    if (!t.spans.length) throw new HttpError(404, 'trace 不存在');
    sendJson(ctx.res, 200, t);
  });
  app.get('/api/audit', read, (ctx) => sendJson(ctx.res, 200, { audit: audit.list(Number(ctx.query.limit) || 200) }));

  // ---------- 地域 ----------
  app.get('/api/regions', read, (ctx) => sendJson(ctx.res, 200, region.snapshot()));

  // ---------- 存量系统防腐层（ACL） ----------
  app.get('/api/legacy/capabilities', read, (ctx) => sendJson(ctx.res, 200, { capabilities: acl.capabilities() }));
  app.get('/api/legacy/system-status', read, async (ctx) => {
    // 下行通道：平台轮询 Java 存量老系统健康（不可达时优雅降级，不影响平台）
    try {
      const http = require('http');
      const url = new URL(config.legacySystemUrl);
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ host: url.hostname, port: url.port, path: '/status', method: 'GET', timeout: 1500 }, (res) => {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => resolve({ reachable: true, status: res.statusCode, info: JSON.parse(data) }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
      });
      sendJson(ctx.res, 200, { ...status, url: config.legacySystemUrl });
    } catch (e) {
      sendJson(ctx.res, 200, { reachable: false, url: config.legacySystemUrl, error: e.message, note: '存量系统离线（平台不受影响，ACL 通道自动等待其恢复）' });
    }
  });
  app.post('/api/legacy/send', write, async (ctx) => {
    const translated = acl.translate(ctx.body || {});
    if (!translated.ok) throw new HttpError(400, translated.reason);
    // 存量 IM 消息 → 经网关调用 AI 能力（演示：老系统透明接入 AI Platform）
    let aiResult = null;
    if (translated.platformKind === 'chat.message' && translated.event.content) {
      aiResult = await gateway.chat({
        tenantId: ctx.body.tenantId || 't-fintech', userId: 'legacy-bridge',
        modelId: ctx.body.model || 'hytech-lite',
        messages: [{ role: 'system', content: '你是老通信系统的 AI 助手' }, { role: 'user', content: translated.event.content }],
      });
    }
    audit.record('legacy.translate', { subject: ctx.user.sub, target: translated.legacyType, detail: translated.note });
    sendJson(ctx.res, 200, { translated, aiResult });
  });

  // ---------- SSE 实时流 ----------
  app.get('/api/events', read, (ctx) => {
    sse.add(ctx.res);
  });

  // ---------- 前端控制台（静态资源） ----------
  const serveStatic = app.serveStatic(config.webDir);
  app.get('/', serveStatic);
  app.get('/*', serveStatic);
}

module.exports = { registerRoutes };
