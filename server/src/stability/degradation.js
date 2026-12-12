/**
 * 多级降级与熔断 —— 保障核心业务 SLA（99.99%）的最后一道闸：
 *   L0 正常：主力模型直出
 *   L1 模型降级：主力模型熔断/过载 → 自动切换降级模型（Lite）
 *   L2 缓存兜底：全部推理 Provider 不可用 → 上下文缓存直接返回
 *   L3 准入拒绝：队列超水位且无兜底 → 快速失败 429，保护核心链路
 * 每级决策均写入 span 标签与事件总线，可观测、可审计。
 */
const { RollingWindow } = require('../utils/rolling');

class DegradationManager {
  constructor(bus) {
    this.bus = bus;
    this.currentLevel = 'L0';
    this.levelWindow = new RollingWindow(60);
    this.counters = { L0: 0, L1: 0, L2: 0, L3: 0 };
    this.levelHistory = [];     // 最近 N 次决策（供看板）
  }

  decide({ primaryAvailable, fallbackAvailable, cacheHit, queueOverloaded }) {
    let level = 'L0';
    if (!primaryAvailable && fallbackAvailable) level = 'L1';
    else if (!primaryAvailable && !fallbackAvailable && cacheHit) level = 'L2';
    else if (!primaryAvailable && !fallbackAvailable && !cacheHit && queueOverloaded) level = 'L3';
    else if (!primaryAvailable && !fallbackAvailable && !cacheHit) level = 'L2'; // 缓存未命中也算 L2 尝试（网关侧会转为 L3 拒绝）
    this.counters[level]++;
    this.levelHistory.push({ level, ts: Date.now() });
    if (this.levelHistory.length > 300) this.levelHistory.shift();
    if (level !== this.currentLevel) {
      this.currentLevel = level;
      this.bus.emitEvent('degradation.level', { level, ts: Date.now() }, `全局降级等级切换 → ${level}`);
    }
    return level;
  }

  snapshot() {
    return {
      currentLevel: this.currentLevel,
      counters: { ...this.counters },
      history: this.levelHistory.slice(-60),
    };
  }
}

module.exports = { DegradationManager };
