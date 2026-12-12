/* ============================================================
   HyTech AI Platform · 控制台前端（零依赖原生 JS）
   与后端交互：REST（控制面/数据面）+ SSE（实时指标流）
   图表：手写 Canvas 引擎（折线/面积/环形/条形），参考 dataviz 暗色调色板
   ============================================================ */
'use strict';

/* ---------- 调色板角色（与 style.css 令牌一致） ---------- */
const C = {
  s1: '#3987e5', s2: '#d95926', s3: '#199e70', s4: '#c98500', s5: '#d55181', s6: '#9085e9',
  good: '#0ca30c', warning: '#fab219', serious: '#ec835a', critical: '#d03b3b',
  ink: '#ffffff', ink2: '#c3c2b7', muted: '#898781', grid: '#2c2c2a', base: '#383835',
  surface: '#1a1a19',
};

/* ---------- 工具 ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else if (v !== undefined && v !== null) el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

const fmtNum = (n, d = 0) => Number(n).toLocaleString('zh-CN', { maximumFractionDigits: d, minimumFractionDigits: 0 });
const fmtUsd = (n) => '$' + Number(n).toFixed(n < 1 ? 4 : 2);
const fmtPct = (n, d = 1) => (Number(n) * 100).toFixed(d) + '%';
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

function toast(msg, ok = true) {
  const t = $('#toast');
  t.className = 'toast ' + (ok ? 'ok' : 'err');
  t.textContent = msg;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}

/* ---------- 全局状态 ---------- */
const state = {
  token: localStorage.getItem('aip_token') || '',
  user: null,
  snap: null,
  tab: 'overview',
  tick: 0,
  cache: {},       // tab 级缓存（避免每 2s 拉全量）
};

/* ---------- API ---------- */
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { showLogin(); throw new Error('会话过期，请重新登录'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

/* ---------- 登录 ---------- */
function showLogin() {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  state.token = '';
  localStorage.removeItem('aip_token');
}
async function doLogin(e) {
  e.preventDefault();
  const err = $('#login-error');
  err.textContent = '';
  try {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: $('#login-username').value, password: $('#login-password').value } });
    state.token = r.token; state.user = r.user;
    localStorage.setItem('aip_token', r.token);
    $('#login').classList.add('hidden');
    $('#app').classList.remove('hidden');
    $('#user-info').textContent = `${r.user.name}（${r.user.role}）`;
    try { state.cache.tenants = (await api('/api/tenants')).tenants; } catch { }
    try { const hp = await api('/api/health'); $('#region-badge').textContent = `地域 ${hp.region}`; } catch { }
    connectSSE();
    route();
  } catch (ex) { err.textContent = ex.message; }
}

/* ---------- SSE 实时流 ---------- */
let es = null;
function connectSSE() {
  if (es) es.close();
  const conn = $('#conn-state');
  conn.textContent = '● 连接实时指标流…';
  conn.className = 'conn';
  es = new EventSource('/api/events?token=' + encodeURIComponent(state.token));
  es.onmessage = (e) => {
    conn.textContent = '● 实时指标流已连接';
    conn.classList.remove('down');
    state.snap = JSON.parse(e.data);
    state.tick++;
    const tab = TABS[state.tab];
    if (tab && tab.update) tab.update(state.snap, state.tick);
    updateTopbar();
  };
  es.onerror = () => { conn.textContent = '● 指标流断开，自动重连中…'; conn.classList.add('down'); };
}

function updateTopbar() {
  const s = state.snap;
  if (!s) return;
  $('#clock').textContent = new Date(s.ts).toLocaleTimeString('zh-CN', { hour12: false });
  const deg = s.degradation;
  const b = $('#degradation-banner');
  if (deg && deg.currentLevel !== 'L0') {
    b.className = 'banner ' + deg.currentLevel.toLowerCase();
    b.textContent = `⚠ 降级 ${deg.currentLevel} · 熔断保护中`;
    b.classList.remove('hidden');
  } else b.classList.add('hidden');
}

/* ---------- Canvas 图表引擎 ---------- */
function setupCanvas(canvas, height) {
  const box = canvas.parentElement;
  const w = Math.max(200, box.clientWidth);
  const dpr = window.devicePixelRatio || 1;
  canvas.width = w * dpr; canvas.height = height * dpr;
  canvas.style.width = w + 'px'; canvas.style.height = height + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h: height };
}

const timeLabel = (arr, i) => {
  const n = arr.length || 1;
  if (n <= 1) return 'now';
  const mins = Math.round(((i - (n - 1)) * 2) / 60);
  return mins === 0 ? '现在' : `${mins}分前`;
};

/** 折线/面积图（单轴、细线 2px、交叉线 + 悬浮提示） */
class LineChart {
  constructor(container, { series, height = 170, yFmt = (v) => fmtNum(v), min = 0 } = {}) {
    this.series = series.map((s) => ({ ...s, color: s.color || C.s1, data: [] }));
    this.yFmt = yFmt; this.min = min; this.height = height;
    const legend = h('div', { class: 'legend' },
      ...this.series.map((s) => h('span', { class: 'li' },
        h('span', { class: 'sw line', style: `background:${s.color}` }), s.name)));
    const box = h('div', { class: 'chart-box', style: `height:${height + 24}px` });
    this.canvas = h('canvas');
    this.tip = h('div', { class: 'chart-tip' });
    box.append(this.canvas, this.tip);
    container.append(legend, box);
    box.addEventListener('mousemove', (e) => this._hover(e));
    box.addEventListener('mouseleave', () => { this.tip.style.display = 'none'; });
    this.box = box;
    this._draw();
  }

  setData(arrays) { arrays.forEach((a, i) => { this.series[i].data = a || []; }); this._draw(); }

  _draw() {
    const { ctx, w, h } = setupCanvas(this.canvas, this.height);
    const padL = 40, padR = 8, padT = 8, padB = 18;
    const iw = w - padL - padR, ih = h - padT - padB;
    const all = this.series.flatMap((s) => s.data.map((d) => d.v));
    let max = Math.max(this.min, ...all, 1) * 1.15;
    if (max === this.min) max = this.min * 1.15 || 1;
    const n = Math.max(...this.series.map((s) => s.data.length), 1);
    const X = (i) => padL + (n === 1 ? iw / 2 : (i / (n - 1)) * iw);
    const Y = (v) => padT + ih - (Math.min(v, max) / max) * ih;

    // 网格 + 轴
    ctx.strokeStyle = C.grid; ctx.fillStyle = C.muted; ctx.font = '10px system-ui';
    ctx.textAlign = 'right'; ctx.lineWidth = 1;
    for (let g = 0; g <= 3; g++) {
      const y = padT + (ih / 3) * g;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(this.yFmt(max - (max / 3) * g), padL - 6, y + 3);
    }
    ctx.textAlign = 'center';
    ctx.fillText(timeLabel(this.series[0].data, 0), X(0), h - 4);
    ctx.fillText(timeLabel(this.series[0].data, n - 1), X(n - 1), h - 4);
    ctx.beginPath(); ctx.moveTo(padL, padT + ih); ctx.lineTo(w - padR, padT + ih); ctx.strokeStyle = C.base; ctx.stroke();

    // 面积（单序列时）+ 折线
    this.series.forEach((s) => {
      if (!s.data.length) return;
      if (this.series.length === 1 && s.area !== false) {
        const grad = ctx.createLinearGradient(0, padT, 0, padT + ih);
        grad.addColorStop(0, s.color + '55'); grad.addColorStop(1, s.color + '00');
        ctx.beginPath();
        ctx.moveTo(X(0), padT + ih);
        s.data.forEach((d, i) => ctx.lineTo(X(i), Y(d.v)));
        ctx.lineTo(X(s.data.length - 1), padT + ih);
        ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
      }
      ctx.beginPath();
      s.data.forEach((d, i) => (i ? ctx.lineTo(X(i), Y(d.v)) : ctx.moveTo(X(i), Y(d.v))));
      ctx.strokeStyle = s.color; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();
    });
    this._meta = { X, Y, n, max, padL, iw };
  }

  _hover(e) {
    const { X, n, padL, iw } = this._meta || {};
    if (!n) return;
    const rect = this.canvas.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - rect.left - padL) / iw) * (n - 1))));
    const rows = this.series.filter((s) => s.data[i]).map((s) =>
      `<div><span style="color:${s.color}">●</span> ${s.name}: <b>${this.yFmt(s.data[i].v)}</b></div>`);
    if (!rows.length) return;
    this.tip.innerHTML = `<div style="color:${C.muted};margin-bottom:4px">${timeLabel(this.series[0].data, i)}</div>` + rows.join('');
    this.tip.style.display = 'block';
    this.tip.style.left = Math.min(X(i) + 12, rect.width - 150) + 'px';
    this.tip.style.top = '4px';
  }
}

/** 环形图（2px 表面间隔 + 图例 + 悬浮） */
class Donut {
  constructor(container, { title, height = 170 } = {}) {
    this.title = title; this.height = height;
    const box = h('div', { class: 'chart-box', style: `display:flex;gap:16px;align-items:center;height:${height + 30}px` });
    this.canvas = h('canvas', { style: 'flex-shrink:0' });
    this.tip = h('div', { class: 'chart-tip' });
    this.legendBox = h('div', { class: 'legend', style: 'flex-direction:column;gap:6px;margin:0' });
    box.append(this.canvas, this.legendBox, this.tip);
    container.append(box);
    box.addEventListener('mousemove', (e) => this._hover(e));
    box.addEventListener('mouseleave', () => { this.tip.style.display = 'none'; });
    this.box = box;
  }

  setData(segments) {
    this.segments = segments.filter((s) => s.value > 0);
    const size = this.height;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = size * dpr; this.canvas.height = size * dpr;
    this.canvas.style.width = size + 'px'; this.canvas.style.height = size + 'px';
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const total = this.segments.reduce((a, s) => a + s.value, 0) || 1;
    const cx = size / 2, cy = size / 2, r = size / 2 - 6, gap = 2;
    let a = -Math.PI / 2;
    this.segments.forEach((s) => {
      const ang = (s.value / total) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, a + (ang > 0.05 ? (gap / r) : 0), a + ang - (ang > 0.05 ? (gap / r) : 0));
      ctx.arc(cx, cy, r * 0.62, a + ang - (ang > 0.05 ? (gap / r) : 0), a + (ang > 0.05 ? (gap / r) : 0), true);
      ctx.closePath();
      ctx.fillStyle = s.color; ctx.fill();
      a += ang;
    });
    ctx.fillStyle = C.ink; ctx.font = 'bold 15px system-ui'; ctx.textAlign = 'center';
    ctx.fillText(fmtNum(total), cx, cy + 2);
    ctx.fillStyle = C.muted; ctx.font = '10px system-ui';
    ctx.fillText(this.title || '总量', cx, cy + 16);
    this.legendBox.innerHTML = '';
    this.segments.forEach((s) => {
      this.legendBox.append(h('span', { class: 'li' },
        h('span', { class: 'sw', style: `background:${s.color}` }),
        `${s.label} · ${fmtPct(s.value / total, 0)}（${fmtNum(s.value)}）`));
    });
    this._total = total;
  }

  _hover(e) {
    if (!this.segments) return;
    const rect = this.canvas.getBoundingClientRect();
    const cx = rect.width / 2, cy = rect.height / 2;
    const dx = e.clientX - rect.left - cx, dy = e.clientY - rect.top - cy;
    const ang = Math.atan2(dy, dx) + Math.PI / 2;
    let acc = 0;
    for (const s of this.segments) {
      const prev = acc; acc += (s.value / (this._total || 1)) * Math.PI * 2;
      if (ang >= prev && ang < acc) {
        this.tip.innerHTML = `<b>${s.label}</b>：${fmtNum(s.value)}（${fmtPct(s.value / (this._total || 1), 0)}）`;
        this.tip.style.display = 'block';
        this.tip.style.left = Math.min(dx + cx + 14, rect.width - 140) + 'px';
        this.tip.style.top = Math.max(4, dy + cy - 10) + 'px';
        return;
      }
    }
  }
}

/** 横向条形图 */
class BarChart {
  constructor(container, { height, color = C.s1, fmt = fmtNum } = {}) {
    this.height = height; this.color = color; this.fmt = fmt;
    const box = h('div', { class: 'chart-box' });
    this.canvas = h('canvas');
    this.tip = h('div', { class: 'chart-tip' });
    box.append(this.canvas, this.tip);
    container.append(box);
    box.addEventListener('mousemove', (e) => this._hover(e));
    box.addEventListener('mouseleave', () => { this.tip.style.display = 'none'; });
    this.box = box;
  }

  setData(items) { // [{label, value}]
    this.items = items;
    const rowH = 26;
    this.height = Math.max(80, items.length * rowH + 10);
    const { ctx, w, h } = setupCanvas(this.canvas, this.height);
    const padL = 150, padR = 46;
    const max = Math.max(...items.map((i) => i.value), 1) * 1.1;
    items.forEach((it, idx) => {
      const y = idx * rowH + rowH / 2;
      ctx.fillStyle = C.ink2; ctx.font = '12px system-ui'; ctx.textAlign = 'right';
      ctx.fillText(String(it.label).slice(0, 14), padL - 10, y + 4);
      const bw = Math.max(2, ((w - padL - padR) * it.value) / max);
      ctx.fillStyle = this.color;
      ctx.beginPath();
      ctx.roundRect(padL, y - 7, bw, 14, 4);
      ctx.fill();
      ctx.fillStyle = C.muted; ctx.textAlign = 'left';
      ctx.fillText(this.fmt(it.value), padL + bw + 8, y + 4);
    });
    this._meta = { padL, rowH, w, max };
  }

  _hover(e) {
    if (!this.items) return;
    const { rowH } = this._meta;
    const rect = this.canvas.getBoundingClientRect();
    const idx = Math.floor((e.clientY - rect.top) / (rowH * (rect.height / this.height)));
    const it = this.items[idx];
    if (!it) return;
    this.tip.innerHTML = `<b>${it.label}</b>：${this.fmt(it.value)}`;
    this.tip.style.display = 'block';
    this.tip.style.left = Math.min(e.clientX - rect.left + 14, rect.width - 140) + 'px';
    this.tip.style.top = (e.clientY - rect.top) + 'px';
  }
}

/* ---------- 状态徽章 ---------- */
const STATE_BADGE = {
  SUCCEEDED: ['good', '成功'], FAILED: ['critical', '失败'], TIMEOUT: ['critical', '超时'],
  RUNNING: ['info', '运行中'], QUEUED: ['info', '排队中'], SCHEDULED: ['info', '已调度'],
  CREATED: ['', '已创建'], CANCELED: ['warning', '已取消'],
};
const BREAKER_BADGE = { CLOSED: ['good', '闭合'], OPEN: ['critical', '熔断'], HALF_OPEN: ['warning', '半开'] };
const DEG_LABEL = { L0: '正常', L1: '模型降级', L2: '缓存兜底', L3: '准入拒绝' };

function stateBadge(s) {
  const [cls, label] = STATE_BADGE[s] || ['', s];
  return h('span', { class: 'badge ' + cls }, h('span', { class: 'dot' }), label);
}
function breakerBadge(s) {
  const [cls, label] = BREAKER_BADGE[s] || ['', s];
  return h('span', { class: 'badge ' + cls }, h('span', { class: 'dot' }), label);
}
const degBadge = (lv) => {
  const map = { L0: 'good', L1: 'warning', L2: 'serious', L3: 'critical' };
  return h('span', { class: 'badge ' + map[lv] }, h('span', { class: 'dot' }), `${lv} ${DEG_LABEL[lv] || ''}`);
};

/* ============================================================
   页面 Tabs
   ============================================================ */
const TABS = {};

/* ---------- 总览 ---------- */
TABS.overview = {
  title: '总览', icon: '📊',
  mount(root) {
    this.el = {
      qps: h('div', { class: 'card' }, h('h3', { html: '实时吞吐 QPS' })),
      p99: h('div', { class: 'card' }, h('h3', { html: '推理延迟 P99（毫秒）' })),
      cost: h('div', { class: 'card' }, h('h3', { html: '成本曲线（实际 vs 基线）' })),
      saving: h('div', { class: 'card' }, h('h3', { html: '成本节省率 %' })),
      mix: h('div', { class: 'card' }, h('h3', { html: '异构算力调用结构' })),
      feed: h('div', { class: 'card' }, h('h3', { html: '平台事件流' }), h('div', { class: 'feed', id: 'ov-feed' })),
    };
    const tiles = h('div', { class: 'grid g4', id: 'ov-tiles' });
    const charts = h('div', { class: 'grid g2' }, this.el.qps, this.el.p99, this.el.cost, this.el.saving);
    const row2 = h('div', { class: 'grid g-side' },
      h('div', { class: 'grid g2', style: 'grid-template-rows:auto 1fr;gap:14px' },
        h('div', { class: 'card', id: 'ov-ladder' }, h('h3', { html: '多级降级阶梯' }), h('div', { class: 'ladder', id: 'ov-ladder-box' })),
        h('div', { class: 'card', id: 'ov-breakers' }, h('h3', { html: '算力池熔断器' }))),
      h('div', { class: 'grid' }, this.el.mix, this.el.feed));
    root.append(tiles, charts, row2);

    this.chartQps = new LineChart(this.el.qps, { series: [{ name: 'QPS' }] });
    this.chartP99 = new LineChart(this.el.p99, { series: [{ name: 'P99' }], yFmt: (v) => fmtNum(v) + 'ms' });
    this.chartCost = new LineChart(this.el.cost, {
      series: [{ name: '实际成本', color: C.s1 }, { name: '基线成本', color: C.s2 }], yFmt: fmtUsd,
    });
    this.chartSaving = new LineChart(this.el.saving, { series: [{ name: '节省率', color: C.s3 }], yFmt: (v) => v.toFixed(1) + '%' });
    this.donutMix = new Donut(this.el.mix, { title: '调用次数' });
  },
  update(s) {
    const cost = s.cost;
    const sl = s.sla;
    $('#ov-tiles').innerHTML = '';
    $('#ov-tiles').append(
      tile('实时 QPS', fmtNum(s.qps), '推理 + Agent 任务', null),
      tile('推理 P99', fmtNum(s.p99) + ' ms', `SLA 目标 300ms · 成功率 ${fmtPct(sl.successRate, 2)}`, sl.successRate >= 0.999 ? C.good : C.warning),
      tile('成本节省率', fmtPct(cost.savingsRate, 1), `实际 ${fmtUsd(cost.actualCost)} / 基线 ${fmtUsd(cost.baselineCost)}`, C.s3),
      tile('调度队列', `${s.queue.len} 排队`, `${s.queue.running} 运行中 · 并发上限 8`, null),
    );
    this.chartQps.setData([s.series.qps]);
    this.chartP99.setData([s.series.p99]);
    this.chartCost.setData([s.series.cost, s.series.baselineCost]);
    this.chartSaving.setData([s.series.savings]);
    this.donutMix.setData([
      { label: 'GPU-A100', value: s.computeMix['gpu-a100'] || 0, color: C.s1 },
      { label: 'GPU-L40S', value: s.computeMix['gpu-l40s'] || 0, color: C.s2 },
      { label: 'CPU-X86', value: s.computeMix['cpu-x86'] || 0, color: C.s3 },
    ]);
    // 降级阶梯
    const lv = s.degradation.currentLevel;
    const box = $('#ov-ladder-box');
    box.innerHTML = '';
    [['L0', '正常', '主力模型直出'], ['L1', '模型降级', '切换 Lite 模型'], ['L2', '缓存兜底', '上下文缓存直接返回'], ['L3', '准入拒绝', '保护核心链路']]
      .forEach(([l, n, d]) => box.append(h('div', { class: 'step' + (lv === l ? ' active-' + l.toLowerCase() : '') },
        h('div', { class: 'lv' }, l), h('div', { class: 'nm' }, n), h('div', { class: 'ct' }, `${d} · ${s.degradation.counters[l] || 0}次`))));
    // 熔断器
    const bc = $('#ov-breakers');
    bc.querySelectorAll('.chip-row').forEach((x) => x.remove());
    s.breakers.forEach((b) => bc.append(h('div', { class: 'rule-row chip-row', style: 'padding:6px 0' },
      h('span', { style: 'min-width:120px' }, b.name), breakerBadge(b.state),
      h('span', { class: 'chip' }, `错误率 ${fmtPct(b.errorRate, 1)}`))));
    // 事件流
    const feed = $('#ov-feed');
    feed.innerHTML = '';
    (s.events || []).forEach((e) => feed.append(h('div', { class: 'feed-item' },
      h('span', { class: 't' }, fmtTime(new Date(e.ts).getTime())),
      h('span', { class: 'msg' }, e.title))));
  },
};

function tile(label, value, sub, color) {
  return h('div', { class: 'card tile' },
    h('div', { class: 'label' }, label),
    h('div', { class: 'value', style: color ? `color:${color}` : '' }, value),
    h('div', { class: 'sub' }, sub || ''));
}

/* ---------- Agents ---------- */
TABS.agents = {
  title: 'Agent 管理', icon: '🤖',
  async mount(root) {
    root.innerHTML = '';
    const left = h('div', { class: 'card' },
      h('h3', { html: 'Agent 定义 <span class="hint">全生命周期：创建 → 调度 → 沙箱运行 → 追踪审计</span>' }),
      h('div', { class: 'table-wrap', id: 'agt-table' }));
    const form = h('div', { class: 'card' },
      h('h3', { html: '新建 Agent' }),
      h('label', { class: 'field' }, '名称'), h('input', { type: 'text', id: 'agt-name', placeholder: '如：风控报告生成助手' }),
      h('label', { class: 'field' }, '归属租户'),
      h('select', { id: 'agt-tenant' }, ...state.cache.tenants.map((t) => h('option', { value: t.id }, `${t.name}（${t.id}）`))),
      h('label', { class: 'field' }, '模型'),
      h('select', { id: 'agt-model' },
        h('option', { value: 'hytech-pro' }, 'hytech-pro（主力）'), h('option', { value: 'hytech-lite' }, 'hytech-lite（降级）')),
      h('label', { class: 'field' }, 'Agent 代码（运行于沙箱，仅可通过 agent 对象访问平台能力）'),
      h('textarea', { id: 'agt-code', placeholder: '示例：\nconst r = await agent.complete("你的提示词");\nagent.log("完成一轮调用");\nreturn { answer: r.text };' }),
      h('button', { class: 'btn primary', style: 'margin-top:10px', onclick: () => this.create() }, '创建 Agent'));
    const runs = h('div', { class: 'card' }, h('h3', { html: '运行实例' }), h('div', { class: 'table-wrap', id: 'agt-runs' }));
    const detail = h('div', { class: 'card', id: 'agt-detail' }, h('h3', { html: '运行详情（点击运行记录查看）' }), h('div', { class: 'empty' }, '选择一个运行实例'));
    root.append(h('div', { class: 'grid g-side' }, left, form), runs, detail);
    this.agents = [];
    await this.refresh();
  },
  async refresh() {
    const r = await api('/api/agents');
    this.agents = r.agents;
    const tb = $('#agt-table');
    tb.innerHTML = '';
    tb.append(h('table', {},
      h('thead', {}, h('tr', {}, ['名称', '租户', '模型', '描述', '操作'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...r.agents.map((a) => h('tr', {},
        h('td', {}, h('b', {}, a.name)),
        h('td', { class: 'mono' }, a.tenantId),
        h('td', { class: 'mono' }, a.model),
        h('td', { class: 'muted' }, a.description || '—'),
        h('td', {}, h('button', { class: 'btn small primary', onclick: () => this.run(a.id) }, '▶ 运行'),
          ' ', h('button', { class: 'btn small danger', onclick: () => this.remove(a.id) }, '删除')))))));
    await this.refreshRuns();
  },
  async refreshRuns() {
    const r = await api('/api/runs');
    const tb = $('#agt-runs');
    tb.innerHTML = '';
    tb.append(h('table', {},
      h('thead', {}, h('tr', {}, ['状态', 'Agent', '租户', '时长', '原因', 'traceId', '时间'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...r.runs.slice(0, 30).map((run) => h('tr', { style: 'cursor:pointer', onclick: () => this.showRun(run.id) },
        h('td', {}, stateBadge(run.state)),
        h('td', {}, run.agentName),
        h('td', { class: 'mono' }, run.tenantId),
        h('td', { class: 'tabular' }, run.durationMs != null ? run.durationMs + 'ms' : '—'),
        h('td', { class: 'muted' }, run.result ? (run.result.reason || '—') : '—'),
        h('td', { class: 'mono' }, h('code', {}, run.traceId.slice(0, 12) + '…')),
        h('td', { class: 'muted tabular' }, run.finishedAt ? fmtTime(run.finishedAt) : '—'),
      )))));
  },
  async run(id) {
    try {
      const r = await api(`/api/agents/${id}/run`, { method: 'POST', body: { input: { text: '演示输入：请基于此内容生成分析', question: '演示问题：请结合上下文回答' } } });
      toast(`已发起运行 ${r.run.id}`, true);
      this.showRun(r.run.id);
    } catch (e) { toast(e.message, false); }
  },
  async create() {
    try {
      await api('/api/agents', { method: 'POST', body: { name: $('#agt-name').value, tenantId: $('#agt-tenant').value, model: $('#agt-model').value, agentCode: $('#agt-code').value, description: '控制台创建' } });
      toast('Agent 创建成功');
      await this.refresh();
    } catch (e) { toast(e.message, false); }
  },
  async remove(id) {
    if (!confirm('确认删除该 Agent？')) return;
    try { await api(`/api/agents/${id}`, { method: 'DELETE' }); toast('已删除'); await this.refresh(); } catch (e) { toast(e.message, false); }
  },
  async showRun(id) {
    const { run } = await api(`/api/runs/${id}`);
    const d = $('#agt-detail');
    d.innerHTML = '';
    d.append(
      h('h3', { html: `运行详情 <code>${run.id}</code>` }),
      h('div', { class: 'rule-row' }, stateBadge(run.state),
        h('span', { class: 'chip' }, `优先级 ${run.priority}`),
        h('span', { class: 'chip' }, `耗时 ${run.durationMs}ms`),
        h('span', { class: 'chip' }, `traceId ${run.traceId.slice(0, 16)}…`)),
      h('div', { class: 'section-title' }, '执行日志（沙箱 stdout 协议）'),
      h('pre', {}, (run.logs || []).map((l) => `[${fmtTime(l.ts)}] ${l.level}: ${l.msg}`).join('\n') || '（无日志）'),
      h('div', { class: 'section-title' }, '运行结果'),
      h('pre', {}, run.result ? JSON.stringify({ ok: run.result.ok, reason: run.result.reason, output: run.result.output, error: run.result.error }, null, 2) : '（无）'),
      h('div', { class: 'section-title' }, '沙箱限额（本运行实例）'),
      h('pre', {}, JSON.stringify(run.sandbox || { note: '运行中' }, null, 2)),
    );
  },
  update(s, tick) {
    if (tick % 4 === 0) this.refreshRuns().catch(() => { });
  },
};

/* ---------- 网关 ---------- */
TABS.gateway = {
  title: '模型网关', icon: '🌐',
  async mount(root) {
    root.innerHTML = '';
    root.append(
      h('div', { class: 'card', id: 'gw-breakers' }, h('h3', { html: '算力池熔断器（滑动窗口错误率）' }), h('div', { id: 'gw-breaker-list' })),
      h('div', { class: 'card', id: 'gw-workers' }, h('h3', { html: 'Python 推理 Worker（异构算力节点）' }), h('div', { class: 'table-wrap', id: 'gw-worker-table' })),
      h('div', { class: 'card', id: 'gw-providers' }, h('h3', { html: '算力池（含本地模拟兜底）' }), h('div', { class: 'table-wrap', id: 'gw-provider-table' })),
      h('div', { class: 'card', id: 'gw-fault' }, h('h3', { html: '故障注入（混沌演练）' }), h('div', { class: 'form-row', id: 'gw-fault-form' })),
      h('div', { class: 'card', id: 'gw-cache' }, h('h3', { html: '动态上下文缓存与削峰' }), h('div', { id: 'gw-cache-box' })),
    );
    const sel = h('select', { id: 'gw-fault-provider' },
      ...['gpu-a100', 'gpu-a100-v2', 'gpu-l40s', 'cpu-x86'].map((p) => h('option', { value: p }, p)));
    $('#gw-fault-form').append(
      h('div', {}, h('label', { class: 'field' }, '目标算力池'), sel),
      h('div', {}, h('label', { class: 'field' }, '错误率 0-100%'), h('input', { type: 'number', id: 'gw-fault-rate', min: 0, max: 100, value: 50 })),
      h('div', {}, h('label', { class: 'field' }, '追加延迟 ms'), h('input', { type: 'number', id: 'gw-fault-lat', min: 0, value: 800 })),
      h('button', { class: 'btn danger', onclick: () => this.inject() }, '注入故障'),
      h('button', { class: 'btn', onclick: () => this.clear() }, '清除全部故障'),
    );
    await this.refresh();
  },
  async refresh() {
    const s = await api('/api/gateway/status');
    $('#gw-breaker-list').innerHTML = '';
    s.breakers.forEach((b) => $('#gw-breaker-list').append(h('div', { class: 'rule-row' },
      h('span', { style: 'min-width:130px;font-weight:600' }, b.name),
      breakerBadge(b.state),
      h('span', { class: 'chip' }, `错误率 ${fmtPct(b.errorRate, 1)}`),
      h('span', { class: 'chip' }, `样本 ${b.samples}`))));
    $('#gw-worker-table').innerHTML = '';
    $('#gw-worker-table').append(h('table', {},
      h('thead', {}, h('tr', {}, ['Worker', '计算类型', '地址', '状态', '负载', '调用', 'token'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...(s.workers.length ? s.workers : [{ id: '（未运行）', note: true }]).map((w) => h('tr', {},
        h('td', {}, w.id),
        h('td', { class: 'mono' }, w.compute || '—'),
        h('td', { class: 'mono' }, w.url || '—'),
        h('td', {}, w.healthy ? h('span', { class: 'badge good' }, h('span', { class: 'dot' }), '在线') : h('span', { class: 'badge' }, h('span', { class: 'dot' }), '离线')),
        h('td', { class: 'tabular' }, w.info ? fmtPct(w.info.load, 0) : '—'),
        h('td', { class: 'tabular' }, w.info ? fmtNum(w.info.calls) : '—'),
        h('td', { class: 'tabular' }, w.info ? fmtNum(w.info.tokens) : '—'),
      )))));
    $('#gw-provider-table').innerHTML = '';
    $('#gw-provider-table').append(h('table', {},
      h('thead', {}, h('tr', {}, ['算力池', '计算类型', '负载', '传输', '故障注入', '累计调用'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...s.providers.map((p) => h('tr', {},
        h('td', {}, h('b', {}, p.name)),
        h('td', { class: 'mono' }, p.compute),
        h('td', {}, h('div', { class: 'progress', style: 'width:90px' }, h('div', { class: 'fill' + (p.load > 0.9 ? ' crit' : p.load > 0.7 ? ' warn' : ''), style: `width:${Math.min(100, p.load * 100)}%` }))),
        h('td', {}, h('span', { class: 'chip' }, `Python ${fmtNum(p.transport.pythonWorker)}`), ' ', h('span', { class: 'chip' }, `本地 ${fmtNum(p.transport.localSim)}`)),
        h('td', {}, p.fault.errorRate > 0 || p.fault.latencyMs > 0
          ? h('span', { class: 'badge critical' }, h('span', { class: 'dot' }), `${fmtPct(p.fault.errorRate, 0)} / +${p.fault.latencyMs}ms`)
          : h('span', { class: 'muted' }, '无')),
        h('td', { class: 'tabular' }, fmtNum(p.totalCalls)),
      )))));
    const c = s.cache, sh = s.shaping;
    $('#gw-cache-box').innerHTML = '';
    $('#gw-cache-box').append(h('div', { class: 'grid g4' },
      tile('缓存命中', fmtNum(c.hits), `未命中 ${fmtNum(c.misses)} · 条目 ${c.entries}`, C.s3),
      tile('缓存节省 token', fmtNum(c.tokensSaved), '上下文前缀 + 精确缓存', C.s3),
      tile('缓存节省成本', fmtUsd(c.costSaved), '动态上下文缓存', C.s3),
      tile('削峰统计', `排队 ${fmtNum(sh.queued)} / 拒绝 ${fmtNum(sh.rejected)}`, `chat 桶 ${fmtNum(sh.chatAvailable)} · agent 桶 ${fmtNum(sh.agentAvailable)}`, null)));
    this.data = s;
  },
  async inject() {
    try {
      await api('/api/demo/fault', { method: 'POST', body: { provider: $('#gw-fault-provider').value, errorRate: Number($('#gw-fault-rate').value) / 100, latencyMs: Number($('#gw-fault-lat').value) } });
      toast('故障已注入，观察熔断与降级联动');
    } catch (e) { toast(e.message, false); }
  },
  async clear() {
    try { await api('/api/demo/fault/clear', { method: 'POST', body: {} }); toast('故障已清除'); } catch (e) { toast(e.message, false); }
  },
  update(s, tick) { if (tick % 5 === 0) this.refresh().catch(() => { }); },
};

/* ---------- 调度 ---------- */
TABS.scheduler = {
  title: '调度引擎', icon: '⚙️',
  async mount(root) {
    root.innerHTML = '';
    const q = h('div', { class: 'card' }, h('h3', { html: '队列深度 / 并发运行' }));
    const t = h('div', { class: 'card' }, h('h3', { html: '等待队列（score = 优先级 × 租户动态权重 × 等待加成）' }), h('div', { class: 'table-wrap', id: 'sch-table' }));
    const w = h('div', { class: 'card' }, h('h3', { html: '租户动态权重（SLO 达成度实时计算）' }), h('div', { class: 'table-wrap', id: 'sch-weights' }));
    root.append(h('div', { class: 'grid g2' }, q, t), w);
    this.chart = new LineChart(q, {
      series: [{ name: '排队中', color: C.s2 }, { name: '运行中', color: C.s1 }], yFmt: fmtNum,
    });
    await this.refresh();
  },
  async refresh() {
    const s = await api('/api/scheduler');
    $('#sch-table').innerHTML = '';
    $('#sch-table').append(h('table', {},
      h('thead', {}, h('tr', {}, ['任务', '租户', '优先级', '等待', 'score'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...(s.queue.length ? s.queue.slice(0, 20).map((t) => h('tr', {},
        h('td', { class: 'mono' }, t.id), h('td', { class: 'mono' }, t.tenantId),
        h('td', {}, t.priority), h('td', { class: 'tabular' }, t.waitMs + 'ms'),
        h('td', { class: 'tabular' }, t.score))) : [h('tr', {}, h('td', { colspan: 5, class: 'empty' }, '队列为空'))]))));
    $('#sch-weights').innerHTML = '';
    $('#sch-weights').append(h('table', {},
      h('thead', {}, h('tr', {}, ['租户', '动态权重', 'P99(ms)', '请求', '错误'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...s.tenantWeights.map((t) => h('tr', {},
        h('td', {}, t.name), h('td', { class: 'tabular' }, t.weight),
        h('td', { class: 'tabular' }, t.p99), h('td', { class: 'tabular' }, fmtNum(t.requests)),
        h('td', { class: 'tabular' }, t.errors ? h('span', { style: `color:${C.critical}` }, t.errors) : '0'))))));
  },
  update(s) {
    this.chart.setData([s.series.queue, s.series.running]);
    if (state.tick % 5 === 0) this.refresh().catch(() => { });
  },
};

/* ---------- 追踪 ---------- */
TABS.traces = {
  title: '追踪与审计', icon: '🔍',
  async mount(root) {
    root.innerHTML = '';
    root.append(
      h('div', { class: 'card' }, h('h3', { html: '全链路 Trace' }), h('div', { class: 'table-wrap', id: 'tr-table' })),
      h('div', { class: 'card', id: 'tr-detail' }, h('h3', { html: 'Trace 瀑布图' }), h('div', { class: 'empty' }, '点击左侧 Trace 查看')),
      h('div', { class: 'card' }, h('h3', { html: '审计日志（可评测、可审计）' }), h('div', { class: 'table-wrap', id: 'tr-audit' })),
    );
    await this.refresh();
  },
  async refresh() {
    const r = await api('/api/traces?limit=30');
    const tb = $('#tr-table');
    tb.innerHTML = '';
    tb.append(h('table', {},
      h('thead', {}, h('tr', {}, ['时间', 'traceId', '服务', 'Span 数', '总耗时', '租户'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...r.traces.map((t) => {
        const spans = t.spans;
        const start = Math.min(...spans.map((s) => s.startMs));
        const end = Math.max(...spans.map((s) => s.endMs || s.startMs));
        return h('tr', { style: 'cursor:pointer', onclick: () => this.show(t.traceId) },
          h('td', { class: 'muted tabular' }, fmtTime(start)),
          h('td', { class: 'mono' }, h('code', {}, t.traceId.slice(0, 14) + '…')),
          h('td', {}, [...new Set(spans.map((s) => s.service))].join(', ')),
          h('td', { class: 'tabular' }, spans.length),
          h('td', { class: 'tabular' }, (end - start) + 'ms'),
          h('td', { class: 'mono' }, spans[0].tenantId || '—'));
      }))));
    const a = await api('/api/audit?limit=60');
    const at = $('#tr-audit');
    at.innerHTML = '';
    at.append(h('table', {},
      h('thead', {}, h('tr', {}, ['时间', '动作', '操作主体', '租户', '结果'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...a.audit.map((e) => h('tr', {},
        h('td', { class: 'muted tabular' }, fmtTime(new Date(e.ts).getTime())),
        h('td', { class: 'mono' }, e.action),
        h('td', {}, e.subject),
        h('td', { class: 'mono' }, e.tenantId || '—'),
        h('td', {}, e.result === 'ok' ? h('span', { style: `color:${C.good}` }, 'ok') : h('span', { style: `color:${C.critical}` }, e.result)))))));
  },
  async show(traceId) {
    const t = await api(`/api/traces/${traceId}`);
    const d = $('#tr-detail');
    d.innerHTML = '';
    const spans = t.spans.slice().sort((a, b) => a.startMs - b.startMs);
    const t0 = Math.min(...spans.map((s) => s.startMs));
    const t1 = Math.max(...spans.map((s) => s.endMs || s.startMs));
    const dur = Math.max(t1 - t0, 1);
    d.append(h('h3', { html: `Trace 瀑布图 <code>${traceId}</code> · 总耗时 ${dur}ms` }));
    const wf = h('div', { class: 'waterfall' });
    spans.forEach((s) => {
      const left = ((s.startMs - t0) / dur) * 100;
      const width = Math.max(0.5, ((s.durationMs || 1) / dur) * 100);
      wf.append(h('div', { class: 'wf-row' },
        h('span', { class: 'nm', title: s.name }, '  '.repeat(s.name.startsWith('agent.') ? 1 : 0) + s.name),
        h('div', { style: 'flex:1;position:relative;height:16px' },
          h('div', { class: 'bar' + (s.status === 'error' ? ' err' : ''), style: `position:absolute;left:${left}%;width:${width}%` })),
        h('span', { class: 'dur' }, s.durationMs + 'ms')));
    });
    const axis = h('div', { class: 'wf-axis' });
    for (let i = 0; i <= 4; i++) axis.append(h('span', { style: `left:${i * 25}%` }, Math.round((dur / 4) * i) + 'ms'));
    d.append(wf, axis);
    d.append(h('div', { class: 'section-title' }, 'Span 详情'));
    spans.forEach((s) => d.append(h('div', { class: 'kv', style: 'margin-bottom:10px' },
      h('dt', {}, 'span'), h('dd', {}, h('code', {}, s.name)),
      h('dt', {}, '状态'), h('dd', {}, s.status),
      h('dt', {}, '标签'), h('dd', {}, Object.entries(s.tags).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') || '—'),
    )));
  },
  update(s, tick) { if (tick % 8 === 0) this.refresh().catch(() => { }); },
};

/* ---------- 灰度 ---------- */
TABS.canary = {
  title: '灰度发布', icon: '🚦',
  async mount(root) {
    root.innerHTML = '';
    root.append(
      h('div', { class: 'card' }, h('h3', { html: '灰度规则（模型网关 · hytech-pro v1 → v2）' }), h('div', { id: 'cn-rules' })),
      h('div', { class: 'card' }, h('h3', { html: '版本指标（自动回滚：错误率 >10% 且请求 ≥50 时摘除灰度）' }), h('div', { class: 'table-wrap', id: 'cn-versions' })),
      h('div', { class: 'card' }, h('h3', { html: '发布操作' }), h('div', { class: 'form-row' },
        h('button', { class: 'btn primary', onclick: () => this.promote('v2') }, '🚀 全量发布 v2'),
        h('button', { class: 'btn danger', onclick: () => this.rollback() }, '↩ 一键回滚'),
        h('button', { class: 'btn', onclick: () => this.resetPct() }, '恢复 20% 灰度'))),
    );
    await this.refresh();
  },
  async refresh() {
    const s = await api('/api/canary');
    this.data = s;
    const box = $('#cn-rules');
    box.innerHTML = '';
    const labelMap = { percentage: '百分比', whitelist: '白名单', tenant: '租户' };
    s.rules.forEach((r) => {
      const row = h('div', { class: 'rule-row', id: 'rule-' + r.id });
      const sw = h('div', { class: 'switch' + (r.enabled ? ' on' : ''), onclick: async () => {
        await api('/api/canary/rules', { method: 'POST', body: { service: 'model-gateway', rule: { ...r, enabled: !r.enabled } } });
        this.refresh();
      } });
      row.append(h('span', { class: 'tag' }, labelMap[r.dimension] || r.dimension), sw);
      if (r.dimension === 'percentage') {
        const slider = h('input', { type: 'range', min: 0, max: 100, value: r.value, oninput: (e) => { $('#pct-val-' + r.id).textContent = e.target.value + '%'; } });
        slider.addEventListener('change', async (e) => {
          await api('/api/canary/rules', { method: 'POST', body: { service: 'model-gateway', rule: { ...r, value: Number(e.target.value) } } });
          toast('灰度百分比已更新');
        });
        row.append(slider, h('span', { class: 'tabular', id: 'pct-val-' + r.id }, r.value + '%'), h('span', { class: 'chip' }, `→ ${r.version}`));
      } else if (r.dimension === 'whitelist') {
        row.append(h('span', { class: 'chip' }, (r.users || []).join(', ') || '空'), h('span', { class: 'chip' }, `→ ${r.version}`));
      } else {
        row.append(h('span', { class: 'chip' }, (r.tenants || []).join(', ') || '空'), h('span', { class: 'chip' }, `→ ${r.version}`));
      }
      box.append(row);
    });
    box.append(h('div', { class: 'rule-row' }, h('span', { class: 'tag' }, '默认版本'), h('span', { class: 'badge info' }, h('span', { class: 'dot' }), s.defaultVersion)));
    $('#cn-versions').innerHTML = '';
    $('#cn-versions').append(h('table', {},
      h('thead', {}, h('tr', {}, ['版本', '请求', '错误率', 'P99', '平均延迟'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...s.versions.map((v) => h('tr', {},
        h('td', {}, h('b', {}, v.version) + (v.version === s.defaultVersion ? h('span', { class: 'badge-mini', style: 'margin-left:6px' }, '默认') : '')),
        h('td', { class: 'tabular' }, fmtNum(v.requests)),
        h('td', { class: 'tabular', style: v.errorRate > 0.1 ? `color:${C.critical}` : '' }, fmtPct(v.errorRate, 1)),
        h('td', { class: 'tabular' }, v.p99 + 'ms'),
        h('td', { class: 'tabular' }, v.avg + 'ms'))))));
  },
  async promote(v) {
    await api('/api/canary/promote', { method: 'POST', body: { version: v } });
    toast('已全量发布 ' + v);
    this.refresh();
  },
  async rollback() {
    await api('/api/canary/rollback', { method: 'POST', body: {} });
    toast('已回滚到默认版本');
    this.refresh();
  },
  async resetPct() {
    const pct = this.data.rules.find((r) => r.id === 'pct');
    await api('/api/canary/rules', { method: 'POST', body: { service: 'model-gateway', rule: { ...pct, value: 20, enabled: true } } });
    toast('已恢复 20% 灰度');
    this.refresh();
  },
  update(s, tick) { if (tick % 4 === 0) this.refresh().catch(() => { }); },
};

/* ---------- 成本 ---------- */
TABS.cost = {
  title: '成本治理', icon: '💰',
  async mount(root) {
    root.innerHTML = '';
    const chart = h('div', { class: 'card' }, h('h3', { html: '成本曲线（累计，USD）' }));
    const paths = h('div', { class: 'card' }, h('h3', { html: '三条降本路径' }), h('div', { class: 'grid g3', id: 'cs-paths' }));
    const tenants = h('div', { class: 'card' }, h('h3', { html: '租户成本分布' }), h('div', { id: 'cs-tenants' }));
    const models = h('div', { class: 'card' }, h('h3', { html: '模型成本' }), h('div', { class: 'table-wrap', id: 'cs-models' }));
    root.append(h('div', { class: 'grid g2' }, chart, paths), h('div', { class: 'grid g2' }, tenants, models));
    this.chart = new LineChart(chart, {
      series: [{ name: '实际成本', color: C.s1 }, { name: '基线成本（无治理）', color: C.s2 }], yFmt: fmtUsd,
    });
    this.bars = new BarChart($('#cs-tenants'));
    await this.refresh();
  },
  async refresh() {
    const r = await api('/api/cost/report');
    $('#cs-paths').innerHTML = '';
    $('#cs-paths').append(
      tile('上下文缓存', fmtUsd(r.byPath.cache), '精确缓存 + Agent 前缀缓存', C.s3),
      tile('异构算力调度', fmtUsd(r.byPath.hetero), '廉价算力承接非核心流量', C.s2),
      tile('削峰（规避突发溢价）', fmtUsd(r.byPath.shaping), '波峰摊平 + 弹性算力规避', C.s4),
    );
    this.bars.fmt = fmtUsd;
    this.bars.setData(r.byTenant.map((t) => ({ label: t.tenantId, value: t.cost })));
    $('#cs-models').innerHTML = '';
    $('#cs-models').append(h('table', {},
      h('thead', {}, h('tr', {}, ['模型', '请求', 'token', '成本'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...r.byModel.map((m) => h('tr', {},
        h('td', { class: 'mono' }, m.modelId), h('td', { class: 'tabular' }, fmtNum(m.requests)),
        h('td', { class: 'tabular' }, fmtNum(m.tokens)), h('td', { class: 'tabular' }, fmtUsd(m.cost)))))));
    this.report = r;
  },
  update(s) {
    this.chart.setData([s.series.cost, s.series.baselineCost]);
    if (state.tick % 10 === 0) this.refresh().catch(() => { });
  },
};

/* ---------- 租户与地域 ---------- */
TABS.regions = {
  title: '租户与地域', icon: '🌍',
  async mount(root) {
    root.innerHTML = '';
    root.append(
      h('div', { class: 'card' }, h('h3', { html: '多地域节点（同一镜像 + REGION 变量快速部署）' }), h('div', { class: 'grid g3', id: 'rg-cards' })),
      h('div', { class: 'card' }, h('h3', { html: '租户（配额 / SLO / 动态权重）' }), h('div', { class: 'table-wrap', id: 'rg-tenants' })),
      h('div', { class: 'card' }, h('h3', { html: '演示流量控制' }), h('div', { class: 'form-row', id: 'rg-loadgen' })),
    );
    $('#rg-loadgen').append(
      h('div', {}, h('label', { class: 'field' }, '推理 RPS'), h('input', { type: 'number', id: 'lg-rps', value: 60, min: 0, max: 1000 })),
      h('div', {}, h('label', { class: 'field' }, 'Agent 任务/分钟'), h('input', { type: 'number', id: 'lg-agent', value: 15, min: 0, max: 120 })),
      h('button', { class: 'btn primary', onclick: () => this.setLoad(true) }, '应用并开启'),
      h('button', { class: 'btn danger', onclick: () => this.setLoad(false) }, '停止演示流量'),
    );
    await this.refresh();
  },
  async refresh() {
    const [rg, ts, lg] = await Promise.all([api('/api/regions'), api('/api/tenants'), api('/api/loadgen')]);
    $('#rg-cards').innerHTML = '';
    rg.regions.forEach((r) => $('#rg-cards').append(h('div', { class: 'card', style: r.isLocal ? 'border-color:var(--series-1)' : '' },
      h('div', { style: 'display:flex;justify-content:space-between' },
        h('b', {}, r.name), r.isLocal ? h('span', { class: 'badge info' }, h('span', { class: 'dot' }), '本节点') : h('span', { class: 'chip' }, `+${r.latencyMs}ms`)),
      h('div', { class: 'muted small', style: 'margin-top:6px' }, `zone=${r.zone} · id=${r.id}`),
      h('div', { class: 'small', style: 'margin-top:8px;color:var(--text-secondary)' }, `跨域流量 ${r.crossRegionTrafficPerMin}/min`))));
    $('#rg-tenants').innerHTML = '';
    $('#rg-tenants').append(h('table', {},
      h('thead', {}, h('tr', {}, ['租户', '地域', 'RPM 配额', 'RPM 用量', 'P99', '动态权重', '成本', 'API Key'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...ts.tenants.map((t) => h('tr', {},
        h('td', {}, h('b', {}, t.name), h('div', { class: 'muted small' }, t.id)),
        h('td', {}, t.homeRegion),
        h('td', { class: 'tabular' }, fmtNum(t.quotaRpm)),
        h('td', { class: 'tabular' }, fmtNum(Math.round(t.rpmUsed))),
        h('td', { class: 'tabular' }, t.p99 + 'ms'),
        h('td', { class: 'tabular' }, t.weight),
        h('td', { class: 'tabular' }, fmtUsd(t.cost)),
        h('td', { class: 'mono' }, h('code', {}, t.apiKey.slice(0, 12) + '…')),
      )))));
    $('#lg-rps').value = lg.rps; $('#lg-agent').value = lg.agentsPerMin;
  },
  async setLoad(on) {
    try {
      await api('/api/loadgen', {
        method: 'POST',
        body: on ? { enabled: true, rps: Number($('#lg-rps').value), agentsPerMin: Number($('#lg-agent').value) } : { enabled: false },
      });
      toast(on ? '演示流量已更新' : '演示流量已停止');
    } catch (e) { toast(e.message, false); }
  },
  update(s, tick) { if (tick % 10 === 0) this.refresh().catch(() => { }); },
};

/* ---------- 存量系统 ---------- */
TABS.legacy = {
  title: '存量系统演进', icon: '🏛️',
  async mount(root) {
    root.innerHTML = '';
    root.append(
      h('div', { class: 'card' }, h('h3', { html: 'Java 存量老通信系统（:8900）' }), h('div', { id: 'lg-status' })),
      h('div', { class: 'card' }, h('h3', { html: '四步走演进注册表（保留 / 改造 / 隔离 / 退出）' }), h('div', { class: 'table-wrap', id: 'lg-cap' })),
      h('div', { class: 'card' }, h('h3', { html: '防腐层（ACL）协议翻译' }), h('div', { class: 'form-row' },
        h('select', { id: 'lg-type' },
          h('option', { value: 'LEGACY_TEXT_MSG' }, 'LEGACY_TEXT_MSG 文本消息'),
          h('option', { value: 'LEGACY_RTC_SIGNAL' }, 'LEGACY_RTC_SIGNAL 信令'),
          h('option', { value: 'LEGACY_AUTH_V2' }, 'LEGACY_AUTH_V2 老鉴权')),
        h('input', { type: 'text', id: 'lg-body', placeholder: '存量报文内容（消息文本）', value: '老系统用户：帮我查一下账单' }),
        h('button', { class: 'btn primary', onclick: () => this.send() }, '经 ACL 发送')),
      h('div', { class: 'card' }, h('h3', { html: 'ACL 翻译结果' }), h('pre', { id: 'lg-result' }, '（尚未发送）'))),
    );
    await this.refresh();
  },
  async refresh() {
    const [st, cap] = await Promise.all([api('/api/legacy/system-status'), api('/api/legacy/capabilities')]);
    $('#lg-status').innerHTML = '';
    if (st.reachable) {
      $('#lg-status').append(h('div', { class: 'rule-row' },
        h('span', { class: 'badge good' }, h('span', { class: 'dot' }), '在线'),
        h('span', { class: 'chip' }, st.info.protocol),
        h('span', { class: 'chip' }, `运行 ${Math.floor(st.info.uptime_sec / 60)} 分钟`),
        h('span', { class: 'chip' }, `IM 累计 ${st.info.im_total}`),
        h('span', { class: 'chip' }, `策略：${st.info.strategy}（保留）`)));
    } else {
      $('#lg-status').append(h('div', { class: 'rule-row' },
        h('span', { class: 'badge' }, h('span', { class: 'dot' }), '离线（运行 legacy-system/run.sh 启动）'),
        h('span', { class: 'muted small' }, st.note || '')));
    }
    const stratBadge = { KEEP: 'info', TRANSFORM: 'warning', ISOLATE: 'serious', RETIRE: 'critical' };
    $('#lg-cap').innerHTML = '';
    $('#lg-cap').append(h('table', {},
      h('thead', {}, h('tr', {}, ['能力', '策略', '状态', '说明'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...cap.capabilities.map((c) => h('tr', {},
        h('td', {}, h('b', {}, c.name)),
        h('td', {}, h('span', { class: 'badge ' + stratBadge[c.strategy] }, h('span', { class: 'dot' }), c.strategyLabel)),
        h('td', { class: 'mono' }, c.status),
        h('td', { class: 'muted' }, c.note))))));
  },
  async send() {
    try {
      const r = await api('/api/legacy/send', {
        method: 'POST',
        body: { type: $('#lg-type').value, tenantId: 't-fintech', model: 'hytech-lite', payload: { from: 'console', body: $('#lg-body').value, token: 'legacy-token-xxx', sessionId: 'sess-1', signal: 'offer' } },
      });
      $('#lg-result').textContent = JSON.stringify({ 翻译: r.translated, AI应答: r.aiResult ? r.aiResult.content : null }, null, 2);
    } catch (e) { toast(e.message, false); }
  },
  update(s, tick) { if (tick % 10 === 0) this.refresh().catch(() => { }); },
};

/* ---------- 路由 ---------- */
const NAV = [
  ['overview', '📊', '总览'], ['agents', '🤖', 'Agent 管理'], ['gateway', '🌐', '模型网关'],
  ['scheduler', '⚙️', '调度引擎'], ['traces', '🔍', '追踪与审计'], ['canary', '🚦', '灰度发布'],
  ['cost', '💰', '成本治理'], ['regions', '🌍', '租户与地域'], ['legacy', '🏛️', '存量系统演进'],
];

function buildNav() {
  const nav = $('#nav');
  nav.innerHTML = '';
  NAV.forEach(([id, icon, title]) => nav.append(h('div', { class: 'nav-item' + (state.tab === id ? ' active' : ''), onclick: () => { location.hash = '#/' + id; } },
    h('span', { class: 'ico' }, icon), title)));
}

async function route() {
  const hash = location.hash.replace(/^#\//, '') || 'overview';
  const tab = TABS[hash] ? hash : 'overview';
  state.tab = tab;
  buildNav();
  $('#page-title').textContent = TABS[tab].title;
  $('#content').innerHTML = '';
  const root = $('#content');
  try {
    await TABS[tab].mount(root);
    if (state.snap) TABS[tab].update(state.snap, state.tick);
  } catch (e) {
    root.append(h('div', { class: 'card' }, h('div', { class: 'empty' }, '加载失败：' + e.message)));
  }
}

/* ---------- 启动 ---------- */
window.addEventListener('hashchange', route);
window.addEventListener('resize', () => { if (TABS[state.tab].update && state.snap) TABS[state.tab].update(state.snap, state.tick); });
$('#login-form').addEventListener('submit', doLogin);
$('#logout-btn').addEventListener('click', () => { if (es) es.close(); showLogin(); });

(async function boot() {
  if (state.token) {
    try {
      const me = await api('/api/auth/me');
      state.user = me.user;
      $('#user-info').textContent = `${me.user.name}（${me.user.role}）`;
      $('#app').classList.remove('hidden');
      // 公共缓存：租户列表（Agent 表单用）+ 地域徽标
      try { state.cache.tenants = (await api('/api/tenants')).tenants; } catch { }
      try { const hp = await api('/api/health'); $('#region-badge').textContent = `地域 ${hp.region} · v${hp.version}`; } catch { }
      connectSSE();
      route();
      return;
    } catch { /* token 失效 → 走登录 */ }
  }
  showLogin();
})();
