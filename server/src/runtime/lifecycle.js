/**
 * Agent 生命周期管理 —— Agent 定义 CRUD + 运行实例状态机：
 *   CREATED → QUEUED → SCHEDULED → RUNNING → SUCCEEDED / FAILED / TIMEOUT
 * 每个状态迁移：审计留痕 + 事件推送 + span 标记，支撑全生命周期可观测。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { id } = require('../utils/ids');
const { RingBuffer } = require('../utils/rolling');
const logger = require('../utils/logger');

const STATES = ['CREATED', 'QUEUED', 'SCHEDULED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMEOUT', 'CANCELED'];

// 内置示例 Agent（演示沙箱 / 多轮上下文 / 故障场景）
const BUILTIN_AGENTS = [
  {
    name: '金融资讯摘要助手',
    description: '读取市场资讯，经主力模型生成结构化摘要（演示标准链路）',
    agentCode: `
      agent.log('开始分析输入资讯', 'info');
      const first = await agent.complete('你是金融资讯分析助手，请对以下内容生成三点摘要：' + JSON.stringify(input.text));
      agent.metric('first_call_tokens', first.usage.total_tokens);
      agent.log('第一轮模型调用完成，cost=' + (first.usage.total_tokens), 'info');
      const second = await agent.complete('将上面的摘要翻译为英文（保持金融术语准确）:\\n' + first.text.slice(0, 500));
      return { summary: first.text, en: second.text, rounds: 2 };
    `,
  },
  {
    name: '多轮对话记忆助手',
    description: '基于注入的共享上下文前缀进行多轮对话（演示动态上下文缓存语义）',
    agentCode: `
      agent.log('注入的共享上下文前缀：' + JSON.stringify(agent.context), 'debug');
      const r = await agent.complete('基于已有对话历史，回答用户问题：' + input.question);
      return { answer: r.text, usedContextKeys: Object.keys(agent.context || {}) };
    `,
  },
  {
    name: '内存炸弹（沙箱限额演示）',
    description: '恶意/失控 Agent 申请超大内存，演示沙箱内存硬限与运行失败归类',
    agentCode: `
      agent.log('尝试申请 2GB 内存（超过沙箱限额）');
      const buf = [];
      while (true) { buf.push(new Array(16 * 1024 * 1024).fill(1)); }
    `,
  },
];

class LifecycleManager {
  constructor({ scheduler, sandbox, tracer, bus, tenants, gateway, audit }) {
    this.scheduler = scheduler;
    this.sandbox = sandbox;
    this.tracer = tracer;
    this.bus = bus;
    this.tenants = tenants;
    this.gateway = gateway;
    this.audit = audit;
    this.file = path.join(config.dataDir, 'agents.json');
    this.agents = new Map();      // agentId -> def
    this.runs = new Map();        // runId -> run
    this.runRing = new RingBuffer(500);
    this.load();
  }

  load() {
    let seed = [];
    try {
      if (fs.existsSync(this.file)) seed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch { /* 回退内置 */ }
    if (!seed.length) {
      seed = BUILTIN_AGENTS.map((a) => ({ ...a, id: id('agt'), tenantId: 't-fintech', model: 'hytech-pro', createdBy: 'system' }));
    }
    for (const a of seed) this.agents.set(a.id, a);
    this.persist();
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify([...this.agents.values()], null, 2));
  }

  list() { return [...this.agents.values()]; }

  get(agentId) { return this.agents.get(agentId) || null; }

  create({ name, description, agentCode, tenantId, model, createdBy }) {
    if (!name || !agentCode) throw new Error('name 与 agentCode 必填');
    const a = { id: id('agt'), name, description: description || '', agentCode, tenantId: tenantId || 't-fintech', model: model || 'hytech-pro', createdBy, createdAt: new Date().toISOString() };
    this.agents.set(a.id, a);
    this.persist();
    this.bus.emitEvent('agent.created', { agentId: a.id, tenantId: a.tenantId }, `Agent 创建：${a.name}`);
    return a;
  }

  update(agentId, patch, operator) {
    const a = this.get(agentId);
    if (!a) throw new Error(`Agent ${agentId} 不存在`);
    for (const k of ['name', 'description', 'agentCode', 'tenantId', 'model']) {
      if (patch[k] !== undefined) a[k] = patch[k];
    }
    this.persist();
    this.bus.emitEvent('agent.updated', { agentId, operator }, `Agent 更新：${a.name}`);
    return a;
  }

  remove(agentId, operator) {
    if (!this.agents.has(agentId)) throw new Error(`Agent ${agentId} 不存在`);
    this.agents.delete(agentId);
    this.persist();
    this.bus.emitEvent('agent.deleted', { agentId, operator }, 'Agent 删除');
  }

  /** 发起一次 Agent 运行：状态机 CREATED → QUEUED，进入调度引擎 */
  startRun(agentId, input = {}, { operator = 'anonymous', priority } = {}) {
    const a = this.get(agentId);
    if (!a) throw new Error(`Agent ${agentId} 不存在`);
    const run = {
      id: id('run'),
      agentId, agentName: a.name,
      tenantId: a.tenantId,
      state: 'CREATED',
      input,
      priority: priority ?? config.scheduler.defaultPriority,
      operator,
      queuedAt: null, startedAt: null, finishedAt: null,
      durationMs: null,
      result: null, logs: [], metrics: [],
      traceId: this.tracer.start('agent.run', { service: 'agent-runtime', tenantId: a.tenantId, tags: { agentId, agentName: a.name } }).traceId,
    };
    this.runs.set(run.id, run);
    this.runRing.push(run.id);

    const task = {
      id: run.id,
      tenantId: a.tenantId,
      priority: run.priority,
      execute: () => this._execute(run, a),
    };
    const admitted = this.scheduler.enqueue(task);
    if (!admitted.accepted) {
      run.state = 'FAILED';
      run.result = { ok: false, reason: 'queue-overloaded' };
      run.finishedAt = Date.now();
      this.bus.emitEvent('run.failed', { runId: run.id, reason: 'queue-overloaded' }, '运行失败（准入拒绝）');
    } else {
      this._transition(run, 'QUEUED');
      this.bus.emitEvent('run.queued', { runId: run.id, agentId, queueLen: admitted.queueLen }, 'Agent 运行已入队');
    }
    return run;
  }

  _transition(run, state, detail) {
    run.state = state;
    if (state === 'SCHEDULED') run.startedAt = Date.now();
    if (['SUCCEEDED', 'FAILED', 'TIMEOUT', 'CANCELED'].includes(state)) {
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - (run.startedAt || run.queuedAt || Date.now());
    }
    this.audit.record('run.' + state.toLowerCase(), {
      subject: run.operator, tenantId: run.tenantId, target: `run:${run.id}`, detail, result: state === 'SUCCEEDED' ? 'ok' : 'fail',
    });
  }

  async _execute(run, agentDef) {
    this._transition(run, 'SCHEDULED');
    const span = this.tracer.start('agent.run.execute', {
      traceId: run.traceId, service: 'agent-runtime', tenantId: run.tenantId,
      tags: { runId: run.id, agentId: run.agentId },
    });

    // 动态上下文：注入该租户 × Agent 的共享前缀（前缀缓存语义）
    const prefixKey = this.gateway.cache.prefixKey(run.tenantId, run.agentId);
    let context = this.gateway.cache.get(prefixKey);
    if (!context) {
      context = { sessionStartedAt: new Date().toISOString(), prefixTokens: config.contextCache.prefixTokensPerAgent, prefix: '<共享系统前缀>' };
      this.gateway.cache.set(prefixKey, context);
    } else {
      // 前缀缓存命中：本次运行仅计增量 token（节省成本计入缓存路径）
      this.gateway.cache.recordSaving('agent-prefix', context.prefixTokens,
        (context.prefixTokens / 1000) * 0.012);
      span.setTag('prefix-cache', 'hit');
    }

    this._transition(run, 'RUNNING');
    try {
      const r = await this.sandbox.run({
        runId: run.id,
        traceId: run.traceId,
        tenantId: run.tenantId,
        agentId: run.agentId,
        agentName: run.agentName,
        agentCode: agentDef.agentCode,
        input: run.input,
        model: agentDef.model,
        span,
        context,
      });
      run.logs = r.logs;
      run.metrics = r.metrics;
      run.result = { ok: r.ok, reason: r.reason, output: r.output, error: r.error, stderr: r.stderr };
      run.sandbox = { durationMs: r.durationMs, reason: r.reason };
      const state = r.ok ? 'SUCCEEDED' : (r.reason === 'timeout' ? 'TIMEOUT' : 'FAILED');
      this._transition(run, state, { durationMs: r.durationMs, reason: r.reason });
      this.bus.emitEvent('run.' + state.toLowerCase(), {
        runId: run.id, agentId: run.agentId, tenantId: run.tenantId,
        durationMs: r.durationMs, reason: r.reason, traceId: run.traceId,
      }, `Agent 运行${state === 'SUCCEEDED' ? '成功' : '失败'}：${agentDef.name}（${r.durationMs}ms）`);
      logger.info('agent run finished', { runId: run.id, state, durationMs: r.durationMs });
    } catch (e) {
      run.result = { ok: false, reason: 'runtime-error', error: e.message };
      this._transition(run, 'FAILED', { error: e.message });
      logger.error('agent run crashed', { runId: run.id, error: e.message });
    }
  }

  getRun(runId) { return this.runs.get(runId) || null; }

  listRuns(agentId = null, limit = 50) {
    return this.runRing.toArray()
      .map((rid) => this.runs.get(rid))
      .filter((r) => r && (!agentId || r.agentId === agentId))
      .slice(-limit).reverse();
  }

  summary() {
    const states = {};
    for (const s of STATES) states[s] = 0;
    for (const r of this.runs.values()) states[r.state]++;
    return { total: this.runs.size, states };
  }
}

module.exports = { LifecycleManager, BUILTIN_AGENTS };
