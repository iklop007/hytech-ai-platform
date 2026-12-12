/**
 * 全链路追踪（类 OpenTelemetry 语义）——
 * API 请求 → 模型网关 → 降级决策 → 推理 Provider，Agent 任务 → 调度 → 沙箱 → 模型调用，
 * 全部串联在同一 traceId 下，支撑执行过程可评测、可审计。
 */
const ids = require('../utils/ids');
const { RingBuffer } = require('../utils/rolling');

class Span {
  constructor(tracer, { name, traceId, parentId, service, tenantId, tags }) {
    this.tracer = tracer;
    this.spanId = ids.spanId();
    this.traceId = traceId || ids.traceId();
    this.parentId = parentId || null;
    this.name = name;
    this.service = service;
    this.tenantId = tenantId || null;
    this.tags = { ...tags };
    this.events = [];
    this.startMs = Date.now();
    this.endMs = null;
    this.status = 'running';
    this.children = [];
  }

  child(name, tags) {
    const s = new Span(this.tracer, {
      name, traceId: this.traceId, parentId: this.spanId,
      service: this.service, tenantId: this.tenantId, tags,
    });
    this.children.push(s);
    return s;
  }

  event(name, fields) { this.events.push({ name, ts: Date.now(), ...fields }); }

  setTag(k, v) { this.tags[k] = v; }

  end(status = 'ok', extraTags) {
    this.endMs = Date.now();
    this.status = status;
    Object.assign(this.tags, extraTags);
    this.tracer._register(this);
    return this;
  }

  durationMs() { return (this.endMs || Date.now()) - this.startMs; }

  toJSON() {
    return {
      spanId: this.spanId, traceId: this.traceId, parentId: this.parentId,
      name: this.name, service: this.service, tenantId: this.tenantId,
      tags: this.tags, events: this.events,
      startMs: this.startMs, endMs: this.endMs, durationMs: this.durationMs(),
      status: this.status,
    };
  }
}

class Tracer {
  constructor(maxTraces = 300) {
    this.traces = new Map();     // traceId -> Span[]
    this.recent = new RingBuffer(maxTraces);
    this.counter = 0;
  }

  start(name, { traceId, parentId, service = 'ai-platform', tenantId, tags } = {}) {
    return new Span(this, { name, traceId, parentId, service, tenantId, tags });
  }

  _register(span) {
    if (span.traceId) {
      if (!this.traces.has(span.traceId)) { this.traces.set(span.traceId, []); this.recent.push(span.traceId); }
      this.traces.get(span.traceId).push(span);
    }
  }

  get(traceId) {
    const spans = this.traces.get(traceId) || [];
    return { traceId, spans: spans.map((s) => s.toJSON()) };
  }

  list(limit = 50) {
    return this.recent.toArray().slice(-limit).reverse().map((id) => this.get(id));
  }
}

module.exports = { Tracer };
