import { useState, useEffect, useRef } from 'react';
import { getApiBase, getSavedApiBase, saveApiBase, isNativeApp } from './api.js';

const API_BASE = getApiBase();

// ===== 主题（跟随系统 + 手动覆盖，持久化） =====
const THEME_KEY = 'dsh_theme';
function getThemeMode() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === 'light' || v === 'dark' || v === 'auto') return v;
  } catch (e) { /* ignore */ }
  return 'auto';
}
function applyThemeMode(mode) {
  const dark = mode === 'dark' ||
    (mode === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? '#111318' : '#ffffff';
}

// ===== 工具函数 =====
function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return '今天';
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}

// 从事件对象提取正文文本（拼接 content 数组里的 text 块）
function extractText(ev) {
  try {
    const msg = ev.data?.message;
    if (!msg) return '';
    const content = msg.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter(b => b.type === 'text' || b.type === 'input_text' || b.type === 'output_text')
        .map(b => b.text || '')
        .join('\n');
    }
    return '';
  } catch (e) { return ''; }
}

// 从事件对象提取思考文本（reasoning 块）
function extractThinking(ev) {
  try {
    const content = ev.data?.message?.content;
    if (!Array.isArray(content)) return '';
    return content
      .filter(b => b.type === 'reasoning' || b.type === 'thinking')
      .map(b => b.text || b.thinking || '')
      .join('\n');
  } catch (e) { return ''; }
}

// 把事件流转成聊天记录数组
function toChatMessages(events) {
  const out = [];
  for (const ev of events) {
    if (ev.type === 'user/message') {
      const text = extractText(ev);
      if (text.trim()) out.push({ kind: 'user', text, time: ev.time, seq: ev.seq });
    } else if (ev.type === 'assistant/message') {
      const text = extractText(ev);
      const thinking = extractThinking(ev);
      if (text.trim() || thinking.trim()) {
        out.push({ kind: 'assistant', text, thinking, time: ev.time, seq: ev.seq });
      }
    }
    // system/message 是系统提示词，不显示
  }
  return out;
}

// 会话列表副标题：最近事件摘要
function sessionSubtitle(s) {
  if (s.currentProgress) return s.currentProgress;
  if (s.cwd) return s.cwd;
  return '';
}

const statusLabel = (s) => {
  switch (s) {
    case 'running': return '进行中';
    case 'waiting-approval': return '待确认';
    case 'aborted': return '已中断';
    default: return '空闲';
  }
};

function App() {
  const [sessions, setSessions] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(false);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [view, setView] = useState('list'); // 'list' | 'detail'
  const [showSettings, setShowSettings] = useState(false);
  const [serverUrl, setServerUrl] = useState('');
  const [searchText, setSearchText] = useState('');
  const [nextSinceSeq, setNextSinceSeq] = useState(0);
  const chatRef = useRef(null);
  const sseRef = useRef(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [settingsTab, setSettingsTab] = useState('manual'); // 'manual' | 'scan'
  const [scanStatus, setScanStatus] = useState('');
  const [autoFound, setAutoFound] = useState([]);
  const [autoSearching, setAutoSearching] = useState(false);
  const [themeMode, setThemeMode] = useState(getThemeMode);
  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);

  const selectedSession = sessions.find(s => s.id === selectedId);
  const chatMessages = toChatMessages(events);

  // 发送消息到当前会话
  const sendMessage = async () => {
    const text = inputText.trim();
    if (!text || !selectedId || sending) return;
    setSending(true);
    try {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(selectedId)}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const data = await res.json();
      if (data.ok) {
        setInputText('');
        setAutoScroll(true);
        // 立即拉一次新事件（DSH 处理后 SSE 也会推）
        setTimeout(() => loadEvents(selectedId, nextSinceSeq), 800);
      } else {
        setError(data.error || '发送失败');
      }
    } catch (e) {
      setError('发送失败：' + e.message);
    } finally {
      setSending(false);
    }
  };

  // 应用主题 + 监听系统深色变化（auto 模式）
  useEffect(() => {
    applyThemeMode(themeMode);
    if (themeMode !== 'auto' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyThemeMode('auto');
    mq.addEventListener ? mq.addEventListener('change', onChange) : mq.addListener(onChange);
    return () => {
      mq.removeEventListener ? mq.removeEventListener('change', onChange) : mq.removeListener(onChange);
    };
  }, [themeMode]);

  const cycleTheme = () => {
    const next = themeMode === 'auto' ? 'light' : themeMode === 'light' ? 'dark' : 'auto';
    setThemeMode(next);
    try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* ignore */ }
    applyThemeMode(next);
  };

  // 打开设置弹窗
  const openSettings = () => {
    setServerUrl(getSavedApiBase().replace(/\/api$/, ''));
    setSettingsTab(isNativeApp() ? 'scan' : 'manual');
    setScanStatus('');
    setAutoFound([]);
    setShowSettings(true);
    autoSearchServers();
  };

  // 局域网自动发现：
  // 1. 先探测当前保存地址（若可达，读 /connect.json 学习电脑全部网卡地址，含 Tailscale）
  // 2. 再扫描常见网段的 3822 服务
  const autoSearchServers = async () => {
    if (!isNativeApp()) return;
    setAutoSearching(true);
    setAutoFound([]);
    const found = [];
    const seen = new Set();

    const probeHost = async (host) => {
      if (seen.has(host)) return null;
      seen.add(host);
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 1500);
        const res = await fetch(`http://${host}:3822/api/health`, { signal: ctrl.signal });
        clearTimeout(timer);
        if (res.ok) return host;
      } catch (e) { /* 未命中 */ }
      return null;
    };

    // 第一阶段：当前已保存地址（最可能命中）
    const saved = getSavedApiBase();
    if (saved) {
      const m = saved.match(/\/\/([^:/]+)/);
      if (m) {
        const host = await probeHost(m[1]);
        if (host) {
          found.push(`http://${host}:3822`);
          // 学习其它网卡地址（Tailscale/其它网段）
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 2000);
            const r = await fetch(`http://${host}:3822/connect.json`, { signal: ctrl.signal });
            clearTimeout(timer);
            if (r.ok) {
              const info = await r.json();
              for (const a of (info.addresses || [])) {
                if (a.address && a.address !== host && !a.address.startsWith('169.254.') && !a.address.startsWith('172.21.')) {
                  const h2 = await probeHost(a.address);
                  if (h2 && !found.includes(`http://${h2}:3822`)) found.push(`http://${h2}:3822`);
                }
              }
            }
          } catch (e) { /* connect.json 读不到不影响 */ }
        }
      }
    }

    // 第二阶段：常见网段扫描
    const prefixes = ['192.168.0.', '192.168.1.', '192.168.2.', '192.168.3.', '192.168.10.', '192.168.11.', '192.168.31.', '192.168.100.', '192.168.110.', '192.168.111.', '10.0.0.', '10.0.1.'];
    const suffixes = [1, 100, 101, 110, 159, 200];
    const scanHits = [];
    const scanProbe = async (host) => {
      if (seen.has(host)) return;
      seen.add(host);
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 1500);
        const res = await fetch(`http://${host}:3822/api/health`, { signal: ctrl.signal });
        clearTimeout(timer);
        if (res.ok) scanHits.push(`http://${host}:3822`);
      } catch (e) { /* 未命中 */ }
    };
    for (let i = 0; i < prefixes.length; i += 12) {
      const batch = prefixes.slice(i, i + 12);
      await Promise.all(batch.map(p => Promise.all(suffixes.map(n => scanProbe(p + n)))));
    }
    setAutoFound(Array.from(new Set([...found, ...scanHits])));
    setAutoSearching(false);
  };

  // 扫码连接（Android + iOS 通用，Capacitor Camera 插件）
  const startScan = async () => {
    if (!isNativeApp()) {
      setScanStatus('扫码功能仅在 App 内可用');
      return;
    }
    setScanStatus('正在打开摄像头...');
    try {
      // 动态加载相机插件（懒加载，浏览器环境不会触发）
      const cameraMod = await import('@capacitor/camera');
      const photo = await cameraMod.Camera.getPhoto({
        resultType: cameraMod.CameraResultType.Uri,
        source: cameraMod.CameraSource.Camera,
        quality: 90,
        allowEditing: false,
        correctOrientation: true,
      });
      setScanStatus('正在识别二维码...');
      const url = await decodeQrFromPhoto(photo.webPath);
      if (url) {
        setServerUrl(url);
        setScanStatus(`已识别：${url}`);
        return;
      }
      setScanStatus('未能识别出二维码，请对准电脑屏幕上的二维码重试');
    } catch (e) {
      if (e && e.message && /cancel|user/i.test(e.message)) {
        setScanStatus('');
      } else {
        setScanStatus('扫码失败：' + (e?.message || '未知错误'));
      }
    }
  };

  // 从照片路径解码二维码（BarcodeDetector 优先，jsQR 兜底，Android/iOS 双端通用）
  const decodeQrFromPhoto = async (webPath) => {
    const img = document.createElement('img');
    img.src = webPath;
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('图片加载失败')); });
    if ('BarcodeDetector' in window) {
      try {
        const detector = new BarcodeDetector({ formats: ['qr_code'] });
        const codes = await detector.detect(img);
        if (codes.length > 0 && codes[0].rawValue) return normalizeUrl(codes[0].rawValue);
      } catch (e) { /* 落到 jsQR */ }
    }
    const jsQR = (await import('jsqr')).default;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(imageData.data, imageData.width, imageData.height);
    if (code && code.data) return normalizeUrl(code.data);
    return null;
  };

  const normalizeUrl = (raw) => {
    let url = raw.trim();
    if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
    return url.replace(/\/+$/, '');
  };

  // 加载会话列表
  const loadSessions = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/sessions`);
      const data = await res.json();
      if (data.ok) {
        setSessions(data.sessions || []);
      } else {
        setError(data.error || '加载会话列表失败');
      }
    } catch (e) {
      setError('无法连接到后端：' + e.message);
    } finally {
      setLoading(false);
    }
  };

  // 加载选中会话的事件
  const loadEvents = async (sessionId, sinceSeq = 0) => {
    if (sinceSeq === 0) setEventsLoading(true);
    try {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/events?sinceSeq=${sinceSeq}`);
      const data = await res.json();
      if (data.ok) {
        if (sinceSeq === 0) {
          setEvents(data.events || []);
        } else {
          setEvents(prev => [...prev, ...(data.events || [])]);
        }
        setNextSinceSeq(data.sinceSeq + (data.returned || 0));
      }
    } catch (e) {
      // 静默失败，重试按钮可恢复
    } finally {
      setEventsLoading(false);
    }
  };

  // 选择会话
  const selectSession = (id) => {
    setSelectedId(id);
    setEvents([]);
    setNextSinceSeq(0);
    setAutoScroll(true);
    setupSSE(id);
    setView('detail');
  };

  // SSE 实时连接
  const setupSSE = (sessionId) => {
    if (sseRef.current) {
      try { sseRef.current.close(); } catch (e) { /* ignore */ }
      sseRef.current = null;
    }
    const url = new URL(`${API_BASE}/events`, window.location.origin);
    if (sessionId) url.searchParams.set('sessionId', sessionId);
    url.searchParams.set('sinceSeq', '0');
    const es = new EventSource(url.toString());
    sseRef.current = es;

    const handleSnapshot = (data) => {
      if (!data || !data.id) return;
      setSessions(prev => {
        const idx = prev.findIndex(s => s.id === data.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = { ...next[idx], ...data };
          return next;
        }
        return [data, ...prev];
      });
    };

    es.addEventListener('snapshot', (e) => {
      try { handleSnapshot(JSON.parse(e.data)); } catch (err) { /* ignore */ }
    });

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.ok === false) return;
        // 新消息事件直接追加到当前会话
        if (selectedId && (data.type === 'user/message' || data.type === 'assistant/message')) {
          setEvents(prev => {
            if (data.seq != null && prev.some(p => p.seq === data.seq)) return prev;
            return [...prev, data];
          });
        }
      } catch (err) { /* 心跳等非 JSON 消息忽略 */ }
    };

    es.addEventListener('session-changed', (e) => {
      try {
        const data = JSON.parse(e.data);
        handleSnapshot(data);
        // 当前会话有新事件时增量拉取
        if (data.id === selectedId && data.seq > nextSinceSeq) {
          loadEvents(selectedId, nextSinceSeq);
        }
      } catch (err) { /* ignore */ }
    });
  };

  useEffect(() => {
    loadSessions();
    return () => {
      if (sseRef.current) {
        try { sseRef.current.close(); } catch (e) { /* ignore */ }
      }
    };
  }, []);

  useEffect(() => {
    if (selectedId) {
      setupSSE(selectedId);
      loadEvents(selectedId, 0);
    }
    return () => {
      if (sseRef.current) {
        try { sseRef.current.close(); } catch (e) { /* ignore */ }
      }
    };
  }, [selectedId]);

  // 自动滚动到底部
  useEffect(() => {
    if (autoScroll && chatRef.current) {
      chatRef.current.scrollTop = chatRef.current.scrollHeight;
    }
  }, [events, autoScroll]);

  const handleChatScroll = () => {
    const el = chatRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAutoScroll(atBottom);
  };

  // 会话列表搜索过滤
  const filteredSessions = sessions.filter(s => {
    if (!searchText.trim()) return true;
    const q = searchText.trim().toLowerCase();
    return (s.title && s.title.toLowerCase().includes(q)) ||
           (s.id && s.id.toLowerCase().includes(q)) ||
           (s.cwd && s.cwd.toLowerCase().includes(q)) ||
           (s.currentProgress && s.currentProgress.toLowerCase().includes(q));
  });

  // 按日期分组
  const groupedSessions = [];
  let lastDateKey = null;
  for (const s of filteredSessions) {
    const ts = s.updatedAt || s.lastEventTime || s.createdAt || 0;
    const dateKey = fmtDate(ts);
    if (dateKey !== lastDateKey) {
      groupedSessions.push({ type: 'header', key: dateKey, label: dateKey });
      lastDateKey = dateKey;
    }
    groupedSessions.push({ type: 'session', data: s });
  }

  return (
    <div className="app">
      {view === 'detail' && (
        <header className="chat-header">
          <button className="icon-btn" onClick={() => { setView('list'); if (sseRef.current) { try { sseRef.current.close(); } catch (e) {} sseRef.current = null; } }} title="返回">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
          </button>
          <div className="chat-header-info">
            <div className="chat-header-title" title={selectedId}>{selectedSession?.title || 'DSH 会话'}</div>
            <div className="chat-header-sub">
              <span className={`mini-badge ${selectedSession?.cardStatus || 'idle'}`}>{statusLabel(selectedSession?.cardStatus)}</span>
              <span className="chat-header-id" title={selectedSession?.cwd || selectedId}>{selectedSession?.cwd || selectedId}</span>
            </div>
          </div>
          <button className="icon-btn" title="服务器设置" onClick={openSettings}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </header>
      )}

      {view === 'list' && (
        <div className="list-page">
          <header className="list-header">
            <div className="list-title-row">
              <h1>DSH 会话</h1>
              <div className="title-actions">
                <button className="icon-btn" title={`主题：${themeMode === 'auto' ? '跟随系统' : themeMode === 'light' ? '浅色' : '深色'}（点击切换）`} onClick={cycleTheme}>
                  {themeMode === 'dark' ? (
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
                  ) : themeMode === 'light' ? (
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
                  ) : (
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2v20"/><path d="M12 2a10 10 0 0 1 0 20" fill="currentColor"/></svg>
                  )}
                </button>
                <button className="icon-btn" title="服务器设置" onClick={openSettings}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
                </button>
              </div>
            </div>
            <div className="search-pill">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg>
              <input
                type="text"
                placeholder="搜索会话"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
            </div>
          </header>

          <div className="sessions-scroll">
            {error && (
              <div className="conn-error">
                <div>无法连接后端</div>
                <div className="conn-error-sub">{error}</div>
                <div className="conn-error-actions">
                  <button className="pill-btn" onClick={loadSessions}>重试</button>
                  <button className="pill-btn primary" onClick={openSettings}>修改服务器地址</button>
                </div>
              </div>
            )}
            {loading && !sessions.length ? (
              <div className="loading-hint"><span className="spinner"></span> 加载中...</div>
            ) : filteredSessions.length === 0 && !error ? (
              <div className="loading-hint">{searchText ? '没有匹配的会话' : '暂无会话'}</div>
            ) : (
              groupedSessions.map((item, i) => {
                if (item.type === 'header') {
                  return <div key={`h-${item.key}-${i}`} className="date-header">{item.label}</div>;
                }
                const s = item.data;
                const ts = s.updatedAt || s.lastEventTime || s.createdAt || 0;
                return (
                  <div key={s.id} className="session-row" onClick={() => selectSession(s.id)}>
                    <div className={`session-avatar ${s.cardStatus || 'idle'}`}>
                      {(s.id || '??').replace('session-', '').slice(0, 2).toUpperCase()}
                    </div>
                    <div className="session-row-body">
                      <div className="session-row-top">
                        <span className="session-row-title" title={s.id}>
                          {s.title || (s.currentProgress ? s.currentProgress.slice(0, 40) : s.id.slice(0, 16))}
                        </span>
                        <span className="session-row-time">{fmtTime(ts)}</span>
                      </div>
                      <div className="session-row-bottom">
                        <span className="session-row-sub" title={sessionSubtitle(s)}>
                          {sessionSubtitle(s) || '暂无内容'}
                        </span>
                        {s.cardStatus === 'running' && <span className="live-dot"></span>}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {view === 'detail' && (
        <div className="chat-page">
          <div className="chat-scroll" ref={chatRef} onScroll={handleChatScroll}>
            {error && (
              <div className="conn-error" style={{ margin: '16px' }}>
                <div>连接异常</div>
                <div className="conn-error-sub">{error}</div>
              </div>
            )}
            {eventsLoading && chatMessages.length === 0 ? (
              <div className="loading-hint"><span className="spinner"></span> 加载消息...</div>
            ) : chatMessages.length === 0 ? (
              <div className="chat-empty">
                <div className="chat-empty-icon">💬</div>
                <div>暂无对话消息</div>
                <div className="chat-empty-sub">该会话可能只有系统事件，或消息尚未产生</div>
                <button className="pill-btn" onClick={() => loadEvents(selectedId, 0)}>刷新</button>
              </div>
            ) : (
              chatMessages.map((msg, i) => (
                <div key={msg.seq != null ? msg.seq : i} className={`msg-row ${msg.kind}`}>
                  {msg.kind === 'assistant' && (
                    <div className="msg-avatar assistant">D</div>
                  )}
                  <div className="msg-body">
                    {msg.thinking && msg.kind === 'assistant' && (
                      <details className="thinking-box">
                        <summary>💭 思考过程</summary>
                        <div className="thinking-text">{msg.thinking}</div>
                      </details>
                    )}
                    {msg.text && (
                      <div className={`msg-bubble ${msg.kind}`}>{msg.text}</div>
                    )}
                    <div className="msg-time">{fmtTime(msg.time)}</div>
                  </div>
                  {msg.kind === 'user' && (
                    <div className="msg-avatar user">我</div>
                  )}
                </div>
              ))
            )}
          </div>
          {!autoScroll && (
            <button className="scroll-bottom-btn" onClick={() => {
              setAutoScroll(true);
              if (chatRef.current) chatRef.current.scrollTop = chatRef.current.scrollHeight;
            }}>
              ↓ 回到底部
            </button>
          )}
          {/* 消息输入栏 */}
          <div className="input-bar">
            <textarea
              className="input-textarea"
              placeholder="发消息给 DSH..."
              value={inputText}
              rows={1}
              onChange={(e) => {
                setInputText(e.target.value);
                // 自动增高（最多 5 行）
                e.target.style.height = 'auto';
                e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px';
              }}
              onKeyDown={(e) => {
                // Enter 发送，Shift+Enter 换行
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendMessage();
                }
              }}
            />
            <button
              className="send-btn"
              disabled={!inputText.trim() || sending}
              onClick={sendMessage}
            >
              {sending ? (
                <span className="spinner" style={{ width: 16, height: 16 }}></span>
              ) : (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
              )}
            </button>
          </div>
        </div>
      )}

      {/* 服务器设置弹窗 */}
      {showSettings && (
        <div className="settings-overlay" onClick={() => setShowSettings(false)}>
          <div className="settings-dialog" onClick={(e) => e.stopPropagation()}>
            <h3>服务器设置</h3>
            {/* 页签切换（App 内显示扫码页） */}
            <div className="settings-tabs">
              <button className={`settings-tab ${settingsTab === 'scan' ? 'active' : ''}`} onClick={() => setSettingsTab('scan')}>扫码连接</button>
              <button className={`settings-tab ${settingsTab === 'manual' ? 'active' : ''}`} onClick={() => setSettingsTab('manual')}>手动输入</button>
            </div>

            {settingsTab === 'scan' && (
              <div className="settings-scan">
                {/* 自动发现结果 */}
                <div className="auto-find">
                  <div className="auto-find-header">
                    <span>局域网自动发现</span>
                    {autoSearching && <span className="spinner" style={{ width: 12, height: 12 }}></span>}
                  </div>
                  {autoSearching && autoFound.length === 0 ? (
                    <div className="auto-find-hint">正在扫描局域网...</div>
                  ) : autoFound.length > 0 ? (
                    autoFound.map(u => (
                      <div key={u} className={`auto-find-item ${serverUrl === u ? 'picked' : ''}`} onClick={() => { setServerUrl(u); setScanStatus(`已选择：${u}`); }}>
                        {u}
                        <span className="auto-find-use">使用</span>
                      </div>
                    ))
                  ) : (
                    <div className="auto-find-hint">未发现服务器（电脑防火墙需放行 3822 端口，或改用扫码/手动输入）</div>
                  )}
                </div>
                {/* 扫码按钮 */}
                <button className="scan-btn" onClick={startScan}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="3" y1="12" x2="21" y2="12"/></svg>
                  扫描电脑屏幕上的二维码
                </button>
                {scanStatus && <div className="scan-status">{scanStatus}</div>}
                {serverUrl && (
                  <div className="settings-actions">
                    <button className="pill-btn" onClick={() => setShowSettings(false)}>取消</button>
                    <button className="pill-btn primary" onClick={() => saveApiBase(serverUrl.trim())}>使用此地址</button>
                  </div>
                )}
              </div>
            )}

            {settingsTab === 'manual' && (
              <div className="settings-manual">
                <p className="settings-hint">填写电脑后端地址（IP:端口），保存后立即生效并持久保存。留空则使用内置默认地址。</p>
                <input
                  type="text"
                  className="settings-input"
                  placeholder="http://192.168.110.159:3822"
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                />
                <div className="settings-actions">
                  <button className="pill-btn" onClick={() => setShowSettings(false)}>取消</button>
                  <button className="pill-btn primary" onClick={() => saveApiBase(serverUrl.trim())}>保存</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
