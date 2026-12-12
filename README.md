# 🏛 HyTech 企业级 AI Platform 基座与 Agent Runtime 演进

> **可运行的全栈演示实现**：在 20 年历史存量系统之上构建统一 AI 能力底座 —— 模型网关、Agent Runtime（沙箱/调度）、多级降级熔断、成本治理、灰度发布、多地域部署、存量系统防腐层。
> 三语言协同：**Node.js（平台基座）· Python（异构算力推理 Worker）· Java（存量老通信系统）**，全部零第三方依赖，克隆即可运行。

---

## 一、快速开始

| 要求 | 说明 |
|---|---|
| Node.js | ≥ 18（仅使用内置模块，**无需 npm install**） |
| Python 3 | 可选 · 异构算力 Worker（仅标准库） |
| JDK 17 | 可选 · 存量老系统模拟器（仅标准库，无 Maven） |

```bash
# 1. 启动平台（默认 :8700，演示流量自动开启）
npm start                       # 或 node server/src/index.js

# 2. 可选：启动 2 个 Python 异构算力 Worker（L40S / A100）
python3 inference-workers/python/worker.py --compute gpu-l40s --port 8800 &
python3 inference-workers/python/worker.py --compute gpu-a100  --port 8801 &

# 3. 可选：启动 Java 存量老通信系统（:8900，自动向平台防腐层泵入存量协议流量）
bash legacy-system/run.sh       # 首次运行自动 javac 编译

# 4. 打开控制台
open http://localhost:8700
# 账号：admin/admin123（管理员）· dev/dev123（研发）· viewer/viewer123（只读）
```

> 一键启动全部四进程：`bash scripts/start-all.sh`；全流程演示：`npm run demo`（`scripts/demo.sh`）。

**即使只启动 Node 平台**，全功能也可用：推理自动回退到进程内本地模拟算力池（网关状态页会标注传输来源），Python Worker 与 Java 存量系统上线后自动接入（事件流可见 `worker.up`）。

---

## 二、与项目亮点的对应关系（代码位置索引）

### 1. 复杂存量系统抽象与平台化演进（ACL + 四步走）
| 机制 | 代码位置 |
|---|---|
| 四步走注册表（保留/改造/隔离/退出） | `server/src/config.js` → `legacyCapabilities` |
| 防腐层协议翻译 | `server/src/legacy/acl.js` |
| 存量报文接入 API（经 ACL → AI 能力） | `server/src/api/routes.js` → `/api/legacy/send`、`/api/legacy/capabilities` |
| Java 存量老通信系统（20 年老系统，零改造接入） | `legacy-system/src/com/hytech/legacy/LegacySystem.java`（上行泵：存量协议 → 平台；下行：平台轮询 /status） |
| 平台轮询存量系统健康 | `/api/legacy/system-status` |
| 高频通用能力沉淀为标准服务 | 鉴权 `server/src/core/auth.js` · 租户 `core/tenant.js` · 路由/模型网关 `gateway/modelGateway.js` |

### 2. Agent Runtime：全生命周期 + 沙箱 + 动态权重调度 + 可观测
| 机制 | 代码位置 |
|---|---|
| 生命周期状态机 CREATED→QUEUED→SCHEDULED→RUNNING→SUCCEEDED/FAILED/TIMEOUT | `server/src/runtime/lifecycle.js` |
| 轻量容器化沙箱（子进程 + 工作目录隔离 + 环境剥离 + `ulimit -v/-t` 内存/CPU 硬限 + V8 堆上限 + 零网络能力桥接；生产对应 gVisor/containerd） | `server/src/runtime/sandbox.js`、`runtime/childRunner.js` |
| 动态权重调度引擎（优先级 × 租户 SLO 达成度 × 等待防饥饿加成） | `server/src/runtime/scheduler.js` |
| 全链路追踪（类 OpenTelemetry span 树，Agent→网关→算力池全串联） | `server/src/core/trace.js` |
| 审计（所有关键动作留痕） | `server/src/core/audit.js` |
| 沙箱限额实证 | 内置 Agent「内存炸弹」运行 → `FAILED / memory-limit-exceeded` |

### 3. 高并发稳定性与成本治理（99.99% SLA + 30% 降本）
| 机制 | 代码位置 |
|---|---|
| 算力池级熔断器（滑动窗口错误率，CLOSED/OPEN/HALF_OPEN） | `server/src/stability/circuitBreaker.js` |
| 多级降级 L0 正常 → L1 模型切换 → L2 上下文缓存 → L3 准入拒绝 | `server/src/stability/degradation.js`、`gateway/modelGateway.js` |
| 动态上下文缓存（精确缓存 cache-aside + Agent 多轮前缀缓存） | `server/src/stability/contextCache.js` |
| 流量削峰（令牌桶 + 有界排队 + 高水位拒绝） | `server/src/stability/peakShaping.js` |
| 异构算力调度（GPU-A100/L40S/CPU-X86 按单位成本择优，突发规避溢价算力） | `gateway/modelGateway.js` `_pickProvider` + `inference/workerRegistry.js` |
| Python 推理 Worker（真实跨语言推理链路） | `inference-workers/python/worker.py` |
| 成本引擎（三条降本路径实时量化，节省率 = 1 − 实际/基线） | `server/src/cost/costEngine.js` |

### 4. 跨域协同与灰度落地
| 机制 | 代码位置 |
|---|---|
| 灰度路由（白名单 > 租户 > 百分比 > 默认），错误率超阈值自动回滚 | `server/src/release/canary.js` |
| 版本级独立指标（请求/错误率/P99）与一键全量/回滚 | `/api/canary/*` |
| 多地域（同一镜像 + `REGION` 环境变量拉起任意节点，就近路由 + 跨域时延模拟） | `server/src/region.js`、`scripts/deploy-region.sh` |
| 故障注入（混沌演练） | `/api/demo/fault` |
| 演示流量生成器（正弦突发，走全链路真实逻辑） | `server/src/demo/loadgen.js` |

---

## 三、控制台页面

登录后左侧导航：

| 页面 | 内容 |
|---|---|
| 📊 总览 | 实时 QPS / P99 / SLA / 成本节省率 / 降级阶梯 / 熔断器 / 异构算力环形图 / 事件流 |
| 🤖 Agent 管理 | Agent 定义 CRUD、发起运行、运行实例状态机、沙箱日志/结果/限额、traceId |
| 🌐 模型网关 | 熔断器状态、Python Worker 健康、算力池负载与传输来源、故障注入、缓存/削峰统计 |
| ⚙️ 调度引擎 | 队列深度/并发曲线、等待队列 score 明细、租户动态权重 |
| 🔍 追踪与审计 | Trace 瀑布图 + Span 标签、审计日志 |
| 🚦 灰度发布 | 百分比滑块/白名单/租户规则、版本指标、全量发布/回滚、自动回滚 |
| 💰 成本治理 | 实际 vs 基线成本曲线、缓存/异构/削峰三条降本路径、租户/模型账单 |
| 🌍 租户与地域 | 地域节点卡片、租户配额/权重/成本、演示流量控制 |
| 🏛️ 存量系统演进 | Java 存量系统状态、四步走注册表、ACL 协议翻译演示 |

---

## 四、API 速览（完整列表见 `server/src/api/routes.js`）

```bash
TOKEN=$(curl -s -X POST localhost:8700/api/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

curl localhost:8700/api/sla -H "Authorization: Bearer $TOKEN"              # SLA / P99 / 降级等级
curl localhost:8700/api/cost/report -H "Authorization: Bearer $TOKEN"      # 成本与节省率
curl -X POST localhost:8700/api/agents/agt-xxx/run -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"input":{"text":"你好"}}'       # 发起 Agent 运行
curl -N "localhost:8700/api/events?token=$TOKEN"                            # SSE 实时指标流

# 数据面（业务方以租户 API-Key 调用模型网关，完整经过 削峰→灰度→降级→熔断→异构调度→记账）
curl -X POST localhost:8700/api/v1/chat/completions -H 'Content-Type: application/json' \
  -H 'x-api-key: pk_fintech_7f3a91c2' \
  -d '{"model":"hytech-pro","messages":[{"role":"user","content":"分析今日大盘"}]}'
```

## 五、演示剧本（README 级验收路径）

`npm run demo` 自动执行：

1. **登录 + 健康检查** → 2. **创建 Agent 并发起运行**（沙箱 + 全链路 trace）→ 3. **API-Key 调用模型网关** → 4. **调整灰度 v2=30%** → 5. **对 v2 算力池注入 90% 故障**（跨语言下发至 Python Worker）→ 观察熔断器 OPEN、L1 降级切换、缓存兜底 → 6. **灰度自动回滚**（v2 错误率超阈值，三条规则全部摘除）→ 7. **清除故障** → 8. **成本报告**（三大降本路径，节省率 >30%）+ **SLA 报告**（滚动窗口自动恢复 99.99%）。

## 六、目录结构

```
hytech-finance/
├── server/                      # Node.js 平台基座（零依赖）
│   └── src/
│       ├── index.js             # 装配与启动入口
│       ├── config.js            # 全局配置（四步走注册表/模型目录/算力池/租户）
│       ├── core/                # 鉴权 · 租户 · 审计 · 追踪 · 事件总线
│       ├── gateway/             # 模型推理服务网关（核心链路编排）
│       ├── inference/           # 算力池模拟 · Python Worker 注册中心
│       ├── stability/           # 熔断 · 多级降级 · 上下文缓存 · 削峰
│       ├── cost/                # 成本引擎
│       ├── runtime/             # Agent Runtime：沙箱 · 调度 · 生命周期 · 子进程执行器
│       ├── release/             # 灰度发布
│       ├── legacy/              # 防腐层 ACL
│       ├── api/                 # REST 路由 · SSE 指标快照
│       └── demo/                # 演示流量生成器
├── web/                         # 前端控制台（原生 JS + Canvas，零依赖）
├── inference-workers/python/    # Python 异构算力推理 Worker（零依赖）
├── legacy-system/               # Java 存量老通信系统（纯 JDK17）
├── scripts/                     # start-all.sh · demo.sh · deploy-region.sh
└── data/                        # 运行时持久化（租户/Agent/灰度规则）+ 沙箱工作目录
```

## 七、声明

- 本项目为**架构演示实现**：推理后端为模拟服务（确定性文本生成 + 延迟/故障模型），
  生产对应物为真实推理集群（vLLM/TensorRT-LLM）；文中「日均 X 亿级 / 峰值 X 万 QPS」为**架构设计目标**，
  演示环境以缩减比例流量验证机制本身（横向扩展路径见 `scripts/deploy-region.sh` 与沙箱/调度器注释）。
- 沙箱在演示环境为进程级隔离（ulimit + 能力桥接）；生产映射 gVisor/containerd 轻量容器，机制一一对应（见 `sandbox.js` 注释）。
- 所有指标（SLA/成本节省率/熔断状态）均由运行中的系统实时计算，未硬编码。
