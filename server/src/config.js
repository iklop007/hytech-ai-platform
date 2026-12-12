/**
 * 平台全局配置 —— 存量系统演进、模型网关、Agent Runtime、灰度发布的核心参数
 * 生产环境由配置中心（如 Apollo/Nacos）下发；演示环境从环境变量 + 本文件读取。
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

module.exports = {
  // ---- 服务 ----
  port: Number(process.env.PORT || 8700),
  regionId: process.env.REGION || 'cn-shanghai',       // 当前实例所属地域
  dataDir: path.join(ROOT, 'data'),
  webDir: path.join(ROOT, 'web'),

  // ---- 跨语言集成 ----
  legacySystemUrl: process.env.LEGACY_URL || 'http://localhost:8900',   // Java 存量老系统
  pythonWorkers: process.env.PY_WORKER_URLS || 'http://localhost:8800,http://localhost:8801',

  // ---- 多地域拓扑（To B 海外部署：同一镜像 + 不同 REGION 环境变量即可拉起节点）----
  regions: [
    { id: 'cn-shanghai',  name: '华东1（上海）',   zone: 'cn',  latencyMs: 0,   peerLatency: { 'ap-singapore': 62, 'us-west': 148 } },
    { id: 'ap-singapore', name: '新加坡（海外）',   zone: 'os',  latencyMs: 62,  peerLatency: { 'cn-shanghai': 62, 'us-west': 182 } },
    { id: 'us-west',      name: '美西（俄勒冈）',   zone: 'os',  latencyMs: 148, peerLatency: { 'cn-shanghai': 148, 'ap-singapore': 182 } },
  ],

  // ---- 用户与角色（RBAC）----
  users: [
    { username: 'admin',  password: 'admin123',  role: 'admin',      name: '平台管理员' },
    { username: 'dev',    password: 'dev123',    role: 'developer',  name: '研发工程师' },
    { username: 'viewer', password: 'viewer123', role: 'viewer',     name: '只读访客' },
  ],
  auth: {
    secret: process.env.AUTH_SECRET || 'hytech-ai-platform-demo-secret',
    tokenTtlSec: 8 * 3600,
  },

  // ---- 模型目录（v2 为灰度新版本）----
  models: [
    {
      id: 'hytech-pro', name: 'HyTech Pro（主力旗舰）',
      versions: [
        { version: 'v1', providers: ['gpu-a100'],    priceIn: 0.012, priceOut: 0.036, sloP99Ms: 300 },
        { version: 'v2', providers: ['gpu-a100-v2', 'gpu-l40s'], priceIn: 0.010, priceOut: 0.032, sloP99Ms: 300 },
      ],
    },
    {
      id: 'hytech-lite', name: 'HyTech Lite（降级备用）',
      versions: [
        { version: 'v1', providers: ['gpu-l40s', 'cpu-x86'], priceIn: 0.004, priceOut: 0.008, sloP99Ms: 600 },
      ],
    },
  ],

  // ---- 异构算力池（GPU-A100 / GPU-L40S / CPU-X86）----
  providers: {
    // 容量为演示缩减比例（README 声明），用于驱动负载因子/突发判定等真实机制
    'gpu-a100':    { compute: 'gpu-a100', baseLatencyMs: 120, capacityQps: 120, costPerSec: 0.90, surgeMultiplier: 1.5 },
    'gpu-a100-v2': { compute: 'gpu-a100', baseLatencyMs: 90,  capacityQps: 120, costPerSec: 0.85, surgeMultiplier: 1.5 },
    'gpu-l40s':    { compute: 'gpu-l40s', baseLatencyMs: 160, capacityQps: 100, costPerSec: 0.35, surgeMultiplier: 1.2 },
    'cpu-x86':     { compute: 'cpu-x86',  baseLatencyMs: 420, capacityQps: 120, costPerSec: 0.08, surgeMultiplier: 1.0 },
  },

  // ---- 租户（多租户隔离 + 配额）----
  tenants: [
    { id: 't-fintech',  name: '金融科技事业部', homeRegion: 'cn-shanghai',  quotaRpm: 20000, quotaTokensPerDay: 80_000_000, baseWeight: 1.0, apiKey: 'pk_fintech_7f3a91c2' },
    { id: 't-retail',   name: '新零售事业部',   homeRegion: 'cn-shanghai',  quotaRpm: 12000, quotaTokensPerDay: 30_000_000, baseWeight: 0.8, apiKey: 'pk_retail_2b8e4d01' },
    { id: 't-media',    name: '内容中心',       homeRegion: 'cn-shanghai',  quotaRpm: 8000,  quotaTokensPerDay: 20_000_000, baseWeight: 0.6, apiKey: 'pk_media_91cd02ab' },
    { id: 't-overseas', name: '海外业务（To B）', homeRegion: 'ap-singapore', quotaRpm: 20000, quotaTokensPerDay: 60_000_000, baseWeight: 1.2, apiKey: 'pk_overseas_c44f1e90' },
  ],

  // ---- Agent Runtime：调度与沙箱 ----
  scheduler: {
    maxConcurrent: 8,          // 单节点最大并发执行数
    highWatermark: 200,        // 队列高水位，超过即触发准入拒绝（L3 降级）
    tickMs: 100,
    weightRefreshMs: 5000,     // 动态权重刷新周期
    defaultPriority: 5,
  },
  sandbox: {
    defaultTimeoutMs: 30_000,  // 单次运行墙钟上限
    defaultMemLimitMb: 128,    // 内存上限（ulimit -v + --max-old-space-size 双保险）
    defaultCpuLimitSec: 30,    // CPU 时间上限
  },

  // ---- 稳定性治理 ----
  circuitBreaker: {
    failThreshold: 0.5,        // 滑动窗口错误率阈值
    minSamples: 10,            // 最少样本数（防抖动）
    cooldownMs: 30_000,        // OPEN → HALF_OPEN 冷却时间
    windowMs: 60_000,
  },
  contextCache: {
    ttlMs: 10 * 60_000,
    maxEntries: 500,
    prefixTokensPerAgent: 1200, // Agent 多轮共享系统前缀估算 token 数
  },
  peakShaping: {
    chatBurst: 60,             // 模型网关全局突发容量
    agentBurst: 20,            // Agent 任务调度突发容量
  },
  canary: {
    autoRollback: { enabled: true, errorRateThreshold: 0.10, minRequests: 50, checkMs: 10_000 },
  },

  // ---- 演示流量 ----
  loadgen: {
    enabled: process.env.LOADGEN !== 'off',   // 默认开启，让仪表盘即时可见
    rps: 90,                                  // 基础推理请求速率（叠加正弦突发）
    agentsPerMin: 20,                         // Agent 任务生成速率
    burstAmplitude: 2.0,                      // 突发幅度（演示削峰）
    burstPeriodSec: 60,
  },

  // ---- 存量系统四步走（保留/改造/隔离/退出）注册表 ----
  legacyCapabilities: [
    { id: 'legacy-im',        name: '老通信系统 · IM 消息',    strategy: 'KEEP',      status: 'running',   note: '保留老系统职责，通过 ACL 适配接入 AI 能力' },
    { id: 'legacy-rtc',       name: '老通信系统 · RTC 实时链路', strategy: 'ISOLATE',  status: 'isolated',  note: '实时链路与 AI 推理隔离，仅信令经网关适配' },
    { id: 'legacy-auth',      name: '老通信系统 · 账号鉴权',    strategy: 'TRANSFORM', status: 'migrated',  note: '鉴权能力改造上收为平台标准服务，统一票据' },
    { id: 'legacy-router',    name: '老通信系统 · 消息路由',    strategy: 'TRANSFORM', status: 'migrated',  note: '路由能力上收为平台统一路由/模型网关' },
    { id: 'legacy-sms',       name: '老短信网关',              strategy: 'RETIRE',    status: 'retired',   note: '已退出，由统一触达平台接管' },
  ],
};
