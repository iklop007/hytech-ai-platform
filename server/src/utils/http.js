// 零依赖 HTTP 基础设施：路由、JSON 解析、SSE、静态文件服务、鉴权中间件链
const http = require('http');
const fs = require('fs');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new HttpError(400, 'invalid json body')); }
    });
    req.on('error', reject);
  });
}

class HttpError extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}

class App {
  constructor() {
    this.routes = [];     // {method, pattern, keys, handler}
    this.middlewares = [];
  }

  use(mw) { this.middlewares.push(mw); }

  _add(method, pattern, ...handlers) {
    const keys = [];
    const regexStr = pattern === '/*'
      ? '^/.*$'                                    // 通配（静态资源兜底）
      : '^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '/?$';
    const regex = new RegExp(regexStr);
    this.routes.push({ method, pattern, regex, keys, handlers });
  }
  get(p, ...h) { this._add('GET', p, ...h); }
  post(p, ...h) { this._add('POST', p, ...h); }
  put(p, ...h) { this._add('PUT', p, ...h); }
  delete(p, ...h) { this._add('DELETE', p, ...h); }

  async handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const match = this.routes.find((r) => r.method === req.method && r.regex.test(url.pathname));
    if (!match) return sendJson(res, 404, { error: 'not found', path: url.pathname });
    const m = url.pathname.match(match.regex);
    const params = {};
    match.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });

    const ctx = {
      req, res, params,
      query: Object.fromEntries(url.searchParams),
      path: url.pathname,
      body: undefined,
      user: null,            // 登录用户
      tenant: null,          // API-Key 绑定租户
    };

    try {
      // 全局中间件链
      for (const mw of this.middlewares) {
        const result = mw(ctx);
        if (result === false) return;                     // 中间件已自行响应（如 401）
        if (result instanceof Promise) await result;
      }
      if (ctx.body === undefined && ['POST', 'PUT'].includes(req.method)) {
        ctx.body = await readBody(req);
      }
      // 路由 handler 链（鉴权中间件 → 业务处理）
      for (const handler of match.handlers) {
        const result = handler(ctx);
        if (result === false) return;
        if (result instanceof Promise) await result;
      }
    } catch (e) {
      const code = e instanceof HttpError ? e.code : 500;
      if (code >= 500) console.error('[http]', e);
      sendJson(res, code, { error: e.message || 'internal error', code });
    }
  }

  // SSE 广播组：服务端单向推送实时指标
  sseGroup() {
    const clients = new Set();
    return {
      clients,
      add(res) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 3000\n\n');
        clients.add(res);
        const keepAlive = setInterval(() => { try { res.write(': ping\n\n'); } catch { } }, 15000);
        res.on('close', () => { clearInterval(keepAlive); clients.delete(res); });
      },
      broadcast(obj) {
        const payload = `data: ${JSON.stringify(obj)}\n\n`;
        for (const c of clients) { try { c.write(payload); } catch { clients.delete(c); } }
      },
      get size() { return clients.size; },
    };
  }

  // 静态文件服务（前端控制台）
  serveStatic(dir) {
    return async (ctx) => {
      const rel = ctx.path === '/' ? '/index.html' : ctx.path;
      const file = path.normalize(path.join(dir, rel));
      if (!file.startsWith(path.normalize(dir))) return sendJson(ctx.res, 403, { error: 'forbidden' });
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return sendJson(ctx.res, 404, { error: 'not found' });
      const ext = path.extname(file).toLowerCase();
      ctx.res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      ctx.res.end(fs.readFileSync(file));
    };
  }

  listen(port, onReady) {
    const server = http.createServer((req, res) => this.handle(req, res).catch((e) => {
      console.error('[server]', e);
      try { sendJson(res, 500, { error: 'internal error' }); } catch { }
    }));
    server.listen(port, onReady);
    return server;
  }
}

module.exports = { App, sendJson, readBody, HttpError };
