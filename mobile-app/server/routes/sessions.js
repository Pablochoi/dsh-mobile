'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { readSessionFile } = require('../sessions/reader.js');
const { scanSessions } = require('../sessions/scanner.js');
const config = require('../config.js');
const dshRpc = require('../dsh-rpc.js');

const router = express.Router();

// 最近事件条数上限，currentProgress 摘要使用
const CURRENT_PROGRESS_LIMIT = 8;

// 事件类型简写，用于 currentProgress 文本
const TYPE_LABELS = {
  'user/message': '用户消息',
  'assistant/message': '助手消息',
  'tool/call': '工具调用',
  'tool/result': '工具结果',
  'turn/start': '轮次开始',
  'turn/end': '轮次结束',
  'step/start': '步骤开始',
  'step/end': '步骤结束',
  'approval/asked': '请求审批',
  'approval/decided': '审批决定',
  'job/registered': '任务注册',
  'job/settled': '任务完成',
  'goal/change': '目标变更',
  'todo/write': '待办更新',
  'session/title': '会话标题',
  'model/selection': '模型选择',
  'request/context': '上下文请求'
};

// 将 reader.js 的 status 映射为 cardStatus
function mapCardStatus(status) {
  switch (status) {
    case 'idle': return 'idle';
    case 'running': return 'running';
    case 'waiting_approval': return 'waiting-approval';
    case 'aborted': return 'aborted';
    case 'unknown': return 'unknown';
    default: return 'idle';
  }
}

// 从事件列表取最近的有意义事件生成 currentProgress 文本
function buildCurrentProgress(events) {
  const interesting = events.filter(ev =>
    ['step/start', 'step/end', 'turn/start', 'turn/end',
     'approval/asked', 'approval/decided', 'job/registered', 'job/settled',
     'user/message', 'assistant/message'].includes(ev.type)
  );
  const recent = interesting.slice(-CURRENT_PROGRESS_LIMIT);
  if (recent.length === 0) return '暂无事件';
  return recent.map(ev => {
    const label = TYPE_LABELS[ev.type] || ev.type;
    if (ev.type === 'turn/end' && ev.reason) {
      return `${label}(${ev.reason.kind || 'end'})`;
    }
    return label;
  }).join(' → ');
}

// 判定 cwd 是否属于临时/自检类垃圾目录（AppData\Local\Temp、/tmp、/var/tmp 等）
function isTrashCwd(cwd) {
  if (!cwd) return true;
  const norm = cwd.toLowerCase();
  return /appdata\\[redacted]\\temp|\/tmp|\/var\/tmp|dsh-[a-z0-9]{4,}/.test(norm);
}

// GET /api/sessions —— 会话列表（支持 limit/offset 分页，过滤无 cwd 的自检类垃圾会话）
router.get('/sessions', (req, res) => {
  try {
    const allSessions = scanSessions(config.SESSIONS_ROOT);

    // 过滤掉无 cwd 与临时/自检类垃圾会话
    const filtered = allSessions.filter(s => !isTrashCwd(s.cwd));

    // 分页参数：limit（每页数量）、offset（起始偏移，默认 0）
    // 无 limit 参数时返回最近 DEFAULT_LIMIT 条（按更新时间倒序），limit=0 仅返回统计
    const DEFAULT_LIMIT = 100;
    let limit = req.query.limit == null ? DEFAULT_LIMIT : Math.max(0, parseInt(req.query.limit, 10));
    const offset = req.query.offset == null ? 0 : Math.max(0, parseInt(req.query.offset, 10));

    // 无 limit 时按最近活跃排序（新会话排前面）
    const sorted = req.query.limit == null
      ? [...filtered].sort((a, b) => (b.lastEventTime || 0) - (a.lastEventTime || 0))
      : filtered;

    const sliced = (limit === 0) ? [] : sorted.slice(offset, offset + limit);

    const list = sliced.map(s => ({
      id: s.id,
      cardStatus: mapCardStatus(s.status),
      currentProgress: s.currentProgress || buildCurrentProgress(s.events || []),
      title: s.title || null,
      lastEventTime: s.lastEventTime,
      createdAt: s.createdAt,
      cwd: s.cwd,
      agentPreset: s.agentPreset,
      eventCount: s.eventCount,
      errors: s.errors
    }));
    res.json({ ok: true, sessions: list, count: list.length, total: filtered.length, offset, limit });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/sessions/:id/events?sinceSeq=N —— 增量事件接口，不解全量
router.get('/sessions/:id/events', (req, res) => {
  const { id } = req.params;
  const sinceSeq = parseInt(req.query.sinceSeq || '0', 10);

  // 先在扫描结果里定位该会话的文件路径
  const sessions = scanSessions(config.SESSIONS_ROOT);
  const target = sessions.find(s => s.id === id);
  if (!target) {
    return res.status(404).json({ ok: false, error: 'session not found' });
  }

  try {
    // 使用 scanSessions 缓存的 events（已预解析），避免重复解压
    const events = target.events || [];
    const totalSeq = events.length;

    // 增量：只返回索引 > sinceSeq 的事件
    const slice = events.slice(sinceSeq);
    const eventsWithSeq = slice.map((ev, idx) => ({
      seq: sinceSeq + idx,
      ...ev
    }));

    res.json({
      ok: true,
      id,
      sinceSeq,
      totalSeq,
      returned: eventsWithSeq.length,
      events: eventsWithSeq,
      status: target.status,
      lastEventTime: target.lastEventTime
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/sessions/:id/status —— 卡住/运行状态判断
router.get('/sessions/:id/status', (req, res) => {
  const { id } = req.params;

  const sessions = scanSessions(config.SESSIONS_ROOT);
  const target = sessions.find(s => s.id === id);
  if (!target) {
    return res.status(404).json({ ok: false, error: 'session not found' });
  }

  res.json({
    ok: true,
    id,
    cardStatus: mapCardStatus(target.status),
    status: target.status,
    lastEventTime: target.lastEventTime,
    errors: target.errors
  });
});

// POST /api/sessions/:id/message —— 向已有会话发消息（转发 DSH session.prompt）
// 请求体：{ text: string, mode?: 'queue'|'steer' }
// 成功：{ ok:true, accepted:true, requestId, mode }（收件确认，不代表回复完成）
// 失败：{ ok:false, code, message }（code 见 dsh-rpc.js ERROR_CODE_MAP）
const MAX_TEXT_BYTES = 64 * 1024; // 64KB 防呆

router.post('/sessions/:id/message', async (req, res) => {
  const { id } = req.params;
  const { text, mode } = req.body || {};

  // 校验：sessionId 必须形如 session-<uuid>（防路径注入式 id）
  if (!/^session-[A-Za-z0-9-]+$/.test(id)) {
    return res.status(400).json({ ok: false, code: 'bad-request', message: '会话 ID 格式不正确' });
  }
  // 校验：text 非空、不超长
  if (typeof text !== 'string' || text.trim().length === 0) {
    return res.status(400).json({ ok: false, code: 'input-invalid', message: '消息内容不能为空' });
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    return res.status(400).json({ ok: false, code: 'input-invalid', message: '消息内容超过 64KB 上限' });
  }
  // 校验：mode 白名单
  const sendMode = mode === 'steer' ? 'steer' : 'queue';

  try {
    const result = await dshRpc.sendPrompt(id, text, sendMode);
    res.json(result);
  } catch (e) {
    const statusMap = {
      'session-not-found': 404,
      'agent-busy': 409,
      'writer-held': 409,
      'remote-denied': 403,
      'bad-request': 400,
      'input-invalid': 400,
      'dsh-auth-stale': 401,
      'dsh-not-connected': 503,
      'dsh-unreachable': 502,
    };
    const status = statusMap[e.code] || 502;
    res.status(status).json({ ok: false, code: e.code || 'rpc-error', message: e.message });
  }
});

// GET /api/sessions/:id/wait?timeoutMs=30000&afterSeq=N —— 等本轮结束（转发 DSH session/wait）
// 主路径不需要它（SSE 已推文件变化）；仅当 App 需要强一致"本轮结束"信号时调用。
// 成功：{ ok:true, reason:'idle'|'input-required'|'timeout', state:{cursor,running,queue,pendingInput}, output:{records,truncated} }
router.get('/sessions/:id/wait', async (req, res) => {
  const { id } = req.params;
  if (!/^session-[A-Za-z0-9-]+$/.test(id)) {
    return res.status(400).json({ ok: false, code: 'bad-request', message: '会话 ID 格式不正确' });
  }
  const timeoutMs = req.query.timeoutMs != null
    ? Math.min(Math.max(parseInt(req.query.timeoutMs, 10) || 30000, 1000), 55000)
    : 30000;
  const afterSeq = req.query.afterSeq != null ? parseInt(req.query.afterSeq, 10) : undefined;
  try {
    const result = await dshRpc.waitSession(id, { timeoutMs, afterSeq });
    res.json({ ok: true, ...result.value });
  } catch (e) {
    const statusMap = {
      'session-not-found': 404,
      'remote-denied': 403,
      'dsh-auth-stale': 401,
      'dsh-not-connected': 503,
      'dsh-unreachable': 502,
    };
    const status = statusMap[e.code] || 502;
    res.status(status).json({ ok: false, code: e.code || 'rpc-error', message: e.message });
  }
});

module.exports = router;
