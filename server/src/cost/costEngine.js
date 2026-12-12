/**
 * 成本引擎 —— 精细化成本核算与治理收益度量：
 *  - 按 租户 × 模型 × 版本 记账（输入/输出 token 分级计价）
 *  - 三条降本路径量化：上下文缓存、异构算力调度（廉价算力承接非核心流量）、削峰（规避突发溢价算力）
 *  - 基线成本 = 全部流量按 v1 主力模型 + 突发溢价 的虚拟账单；节省率 = (基线-实际)/基线，实时计算
 */
const config = require('../config');
const { MinuteAggregator } = require('../utils/rolling');

class CostEngine {
  constructor() {
    this.agg = new MinuteAggregator(60);
    this.byTenant = new Map();   // tenantId -> {cost, tokens, requests}
    this.byModel = new Map();    // modelId -> {cost, tokens, requests}
    this.savings = { cache: 0, hetero: 0, shaping: 0 };
  }

  modelVersion(modelId, version = 'v1') {
    const m = config.models.find((x) => x.id === modelId);
    const v = (m && m.versions.find((x) => x.version === version)) || m.versions[0];
    return { model: m, v };
  }

  /**
   * 记账一次推理调用
   * @param {Object} o {tenantId, modelId, version, promptTokens, completionTokens, source: 'model'|'cache', degraded, surgeAvoided}
   * @returns {actualCost, baselineCost}
   */
  record({ tenantId, modelId, version, promptTokens, completionTokens, source = 'model', degraded = false, surgeAvoided = false }) {
    const { model, v } = this.modelVersion(modelId, version);
    const baselineV = model.versions[0];   // v1 为基线版本
    const actualCost = source === 'cache'
      ? 0
      : (promptTokens / 1000) * v.priceIn + (completionTokens / 1000) * v.priceOut;
    // 基线假设：全部流量走 v1 + 高峰时段算力溢价 1.5 倍（on-demand 弹性算力成本）
    const surge = surgeAvoided ? 1.5 : 1;
    const baselineCost = ((promptTokens / 1000) * baselineV.priceIn + (completionTokens / 1000) * baselineV.priceOut) * surge;

    const tokens = promptTokens + completionTokens;
    this.agg.record({ ok: true, cost: actualCost, baselineCost, tokens });

    if (source === 'cache') this.savings.cache += baselineCost;
    else if (version !== baselineV.version || degraded) this.savings.hetero += Math.max(0, baselineCost - actualCost);
    if (surgeAvoided) this.savings.shaping += Math.max(0, baselineCost - actualCost - (version !== baselineV.version ? baselineCost - actualCost : 0));

    // 租户 / 模型维度
    if (!this.byTenant.has(tenantId)) this.byTenant.set(tenantId, { cost: 0, tokens: 0, requests: 0 });
    const bt = this.byTenant.get(tenantId); bt.cost += actualCost; bt.tokens += tokens; bt.requests++;
    if (!this.byModel.has(modelId)) this.byModel.set(modelId, { cost: 0, tokens: 0, requests: 0 });
    const bm = this.byModel.get(modelId); bm.cost += actualCost; bm.tokens += tokens; bm.requests++;

    return { actualCost, baselineCost };
  }

  report(windowMs = 3600_000) {
    const s = this.agg.summary(windowMs);
    const totalBaseline = s.baselineCost || 1;
    return {
      windowMinutes: s.minutes,
      requests: s.total,
      tokens: s.tokens,
      actualCost: Number(s.cost.toFixed(4)),
      baselineCost: Number(totalBaseline.toFixed(4)),
      savings: Number((totalBaseline - s.cost).toFixed(4)),
      savingsRate: totalBaseline > 0 ? (totalBaseline - s.cost) / totalBaseline : 0,
      byPath: {
        cache: Number(this.savings.cache.toFixed(4)),
        hetero: Number(this.savings.hetero.toFixed(4)),
        shaping: Number(this.savings.shaping.toFixed(4)),
      },
      byTenant: [...this.byTenant.entries()].map(([tenantId, v]) => ({ tenantId, ...v, cost: Number(v.cost.toFixed(4)) })),
      byModel: [...this.byModel.entries()].map(([modelId, v]) => ({ modelId, ...v, cost: Number(v.cost.toFixed(4)) })),
      minuteSeries: this.agg.historyArray(),
    };
  }
}

module.exports = { CostEngine };
