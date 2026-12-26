'use strict';

const path = require('path');

// 移动端项目根目录（mobile-app/）
const APP_ROOT = path.resolve(__dirname, '..');

// DSH 会话文件根目录：F:\鱼缸\dsh\sessions\<工作区编码目录>\session-<uuid>\session.v4.jsonl.zstd
const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT || path.join(path.dirname(APP_ROOT), 'sessions');

// HTTP 服务端口
const PORT = parseInt(process.env.PORT || '3822', 10);

// 事件增量接口：返回事件时从第 N 条之后开始（sinceSeq 参数）
const DEFAULT_SINCE_SEQ = 0;

// SSE 心跳间隔（ms），防止长连接被中间件断开
const SSE_HEARTBEAT_MS = 30000;

// DSH 控制端口（sidecar → DSH Web RPC，127.0.0.1 专用，DSH 端口不出局域网）
const DSH = {
  rpcHost: '127.0.0.1',
  // 端口不写死：DSH 每次启动可能随机，由用户粘贴入口 URL 提供（见 dsh-control-port-design.md §2）
  rpcPort: null,
  stateFile: path.join(APP_ROOT, 'state', 'dsh-rpc-state.json'),
};

// 手机侧可选鉴权：非空时手机请求必须带 X-Mobile-Token 头（设计 §5.2）；默认空=不校验
const SIDECAR_TOKEN = process.env.DSH_SIDECAR_TOKEN || '';

module.exports = {
  APP_ROOT,
  SESSIONS_ROOT,
  PORT,
  DEFAULT_SINCE_SEQ,
  SSE_HEARTBEAT_MS,
  DSH,
  SIDECAR_TOKEN,
};
