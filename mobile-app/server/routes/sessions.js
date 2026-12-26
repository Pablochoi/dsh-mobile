'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { readSessionFile } = require('../sessions/reader.js');
const { scanSessions } = require('../sessions/scanner.js');
const config = require('../config.js');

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

module.exports = router;
