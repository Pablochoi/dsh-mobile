'use strict';

const express = require('express');
const http = require('http');
const os = require('os');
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

// ====== 连接页：扫码/跨网络接入 ======

// 收集本机所有局域网 IPv4 地址
function getLanAddresses() {
  const addrs = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addrs.push({ name, address: iface.address });
      }
    }
  }
  return addrs;
}

// 健康检查（供 App 局域网自动发现探测）
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'dsh-mobile', port: config.PORT });
});

// 连接信息 JSON（含所有网卡地址，App 扫码后解析）
app.get('/connect.json', (req, res) => {
  res.json({
    ok: true,
    port: config.PORT,
    addresses: getLanAddresses(),
    generatedAt: Date.now(),
  });
});

// 内嵌二维码生成页（电脑浏览器打开，展示所有地址的二维码）
app.get('/connect', (req, res) => {
  const addrs = getLanAddresses();
  const qrLib = fs.readFileSync(path.join(__dirname, 'qrcode.min.js'), 'utf-8');
  const cards = addrs.map(a => {
    const url = `http://${a.address}:${config.PORT}`;
    return `<div class="card"><canvas id="qr-${a.address.replace(/\./g, '_')}"></canvas><div class="url" onclick="navigator.clipboard.writeText('${url}');this.textContent='已复制!';setTimeout(()=>this.textContent='${url}',1200)">${url}</div><div class="iface">${a.name}</div></div>`;
  }).join('\n');
  res.type('html').send(`<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH 手机连接</title>
<style>
  body { font-family: -apple-system, 'PingFang SC', sans-serif; background: #f7f8fa; padding: 24px; margin: 0; }
  h1 { font-size: 20px; color: #1f2329; }
  .hint { color: #8f959e; font-size: 13px; margin-bottom: 20px; line-height: 1.6; }
  .cards { display: flex; flex-wrap: wrap; gap: 16px; }
  .card { background: #fff; border-radius: 14px; padding: 20px; text-align: center; box-shadow: 0 1px 4px rgba(0,0,0,.06); }
  .card canvas { width: 220px; height: 220px; }
  .url { margin-top: 10px; font-size: 15px; font-weight: 600; color: #4c8bf5; cursor: pointer; word-break: break-all; }
  .iface { margin-top: 4px; font-size: 12px; color: #a9aeb8; }
</style></head><body>
<h1>DSH 手机连接</h1>
<div class="hint">用手机 App 的「扫码连接」扫描对应二维码；点击地址可复制。<br>同一 WiFi 选路由器网段的地址；不在同一网络用 Tailscale 地址（需手机装 Tailscale App）。</div>
<div class="cards">${cards}</div>
<script>${qrLib}</script>
<script>
${addrs.map(a => {
  const url = `http://${a.address}:${config.PORT}`;
  return `qrcode.toDataURL('${url}', { width: 220, margin: 1 }, (err, dataUrl) => { if (!err) { const img = new Image(); img.onload = () => { const c = document.getElementById('qr-${a.address.replace(/\./g, '_')}'); c.getContext('2d').drawImage(img, 0, 0); }; img.src = dataUrl; } });`;
}).join('\n')}
</script>
</body></html>`);
});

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
