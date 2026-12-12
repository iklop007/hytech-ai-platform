/**
 * 沙箱管理器 —— Agent 运行时的安全隔离层（轻量容器化思想）：
 *  1. 为每个运行实例创建独立工作目录（文件系统隔离，按租户划分）
 *  2. 子进程启动：node --max-old-space-size + /bin/sh ulimit -v/-t（内存与 CPU 硬上限）
 *  3. 环境变量剥离：仅 PATH/HOME，HOME 指向沙箱目录
 *  4. 能力桥接：模型调用经 stdout/stdin 协议转交模型网关 —— 沙箱零网络权限
 *  5. 超时 SIGKILL；异常退出归类（超时/内存超限/运行失败）
 *  6. 全程 span 追踪 + 审计事件
 *
 * 生产环境对应：containerd + gVisor(runsc) 轻量容器，同样的机制映射到 cgroup v2 / seccomp。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../config');
const logger = require('../utils/logger');

const RUNNER = path.join(__dirname, 'childRunner.js');

class SandboxManager {
  constructor({ gateway, tracer, bus, tenants }) {
    this.gateway = gateway;
    this.tracer = tracer;
    this.bus = bus;
    this.tenants = tenants;
    this.active = new Map();   // runId -> child
    this.total = 0;
  }

  /** 运行一个 Agent 实例，返回 {ok, result, logs, metrics, exit, durationMs, reason} */
  async run({ runId, traceId, tenantId, agentId, agentName, agentCode, input, model, timeoutMs, memLimitMb, cpuLimitSec, span, context }) {
    const workdir = path.join(config.dataDir, 'sandboxes', tenantId, runId);
    fs.mkdirSync(workdir, { recursive: true });

    const task = { runId, traceId, tenantId, agentId, agentName, model, input, agentCode, context };
    const taskFile = path.join(workdir, 'task.json');
    fs.writeFileSync(taskFile, JSON.stringify(task, null, 2));

    const timeout = timeoutMs || config.sandbox.defaultTimeoutMs;
    const memMb = memLimitMb || config.sandbox.defaultMemLimitMb;
    const cpuSec = cpuLimitSec || config.sandbox.defaultCpuLimitSec;
    const memKb = memMb * 1024;

    // 资源限额：外层 shell ulimit 硬限制（macOS/Linux 通用），内层 V8 堆上限
    const cmd = `ulimit -v ${memKb} 2>/dev/null; ulimit -t ${cpuSec} 2>/dev/null; exec "${process.execPath}" --max-old-space-size=${Math.floor(memMb / 2)} "${RUNNER}" "${taskFile}"`;

    const logs = [];
    const metrics = [];
    let result = null;
    let killed = false;
    let killReason = null;
    let spawnError = null;

    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd: workdir,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: workdir },   // 环境剥离
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.on('error', (err) => { spawnError = err; });
    this.active.set(runId, child);
    this.total++;

    const buf = { stdout: '', stderr: '' };
    const onLine = (line) => {
      if (!line) return;
      let msg;
      try { msg = JSON.parse(line); } catch { buf.stderr += line + '\n'; return; }
      switch (msg.t) {
        case 'model_call': {
          // 能力桥接：转交模型网关（同一 traceId，全链路打通）
          const reply = (obj) => { try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch { } };
          this.gateway.chat({
            tenantId, userId: `agent:${agentId}`, agentId,
            modelId: msg.model, prompt: msg.prompt, maxTokens: msg.maxTokens,
            span: span.child('agent.model_call', { model: msg.model }),
          }).then((r) => {
            reply({ t: 'model_result', id: msg.id, text: r.content, usage: r.usage, model: r.model, version: r.version });
          }).catch((e) => {
            reply({ t: 'model_error', id: msg.id, error: e.message });
          });
          break;
        }
        case 'log': logs.push({ ts: Date.now(), level: msg.level, msg: msg.msg }); break;
        case 'metric': metrics.push({ name: msg.name, value: msg.value }); break;
        case 'result': result = msg; break;
        default: break;
      }
    };
    let carry = '';
    child.stdout.on('data', (d) => {
      carry += d.toString('utf8');
      const lines = carry.split('\n');
      carry = lines.pop();
      for (const l of lines) onLine(l);
    });
    child.stderr.on('data', (d) => { buf.stderr += d.toString('utf8'); });

    // 墙钟超时 → SIGKILL
    const timer = setTimeout(() => {
      killed = true; killReason = 'timeout';
      try { child.kill('SIGKILL'); } catch { }
    }, timeout);

    const exitInfo = await new Promise((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(timer);
    this.active.delete(runId);
    this._pruneWorkdirs(tenantId);

    if (spawnError) {
      return this._finalize(span, { ok: false, reason: `spawn-failed:${spawnError.message}`, durationMs: 0, logs, metrics });
    }

    const durationMs = Date.now() - span.startMs;
    if (killed || exitInfo.signal === 'SIGKILL') {
      return this._finalize(span, { ok: false, reason: killReason || 'resource-limit', durationMs, logs, metrics, stderr: buf.stderr.slice(0, 2000) });
    }
    if (!result) {
      // V8 堆 OOM（--max-old-space-size 硬限）或 ulimit 内存超限 → 归类为内存限额命中
      const oom = /allocation failure|heap out of memory/i.test(buf.stderr);
      const reason = oom ? 'memory-limit-exceeded' : `no-result-exit-${exitInfo.code}`;
      return this._finalize(span, { ok: false, reason, durationMs, logs, metrics, stderr: buf.stderr.slice(0, 2000) });
    }
    return this._finalize(span, {
      ok: !!result.ok,
      reason: result.ok ? 'ok' : 'agent-error',
      output: result.output,
      error: result.error,
      durationMs, logs, metrics,
    });
  }

  /** 沙箱工作目录自动清理：每租户保留最近 KEEP_RUNS 个实例（审计需要追溯的在途数据仍可查） */
  _pruneWorkdirs(tenantId) {
    const KEEP_RUNS = 50;
    try {
      const base = path.join(config.dataDir, 'sandboxes', tenantId);
      if (!fs.existsSync(base)) return;
      const dirs = fs.readdirSync(base)
        .map((d) => ({ d, mtime: fs.statSync(path.join(base, d)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const { d } of dirs.slice(KEEP_RUNS)) {
        fs.rmSync(path.join(base, d), { recursive: true, force: true });
      }
    } catch { /* 清理失败不影响主流程 */ }
  }

  _finalize(span, r) {
    span.setTag('sandbox', { ok: r.ok, reason: r.reason });
    span.end(r.ok ? 'ok' : 'error', { durationMs: r.durationMs, reason: r.reason });
    if (!r.ok) logger.warn('sandbox run failed', { reason: r.reason, stderr: r.stderr });
    return r;
  }

  snapshot() {
    return {
      active: this.active.size,
      total: this.total,
      running: [...this.active.keys()],
    };
  }
}

module.exports = { SandboxManager };
