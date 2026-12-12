/**
 * 模拟推理 Provider —— 代表真实部署在各算力池（A100/L40S/CPU）上的模型推理服务。
 * 支持：基础延迟 + 负载排队延迟、故障注入（错误率/延迟飙升）、token 估算、确定性伪生成文本。
 * 生产环境中此处为对真实推理服务（vLLM/TensorRT-LLM 等）的客户端适配。
 */
const crypto = require('crypto');
const config = require('../config');

class ProviderError extends Error {
  constructor(msg, { timeout = false } = {}) { super(msg); this.timeout = timeout; }
}

const hashCode = (s) => crypto.createHash('md5').update(s).digest().readUInt32BE(0);

// 确定性“生成”一段演示文本（与输入内容相关，保证缓存可验证）
function generateText(prompt, minTokens = 40) {
  const seed = hashCode(prompt);
  const topics = ['要点梳理', '风险提示', '数据洞察', '行动建议', '指标解读'];
  const parts = [];
  for (let i = 0; i < minTokens / 10; i++) {
    const t = topics[(seed + i * 7) % topics.length];
    const v = (seed >> (i % 16)) % 900 + 100;
    parts.push(`${i + 1}. ${t}：基于输入上下文分析，得到置信度 ${(v / 10).toFixed(1)}% 的结论（样本序列 #${v}）。`);
  }
  return parts.join('\n');
}

const estimateTokens = (s) => Math.max(1, Math.ceil(String(s).length / 1.6)); // 中文约 1.6 字符/token

class InferenceProvider {
  constructor(name, registry = null) {
    const cfg = config.providers[name];
    if (!cfg) throw new Error(`未知算力池 ${name}`);
    this.name = name;
    this.cfg = cfg;
    this.registry = registry;   // Python Worker 注册中心（异构算力节点）
    // 故障注入（演示用，生产环境为真实压测/混沌工程平台）
    this.fault = { errorRate: 0, latencyMs: 0 };
    // 负载统计：用于排队延迟模拟
    this.active = 0;
    this.recent = [];
    this.totalCalls = 0;
    this.totalTokens = 0;
    this.transport = { pythonWorker: 0, localSim: 0 };
  }

  get isOverloaded() {
    const recentQps = this.recent.filter((t) => Date.now() - t < 1000).length;
    return recentQps / this.cfg.capacityQps;
  }

  injectFault({ errorRate, latencyMs, version = null }) {
    this.fault = { errorRate: Math.min(1, Number(errorRate) || 0), latencyMs: Number(latencyMs) || 0, version };
  }

  clearFault() { this.fault = { errorRate: 0, latencyMs: 0, version: null }; }

  /** 本地模拟路径的故障判定（按版本隔离：只影响目标灰度版本） */
  _faultFor(version) {
    const f = this.fault;
    if (f.version && f.version !== version) return { errorRate: 0, latencyMs: 0 };
    return { errorRate: f.errorRate, latencyMs: f.latencyMs };
  }

  async complete({ modelId, version, prompt, maxTokens = 128 }) {
    this.active++;
    this.recent.push(Date.now());
    if (this.recent.length > 500) this.recent.shift();

    // 异构算力调度：优先把推理下发到 Python Worker 节点（真实跨语言链路）
    const worker = this.registry ? this.registry.pick(this.cfg.compute) : null;
    if (worker) {
      try {
        const r = await this.registry.infer(worker, { modelId, version, prompt, maxTokens });
        this.active--;
        this.totalCalls++;
        this.totalTokens += r.prompt_tokens + r.completion_tokens;
        this.transport.pythonWorker++;
        return {
          provider: `${this.name}@${worker.id}`, compute: r.compute,
          text: r.text, promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens,
          latencyMs: Math.round(r.latency_ms), transport: 'python-worker',
        };
      } catch (e) {
        // Worker 故障 → 自动回退本地模拟算力（同时熔断器会记录该次失败）
        const err = new ProviderError(`Python Worker ${worker.id} 调用失败：${e.message}`);
        err.provider = this.name;
        throw err;
      }
    }

    // 本地模拟算力池（Worker 未部署时的兜底，机制与 Python 侧一致）
    const fault = this._faultFor(version);
    const load = Math.min(3, 0.2 + this.isOverloaded * 2);
    const base = this.cfg.baseLatencyMs * load;
    const jitter = (hashCode(prompt + Date.now()) % 100) - 50;
    const latency = Math.max(5, base + jitter + fault.latencyMs);

    await new Promise((r) => setTimeout(r, latency));

    this.active--;
    this.totalCalls++;

    // 故障注入：按概率失败（或超时语义）
    if (fault.errorRate > 0 && hashCode(prompt + String(this.totalCalls)) % 1000 < fault.errorRate * 1000) {
      const err = new ProviderError(`算力池 ${this.name} 推理失败（注入错误）`, { timeout: fault.latencyMs > 0 });
      err.provider = this.name;
      throw err;
    }

    const promptTokens = estimateTokens(prompt);
    const completionTokens = Math.min(maxTokens, Math.max(30, Math.floor(promptTokens * 0.6) + 20));
    const text = generateText(prompt, completionTokens);
    this.totalTokens += promptTokens + completionTokens;
    this.transport.localSim++;

    return { provider: this.name, compute: this.cfg.compute, text, promptTokens, completionTokens, latencyMs: Math.round(latency), transport: 'local-sim' };
  }

  snapshot() {
    return {
      name: this.name, compute: this.cfg.compute,
      baseLatencyMs: this.cfg.baseLatencyMs,
      capacityQps: this.cfg.capacityQps,
      load: Number(this.isOverloaded.toFixed(2)),
      active: this.active,
      fault: { ...this.fault },
      totalCalls: this.totalCalls,
      totalTokens: this.totalTokens,
      transport: { ...this.transport },
    };
  }
}

class ProviderPool {
  constructor(bus, workerRegistry = null) {
    this.bus = bus;
    this.workerRegistry = workerRegistry;
    this.providers = new Map();
    for (const name of Object.keys(config.providers)) {
      this.providers.set(name, new InferenceProvider(name, workerRegistry));
    }
  }

  get(name) { return this.providers.get(name); }
  list() { return [...this.providers.values()]; }

  injectFault(name, fault) {
    const p = this.get(name);
    if (!p) throw new Error(`算力池 ${name} 不存在`);
    p.injectFault(fault);
    this.bus.emitEvent('fault.inject', { provider: name, ...fault }, `故障注入：${name} 错误率 ${fault.errorRate} / 延迟+${fault.latencyMs}ms`);
    return p;
  }

  clearFaults() {
    for (const p of this.providers.values()) p.clearFault();
    this.bus.emitEvent('fault.clear', {}, '故障注入已清除');
  }
}

module.exports = { ProviderPool, ProviderError, estimateTokens };
