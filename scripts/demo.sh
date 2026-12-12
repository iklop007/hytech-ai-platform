#!/bin/bash
# 全流程演示：登录 → Agent 运行 → 网关调用 → 灰度调整 → 故障注入 → 熔断降级 → 自动回滚 → 成本/SLA
# 前置：平台已启动（npm start）。输出即插即读的验收证据。
set -e
BASE="${BASE:-http://localhost:8700}"
JQ="node -pe"

step() { echo; echo "═══════════════════════════════════════════════════════════"; echo "▶ $1"; echo "═══════════════════════════════════════════════════════════"; }

json() { node -pe "$1"; }

step "1/8 健康检查（地域 / 版本 / 运行时长）"
curl -s "$BASE/api/health" | json 'const r=JSON.parse(require("fs").readFileSync(0)); `status=${r.status} region=${r.region} uptime=${r.uptimeSec}s`'

step "2/8 登录（admin，获取 HMAC 签名票据）"
TOKEN=$(curl -s -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}' | json 'JSON.parse(require("fs").readFileSync(0)).token')
echo "token=${TOKEN:0:24}…（RBAC: admin）"
AUTH="Authorization: Bearer $TOKEN"

step "3/8 创建 Agent 并发起运行（沙箱 + 调度 + 全链路追踪）"
AGENT_ID=$(curl -s -X POST "$BASE/api/agents" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"name":"演示Agent-风控摘要","tenantId":"t-fintech","model":"hytech-pro","description":"demo 脚本创建",
       "agentCode":"agent.log(\"演示 Agent 启动\"); const r = await agent.complete(\"生成一段风控摘要：\" + input.text); return { summary: r.text.slice(0,120), tokens: r.usage.total_tokens };"}' \
  | json 'JSON.parse(require("fs").readFileSync(0)).agent.id')
echo "created agent: $AGENT_ID"
RUN_ID=$(curl -s -X POST "$BASE/api/agents/$AGENT_ID/run" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"input":{"text":"演示输入-交易风控"}}' | json 'JSON.parse(require("fs").readFileSync(0)).run.id')
echo "run: $RUN_ID"
sleep 6
curl -s "$BASE/api/runs/$RUN_ID" -H "$AUTH" | json 'const r=JSON.parse(require("fs").readFileSync(0)).run; `state=${r.state} duration=${r.durationMs}ms traceId=${r.traceId.slice(0,16)}… 输出=${JSON.stringify(r.result&&r.result.output||"").slice(0,80)}`'

step "4/8 业务方以租户 API-Key 调用模型网关（灰度→降级→熔断→异构调度→记账）"
curl -s -X POST "$BASE/api/v1/chat/completions" -H 'Content-Type: application/json' \
  -H 'x-api-key: pk_fintech_7f3a91c2' \
  -d '{"model":"hytech-pro","messages":[{"role":"user","content":"API-Key 演示调用"}]}' \
  | json 'const r=JSON.parse(require("fs").readFileSync(0)); `model=${r.model} version=${r.version} level=${r.level} provider=${r.provider} latency=${r.latencyMs}ms tokens=${r.usage.total_tokens}`'

step "5/8 灰度发布：v2 流量提升到 30%（三条切分维度全部就绪）"
curl -s -X POST "$BASE/api/canary/rules" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"service":"model-gateway","rule":{"id":"pct","dimension":"percentage","value":30,"version":"v2","enabled":true}}' > /dev/null
curl -s -X POST "$BASE/api/canary/rules" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"service":"model-gateway","rule":{"id":"whitelist","dimension":"whitelist","users":["demo-qa"],"version":"v2","enabled":true}}' > /dev/null
curl -s -X POST "$BASE/api/canary/rules" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"service":"model-gateway","rule":{"id":"tenant","dimension":"tenant","tenants":["t-media"],"version":"v2","enabled":true}}' > /dev/null
curl -s "$BASE/api/canary" -H "$AUTH" | json 'const r=JSON.parse(require("fs").readFileSync(0)); r.rules.map(x=>`${x.dimension}: ${x.version} ${x.enabled?"✓":"✗"}`).join("  ")'

step "6/8 混沌演练：对 v2 版本注入 90% 故障（跨语言下发至 Python Worker）→ 观察熔断与降级"
curl -s -X POST "$BASE/api/demo/fault" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"provider":"gpu-a100-v2","errorRate":0.9,"latencyMs":500,"version":"v2"}' \
  | json 'const r=JSON.parse(require("fs").readFileSync(0)); `注入到 ${r.provider.name} · Python Worker 下发 ${r.pythonWorkersApplied} 个`'
curl -s -X POST "$BASE/api/demo/fault" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"provider":"gpu-l40s","errorRate":0.9,"latencyMs":500,"version":"v2"}' \
  | json 'const r=JSON.parse(require("fs").readFileSync(0)); `注入到 ${r.provider.name} · Python Worker 下发 ${r.pythonWorkersApplied} 个`'
echo "（等待 25s：滑动窗口收集错误率 → 熔断 OPEN → L1 切换 Lite → L2 缓存兜底）"
sleep 25
curl -s "$BASE/api/gateway/status" -H "$AUTH" | json 'const r=JSON.parse(require("fs").readFileSync(0)); `熔断器: `+r.breakers.map(b=>`${b.name}=${b.state}(${Math.round(b.errorRate*100)}%)`).join("  ")+`\n降级等级: ${r.degradation.currentLevel}  各级计数: `+JSON.stringify(r.degradation.counters)+`\n缓存命中: ${r.cache.hits} 次 / 省 $${r.cache.costSaved.toFixed(4)}`'

step "7/8 灰度自动回滚（v2 错误率超阈值 → 摘除灰度流量）"
sleep 12
curl -s "$BASE/api/canary" -H "$AUTH" | json 'const r=JSON.parse(require("fs").readFileSync(0)); `规则: `+r.rules.map(x=>`${x.dimension}→${x.version} ${x.enabled?"✓":"✗自动回滚"}`).join("  ")+`\n版本指标: `+r.versions.map(v=>`${v.version}: 请求${v.requests} 错误率${(v.errorRate*100).toFixed(1)}% P99=${v.p99}ms`).join("  ")'
echo "清除故障注入，等待 65s 让 SLA 60s 滚动窗口完全渡过混沌期（展示自动恢复能力）"
curl -s -X POST "$BASE/api/demo/fault/clear" -H "$AUTH" -H 'Content-Type: application/json' -d '{}' > /dev/null
sleep 65

step "8/8 成本治理与 SLA 报告（三大降本路径实时量化）"
curl -s "$BASE/api/cost/report" -H "$AUTH" | json 'const r=JSON.parse(require("fs").readFileSync(0)); `实际 $${r.actualCost} / 基线 $${r.baselineCost} → 节省 ${(r.savingsRate*100).toFixed(1)}%\n  缓存 $${r.byPath.cache} · 异构调度 $${r.byPath.hetero} · 削峰 $${r.byPath.shaping}`'
curl -s "$BASE/api/sla" -H "$AUTH" | json 'const r=JSON.parse(require("fs").readFileSync(0)); `SLA 目标 99.99% → 实际 ${(r.successRate*100).toFixed(3)}%（请求 ${r.requests}，P99=${r.p99}ms）降级等级 ${r.degradationLevel}`'

echo; echo "✅ 演示完成。控制台: $BASE （实时指标流持续刷新中）"
