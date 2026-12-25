'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const config = require('./config.js');
const sessionsRouter = require('./routes/sessions.js');
const sse = require('./sse.js');

const app = express();
app.use(express.json());

// CORS：允许手机 App（Capacitor WebView，origin 为 http://localhost 或 capacitor://localhost）跨域访问
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// SSE 事件流：GET /api/events（必须注册在 sessionsRouter 之前，避免被 /sessions/:id 匹配吞掉）
app.get('/api/events', (req, res) => {
  const sessionId = req.query.sessionId || null;
  const sinceSeq = req.query.sinceSeq || '0';
  sse.addClient(res, sessionId, sinceSeq);
});

// gzip 压缩：events 接口单次响应可达 9MB，压缩后约 300KB，局域网传输提速 20 倍+
const zlib = require('zlib');
app.use((req, res, next) => {
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const json = JSON.stringify(body);
    // events 接口数据量大，启用 gzip
    if (req.path.includes('/events')) {
      const buf = zlib.gzipSync(Buffer.from(json), { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', buf.length);
      res.end(buf);
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(json));
    res.end(json);
  };
  next();
});

// API 路由
app.use('/api', sessionsRouter);

// 启动 fs.watch 监听 sessions 目录（文件变更触发 SSE 推送，不定时轮询）
sse.startWatcher(config.SESSIONS_ROOT);

// 预热扫描缓存（异步，不阻塞服务启动）
const { scanSessions } = require('./sessions/scanner.js');
const server = http.createServer(app);
server.listen(config.PORT, '0.0.0.0', () => {
  console.log(`[mobile-app] HTTP+SSE 服务运行在 http://0.0.0.0:${config.PORT}（局域网可访问）`);
  console.log(`[mobile-app] 会话根目录：${config.SESSIONS_ROOT}`);
  // 监听回调后再开始预热，避免与 listen 竞争
  setTimeout(() => {
    const t0 = Date.now();
    try {
      const sessions = scanSessions(config.SESSIONS_ROOT);
      console.log(`[mobile-app] 预热完成：${sessions.length} 个会话，耗时 ${Date.now() - t0}ms`);
    } catch (e) {
      console.error(`[mobile-app] 预热失败：${e.message}`);
    }
  }, 100);
});

// 进程退出时清理 watcher
process.on('SIGTERM', () => {
  sse.stopWatcher();
  server.close();
});
process.on('SIGINT', () => {
  sse.stopWatcher();
  server.close();
});

module.exports = { app, server, sse };
