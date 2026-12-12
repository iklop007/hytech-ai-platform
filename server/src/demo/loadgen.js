/**
 * 演示流量生成器 —— 模拟多业务线的真实调用形态：
 *  - 推理流量：基础速率 + 周期正弦突发（波峰 ~3.5 倍基础），用于验证削峰/异构调度/成本治理
 *  - Agent 任务：按租户随机挑选已注册 Agent 持续发起运行，驱动调度引擎与沙箱
 *  - 流量全部走真实网关/调度链路（含灰度路由、熔断、降级、缓存、成本记账）
 * 生产环境中此模块对应的是真实业务流量，可随时经 API 关闭。
 */
const config = require('../config');

const CHAT_PROMPTS = [
  '请分析今日大盘走势并给出三点操作建议',
  '总结这段客服会话的核心诉求与情绪倾向',
  '将以下产品介绍改写为营销文案并控制在一百字内',
  '对比两种风控策略的优劣，输出决策矩阵',
  '从合规角度审查该合同条款，列出风险点',
  '为海外用户生成一段多语言欢迎语',
  '解读最新的监管政策要点',
  '提取用户反馈中的高频问题并归类',
  '生成一份季度业绩汇报的提纲',
  '对订单数据做异常检测并解释可能原因',
];

const AGENT_INPUTS = {
  '金融资讯摘要助手': () => ({ text: `【市场快讯】${Date.now()}: 沪深两市震荡上行，科技板块领涨，北向资金净流入${(Math.random() * 100).toFixed(0)}亿元。` }),
  '多轮对话记忆助手': () => ({ question: `第 ${Math.floor(Math.random() * 100)} 轮：请结合历史对话继续回答用户关于账户余额的疑问。` }),
  '内存炸弹（沙箱限额演示）': () => ({}),
};

class LoadGenerator {
  constructor({ gateway, lifecycle, tenants, bus }) {
    this.gateway = gateway;
    this.lifecycle = lifecycle;
    this.tenants = tenants;
    this.bus = bus;
    this.enabled = config.loadgen.enabled;
    this.rps = config.loadgen.rps;
    this.agentsPerMin = config.loadgen.agentsPerMin;
    this.timers = [];
    this.chatCount = 0;
    this.agentCount = 0;
    if (this.enabled) this.start();
  }

  _randTenant() {
    const list = this.tenants.list();
    return list[Math.floor(Math.random() * list.length)];
  }

  _randModel() { return Math.random() < 0.7 ? 'hytech-pro' : 'hytech-lite'; }

  async _fireChat() {
    const tenant = this._randTenant();
    const prompt = CHAT_PROMPTS[Math.floor(Math.random() * CHAT_PROMPTS.length)];
    const span = this.gateway.tracer.start('loadgen.chat', { service: 'loadgen', tenantId: tenant.id });
    try {
      // 20% 流量带同一 (system,user) 键，形成可观测的缓存命中
      const withCacheKey = Math.random() < 0.2;
      const keyed = withCacheKey ? `[cache-demo] ${prompt}` : `${prompt} #${Date.now().toString(36)}`;
      await this.gateway.chat({
        tenantId: tenant.id, userId: 'loadgen', modelId: this._randModel(),
        messages: [{ role: 'system', content: '你是企业级 AI 助手' }, { role: 'user', content: keyed }],
        maxTokens: 96, span,
      });
      this.chatCount++;
    } catch (e) {
      span.end('error', { error: e.message });
    }
  }

  _fireAgent() {
    const agents = this.lifecycle.list().filter((a) => a.name !== '内存炸弹（沙箱限额演示）');
    if (!agents.length) return;
    const agent = agents[Math.floor(Math.random() * agents.length)];
    const inputFn = AGENT_INPUTS[agent.name] || (() => ({ text: `演示任务 ${Date.now()}` }));
    try {
      this.lifecycle.startRun(agent.id, inputFn(), { operator: 'loadgen', priority: Math.floor(Math.random() * 9) + 1 });
      this.agentCount++;
    } catch { /* 准入拒绝等场景已在内部事件化 */ }
  }

  start(opts = {}) {
    if (this.enabled && this.timers.length) this.stop();
    if (opts.rps !== undefined) this.rps = Number(opts.rps);
    if (opts.agentsPerMin !== undefined) this.agentsPerMin = Number(opts.agentsPerMin);
    this.enabled = true;

    // 推理流量：按速率均匀 + 周期突发（正弦波峰 1+amplitude 倍）
    const intervalMs = Math.max(8, 1000 / this.rps);
    this.timers.push(setInterval(() => {
      if (!this.enabled) return;
      const t = (Date.now() / 1000) % config.loadgen.burstPeriodSec;
      const wave = 1 + config.loadgen.burstAmplitude * Math.pow(Math.sin((Math.PI * t) / config.loadgen.burstPeriodSec), 2);
      const n = Math.max(1, Math.round(wave));
      for (let i = 0; i < n; i++) this._fireChat();
    }, intervalMs));

    // Agent 任务流
    const agentIntervalMs = Math.max(1000, 60000 / this.agentsPerMin);
    this.timers.push(setInterval(() => { if (this.enabled) this._fireAgent(); }, agentIntervalMs));

    this.bus.emitEvent('loadgen.started', { rps: this.rps, agentsPerMin: this.agentsPerMin }, '演示流量生成器启动');
    return this.snapshot();
  }

  stop() {
    this.enabled = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.bus.emitEvent('loadgen.stopped', {}, '演示流量生成器停止');
    return this.snapshot();
  }

  snapshot() {
    return {
      enabled: this.enabled,
      rps: this.rps,
      agentsPerMin: this.agentsPerMin,
      burstAmplitude: config.loadgen.burstAmplitude,
      burstPeriodSec: config.loadgen.burstPeriodSec,
      chatCount: this.chatCount,
      agentCount: this.agentCount,
    };
  }
}

module.exports = { LoadGenerator };
