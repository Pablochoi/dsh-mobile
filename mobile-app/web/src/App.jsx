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



// 从事件对象提取正文文本（拼接 content 数组里的 text 块）
// 兼容两种结构：assistant/message 在 data.message.content；user/message 直接在 data.content（t4 联调实测）
function extractText(ev) {
  try {
    const content = ev.data?.message?.content ?? ev.data?.content;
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

// 控制端口错误码 → 中文提示 + 是否引导重新连接 DSH（t3 设计文档 §4 错误码表）
const ERROR_HINTS = {
  'dsh-auth-stale':    { text: 'DSH 连接已失效，请重新粘贴入口 URL', reconnect: true },
  'dsh-not-connected': { text: '尚未连接 DSH，请先在设置里粘贴 DSH 入口 URL', reconnect: true },
  'dsh-unreachable':   { text: '无法连接电脑上的 DSH，请确认 DSH 正在运行' },
  'session-not-found': { text: '会话不存在或已结束' },
  'agent-busy':        { text: 'DSH 正忙，消息未送达，请稍后重试' },
  'writer-held':       { text: '会话正被其它写入者占用，请稍后重试' },
  'remote-denied':     { text: 'DSH 拒绝了远程访问，请检查 DSH 的远程访问设置' },
  'bad-request':       { text: '请求格式有误' },
  'input-invalid':     { text: '消息内容不合法（不能为空，且不超过 64KB）' },
  'rpc-error':         { text: 'DSH 返回了错误，请稍后重试' },
  'rpc-protocol':      { text: '与 DSH 的通信协议异常，请重试或重新连接' },
  'rpc-http-error':    { text: 'DSH 返回了异常状态，请确认其正常运行' },
};

function errorHint(code) {
  if (code && ERROR_HINTS[code]) return ERROR_HINTS[code];
  return { text: '发送失败，请稍后重试' };
}

// ===== 会话列表过滤与按工作区分组（t6） =====

// AgentTeams 团队任务的内部子代理会话：标题形如 "Agent xxx sent a message: ..."
// 对用户是纯噪音，整条过滤（server 只按 cwd 过滤，标题兜底取了首条任务指令全文，过滤不掉）
const AGENT_SUBSESSION_RE = /^Agent\s+.*sent a message:/i;

// 临时/自检类目录（与 server isTrashCwd 同规则）：这类目录下的无标题会话也是噪音
const TRASH_CWD_RE = /appdata\\[redacted]\\temp|\/tmp|\/var\/tmp|dsh-[a-z0-9]{4,}/i;

// 已确认的内部状态目录（captain 确认）：qq-bridge 内部 agent 状态，用户不想看到
// 归一化后匹配：正反斜杠统一、不区分大小写
const INTERNAL_CWD_RES = [
  /qq-bridge[\/\\]state[\/\\]agents/i,
];

// 过滤子会话噪音与临时目录会话
function isVisibleSession(s) {
  if (s.title && AGENT_SUBSESSION_RE.test(s.title)) return false;
  if ((!s.title || !s.title.trim()) && s.cwd && TRASH_CWD_RE.test(s.cwd)) return false;
  if (s.cwd && INTERNAL_CWD_RES.some(re => re.test(s.cwd.replace(/\\/g, '/')))) return false;
  return true;
}

// 标题兜底：>80 字符的多为子会话任务指令，截断显示
function displayTitle(s) {
  const raw = s.title || (s.currentProgress ? s.currentProgress : s.id);
  const text = String(raw || '');
  return text.length > 80 ? text.slice(0, 40) + '…' : text;
}

// 工作区显示名：F:\鱼缸 → "鱼缸"；C:\Users\...\default-workspace → "default-workspace"（重名拼上级）
function workspaceName(cwd) {
  if (!cwd) return '未分组';
  const norm = cwd.replace(/[/\\]+$/, '');
  const segs = norm.split(/[/\\]+/).filter(Boolean);
  if (!segs.length) return '未分组';
  if (/^[A-Za-z]:$/.test(segs[0])) segs.shift(); // 去掉盘符，保留两级用于重名兜底
  if (!segs.length) return norm;
  return segs[segs.length - 1];
}

// 把会话按 cwd 分组，组内按最近活跃时间倒序，组间按组内最新时间倒序
function groupSessionsByWorkspace(list) {
  const map = new Map();
  for (const s of list) {
    const key = s.cwd || '__none__';
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(s);
  }
  const ts = (s) => s.updatedAt || s.lastEventTime || s.createdAt || 0;
  const groups = [];
  for (const [key, items] of map) {
    items.sort((a, b) => ts(b) - ts(a));
    groups.push({ key, name: workspaceName(key === '__none__' ? '' : key), cwd: key === '__none__' ? '' : key, items, latest: ts(items[0]) });
  }
  groups.sort((a, b) => b.latest - a.latest);
  // "未分组"杂项组沉底：用户只想看自己工作区的对话
  groups.sort((a, b) => (a.key === '__none__' ? 1 : 0) - (b.key === '__none__' ? 1 : 0));
  return groups;
}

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
  const [sendError, setSendError] = useState(null); // 发送类错误（连接/会话/协议），区别于列表加载错误
  const [pending, setPending] = useState(null); // 发送后等待回复：{ sinceSeq, startedAt }
  const [dshConnected, setDshConnected] = useState(null); // 控制端口 DSH 连接状态：null=未知
  const [entryUrl, setEntryUrl] = useState(''); // DSH 入口 URL（含 ?token=），用于重新连接
  const [connecting, setConnecting] = useState(false);
  const waitRef = useRef(null); // 正在进行的 /sessions/:id/wait 请求（AbortController）
  const selectedIdRef = useRef(null);
  const nextSinceSeqRef = useRef(0);
  selectedIdRef.current = selectedId;
  nextSinceSeqRef.current = nextSinceSeq;
  const [collapsedWs, setCollapsedWs] = useState({}); // 折叠的工作区组：{ [cwd]: true }，默认展开最近活跃的前 2 组
  // ===== 模型选择器（t8 任务 B；接口契约见 t7） =====
  const [modelInfo, setModelInfo] = useState(null); // { current:{provider,model,reasoningEffort}, models:[...] }
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [modelError, setModelError] = useState(null);

  const selectedSession = sessions.find(s => s.id === selectedId);
  const chatMessages = toChatMessages(events);

  // 拉取当前会话的模型列表与在用模型（打开会话/切会话时调用；失败静默，不阻塞聊天）
  const loadModels = async (sessionId) => {
    if (!sessionId) return;
    try {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/models`);
      const data = await res.json();
      if (selectedIdRef.current === sessionId && data.ok) {
        setModelInfo({ current: data.current || null, models: data.models || [] });
      }
    } catch (e) { /* 后端未就绪或网络错误：不显示选择器 */ }
  };

  // 切换模型：POST {provider,model,reasoningEffort} → {ok,accepted}
  const switchModel = async (m) => {
    if (!selectedId || modelSwitching) return;
    setModelSwitching(true);
    setModelError(null);
    try {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(selectedId)}/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: m.provider, model: m.model, reasoningEffort: m.reasoningEffort }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        // 以服务端回读为准；失败兜底本地更新显示
        setModelInfo(prev => prev ? { ...prev, current: { provider: m.provider, model: m.model, reasoningEffort: m.reasoningEffort } } : prev);
        loadModels(selectedId);
      } else {
        setModelError((data && data.message) || '模型切换失败');
      }
    } catch (e) {
      setModelError('模型切换失败：' + e.message);
    } finally {
      setModelSwitching(false);
      setModelMenuOpen(false);
    }
  };

  // 模型显示名：label 优先，否则 model；带推理档位后缀
  const modelLabel = (m) => {
    if (!m) return '';
    const name = m.label || m.model || '默认';
    return m.reasoningEffort ? `${name} · ${m.reasoningEffort}` : name;
  };

  // 拉取控制端口 DSH 连接状态（设置页展示；失败按未连接处理）
  const loadDshStatus = async () => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(`${API_BASE}/dsh/status`, { signal: ctrl.signal });
      clearTimeout(timer);
      const data = await res.json();
      setDshConnected(data.ok ? !!(data.connected && !data.authStale) : false);
    } catch (e) {
      setDshConnected(false);
    }
  };

  // 粘贴 DSH 入口 URL（含 ?token=）重新建立控制端口连接
  const connectDsh = async () => {
    const url = entryUrl.trim();
    if (!url || connecting) return;
    setConnecting(true);
    try {
      const res = await fetch(`${API_BASE}/dsh/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        setDshConnected(true);
        setSendError(null);
        setScanStatus(`已连接 DSH（端口 ${data.dshPort}），30 天内免重连`);
        setEntryUrl('');
      } else {
        setScanStatus(`连接失败：${(data && data.message) || 'DSH 返回了错误'}`);
      }
    } catch (e) {
      setScanStatus('连接失败：无法访问后端服务（' + e.message + '）');
    } finally {
      setConnecting(false);
    }
  };

  // 停止等待回复（清空 pending，中断进行中的 wait 请求）
  const stopWaiting = () => {
    setPending(null);
    if (waitRef.current) {
      try { waitRef.current.abort(); } catch (e) { /* ignore */ }
      waitRef.current = null;
    }
  };

  // 发送后等待回复：SSE 文件推送是主路径，这里用长轮询 /sessions/:id/wait 兜底
  // 拿到"本轮结束"信号（idle / input-required）或超时后收尾，再补拉一次新事件
  const waitForReply = async (sessionId, sinceSeq) => {
    const startedAt = Date.now();
    const TIMEOUT_MS = 90000; // 客户端总上限；单次 wait 55s，必要时续期
    const ctrl = new AbortController();
    waitRef.current = ctrl;
    try {
      while (Date.now() - startedAt < TIMEOUT_MS) {
        if (selectedIdRef.current !== sessionId) break; // 已切走会话
        const remain = Math.min(TIMEOUT_MS - (Date.now() - startedAt), 50000);
        const url = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/wait?timeoutMs=${remain}&afterSeq=${sinceSeq}`;
        let data;
        try {
          const res = await fetch(url, { signal: ctrl.signal });
          data = await res.json();
        } catch (e) {
          if (ctrl.signal.aborted) break;
          // 网络抖动/服务重启：退避 3s 再试，退避期间被中止则退出
          await new Promise(r => setTimeout(r, 3000));
          if (ctrl.signal.aborted || selectedIdRef.current !== sessionId) break;
          continue;
        }
        if (ctrl.signal.aborted) break;
        if (data.ok) {
          if (data.reason === 'idle' || data.reason === 'input-required') {
            // 本轮结束（或 DSH 在等输入）：补拉新事件后收尾
            await loadEvents(sessionId, nextSinceSeqRef.current);
            break;
          }
          // reason === 'timeout'：续期继续等
        }
        // wait 出错（如连接失效）：由 SSE dsh-auth-stale 事件兜底提示，这里直接收尾
        if (!data.ok) break;
      }
    } finally {
      if (waitRef.current === ctrl) waitRef.current = null;
      if (selectedIdRef.current === sessionId) setPending(null);
    }
  };

  // 发送消息到当前会话：POST /api/sessions/:id/message（sidecar 转发 DSH session/prompt）
  const sendMessage = async () => {
    const text = inputText.trim();
    if (!text || !selectedId || sending) return;
    setSending(true);
    setSendError(null);
    const sessionId = selectedId;
    try {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      let data;
      try { data = await res.json(); } catch (e) { data = null; }
      if (res.ok && data && data.ok) {
        setInputText('');
        setAutoScroll(true);
        // 发送气泡先由 SSE/补拉出现；这里进入"等回复"状态
        setPending({ sinceSeq: nextSinceSeqRef.current, startedAt: Date.now() });
        // 立即补拉一次新事件（用户消息落盘后 SSE 可能已错过）
        setTimeout(() => {
          if (selectedIdRef.current === sessionId) loadEvents(sessionId, nextSinceSeqRef.current);
        }, 800);
        // 长轮询兜底等回复（SSE 正常时只是双保险）
        waitForReply(sessionId, nextSinceSeqRef.current);
      } else {
        const hint = errorHint(data && data.code);
        setSendError({ ...hint, detail: (data && data.message) || '' });
        if (hint.reconnect) setDshConnected(false);
      }
    } catch (e) {
      setSendError({ text: '无法连接后端服务，请检查手机与电脑的网络', detail: e.message });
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
    loadDshStatus();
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
      // 连接失败时自动尝试重新扫描（仅原生 App）
      if (isNativeApp()) {
        autoRediscoverOnFailure();
      }
    } finally {
      setLoading(false);
    }
  };

  // 连接失败时自动重新扫描服务器（解决换 WiFi 后找不到电脑的问题）
  const autoRediscoverOnFailure = async () => {
    if (!isNativeApp()) return;
    setAutoSearching(true);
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

    // 先试已保存地址
    const saved = getSavedApiBase();
    if (saved) {
      const m = saved.match(/\/\/([^:/]+)/);
      if (m) {
        const host = await probeHost(m[1]);
        if (host) {
          found.push(`http://${host}:3822`);
        }
      }
    }

    // 扫描常见网段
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

    setAutoSearching(false);
    const candidates = Array.from(new Set([...found, ...scanHits]));
    if (candidates.length > 0) {
      // 找到新地址，自动切换并重试
      const newBase = candidates[0];
      saveApiBase(newBase); // 会触发 window.location.reload()
    } else {
      setError('无法找到电脑上的服务，请确认电脑已开机且 sidecar 正在运行');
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
    setSendError(null);
    setModelInfo(null);
    setModelMenuOpen(false);
    setModelError(null);
    stopWaiting();
    setupSSE(id);
    loadModels(id);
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
        // 控制端口连接失效广播（sidecar dsh-rpc.js markStale）：提示重新粘贴入口 URL
        if (data && (data.code === 'dsh-auth-stale' || data.type === 'dsh-auth-stale')) {
          setDshConnected(false);
          setSendError({ ...errorHint('dsh-auth-stale'), detail: data.message || '' });
          return;
        }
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
      loadModels(selectedId); // 模型选择器（t8 任务 B）：后端未就绪时静默不显示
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

  // 会话列表过滤：先滤掉 Agent 子会话噪音/临时目录，再按搜索词过滤
  const filteredSessions = sessions.filter(s => {
    if (!isVisibleSession(s)) return false;
    if (!searchText.trim()) return true;
    const q = searchText.trim().toLowerCase();
    return (s.title && s.title.toLowerCase().includes(q)) ||
           (s.id && s.id.toLowerCase().includes(q)) ||
           (s.cwd && s.cwd.toLowerCase().includes(q)) ||
           (s.currentProgress && s.currentProgress.toLowerCase().includes(q));
  });

  // 按工作区（cwd）分组；搜索时自动全展开便于浏览结果
  const wsGroups = groupSessionsByWorkspace(filteredSessions);
  const searching = !!searchText.trim();
  // 默认：前 2 组展开；"未分组"杂项组（无 cwd）超过 20 条时强制折叠
  const isCollapsed = (key, idx, group) => {
    if (searching) return false;
    if (key === '__none__' && group && group.items.length > 20) return true;
    return key in collapsedWs ? collapsedWs[key] : idx >= 2;
  };
  // 点击切换：当前折叠→展开（记 false）；当前展开→折叠（记 true；默认展开组也要能显式折叠）
  const toggleWs = (key, idx, group) => setCollapsedWs(prev => ({ ...prev, [key]: !isCollapsed(key, idx, group) }));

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
          {/* 模型选择器（t8 任务 B）：后端未就绪时 modelInfo=null，整体不渲染 */}
          {modelInfo && modelInfo.models.length > 0 && (
            <button className="model-chip" disabled={modelSwitching} onClick={() => setModelMenuOpen(v => !v)} title="切换模型">
              {modelSwitching ? (
                <span className="spinner" style={{ width: 12, height: 12 }}></span>
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l2.4 4.8L20 8l-4 3.9.9 5.6-4.9-2.6-4.9 2.6.9-5.6L4 8l5.6-1.2z"/></svg>
              )}
              <span className="model-chip-name">{modelLabel(modelInfo.current) || '默认模型'}</span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6"/></svg>
            </button>
          )}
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
              wsGroups.map((g, gi) => {
                const collapsed = isCollapsed(g.key, gi, g);
                return (
                  <div key={g.key} className="ws-group">
                    <div className="ws-header" onClick={() => toggleWs(g.key, gi, g)} title={g.cwd || undefined}>
                      <svg className={`ws-arrow ${collapsed ? '' : 'open'}`} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
                      <span className="ws-name">{g.name}</span>
                      <span className="ws-meta">{g.items.length} 个会话 · {fmtTime(g.latest)}</span>
                    </div>
                    {!collapsed && g.items.map((s) => {
                      const ts = s.updatedAt || s.lastEventTime || s.createdAt || 0;
                      return (
                        <div key={s.id} className="session-row" onClick={() => selectSession(s.id)}>
                          <div className={`session-avatar ${s.cardStatus || 'idle'}`}>
                            {(s.id || '??').replace('session-', '').slice(0, 2).toUpperCase()}
                          </div>
                          <div className="session-row-body">
                            <div className="session-row-top">
                              <span className="session-row-title" title={s.title || s.id}>
                                {displayTitle(s)}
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
                    })}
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
            {sendError && (
              <div className="conn-error" style={{ margin: '16px' }}>
                <div>{sendError.text}</div>
                {sendError.detail && <div className="conn-error-sub">{sendError.detail}</div>}
                <div className="conn-error-actions">
                  {sendError.reconnect ? (
                    <button className="pill-btn primary" onClick={openSettings}>去连接 DSH</button>
                  ) : (
                    <button className="pill-btn primary" onClick={() => setSendError(null)}>知道了</button>
                  )}
                </div>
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
            {pending && (
              <div className="waiting-hint">
                <span className="spinner" style={{ width: 14, height: 14 }}></span>
                DSH 正在处理，等待回复…
              </div>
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
          {/* 模型选择弹出层（t8 任务 B） */}
          {modelMenuOpen && modelInfo && (
            <div className="model-overlay" onClick={() => setModelMenuOpen(false)}>
              <div className="model-menu" onClick={(e) => e.stopPropagation()}>
                <div className="model-menu-title">选择模型{modelSwitching && <span className="spinner" style={{ width: 12, height: 12, marginLeft: 8 }}></span>}</div>
                {modelError && <div className="model-menu-error">{modelError}</div>}
                <div className="model-menu-list">
                  {modelInfo.models.map((m) => {
                    const cur = modelInfo.current && modelInfo.current.provider === m.provider && modelInfo.current.model === m.model;
                    return (
                      <div key={`${m.provider}/${m.model}`} className={`model-item ${cur ? 'current' : ''}`} onClick={() => { if (!cur && !modelSwitching) switchModel(m); }}>
                        <div className="model-item-main">
                          <span className="model-item-name">{m.label || m.model}</span>
                          {m.reasoningEffort && <span className="model-item-effort">{m.reasoningEffort}</span>}
                        </div>
                        <span className="model-item-provider">{m.provider}</span>
                        {cur && (
                          <svg className="model-item-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 服务器设置弹窗 */}
      {showSettings && (
        <div className="settings-overlay" onClick={() => setShowSettings(false)}>
          <div className="settings-dialog" onClick={(e) => e.stopPropagation()}>
            <h3>服务器设置</h3>
            {/* 控制端口：DSH 连接状态 + 重新连接（粘贴入口 URL） */}
            <div className="dsh-connect-panel">
              <div className="dsh-connect-row">
                <span>DSH 控制端口</span>
                <span className={`dsh-conn-badge ${dshConnected == null ? 'unknown' : dshConnected ? 'on' : 'off'}`}>
                  {dshConnected == null ? '查询中…' : dshConnected ? '已连接' : '未连接'}
                </span>
                <button className="pill-btn" style={{ marginLeft: 'auto', padding: '3px 10px', fontSize: 12 }} onClick={loadDshStatus}>刷新</button>
              </div>
              {!dshConnected && (
                <>
                  <input
                    type="text"
                    className="settings-input"
                    style={{ marginTop: 8 }}
                    placeholder="粘贴 DSH 入口 URL（含 ?token=…）"
                    value={entryUrl}
                    onChange={(e) => setEntryUrl(e.target.value)}
                  />
                  <div className="settings-hint" style={{ margin: '4px 0 0' }}>正常情况下电脑端会自动连接；仅当连接失效时才需要手动粘贴。</div>
                  <div className="settings-actions">
                    <button className="pill-btn primary" disabled={!entryUrl.trim() || connecting} onClick={connectDsh}>
                      {connecting ? '连接中…' : '连接 DSH'}
                    </button>
                  </div>
                </>
              )}
            </div>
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
