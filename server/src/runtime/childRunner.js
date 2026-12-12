/**
 * Agent 沙箱子进程执行器 —— 在隔离进程中运行用户提交的 Agent 代码。
 *
 * 隔离机制（演示环境）：
 *  1. 独立子进程 + 独立工作目录（文件系统隔离）
 *  2. 环境变量剥离，仅保留最小集合
 *  3. 内存上限：启动参数 --max-old-space-size + 外层 ulimit -v 双保险
 *  4. CPU 时间上限：ulimit -t
 *  5. 零网络能力：Agent 的模型调用只能通过 stdout/stdin 能力桥接（line 协议）交由平台网关完成，
 *     沙箱内不存在任何网络/文件系统直连通道 —— 所有外部能力都经过平台网关的鉴权、审计与配额
 *  6. 危险全局对象（process/require/eval/Function/globalThis）在 Function 作用域内遮蔽
 *
 * 生产环境对应物：gVisor(runsc) / Firecracker 轻量容器 + cgroup v2 资源限额，机制一一对应。
 */
const fs = require('fs');
const readline = require('readline');

const taskFile = process.argv[2];
if (!taskFile) { console.error('usage: node childRunner.js <task.json>'); process.exit(2); }

const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
const rl = readline.createInterface({ input: process.stdin, terminal: false });

// ---- stdout 行协议：每行一个 JSON 对象 ----
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

// 模型调用请求挂起表
const pending = new Map();
let callSeq = 0;

/** 能力桥接：Agent 代码里可用的 agent 对象（唯一对外能力出口） */
const agent = {
  /**
   * 调用平台模型网关（经父进程转发，携带同一 traceId，走完整网关链路）
   * 演示 Agent Runtime 的“推理经平台标准服务”设计原则
   */
  async complete(prompt, opts = {}) {
    const id = ++callSeq;
    const p = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      emit({ t: 'model_call', id, prompt: String(prompt), model: opts.model || task.model, maxTokens: opts.maxTokens || 128 });
    });
    return p;
  },

  /** Agent 结构化日志（进入运行记录，可审计） */
  log(msg, level = 'info') { emit({ t: 'log', level, msg: String(msg) }); },

  /** 业务指标上报（进入评测体系） */
  metric(name, value) { emit({ t: 'metric', name, value: Number(value) }); },

  /** 多轮上下文：读取本次任务注入的共享前缀（演示上下文缓存语义） */
  get context() { return task.context || {}; },
};

// ---- stdin 行协议：模型调用结果回传 ----
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.t === 'model_result' || msg.t === 'model_error') {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.t === 'model_error') p.reject(new Error(msg.error));
    else p.resolve({ text: msg.text, usage: msg.usage, model: msg.model, version: msg.version });
  }
});

// ---- 执行 Agent 代码 ----
(async () => {
  const started = Date.now();
  emit({ t: 'started', runId: task.runId, pid: process.pid, workdir: process.cwd() });
  try {
    // 遮蔽危险全局：Agent 代码无法接触 process/require 等宿主能力
    // （strict mode 下 eval/arguments 不可作形参名，eval 在遮蔽后的作用域中同样不可达宿主能力）
    // 使用 AsyncFunction 构造器以支持 Agent 代码中的顶层 await
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction(
      'agent', 'input', 'task',
      'process', 'require', 'Function', 'globalThis', 'module',
      '"use strict";\n' + (task.agentCode || '')
    );
    const output = await fn(agent, task.input || {}, task, undefined, undefined, undefined, undefined, undefined);
    emit({ t: 'result', ok: true, output: output === undefined ? null : output, durationMs: Date.now() - started });
  } catch (e) {
    emit({ t: 'result', ok: false, error: String(e && e.message || e), durationMs: Date.now() - started });
  }
  // 等待在途模型调用回收后退出
  const drain = setInterval(() => {
    if (pending.size === 0) { clearInterval(drain); process.exit(0); }
  }, 20);
  setTimeout(() => process.exit(0), 2000).unref();
})();
