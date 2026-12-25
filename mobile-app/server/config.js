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

module.exports = {
  APP_ROOT,
  SESSIONS_ROOT,
  PORT,
  DEFAULT_SINCE_SEQ,
  SSE_HEARTBEAT_MS
};
