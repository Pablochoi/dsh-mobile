'use strict';

/**
 * dsh-rpc.js —— DSH Web GUI HTTP RPC 客户端（sidecar 侧）
 *
 * 协议事实（从 DSH 源码逐字段核实，t1 报告 §1 + typert.host.js 严格 schema）：
 * - 连接：GET http://127.0.0.1:<port>/connect?token=<launch token>
 *   成功 → 302 + Set-Cookie: dsh-auth-<sha256(authority) b64url>=<v2 cookie>（默认 30 天）
 *   注意：DSH cookie authority 按 Host 头派生，请求必须带 Host: 127.0.0.1:<port>
 * - RPC：POST http://127.0.0.1:<port>/api/<namespace>/<method>
 *   endpoint 是斜杠（'session/prompt'），不是点号！
 *   信封：{type:'client-request', rpcId, method:'session/prompt',
 *          payload:{ args:{ request:{ requestId, sessionId, mode, content } } }}
 *   —— payload 恰好一个 args 字段；args 内字段名按 strict schema，不能多不能少
 *      （session/prompt 的 strict codec additionalProperties:false，多余字段直接 400）
 *   响应：{type:'server-response', rpcId, result:{ok:true,value:{accepted:true}}}
 *         或 result:{ok:false,error:{code,message,details}}
 * - 无凭证/凭证过期 → HTTP 401
 * - 流式端点（session/follow 等）只能走 WS /api/remote.mux，unary 会 400（gateway/signature-invalid）
 *
 * 安全红线（t3 硬性要求 + t7 修订）：
 * - 只允许白名单端点（见 RPC_WHITELIST / WRITE_WHITELIST）：
 *   只读白名单：发消息、等回复、列会话、读状态、读队列、模型目录。
 *   写白名单（t7 新增，单端点）：session/selectModel（模型切换）。
 *   两个白名单之外一律拒绝，杜绝经 sidecar 暴露 create/fork/rename/cancel 等其余改写操作。
 * - 对 DSH 的请求只发 127.0.0.1，DSH 端口不出局域网。
 * - token/cookie 只落本机 state 文件（0600），日志脱敏前 6 位，不下发手机。
 *
 * 状态落盘 state/dsh-rpc-state.json，sidecar 重启不丢。
 * 401 → authStale 标记 + SSE 推送 dsh-auth-stale，等用户重新粘贴入口 URL。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const config = require('./config.js');

const STATE_FILE = config.DSH && config.DSH.stateFile
  ? config.DSH.stateFile
  : path.join(config.APP_ROOT, 'state', 'dsh-rpc-state.json');

// DSH 凭据文件路径（cookie 签名密钥来源）
const DSH_HOME = process.env.DSH_HOME || path.resolve(path.dirname(config.APP_ROOT));
const CREDENTIALS_FILE = path.join(DSH_HOME, '.credentials.yaml');
// host-authentication-token 包的 secret 记录键
const SECRET_RECORD_KEY = 'client-connection/browser-session';

/**
 * 只读端点白名单：只允许这些 DSH RPC 经 sidecar 转发。
 * 值为该端点是否流式（流式的 unary POST 必被网关拒绝，列出来只为可读性）。
 * 有意排除的破坏性端点：session/create、session/fork、session/rename、
 * session/updateQueue、session/cancel、session/attachment、
 * workspace/*、settings/*、terminal/* 等一切写/删/配置操作
 * （t7 例外：session/selectModel 单独放进 WRITE_WHITELIST）。
 */
const RPC_WHITELIST = new Set([
  'session/prompt',   // 发消息（业务入口，经 sendPrompt 封装）
  'session/wait',     // 等本轮结束（强一致兜底）
  'session/list',     // 活跃会话列表
  'session/state',    // 单会话被动状态
  'session/page',     // 历史分页（只读）
  // —— t7：模型目录（只读，已实测参数名）——
  'models/catalog',        // 无参；返回 default + routableProviders + 按 provider 分组的模型目录
  'llm/listProviders',     // 无参；返回已注册适配器路由 [{id,name}]
]);

/**
 * 写端点白名单（t7 新增）：与只读白名单分离，单独审查。
 * 目前只放行 session/selectModel（App 模型选择器；strict schema 只收
 * sessionId/provider/model/reasoningEffort 四个字段，改不了别的东西）。
 */
const WRITE_WHITELIST = new Set([
  'session/selectModel',
]);

// ====== 状态读写 ======

let state = null; // { dshPort, cookieName, cookie, cookieExpiresAt, connectedAt, authStale }

function load() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (state.cookieExpiresAt && Date.now() >= state.cookieExpiresAt) {
        state.authStale = true;
      }
      console.log(`[dsh-rpc] 已加载连接状态：port=${state.dshPort} stale=${!!state.authStale}`);
    }
  } catch (e) {
    console.error(`[dsh-rpc] 状态文件读取失败（忽略，按未连接处理）：${e.message}`);
    state = null;
  }
  return state;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    // 0600：token/cookie 只允许属主读写（设计 §2.3）
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(STATE_FILE, 0o600); } catch { /* 部分文件系统不支持，忽略 */ }
    }
  } catch (e) {
    console.error(`[dsh-rpc] 状态文件写入失败：${e.message}`);
  }
}

function isConnected() {
  return state != null && state.cookieName != null && state.cookie != null && !state.authStale;
}

function maskSecret(value) {
  if (typeof value !== 'string') return '(none)';
  return value.slice(0, 6) + '…';
}

// ====== 自动连接：从凭据文件自签 v1 cookie（永久有效，无需用户粘贴 URL） ======

/**
 * 从 DSH 凭据文件读取 cookie 签名密钥。
 * .credentials.yaml 格式：records.<key>.payload.secret (base64url)
 */
function readCookieSecret() {
  try {
    if (!fs.existsSync(CREDENTIALS_FILE)) return null;
    const text = fs.readFileSync(CREDENTIALS_FILE, 'utf8');
    const sectionMatch = text.match(new RegExp(
      SECRET_RECORD_KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':\\s*\\n[\\s\\S]*?secret:\\s*(\\S+)'
    ));
    if (!sectionMatch) return null;
    const secret = Buffer.from(sectionMatch[1], 'base64url');
    if (secret.length !== 32) {
      console.error(`[dsh-rpc] 凭据文件 secret 长度异常：${secret.length}（期望 32）`);
      return null;
    }
    return secret;
  } catch (e) {
    console.error(`[dsh-rpc] 读取凭据文件失败：${e.message}`);
    return null;
  }
}

/**
 * 用 secret 自签一个 v1 cookie（browser 类型，30 天有效期）。
 * v1 cookie 通过 DSH 的 authenticate() 验证（decodeCookie 接受 version 1 和 2）。
 */
function mintCookie(secret, port) {
  const authority = `127.0.0.1:${port}`;
  const nameHash = crypto.createHash('sha256').update(authority).digest('base64url');
  const cookieName = 'dsh-auth-' + nameHash;
  const now = Date.now();
  const payload = {
    version: 1,
    authority,
    deviceKind: 'browser',
    nonce: crypto.randomBytes(16).toString('base64url'),
    issuedAt: now,
    expiresAt: now + 30 * 24 * 3600 * 1000,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const cookie = `v1.${body}.${sig}`;
  return { cookieName, cookie, cookieExpiresAt: payload.expiresAt };
}

/**
 * 自动连接：读凭据文件 → 自签 cookie → 探测 DSH 端口 → 落盘状态。
 * sidecar 启动时调用，成功则 isConnected() 立即为 true，用户零操作。
 * @param {number} [port=1324] - DSH 端口
 * @returns {Promise<boolean>} 是否成功
 */
async function autoConnect(port = 1324) {
  const secret = readCookieSecret();
  if (!secret) {
    console.log('[dsh-rpc] 自动连接跳过：无法读取凭据文件 secret');
    return false;
  }
  const { cookieName, cookie, cookieExpiresAt } = mintCookie(secret, port);

  // 探测 DSH 端口是否存活（发一个轻量 RPC）
  try {
    const rpcId = crypto.randomUUID();
    const body = JSON.stringify({
      type: 'client-request', rpcId, method: 'session/list',
      payload: { args: { _request: {} } },
    });
    const res = await rawRequest({
      host: '127.0.0.1', port, method: 'POST',
      path: '/api/session/list',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Cookie: `${cookieName}=${cookie}`,
      },
      body,
      timeoutMs: 5000,
    });
    if (res.status === 401) {
      console.log('[dsh-rpc] 自动连接失败：自签 cookie 被 DSH 拒绝（401）');
      return false;
    }
    if (res.status !== 200) {
      console.log(`[dsh-rpc] 自动连接失败：DSH 返回 HTTP ${res.status}`);
      return false;
    }
    const envelope = JSON.parse(res.body);
    if (envelope.rpcId !== rpcId || !envelope.result?.ok) {
      console.log('[dsh-rpc] 自动连接失败：RPC 响应不合法');
      return false;
    }
    // 成功！落盘
    state = {
      dshPort: port,
      cookieName,
      cookie,
      cookieExpiresAt,
      connectedAt: Date.now(),
      authStale: false,
      autoMinted: true,
    };
    save();
    console.log(`[dsh-rpc] 自动连接成功：port=${port} cookie=${maskSecret(cookie)} 过期=${new Date(cookieExpiresAt).toLocaleString('zh-CN')}`);
    return true;
  } catch (e) {
    console.log(`[dsh-rpc] 自动连接失败：${e.message}`);
    return false;
  }
}

// ====== 底层 HTTP（不用 fetch，避免 Node 版本差异；手动控制 Host 头） ======

function rawRequest(options) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.setTimeout(options.timeoutMs || 10000, () => {
      req.destroy(new Error(`DSH RPC 请求超时（${options.timeoutMs || 10000}ms）`));
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ====== 连接：粘贴入口 URL → 换 v2 cookie ======

/**
 * 解析用户粘贴的入口 URL，提取 port + token。
 * 兼容：http://127.0.0.1:1324/?token=xxx、http://localhost:1324/?token=xxx、
 *       甚至 http://<局域网IP>:1324/?token=xxx（sidecar 在 PC 本机跑，
 *       实际连接目标一律改写为 127.0.0.1，因为 DSH 只监听 loopback）。
 */
function parseEntryUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw Object.assign(new Error('URL 为空'), { code: 'bad-url' });
  }
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw Object.assign(new Error('URL 无法解析，请粘贴 DSH 启动入口的完整链接（含 ?token=…）'), { code: 'bad-url' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw Object.assign(new Error('只支持 http/https 入口链接'), { code: 'bad-url' });
  }
  const token = url.searchParams.get('token');
  if (!token) {
    throw Object.assign(new Error('URL 里没有 token 参数，请粘贴完整入口链接（形如 http://127.0.0.1:1324/?token=xxxx）'), { code: 'bad-url' });
  }
  const port = url.port ? parseInt(url.port, 10) : (url.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw Object.assign(new Error('URL 端口无效'), { code: 'bad-url' });
  }
  return { port, token };
}

/**
 * 用入口 URL 换 v2 cookie 并落盘。
 * @returns {{ ok: true, dshPort: number, cookieExpiresAt: number }}
 */
async function connect(entryUrl) {
  const { port, token } = parseEntryUrl(entryUrl);
  const authority = `127.0.0.1:${port}`;

  let res;
  try {
    res = await rawRequest({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: `/connect?token=${encodeURIComponent(token)}`,
      headers: {
        Host: authority, // DSH cookie authority 按 Host 头派生，必须一致
        // 不带 Origin / Sec-Fetch-*，满足 DSH 信任围栏（本机 sidecar → 本机 DSH）
      },
      timeoutMs: 10000,
    });
  } catch (e) {
    throw Object.assign(new Error(`无法连接本机 DSH（${e.message}），请确认 DSH 正在运行且 URL 端口正确`), { code: 'dsh-unreachable' });
  }

  if (res.status === 401) {
    throw Object.assign(new Error('token 无效或 DSH 已重启，请重新复制入口 URL'), { code: 'token-invalid' });
  }
  if (res.status !== 302 && res.status !== 303) {
    throw Object.assign(new Error(`DSH 返回了意外状态 ${res.status}（期望 302/303）`), { code: 'connect-failed' });
  }

  // 解析 Set-Cookie：dsh-auth-<43字符 base64url>=<value>; Max-Age=...
  const setCookie = res.headers['set-cookie'];
  if (!setCookie || setCookie.length === 0) {
    throw Object.assign(new Error('DSH 未返回 cookie（Set-Cookie 缺失）'), { code: 'connect-failed' });
  }
  const cookieHeader = setCookie[0];
  const match = cookieHeader.match(/^(dsh-auth-[A-Za-z0-9_-]{43})=([^;]*)/);
  if (!match || !match[2]) {
    throw Object.assign(new Error('Set-Cookie 格式不符预期'), { code: 'connect-failed' });
  }
  const cookieName = match[1];
  const cookie = match[2];

  // Max-Age 推算过期时间
  const maxAgeMatch = cookieHeader.match(/Max-Age=(\d+)/);
  const maxAgeSeconds = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) : 30 * 24 * 3600;
  const cookieExpiresAt = Date.now() + maxAgeSeconds * 1000;

  state = {
    dshPort: port,
    cookieName,
    cookie,
    cookieExpiresAt,
    connectedAt: Date.now(),
    authStale: false,
  };
  save();
  console.log(`[dsh-rpc] 连接成功：port=${port} cookie=${maskSecret(cookie)} 过期=${new Date(cookieExpiresAt).toLocaleString('zh-CN')}`);

  return { ok: true, dshPort: port, cookieExpiresAt };
}

// ====== RPC 调用 ======

/** 401 时标记 stale 并通过 SSE 通知手机 App */
function markStale(reason) {
  if (state) {
    state.authStale = true;
    save();
  }
  try {
    const sse = require('./sse.js');
    sse.broadcast('dsh-auth-stale', {
      ok: false,
      code: 'dsh-auth-stale',
      message: 'DSH 连接已失效，请在 App 设置里重新粘贴入口 URL',
      reason: reason || '',
      at: Date.now(),
    });
  } catch { /* SSE 未就绪不影响主流程 */ }
}

/**
 * 向 DSH 发一条通用 RPC（带 cookie）。仅限白名单端点。
 * @param {string} endpoint - 斜杠形式，如 'session/prompt'
 * @param {object} args - 端点参数字典（如 { request: {...} }），本函数负责包成 payload.args
 * @param {number} [timeoutMs=10000] - 超时（session/wait 可放宽）
 * @returns {Promise<{ok:true,value:any}|{ok:false,error:{code,message,details}}>}
 */
async function rpc(endpoint, args, timeoutMs = 10000) {
  if (typeof endpoint !== 'string' || (!RPC_WHITELIST.has(endpoint) && !WRITE_WHITELIST.has(endpoint))) {
    // 白名单外一律拒绝：sidecar 不转发任何未审查的 DSH 操作
    throw Object.assign(new Error(`端点 ${String(endpoint)} 不在 sidecar 白名单内，已拒绝`), { code: 'endpoint-forbidden' });
  }
  if (!state || !state.cookieName) {
    throw Object.assign(new Error('尚未连接 DSH，请先在 App 设置中粘贴入口 URL'), { code: 'dsh-not-connected' });
  }
  if (state.authStale) {
    throw Object.assign(new Error('DSH 连接已失效，请重新粘贴入口 URL'), { code: 'dsh-auth-stale' });
  }
  if (Date.now() >= state.cookieExpiresAt) {
    markStale('cookie 过期');
    throw Object.assign(new Error('DSH 连接已失效（cookie 过期），请重新粘贴入口 URL'), { code: 'dsh-auth-stale' });
  }

  const rpcId = crypto.randomUUID();
  const body = JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: { args: args || {} },
  });

  let res;
  try {
    res = await rawRequest({
      host: '127.0.0.1',
      port: state.dshPort,
      method: 'POST',
      path: `/api/${endpoint}`,
      headers: {
        Host: `127.0.0.1:${state.dshPort}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Cookie: `${state.cookieName}=${state.cookie}`,
      },
      body,
      timeoutMs,
    });
  } catch (e) {
    throw Object.assign(new Error(`无法连接本机 DSH（${e.message}），请确认 DSH 正在运行且端口未变`), { code: 'dsh-unreachable' });
  }

  if (res.status === 401) {
    markStale('RPC 返回 401');
    throw Object.assign(new Error('DSH 连接已失效，请重新粘贴入口 URL'), { code: 'dsh-auth-stale' });
  }
  if (res.status !== 200) {
    throw Object.assign(new Error(`DSH RPC 返回 HTTP ${res.status}`), { code: 'rpc-http-error' });
  }

  let envelope;
  try {
    envelope = JSON.parse(res.body);
  } catch {
    throw Object.assign(new Error('DSH RPC 响应不是合法 JSON'), { code: 'rpc-protocol' });
  }
  if (!envelope || envelope.rpcId !== rpcId || envelope.type !== 'server-response') {
    throw Object.assign(new Error('RPC 响应信封不合法'), { code: 'rpc-protocol' });
  }
  return envelope.result;
}

/**
 * 把 rpc() 返回的 result 转成成功值，失败则抛带映射码的错误。
 */
function unwrap(result, extra = {}) {
  if (result && result.ok) return { ...extra, value: result.value };
  const err = (result && result.error) || {};
  throw Object.assign(new Error(err.message || 'DSH 拒绝了请求'), {
    code: mapErrorCode(err.code),
    dshCode: err.code,
    dshMessage: err.message,
  });
}

// DSH error.code → sidecar code 映射（设计文档 §4）
const ERROR_CODE_MAP = {
  'session/not-found': 'session-not-found',
  'session/agent-busy': 'agent-busy',
  'session/writer-held': 'writer-held',
  'remote-access/denied': 'remote-denied',
  'gateway/bad-request': 'bad-request',
  'gateway/input-invalid': 'input-invalid',
  'gateway/signature-invalid': 'rpc-protocol',
};

function mapErrorCode(dshCode) {
  return ERROR_CODE_MAP[dshCode] || 'rpc-error';
}

// ====== 业务封装（全部在白名单内） ======

/**
 * 向指定会话发一条文本消息（转发 DSH session/prompt）。
 * @param {string} sessionId - 形如 session-<uuid>
 * @param {string} text - 消息正文
 * @param {'queue'|'steer'} mode - queue=排队（默认），steer=插队当前轮
 * @returns {Promise<{ok:true,accepted:true,requestId:string,mode:string}>}
 */
async function sendPrompt(sessionId, text, mode = 'queue') {
  const requestId = crypto.randomUUID();
  const result = await rpc('session/prompt', {
    request: {
      requestId,
      sessionId,
      mode,
      content: [{ type: 'text', text }],
    },
  });
  // 成功即视为接受（SessionPromptValue = { accepted: true }）
  unwrap(result, {});
  return { ok: true, accepted: true, requestId, mode };
}

/**
 * 等待会话本轮结束（转发 DSH session/wait；unary RPC，可带长超时）。
 * @param {string} sessionId
 * @param {object} opts - { timeoutMs?, afterSeq?, maxMessages? }
 */
async function waitSession(sessionId, opts = {}) {
  const request = { sessionId };
  if (Number.isFinite(opts.timeoutMs)) request.timeoutMs = opts.timeoutMs;
  if (Number.isFinite(opts.afterSeq)) request.afterSeq = opts.afterSeq;
  if (Number.isFinite(opts.maxMessages)) request.maxMessages = opts.maxMessages;
  // 业务超时放宽到 60s（DSH 默认 30s）
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ? opts.timeoutMs + 5000 : 35000, 10000), 90000);
  const result = await rpc('session/wait', { request }, timeoutMs);
  return unwrap(result, {});
}

/** 活跃会话列表（DSH 视图，与文件扫描互为印证） */
async function listSessions() {
  const result = await rpc('session/list', { _request: {} });
  return unwrap(result, {});
}

/** 单会话被动状态 */
async function sessionState(sessionId) {
  const result = await rpc('session/state', { request: { sessionId } });
  return unwrap(result, {});
}

// ====== t7：模型目录与切换 ======

/**
 * 模型目录（转发 DSH models/catalog，无参只读）。
 * 返回 ModelCatalog：{ default:{provider,model,reasoningEffort?},
 * routableProviders:[...], groups:[{id,name,models:[{id,name,description?,reasoning?,badge?}]}], failures:[...] }
 * 目录里模型很多（十几个 provider），App 端只需 provider/model/reasoning 摘要。
 */
async function modelCatalog() {
  const result = await rpc('models/catalog', {}, 20000);
  return unwrap(result, {});
}

/**
 * 切换会话模型（转发 DSH session/selectModel，写白名单单端点）。
 * strict schema：request 只收 sessionId/provider/model/reasoningEffort 四个字段。
 * @returns {Promise<{ok:true,selected:{provider,model,reasoningEffort?}}>}
 */
async function selectModel(sessionId, provider, model, reasoningEffort) {
  const request = { sessionId, provider, model };
  if (typeof reasoningEffort === 'string' && reasoningEffort.length > 0) {
    request.reasoningEffort = reasoningEffort;
  }
  const result = await rpc('session/selectModel', { request }, 30000);
  return unwrap(result, {});
}

module.exports = {
  load,
  connect,
  autoConnect,
  rpc,
  sendPrompt,
  waitSession,
  listSessions,
  sessionState,
  modelCatalog,
  selectModel,
  isConnected,
  get state() { return state; },
};
