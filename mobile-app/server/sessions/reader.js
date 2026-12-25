'use strict';

const fs = require('fs');
const zlib = require('zlib');

const ZSTD_MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD]);

// 按文件路径缓存：{ mtimeMs, size, result }
const cache = new Map();

function findMagicOffsets(buf) {
  const offsets = [];
  let pos = 0;
  while (true) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx === -1) break;
    offsets.push(idx);
    pos = idx + 1;
  }
  return offsets;
}

function tryDecompress(buf, start, end) {
  try {
    return zlib.zstdDecompressSync(buf.subarray(start, end));
  } catch (e) {
    return null;
  }
}

// 多帧 zstd 切帧：扫出所有 magic 偏移，从某个偏移开始尝试解压到下一个 magic，
// 失败则延长终点到再下一个 magic，成功则一段为一帧并跳过继续。
// 解压失败不整体报错，跳过该帧，把前面成功的部分正常返回。
function splitFrames(buf) {
  const offsets = findMagicOffsets(buf);
  const frames = [];
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i];
    let solved = false;
    for (let j = i + 1; j <= offsets.length; j++) {
      const end = j < offsets.length ? offsets[j] : buf.length;
      const out = tryDecompress(buf, start, end);
      if (out !== null) {
        frames.push(out);
        i = j;
        solved = true;
        break;
      }
    }
    if (!solved) {
      i++;
    }
  }
  return frames;
}

function parseJsonl(text) {
  const events = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch (e) {
      // 跳过损坏的行，不中断整个文件
    }
  }
  return events;
}

function latestEventTime(ev) {
  if (ev.ts != null) return ev.ts;
  if (ev.timestamp != null) return ev.timestamp;
  return 0;
}

function computeStatus(events) {
  const askedIds = new Set();
  const decidedIds = new Set();
  const registeredJobs = new Set();
  const settledJobs = new Set();
  let lastTurnEndAborted = false;
  let hasTurnEnd = false;
  let lastEventTime = 0;

  for (const ev of events) {
    if (ev.type === 'approval/asked' && ev.id) askedIds.add(ev.id);
    if (ev.type === 'approval/decided' && ev.id) decidedIds.add(ev.id);
    if (ev.type === 'job/registered' && ev.id) registeredJobs.add(ev.id);
    if (ev.type === 'job/settled' && ev.id) settledJobs.add(ev.id);
    if (ev.type === 'turn/end') {
      hasTurnEnd = true;
      if (ev.reason && ev.reason.kind === 'aborted') lastTurnEndAborted = true;
    }
    const t = latestEventTime(ev);
    if (t > lastEventTime) lastEventTime = t;
  }

  // 存在 approval/asked 但没有同 id 的 approval/decided -> waiting_approval
  for (const id of askedIds) {
    if (!decidedIds.has(id)) return 'waiting_approval';
  }

  // turn/end 的 reason.kind == aborted -> aborted
  if (lastTurnEndAborted) return 'aborted';

  // job/registered 没有对应 job/settled -> running
  for (const id of registeredJobs) {
    if (!settledJobs.has(id)) return 'running';
  }

  // 最后一条事件时间距今很久且无 turn/end -> unknown
  const now = Date.now();
  const staleMs = 5 * 60 * 1000;
  if (!hasTurnEnd && lastEventTime > 0 && now - lastEventTime > staleMs) {
    return 'unknown';
  }

  return 'idle';
}

function readSessionFile(filePath) {
  const stat = fs.statSync(filePath);
  const cached = cache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result;
  }

  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (e) {
    const result = {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      header: null,
      events: [],
      stats: {},
      status: 'unknown',
      lastEventTime: 0,
      errors: [`readFileSync failed: ${e.message}`],
      parsedAt: Date.now()
    };
    cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, result });
    return result;
  }

  const frames = splitFrames(buf);
  let header = null;
  const events = [];
  const errors = [];

  for (let idx = 0; idx < frames.length; idx++) {
    let text;
    try {
      text = frames[idx].toString('utf8');
    } catch (e) {
      errors.push(`frame ${idx}: utf8 decode failed: ${e.message}`);
      continue;
    }

    if (idx === 0) {
      try {
        const obj = JSON.parse(text);
        if (obj && obj.type === 'session') header = obj;
        else events.push(obj);
      } catch (e) {
        errors.push(`frame 0: json parse failed: ${e.message}`);
      }
      continue;
    }

    const frameEvents = parseJsonl(text);
    events.push(...frameEvents);
  }

  const status = computeStatus(events);

  const stats = {};
  for (const ev of events) {
    stats[ev.type] = (stats[ev.type] || 0) + 1;
  }
  if (header) stats.session = 1;

  let lastEventTime = 0;
  for (const ev of events) {
    const t = latestEventTime(ev);
    if (t > lastEventTime) lastEventTime = t;
  }

  const result = {
    filePath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    header,
    events,
    stats,
    status,
    lastEventTime,
    errors: errors.length > 0 ? errors : null,
    parsedAt: Date.now()
  };

  cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, result });
  return result;
}

function getStatsSummary(result) {
  return result.stats || {};
}

module.exports = {
  readSessionFile,
  findMagicOffsets,
  splitFrames,
  parseJsonl,
  computeStatus,
  getStatsSummary
};
