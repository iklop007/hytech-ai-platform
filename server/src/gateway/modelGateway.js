/**
 * 模型推理服务网关 —— 平台标准服务，核心链路：
 * 租户配额 → 令牌桶削峰 → 灰度路由(版本) → 异构算力调度(按成本择优) → 熔断探测
 *   → 多级降级(L1 模型切换 / L2 上下文缓存 / L3 准入拒绝) → 重试(切换算力池) → 成本记账 → 全链路 span
 * 业务线（含 Agent 沙箱）只面向本网关，不直接触碰任何算力池。
 */
const config = require('../config');
const { CircuitBreaker } = require('../stability/circuitBreaker');
const { ProviderError } = require('../inference/providers');
const { estimateTokens } = require('../inference/providers');
const { RollingWindow } = require('../utils/rolling');
const { HttpError } = require('../utils/http');

class ModelGateway {
  constructor(deps) {
    this.config = config;
    this.pool = deps.pool;
    this.workerRegistry = deps.workerRegistry || null;
    this.cache = deps.cache;
    this.degradation = deps.degradation;
    this.shaping = deps.shaping;
    this.canary = deps.canary;
    this.cost = deps.cost;
    this.tenants = deps.tenants;
    this.tracer = deps.tracer;
    this.bus = deps.bus;

    // 每算力池一个熔断器
    this.breakers = new Map();
    for (const p of this.pool.list()) this.breakers.set(p.name, new CircuitBreaker(p.name, this.bus));

    this.latency = new RollingWindow(10000, 60_000);
    this.qps = new RollingWindow(100000, 60_000);   // 60s 时间窗 → 真实 QPS
    // SLA 采用 60s 滚动窗口：混沌演练结束后 1 分钟内自动恢复到目标水位
    this.reqOk = new RollingWindow(100000, 60_000);
    this.reqErr = new RollingWindow(100000, 60_000);
  }

  getModel(modelId) {
    const m = config.models.find((x) => x.id === modelId);
    if (!m) throw new HttpError(404, `模型 ${modelId} 不存在，可用：${config.models.map((x) => x.id).join(', ')}`);
    return m;
  }

  _versionCfg(model, version) {
    return model.versions.find((v) => v.version === version) || model.versions[0];
  }

  /**
   * 异构算力调度（SLO 感知）：按单位成本升序挑选，但——
   *  1. 熔断中的算力池不可用；
   *  2. 预估延迟 = 基础延迟 × 负载系数，必须满足版本 SLO（SLA 优先于成本）；
   *  3. 突发模式（波峰）：成本敏感度上升，优先最廉价可用算力（配合削峰摊平）。
   */
  _pickProvider(versionCfg, { surgeMode = false }) {
    const estimated = (c) => c.pool.cfg.baseLatencyMs * (0.2 + Math.min(3, c.pool.isOverloaded * 2));
    const candidates = versionCfg.providers
      .map((name) => ({ name, pool: this.pool.get(name), breaker: this.breakers.get(name) }))
      .filter((c) => c.pool && c.breaker.allow() && c.pool.isOverloaded < 2.0)
      .sort((a, b) => a.pool.cfg.costPerSec - b.pool.cfg.costPerSec);
    if (!candidates.length) return null;
    // 突发模式：算力成本比常态更敏感，优先最廉价的可用算力
    if (surgeMode) return candidates[0];
    // 常态：低成本优先，但预估延迟必须满足版本 SLO
    const sloOk = candidates.find((c) => estimated(c) <= versionCfg.sloP99Ms);
    return sloOk || candidates[0];
  }

  _cacheGet(modelId, system, user) {
    const k = this.cache.exactKey(modelId, system, user);
    return { k, hit: this.cache.get(k) };
  }

  /**
   * 统一推理入口（OpenAI 兼容风格入参）
   * @param {Object} args {tenantId, userId, modelId, messages, maxTokens, trace:{traceId,parentId}?, span?, agentId?}
   */
  async chat(args) {
    const span = args.span || this.tracer.start('model-gateway.chat', {
      traceId: args.trace && args.trace.traceId, parentId: args.trace && args.trace.parentId,
      service: 'model-gateway', tenantId: args.tenantId, tags: { model: args.modelId },
    });
    const started = Date.now();
    this.qps.push(started);

    const tenant = this.tenants.get(args.tenantId);
    const model = this.getModel(args.modelId);
    const system = (args.messages || []).map((m) => m.content).join('\n') || args.prompt || '';
    const user = system.slice(-400);
    const maxTokens = args.maxTokens || 128;
    let resolvedVersion = null;   // 出错路径上的灰度指标归属（null=未进入灰度阶段，不计入版本指标）

    try {
      // 1) 租户配额（60s 时间窗内请求数 vs 配额）
      if (tenant) {
        const m = this.tenants._metrics(tenant.id);
        const rpm = m.rpm.count;
        if (rpm >= tenant.quotaRpm) throw new HttpError(429, `租户 ${tenant.id} RPM 配额耗尽（${tenant.quotaRpm}/min）`);
      }

      // 2) 削峰（令牌桶）：放行 / 排队 / 拒绝（高水位保护）
      const admit = this.shaping.admit('chat', { highWatermark: config.scheduler.highWatermark });
      if (admit === 'reject') {
        throw Object.assign(new HttpError(429, '流量尖峰超过平台容量，请求被准入拒绝（L3 降级）'), { degraded: 'L3' });
      }
      if (admit === 'queue') {
        try {
          span.event('peak-shaping.queue', { waitMs: 20 });
          await new Promise((r) => setTimeout(r, 20));   // 排队等待令牌（削峰摊平）
        } finally {
          this.shaping.releaseWaiter();
        }
      }

      // 3) 灰度路由：确定模型版本
      const route = this.canary.resolve('model-gateway', { tenantId: args.tenantId, userId: args.userId });
      resolvedVersion = route.version;
      const requestedVersion = route.version;
      const versionCfg = this._versionCfg(model, route.version);
      span.setTag('canary', `${model.id}:${route.version}${route.matchedBy ? `(${route.matchedBy})` : ''}`);

      // 3.5) 动态上下文缓存（cache-aside）：相同上下文命中即返回，跳过推理 → 直接降本
      const ck = this.cache.exactKey(model.id, system, user);
      const hit = this.cache.get(ck);
      if (hit) {
        const cached = { ...hit, source: 'cache' };
        this._finishCost(args, model, route, cached, 'L0', span, started, false);
        this.canary.record(requestedVersion, { ok: true, latencyMs: Date.now() - started });
        span.setTag('cache', 'hit');
        return this._ok(args, model, route, cached, 'L0', span, { source: 'cache', provider: 'context-cache', compute: 'cache' });
      }

      // 4) 降级决策 + 算力调度 + 推理
      // 突发模式判定：主力算力负载 >35% 即视为波峰（演示阈值，生产按容量水位线配置）
      const surgeMode = this.pool.get(versionCfg.providers[0]).isOverloaded > 0.35;
      let picked = this._pickProvider(versionCfg, { surgeMode });
      let level = 'L0';
      let fallbackModel = null;
      let executedVersion = route.version;

      if (!picked) {
        // L1：切换到降级模型 Lite
        if (model.id !== 'hytech-lite') {
          fallbackModel = this.getModel('hytech-lite');
          const liteV = fallbackModel.versions[0];
          const litePick = this._pickProvider(liteV, { surgeMode: true });
          if (litePick) { picked = litePick; level = 'L1'; executedVersion = liteV.version; span.setTag('degrade', `L1 → ${fallbackModel.id}`); }
        }
        // L2：上下文缓存兜底
        if (!picked) {
          const { k, hit } = this._cacheGet(args.modelId, system, user);
          if (hit) {
            level = 'L2';
            span.setTag('degrade', 'L2 → context-cache');
            const cached = { ...hit, source: 'cache', version: hit.version || 'v1' };
            this._finishCost(args, model, route, cached, level, span, started, surgeMode);
            this.canary.record(requestedVersion, { ok: true, latencyMs: Date.now() - started });
            return this._ok(args, model, route, cached, level, span, { source: 'cache', provider: 'context-cache', compute: 'cache' });
          }
          // L3：拒绝
          level = 'L3';
          this.degradation.decide({ primaryAvailable: false, fallbackAvailable: false, cacheHit: false, queueOverloaded: true });
          throw Object.assign(new HttpError(503, '全部推理算力不可用且缓存未命中，请求被拒绝（保护核心链路）'), { degraded: 'L3' });
        }
      }
      // 降级等级登记：primaryAvailable 表示“请求的主模型/版本路径是否可用”
      this.degradation.decide({ primaryAvailable: !fallbackModel, fallbackAvailable: level === 'L1', cacheHit: false, queueOverloaded: false });

      // 5) 执行推理（失败时切换算力池重试一次）
      const execModel = fallbackModel || model;
      const { text, usage, providerName, compute } = await this._inferWithRetry(picked, { model: execModel, version: executedVersion, system, maxTokens, span, args });

      const result = {
        text,
        usage,
        provider: providerName,
        compute,
        source: 'model',
        version: executedVersion,
        model: execModel.id,
        level,
      };

      // 6) 写入上下文缓存（精确键，供后续相同上下文命中）
      this.cache.set(ck, result);

      this._finishCost(args, execModel, { version: executedVersion }, result, level, span, started, surgeMode);
      this.canary.record(requestedVersion, { ok: true, latencyMs: Date.now() - started });
      return this._ok(args, execModel, { version: executedVersion }, result, level, span, { source: 'model', provider: providerName, compute });
    } catch (e) {
      const degraded = e.degraded || 'L0';
      this.reqErr.push(Date.now());
      // 仅当已进入灰度路由阶段（resolvedVersion 非空）才计入版本指标
      if (resolvedVersion) this.canary.record(resolvedVersion, { ok: false, latencyMs: Date.now() - started });
      span.end('error', { error: e.message, degraded });
      throw e;
    }
  }

  async _inferWithRetry(picked, { model, version, system, maxTokens, span, args }) {
    const attempt = (p) => {
      const s = span.child('inference.call', { provider: p.pool.name, compute: p.pool.cfg.compute });
      return p.pool.complete({ modelId: model.id, version, prompt: system, maxTokens })
        .then((r) => {
          p.breaker.record(true, r.latencyMs);
          this.latency.push(r.latencyMs);
          this.reqOk.push(Date.now());
          s.end('ok', { latencyMs: r.latencyMs, tokens: r.promptTokens + r.completionTokens });
          return { ...r, span: s };
        })
        .catch((err) => {
          p.breaker.record(false, err.timeout ? 30000 : 5000);
          s.end('error', { error: err.message });
          throw err;
        });
    };

    try {
      const r = await attempt(picked);
      return { text: r.text, usage: { prompt_tokens: r.promptTokens, completion_tokens: r.completionTokens, total_tokens: r.promptTokens + r.completionTokens }, providerName: r.provider, compute: r.compute };
    } catch (err) {
      if (err instanceof ProviderError) {
        // 切换同版本其他算力池重试一次（幂等安全：纯推理请求）
        const versionCfg = this._versionCfg(model, version);
        const others = versionCfg.providers
          .filter((n) => n !== picked.name)
          .map((n) => ({ name: n, pool: this.pool.get(n), breaker: this.breakers.get(n) }))
          .filter((c) => c.breaker.allow());
        if (others.length) {
          span.event('retry.switch-provider', { from: picked.name, to: others[0].name });
          const r = await attempt(others[0]);
          return { text: r.text, usage: { prompt_tokens: r.promptTokens, completion_tokens: r.completionTokens, total_tokens: r.promptTokens + r.completionTokens }, providerName: r.provider, compute: r.compute };
        }
      }
      throw err;
    }
  }

  _finishCost(args, model, route, result, level, span, started, surgeMode) {
    const usage = result.usage;
    const account = this.cost.record({
      tenantId: args.tenantId || 'anonymous',
      modelId: model.id,
      version: result.version || route.version,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
      source: result.source,
      degraded: level !== 'L0',
      surgeAvoided: surgeMode,
    });
    // 缓存命中：同步计入上下文缓存节省台账（与成本引擎口径一致）
    if (result.source === 'cache') {
      this.cache.recordSaving('exact-cache', usage.total_tokens, account.baselineCost);
    }
    span.setTag('cost', Number(account.actualCost.toFixed(6)));
    span.setTag('level', level);
    this.tenants.recordUsage(args.tenantId || 'anonymous', {
      ok: true, latencyMs: Date.now() - started, cost: account.actualCost, tokens: usage.total_tokens,
    });
  }

  _ok(args, model, route, result, level, span, extra) {
    const latencyMs = span.durationMs();
    span.end('ok', { latencyMs });
    const ok = {
      id: 'chatcmpl-' + span.spanId,
      object: 'chat.completion',
      model: model.id,
      version: result.version || route.version,
      level,
      source: result.source,
      degraded: level !== 'L0',
      provider: extra.provider,
      compute: extra.compute,
      latencyMs,
      content: result.text,
      usage: result.usage,
      traceId: span.traceId,
    };
    this.bus.emitEvent('chat.completed', {
      traceId: span.traceId, tenantId: args.tenantId, model: model.id, version: ok.version,
      level, source: ok.source, provider: ok.provider, latencyMs,
    }, `推理完成 ${model.id}/${ok.version} · ${level} · ${ok.provider}`);
    return ok;
  }

  snapshot() {
    return {
      breakers: [...this.breakers.values()].map((b) => b.snapshot()),
      providers: this.pool.list().map((p) => p.snapshot()),
      workers: this.workerRegistry ? this.workerRegistry.snapshot() : [],
      latency: this.latency.stats(),
      qps: Math.round((this.qps.count / 60) * 10) / 10,   // 60s 窗口 → 每秒速率
      reqs: {
        ok: this.reqOk.count, err: this.reqErr.count,
        total: this.reqOk.count + this.reqErr.count,
      },
      cache: this.cache.snapshot(),
      shaping: this.shaping.snapshot(),
      degradation: this.degradation.snapshot(),
    };
  }
}

module.exports = { ModelGateway };
