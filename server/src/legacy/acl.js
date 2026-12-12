/**
 * 防腐层（Anti-Corruption Layer）—— 20 年存量系统与 AI Platform 之间的翻译边界。
 * 老通信系统协议（文本消息/信令/老鉴权）在此转换为平台标准事件，业务特有逻辑不侵入平台。
 * 配套“四步走”演进注册表（保留 KEEP / 改造 TRANSFORM / 隔离 ISOLATE / 退出 RETIRE），
 * 见 config.legacyCapabilities。
 */
const config = require('../config');

// 协议翻译表：存量报文 → 平台标准事件
const TRANSLATIONS = [
  { legacyType: 'LEGACY_TEXT_MSG', platformKind: 'chat.message', map: (p) => ({ channel: 'legacy-im', from: p.from, content: p.body }) },
  { legacyType: 'LEGACY_RTC_SIGNAL', platformKind: 'rtc.signal', map: (p) => ({ channel: 'legacy-rtc', session: p.sessionId, signal: p.signal }) },
  { legacyType: 'LEGACY_AUTH_V2', platformKind: 'auth.credential', map: (p) => ({ credential: p.token, scopes: p.scopes || [] }) },
  { legacyType: 'LEGACY_ROUTE_CMD', platformKind: 'gateway.route', map: (p) => ({ dest: p.dest, model: p.model || 'hytech-pro' }) },
];

function translate(legacyMsg) {
  const rule = TRANSLATIONS.find((t) => t.legacyType === legacyMsg.type);
  if (!rule) {
    return { ok: false, reason: `未知存量协议类型 ${legacyMsg.type}`, supported: TRANSLATIONS.map((t) => t.legacyType) };
  }
  return {
    ok: true,
    legacyType: legacyMsg.type,
    platformKind: rule.platformKind,
    event: rule.map(legacyMsg.payload || {}),
    note: `存量协议 ${legacyMsg.type} 经 ACL 翻译为平台事件 ${rule.platformKind}`,
  };
}

/** 四步走演进注册表（KEEP / TRANSFORM / ISOLATE / RETIRE） */
function capabilities() {
  return config.legacyCapabilities.map((c) => ({
    ...c,
    strategyLabel: { KEEP: '保留', TRANSFORM: '改造', ISOLATE: '隔离', RETIRE: '退出' }[c.strategy],
  }));
}

module.exports = { translate, capabilities };
