/**
 * 任务调度引擎 —— 基于动态权重的 Agent 任务调度：
 *  score = 优先级 × 租户动态权重 × 等待时长加成
 *   - 租户动态权重：由 SLO 达成度实时计算（P99 达标者获更多份额，失败者权重下调）
 *   - 公平性补偿：长时间未获调度的任务随等待时间线性抬分，避免饥饿
 *   - 准入控制：队列超过高水位直接拒绝（配合 L3 降级语义）
 *   - 令牌桶：调度节拍受削峰桶约束，摊平 Agent 任务尖峰
 */
const config = require('../config');
const { RollingWindow } = require('../utils/rolling');

class Scheduler {
  constructor({ tenants, shaping, bus }) {
    this.tenants = tenants;
    this.shaping = shaping;
    this.bus = bus;
    this.queue = [];            // [{id, tenantId, priority, enqueuedAt, execute}]
    this.running = new Map();   // id -> task
    this.admitted = 0;
    this.rejected = 0;
    this.completed = 0;
    this.queueDepthHist = new RollingWindow(180);
    this.waitHist = new RollingWindow(600);
    this.timer = setInterval(() => this._tick(), config.scheduler.tickMs);
    this.timer.unref();
  }

  enqueue(task) {
    const q = this.queue.length;
    const admit = this.shaping.admit('agent', { queueLen: q, highWatermark: config.scheduler.highWatermark });
    if (admit === 'reject') {
      this.rejected++;
      this.bus.emitEvent('scheduler.reject', { taskId: task.id, tenantId: task.tenantId, queueLen: q }, '调度准入拒绝（队列高水位）');
      return { accepted: false, reason: 'queue-overloaded' };
    }
    task.enqueuedAt = Date.now();
    task.priority = task.priority ?? config.scheduler.defaultPriority;
    this.queue.push(task);
    this.admitted++;
    this.queueDepthHist.push(this.queue.length);
    this.bus.emitEvent('scheduler.enqueue', { taskId: task.id, tenantId: task.tenantId, queueLen: this.queue.length }, '任务入队');
    return { accepted: true, queueLen: this.queue.length };
  }

  _score(t) {
    const tenantWeight = this.tenants.dynamicWeight(t.tenantId);
    const waitSec = (Date.now() - t.enqueuedAt) / 1000;
    return t.priority * tenantWeight * (1 + waitSec / 8);   // 等待加成：8 秒内分数翻倍，防饥饿
  }

  _tick() {
    // 调度：按分数取任务，直到并发打满
    while (this.running.size < config.scheduler.maxConcurrent && this.queue.length) {
      this.queue.sort((a, b) => this._score(b) - this._score(a));
      const task = this.queue.shift();
      const waitMs = Date.now() - task.enqueuedAt;
      this.waitHist.push(waitMs);
      this.running.set(task.id, task);
      this.queueDepthHist.push(this.queue.length);
      task.execute()
        .catch((e) => { console.error('[scheduler] task error', e); })
        .finally(() => {
          this.running.delete(task.id);
          this.completed++;
        });
    }
  }

  snapshot() {
    const queue = this.queue.map((t) => ({
      id: t.id, tenantId: t.tenantId, priority: t.priority,
      waitMs: Date.now() - t.enqueuedAt,
      score: Number(this._score(t).toFixed(2)),
    })).sort((a, b) => b.score - a.score);
    return {
      queueLen: this.queue.length,
      running: this.running.size,
      maxConcurrent: config.scheduler.maxConcurrent,
      highWatermark: config.scheduler.highWatermark,
      admitted: this.admitted, rejected: this.rejected, completed: this.completed,
      avgWaitMs: Math.round(this.waitHist.stats().avg),
      p99WaitMs: Math.round(this.waitHist.stats().p99),
      queue,
      runningTasks: [...this.running.keys()],
      tenantWeights: this.tenants.snapshot().map((t) => ({ tenantId: t.id, name: t.name, weight: t.weight, p99: t.p99 })),
    };
  }
}

module.exports = { Scheduler };
