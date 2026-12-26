'use strict';

const fs = require('fs');
const path = require('path');
const { readSessionFile } = require('./reader.js');

// 会话根目录下每个子目录为一个工作区编码目录，其下再嵌套 session-<uuid> 子目录，
// 目录内 session.v4.jsonl.zstd 为会话数据文件。
function discoverSessionFiles(sessionsRoot) {
  const sessionPaths = [];
  if (!fs.existsSync(sessionsRoot)) {
    return sessionPaths;
  }

  const workspaceDirs = fs.readdirSync(sessionsRoot);
  for (const wsName of workspaceDirs) {
    const wsDir = path.join(sessionsRoot, wsName);
    if (!fs.statSync(wsDir).isDirectory()) continue;

    let sessionDirs;
    try {
      sessionDirs = fs.readdirSync(wsDir);
    } catch (e) {
      continue;
    }

    for (const sessionDirName of sessionDirs) {
      const sessionDir = path.join(wsDir, sessionDirName);
      if (!fs.statSync(sessionDir).isDirectory()) continue;
      const sessionFile = path.join(sessionDir, 'session.v4.jsonl.zstd');
      if (fs.existsSync(sessionFile)) {
        sessionPaths.push(sessionFile);
      }
    }
  }
  return sessionPaths;
}

// scanSessions 结果缓存：按文件 stat（mtimeMs+size）判断是否变化，未变则复用上次条目
// key=filePath, value={ mtimeMs, size, entry }
const scanCache = new Map();

// currentProgress 计算（与 routes/sessions.js 保持一致的简化版，避免循环依赖）
const TYPE_LABELS_LOCAL = {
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
const CURRENT_PROGRESS_LIMIT_LOCAL = 8;
function buildCurrentProgressCached(events) {
  const interesting = events.filter(ev =>
    ['step/start', 'step/end', 'turn/start', 'turn/end',
     'approval/asked', 'approval/decided', 'job/registered', 'job/settled',
     'user/message', 'assistant/message'].includes(ev.type)
  );
  const recent = interesting.slice(-CURRENT_PROGRESS_LIMIT_LOCAL);
  if (recent.length === 0) return '暂无事件';
  return recent.map(ev => {
    const label = TYPE_LABELS_LOCAL[ev.type] || ev.type;
    if (ev.type === 'turn/end' && ev.reason) {
      return `${label}(${ev.reason.kind || 'end'})`;
    }
    return label;
  }).join(' → ');
}

// 提取会话标题：取最后一个 session/title 事件（provider 生成的标题优先于 fallback 截断版）
function extractTitle(events) {
  let title = null;
  for (const ev of events || []) {
    if (ev.type === 'session/title' && ev.data && ev.data.title) {
      title = ev.data.title;
    }
  }
  return title;
}

// 提取第一条用户消息文本（无 title 时的兜底）
function extractFirstUserText(events) {
  for (const ev of events || []) {
    if (ev.type !== 'user/message') continue;
    const content = ev.data?.content;
    if (typeof content === 'string' && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const text = content
        .filter(b => b.type === 'text')
        .map(b => b.text || '')
        .join(' ')
        .trim();
      if (text) return text;
    }
  }
  return null;
}

// 扫描所有会话，返回每个会话的元数据与统计信息
function scanSessions(sessionsRoot) {
  const sessionFiles = discoverSessionFiles(sessionsRoot);
  const sessions = [];
  const seenKeys = new Set();

  for (const filePath of sessionFiles) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (e) {
      continue;
    }
    const cacheKey = `${filePath}|${stat.mtimeMs}|${stat.size}`;
    seenKeys.add(filePath);

    const cached = scanCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      sessions.push(cached.entry);
      continue;
    }

    try {
      const result = readSessionFile(filePath);
      const header = result.header || {};
      const id = header.id || path.basename(path.dirname(filePath));
      const title = extractTitle(result.events || []) || extractFirstUserText(result.events || []);
      const entry = {
        id,
        filePath,
        cwd: header.cwd || null,
        title: title || null,
        createdAt: header.createdAt || null,
        agentPreset: header.agentPreset || null,
        status: result.status,
        lastEventTime: result.lastEventTime || 0,
        stats: result.stats || {},
        eventCount: Object.values(result.stats || {}).reduce((a, b) => a + b, 0),
        errors: result.errors,
        events: result.events,
        // 预计算 currentProgress，避免每次列表请求重复计算
        currentProgress: buildCurrentProgressCached(result.events || [])
      };
      scanCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, entry });
      sessions.push(entry);
    } catch (e) {
      // 单个会话读取失败不中断整个扫描，记录错误继续
      const entry = {
        id: path.basename(path.dirname(filePath)),
        filePath,
        cwd: null,
        createdAt: null,
        agentPreset: null,
        status: 'unknown',
        lastEventTime: 0,
        stats: {},
        eventCount: 0,
        errors: [`scan failed: ${e.message}`],
        events: []
      };
      scanCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, entry });
      sessions.push(entry);
    }
  }

  // 清理已删除文件的缓存条目
  for (const key of [...scanCache.keys()]) {
    if (!seenKeys.has(key)) scanCache.delete(key);
  }

  // 按 lastEventTime 降序，最近活跃的会话排在前面
  sessions.sort((a, b) => b.lastEventTime - a.lastEventTime);
  return sessions;
}

module.exports = {
  discoverSessionFiles,
  scanSessions
};
