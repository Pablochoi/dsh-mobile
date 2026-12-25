import { useState, useEffect, useRef } from 'react';
import { getApiBase } from './api.js';

const API_BASE = getApiBase();

function App() {
  const [sessions, setSessions] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [events, setEvents] = useState([]);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [view, setView] = useState('list'); // 'list' | 'detail'
  const [nextSinceSeq, setNextSinceSeq] = useState(0);
  const [totalSeq, setTotalSeq] = useState(0);
  const eventListRef = useRef(null);
  const sseRef = useRef(null);

  // 加载会话列表
  const loadSessions = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/sessions`);
      const data = await res.json();
      if (data.ok) {
        setSessions(data.sessions || []);
        // 如果没有选中会话且列表非空，选中第一个
        if (!selectedId && data.sessions && data.sessions.length > 0) {
          setSelectedId(data.sessions[0].id);
        }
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
    try {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/events?sinceSeq=${sinceSeq}`);
      const data = await res.json();
      if (data.ok) {
        setEvents(data.events || []);
        setTotalSeq(data.totalSeq || 0);
        setNextSinceSeq(data.sinceSeq + (data.returned || 0));
        setStatus(data.status || null);
      } else {
        setError(data.error || '加载事件失败');
      }
    } catch (e) {
      setError('加载事件失败：' + e.message);
    }
  };

  // 加载会话状态
  const loadStatus = async (sessionId) => {
    try {
      const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/status`);
      const data = await res.json();
      if (data.ok) {
        setStatus({ cardStatus: data.cardStatus, status: data.status, lastEventTime: data.lastEventTime, errors: data.errors });
      }
    } catch (e) {
      // 状态接口失败不影响主流程
    }
  };

  // 选择会话
  const selectSession = (id) => {
    setSelectedId(id);
    setEvents([]);
    setTotalSeq(0);
    setNextSinceSeq(0);
    loadEvents(id, 0);
    loadStatus(id);
    // 重新建立 SSE 连接（过滤该会话）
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

    es.onopen = () => {
      // 连接打开，snapshot 会在 onmessage 里到达
    };

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.ok === false) return;
        // 更新会话列表（来自 snapshot 或 session-changed 推送）
        if (data.id && data.cardStatus !== undefined) {
          // 单个会话的快照/变更推送
          setSessions(prev => {
            const idx = prev.findIndex(s => s.id === data.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { ...next[idx], ...data };
              return next;
            }
            return [...prev, data];
          });
          if (selectedId === data.id) {
            setStatus({ cardStatus: data.cardStatus, status: data.status, lastEventTime: data.lastEventTime, errors: data.errors });
          }
        }
      } catch (err) {
        // 忽略非 JSON 消息（心跳等）
      }
    };

    // SSE 服务端发送的 event: snapshot / session-changed 会走 onmessage（浏览器默认）
    // 如果服务端指定了 event 类型，可用 addEventListener 监听
    es.addEventListener('snapshot', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.id) {
          setSessions(prev => {
            const idx = prev.findIndex(s => s.id === data.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { ...next[idx], ...data };
              return next;
            }
            return [...prev, data];
          });
          if (selectedId === data.id) {
            setStatus({ cardStatus: data.cardStatus, status: data.status, lastEventTime: data.lastEventTime, errors: data.errors });
          }
        }
      } catch (err) { /* ignore */ }
    });

    es.addEventListener('session-changed', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.id) {
          setSessions(prev => {
            const idx = prev.findIndex(s => s.id === data.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { ...next[idx], cardStatus: data.cardStatus, status: data.status, lastEventTime: data.lastEventTime, eventCount: data.eventCount };
              return next;
            }
            return [...prev, data];
          });
          if (selectedId === data.id) {
            setStatus({ cardStatus: data.cardStatus, status: data.status, lastEventTime: data.lastEventTime, errors: data.errors });
            // 增量拉取新事件
            loadEvents(selectedId, nextSinceSeq);
          }
        }
      } catch (err) { /* ignore */ }
    });

    es.onerror = () => {
      // SSE 断开后浏览器会自动重连，这里不主动关闭
    };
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
      loadStatus(selectedId);
    }
    return () => {
      if (sseRef.current) {
        try { sseRef.current.close(); } catch (e) { /* ignore */ }
      }
    };
  }, [selectedId]);

  // 滚动到底部
  useEffect(() => {
    if (eventListRef.current) {
      eventListRef.current.scrollTop = eventListRef.current.scrollHeight;
    }
  }, [events]);

  const typeLabel = (type) => {
    const labels = {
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
    return labels[type] || type;
  };

  const statusColor = (s) => {
    switch (s) {
      case 'idle': return '#94a3b8';
      case 'running': return '#38bdf8';
      case 'waiting-approval': return '#fbbf24';
      case 'aborted': return '#f87171';
      default: return '#94a3b8';
    }
  };

  const selectedSession = sessions.find(s => s.id === selectedId);

  return (
    <div className={`app view-${view}`}>
      {/* 侧边栏：会话列表 */}
      <aside className="sidebar">
        <div className="sidebar-header">
          <span className="dot"></span>
          <h1>DSH 会话</h1>
        </div>
        <div className="search-box">
          <input
            type="text"
            placeholder="搜索会话 ID..."
            autoComplete="off"
          />
        </div>
        <div className="sessions-list">
          {loading ? (
            <div className="empty-state"><span className="spinner"></span> 加载中...</div>
          ) : sessions.length === 0 && error ? (
            <div className="empty-state error-state">
              <div>加载失败：{error}</div>
              <div className="empty-hint">请确认后端已启动且手机与电脑在同一局域网</div>
              <button className="retry-btn" onClick={loadSessions}>重试</button>
            </div>
          ) : sessions.length === 0 ? (
            <div className="empty-state">暂无会话</div>
          ) : (
            sessions.map(s => (
              <div
                key={s.id}
                className={`session-item ${selectedId === s.id ? 'selected' : ''} ${s.cardStatus === 'running' ? 'active' : ''}`}
                onClick={() => selectSession(s.id)}
              >
                <div className="session-avatar">{s.id.slice(0, 2).toUpperCase()}</div>
                <div className="session-info">
                  <div className="session-id" title={s.id}>{s.id}</div>
                  <div className="session-meta">
                    {s.eventCount != null ? `事件 ${s.eventCount}条` : ''}
                    {s.cwd ? ` · ${s.cwd}` : ''}
                  </div>
                  <div className="session-progress" title={s.currentProgress || ''}>{s.currentProgress || '暂无事件'}</div>
                </div>
                <div className={`session-badge ${s.cardStatus || 'idle'}`}>{s.cardStatus || 'idle'}</div>
              </div>
            ))
          )}
        </div>
      </aside>

      {/* 主内容区 */}
      <div className="main">
        <header className="main-header">
          <div className="session-selector">
            <button className="back-btn" onClick={() => setView('list')}>← 返回列表</button>
            <select
              value={selectedId || ''}
              onChange={(e) => {
                if (e.target.value) selectSession(e.target.value);
              }}
            >
              <option value="">选择会话</option>
              {sessions.map(s => (
                <option key={s.id} value={s.id}>{s.id}</option>
              ))}
            </select>
            <button className="refresh-btn" onClick={() => {
              if (selectedId) { loadEvents(selectedId, 0); loadStatus(selectedId); }
              else { loadSessions(); }
            }}>
              刷新
            </button>
          </div>
          {error && <div className="error-banner">后端连接失败：{error}</div>}
        </header>

        <div className="content">
          {!selectedId ? (
            <div className="no-session">请从左侧选择一个会话查看详情</div>
          ) : (
            <>
              <div className="status-bar">
                <div className={`status-dot ${(selectedSession?.cardStatus || status?.cardStatus || 'idle')}`}></div>
                <span className="status-text">
                  {selectedSession?.cardStatus || status?.cardStatus || '未知'}
                  {status?.errors ? ` · 有错误` : ''}
                </span>
                <span className="status-meta">
                  最后事件时间：{status?.lastEventTime != null ? new Date(status.lastEventTime).toLocaleString() : '-'}
                </span>
              </div>

              <div className="detail-panel">
                <div className="detail-row">
                  <span className="detail-label">会话 ID</span>
                  <span className="detail-value" title={selectedId}>{selectedId}</span>
                </div>
                <div className="detail-row">
                  <span className="detail-label">状态</span>
                  <span className="detail-value" style={{ color: statusColor(selectedSession?.cardStatus || status?.cardStatus || 'idle') }}>
                    {selectedSession?.cardStatus || status?.cardStatus || '未知'}
                  </span>
                </div>
                <div className="detail-row">
                  <span className="detail-label">事件总数</span>
                  <span className="detail-value">{selectedSession?.eventCount ?? totalSeq}</span>
                </div>
                <div className="detail-row">
                  <span className="detail-label">最后事件时间</span>
                  <span className="detail-value">{status?.lastEventTime != null ? new Date(status.lastEventTime).toLocaleString() : '-'}</span>
                </div>
                <div className="detail-row">
                  <span className="detail-label">工作目录</span>
                  <span className="detail-value" title={selectedSession?.cwd || '-'}>{selectedSession?.cwd || '-'}</span>
                </div>
                <div className="detail-row">
                  <span className="detail-label">Agent 预设</span>
                  <span className="detail-value">{selectedSession?.agentPreset || '-'}</span>
                </div>
              </div>

              <div className="events-panel">
                <div className="events-panel-header">
                  <h3>事件流</h3>
                  <span className="event-count">共 {totalSeq} 条，当前显示 {events.length} 条</span>
                </div>
                <div className="events-list" ref={eventListRef}>
                  {events.map((ev, i) => (
                    <div key={ev.seq != null ? ev.seq : i} className={`event-item type-${ev.type.replace(/\//g, '-')}`}>
                      <div className="event-type">{typeLabel(ev.type)}</div>
                      <div className="event-body">
                        {typeof ev.message === 'string' ? ev.message :
                         typeof ev.text === 'string' ? ev.text :
                         typeof ev.content === 'string' ? ev.content :
                         JSON.stringify(ev, null, 2)}
                      </div>
                      <div className="event-seq">seq: {ev.seq != null ? ev.seq : i}</div>
                      <div className="event-raw">{JSON.stringify(ev, null, 2)}</div>
                    </div>
                  ))}
                  {events.length === 0 && (
                    <div className="event-item" style={{ borderLeftColor: 'transparent', background: 'transparent' }}>
                      <div className="event-type">空</div>
                      <div className="event-body">暂无事件</div>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default App;
