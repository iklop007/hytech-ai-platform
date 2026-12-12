// 全链路 ID 生成：traceId / spanId / 业务 ID，统一格式便于审计与检索
const crypto = require('crypto');

const rand = (n) => crypto.randomBytes(n).toString('hex');

module.exports = {
  traceId: () => rand(16),                       // 32 位 hex，跨服务传播
  spanId: () => rand(8),                         // 16 位 hex
  id: (prefix) => `${prefix}-${rand(4)}`,        // 业务对象 ID
  short: (prefix) => `${prefix}-${Date.now().toString(36)}${rand(2)}`,
};
