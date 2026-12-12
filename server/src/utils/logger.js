// 结构化日志：一行一条 JSON，携带 traceId / tenantId 等维度，可被采集系统直接解析
function fmt(level, msg, fields) {
  const rec = { ts: new Date().toISOString(), level, msg };
  for (const [k, v] of Object.entries(fields || {})) {
    if (v !== undefined && v !== null) rec[k] = v;
  }
  return JSON.stringify(rec);
}

module.exports = {
  info: (msg, fields) => console.log(fmt('INFO', msg, fields)),
  warn: (msg, fields) => console.log(fmt('WARN', msg, fields)),
  error: (msg, fields) => console.error(fmt('ERROR', msg, fields)),
};
