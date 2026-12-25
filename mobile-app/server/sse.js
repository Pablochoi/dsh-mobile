'use strict';

const fs = require('fs');
const path = require('path');
const { scanSessions } = require('./sessions/scanner.js');
const config = require('./config.js');

// SSE 客户端连接集合：每条连接保留 lastEventSeq（用于增量推送）与会话 id 过滤
const clients = new Map();

let watcher = null;

// 向所有连接广播 JSON 事件（带 id/retry 字段，符合 SSE 协议）
function broadcast(eventType, data, options = {}) {
  const payload = JSON.stringify(data);
  const lines = [];
  if (options.id != null) lines.push(`id: ${options.id}`);
  if (options.event != null) lines.push(`event: ${options.event}`);
  lines.push(`data: ${payload}`);
  lines.push(''); // SSE 消息以空行结束

  const message = lines.join('\n');
  for (const [clientId, client] of clients) {
    try {
      client.res.write(message);
    } catch (e) {
      // 客户端已断开，移除
      removeClient(clientId);
    }
  }
}

function addClient(res, sessionId, sinceSeq) {
  const clientId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // 禁用 nginx 缓冲

  // 首次连接：发送当前会话快照（如果指定了 sessionId）
  if (sessionId) {
    try {
      const sessions = scanSessions(config.SESSIONS_ROOT);
      const target = sessions.find(s => s.id === sessionId);
      if (target) {
        res.write(`event: snapshot\ndata: ${JSON.stringify({
          id: target.id,
          cardStatus: target.cardStatus || 'idle',
          status: target.status,
          lastEventTime: target.lastEventTime,
          eventCount: target.eventCount,
          stats: target.stats || {}
        })}\n\n`);
      }
    } catch (e) {
      // 快照发送失败不影响连接
    }
  }

  clients.set(clientId, {
    id: clientId,
    res,
    sessionId,
    sinceSeq: sinceSeq || 0,
    connectedAt: Date.now()
  });

  // 连接断开时清理
  res.on('close', () => removeClient(clientId));
  res.on('error', () => removeClient(clientId));

  return clientId;
}

function removeClient(clientId) {
  const client = clients.get(clientId);
  if (client) {
    try { client.res.end(); } catch (e) { /* ignore */ }
    clients.delete(clientId);
  }
}

// 文件变更触发：重新扫描受影响的会话并推送
function onFileChanged(changedFilePath) {
  try {
    const sessions = scanSessions(config.SESSIONS_ROOT);
    for (const s of sessions) {
      if (s.filePath === changedFilePath || s.filePath.endsWith(path.basename(changedFilePath))) {
        broadcast('session-changed', {
          id: s.id,
          cardStatus: s.cardStatus || 'idle',
          status: s.status,
          lastEventTime: s.lastEventTime,
          eventCount: s.eventCount,
          changedFile: changedFilePath
        });
      }
    }
  } catch (e) {
    // 扫描失败不中断 watcher
  }
}

// 启动 fs.watch 监听 sessions 目录（及子目录）
function startWatcher(sessionsRoot) {
  if (watcher) {
    try { watcher.close(); } catch (e) { /* ignore */ }
    watcher = null;
  }

  if (!fs.existsSync(sessionsRoot)) {
    // 目录尚未存在，稍后重试
    setTimeout(() => startWatcher(sessionsRoot), 2000);
    return;
  }

  // 递归监听：先监听根目录，发现新子目录后继续添加
  const watchedDirs = new Set();

  function watchDir(dir) {
    if (watchedDirs.has(dir)) return;
    watchedDirs.add(dir);
    try {
      const w = fs.watch(dir, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        const fullPath = path.join(dir, filename);
        if (eventType === 'change' || eventType === 'rename') {
          onFileChanged(fullPath);
        }
        // 如果是新目录，递归加入监听
        try {
          if (fs.existsSync(fullPath) && fs.statSync(fullPath).isDirectory()) {
            watchDir(fullPath);
          }
        } catch (e) { /* ignore */ }
      });
    } catch (e) {
      // fs.watch 某些平台不支持 recursive，降级为监听根目录文件
    }
  }

  watchDir(sessionsRoot);
  return watcher;
}

function stopWatcher() {
  if (watcher) {
    try { watcher.close(); } catch (e) { /* ignore */ }
    watcher = null;
  }
  clients.clear();
}

module.exports = {
  addClient,
  removeClient,
  broadcast,
  startWatcher,
  stopWatcher,
  onFileChanged,
  get clientCount() { return clients.size; }
};
