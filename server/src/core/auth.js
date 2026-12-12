/**
 * 统一鉴权服务 —— 由存量系统账号体系“改造”上收而来（legacy-auth → TRANSFORM）
 * 提供：账号密码登录（HMAC 签名票据）、RBAC 角色校验、租户 API-Key 校验。
 */
const crypto = require('crypto');
const config = require('../config');
const { HttpError } = require('../utils/http');

const b64url = (buf) => buf.toString('base64url');
const sign = (data) => crypto.createHmac('sha256', config.auth.secret).update(data).digest('base64url');

function issueToken(user) {
  const payload = b64url(Buffer.from(JSON.stringify({
    sub: user.username,
    name: user.name,
    role: user.role,
    iat: Date.now(),
    exp: Date.now() + config.auth.tokenTtlSec * 1000,
  })));
  return `${payload}.${sign(payload)}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  if (sign(payload) !== sig) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp < Date.now()) return null;
    return data;
  } catch { return null; }
}

function findUser(username, password) {
  const u = config.users.find((x) => x.username === username);
  if (!u || u.password !== password) return null;
  return { username: u.username, name: u.name, role: u.role };
}

function login(username, password) {
  const user = findUser(username, password);
  if (!user) throw new HttpError(401, '用户名或密码错误');
  return { token: issueToken(user), user };
}

/** RBAC 中间件：要求登录 + 指定角色（SSE 场景支持 ?token= 查询参数） */
function authRequired(...roles) {
  return (ctx) => {
    const token = (ctx.req.headers.authorization || '').replace(/^Bearer\s+/i, '') || ctx.query.token;
    const payload = verifyToken(token);
    if (!payload) {
      const { sendJson } = require('../utils/http');
      sendJson(ctx.res, 401, { error: 'unauthorized: 请先登录（/api/auth/login）' });
      return false;
    }
    ctx.user = payload;
    if (roles.length && !roles.includes(payload.role)) {
      const { sendJson } = require('../utils/http');
      sendJson(ctx.res, 403, { error: `forbidden: 需要角色 [${roles.join(',')}]，当前角色 ${payload.role}` });
      return false;
    }
    return true;
  };
}

/** API-Key 中间件：模型网关面向业务方的机器鉴权（租户维度） */
function apiKeyRequired(tenants) {
  return (ctx) => {
    const key = ctx.req.headers['x-api-key'] || ctx.query.api_key;
    const tenant = key ? tenants.findByApiKey(String(key)) : null;
    if (!tenant) {
      const { sendJson } = require('../utils/http');
      sendJson(ctx.res, 401, { error: 'invalid api key: 缺少或无效的 x-api-key' });
      return false;
    }
    ctx.tenant = tenant;
    return true;
  };
}

module.exports = { login, verifyToken, issueToken, authRequired, apiKeyRequired };
