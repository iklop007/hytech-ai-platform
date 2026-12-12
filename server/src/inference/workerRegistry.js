/**
 * 异构算力 Worker 注册中心 —— 管理 Python 推理 Worker 节点（inference-workers/python/worker.py）：
 *  - 定期健康探测（5s），自动摘除/恢复不可用节点
 *  - 按计算类型（gpu-a100 / gpu-l40s / cpu-x86）轮询择优
 *  - Worker 不可用时，网关自动回退到进程内本地模拟算力池，保证演示随时可跑
 * 生产环境对应物：K8s 节点池 + 服务发现（同一套“注册-探测-调度”语义）。
 */
const http = require('http');
const config = require('../config');

const PROBE_MS = 5000;

function httpJson(options, body, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = {
      ...(options.headers || {}),
      // 关键：显式 Content-Length。缺省时 Node 走 chunked 编码，
      // 而 Python BaseHTTPRequestHandler 不解析 chunked → body 丢失
      ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
    };
    const req = http.request({ ...options, headers, timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (e) { reject(new Error('bad worker response')); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('worker timeout')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

class WorkerRegistry {
  constructor(bus) {
    this.bus = bus;
    // 演示默认节点：本地 8800 (L40S) 与 8801 (A100)，可用 env PY_WORKER_URLS 覆盖为逗号分隔列表
    const urls = (config.pythonWorkers || 'http://localhost:8800,http://localhost:8801').split(',').filter(Boolean);
    this.workers = urls.map((url, i) => ({
      id: `py-worker-${i + 1}`,
      url: url.trim(),
      compute: null,
      healthy: false,
      lastProbe: null,
      info: null,
      rr: 0,
    }));
    this.timer = setInterval(() => this.probeAll(), PROBE_MS);
    this.timer.unref();
    this.probeAll();
  }

  async probeAll() {
    for (const w of this.workers) {
      try {
        const { status, body } = await httpJson({ host: new URL(w.url).hostname, port: new URL(w.url).port, path: '/health', method: 'GET' }, null, 800);
        const wasHealthy = w.healthy;
        w.healthy = status === 200 && body.status === 'UP';
        w.compute = body.compute || null;
        w.info = body;
        w.lastProbe = Date.now();
        if (w.healthy && !wasHealthy) {
          this.bus.emitEvent('worker.up', { worker: w.id, compute: w.compute, url: w.url }, `Python 推理 Worker 上线：${w.id}（${w.compute}）`);
        }
      } catch {
        if (w.healthy) {
          this.bus.emitEvent('worker.down', { worker: w.id, url: w.url }, `Python 推理 Worker 下线：${w.id}`);
        }
        w.healthy = false;
        w.info = null;
        w.lastProbe = Date.now();
      }
    }
  }

  /** 按计算类型挑选一个健康 Worker（轮询负载均衡） */
  pick(compute) {
    const pool = this.workers.filter((w) => w.healthy && w.compute === compute);
    if (!pool.length) return null;
    pool.sort((a, b) => a.rr - b.rr);
    const w = pool[0];
    w.rr++;
    return w;
  }

  /** 经 Python Worker 执行推理；失败返回 null（调用方回退本地模拟） */
  async infer(worker, { modelId, version, prompt, maxTokens }) {
    const url = new URL(worker.url);
    const { status, body } = await httpJson(
      { host: url.hostname, port: url.port, path: '/v1/infer', method: 'POST', headers: { 'Content-Type': 'application/json' } },
      { model: modelId, version, prompt, max_tokens: maxTokens },
      3000,
    );
    if (status !== 200) throw new Error(body.error || 'worker error');
    return body;
  }

  /** 混沌演练：向指定计算类型的所有健康 Worker 下发故障（支持按模型版本隔离） */
  async injectFault(compute, { errorRate, latencyMs, version }) {
    let done = 0;
    for (const w of this.workers) {
      if (w.healthy && w.compute === compute) {
        try {
          const url = new URL(w.url);
          const body = version
            ? { version, error_rate: errorRate, latency_ms: latencyMs }
            : { error_rate: errorRate, latency_ms: latencyMs };
          await httpJson(
            { host: url.hostname, port: url.port, path: '/fault', method: 'POST', headers: { 'Content-Type': 'application/json' } },
            body, 800,
          );
          done++;
        } catch { /* 该 Worker 不可达，跳过 */ }
      }
    }
    return done;
  }

  async clearFaults() {
    for (const w of this.workers) {
      try {
        const url = new URL(w.url);
        await httpJson({ host: url.hostname, port: url.port, path: '/fault/clear', method: 'POST' }, {}, 800);
      } catch { /* 忽略 */ }
    }
  }

  snapshot() {
    return this.workers.map((w) => ({
      id: w.id, url: w.url, compute: w.compute, healthy: w.healthy,
      info: w.info ? { load: w.info.load, calls: w.info.calls, tokens: w.info.tokens, uptime_sec: w.info.uptime_sec, fault: w.info.fault } : null,
    }));
  }

  stop() { clearInterval(this.timer); }
}

module.exports = { WorkerRegistry };
