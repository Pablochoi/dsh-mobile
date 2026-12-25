// API base URL: relative /api in browser dev, absolute in Capacitor
// 持久化地址：设置页写入 localStorage('dsh_api_base') 后重启 App 仍生效
const API_BASE_KEY = 'dsh_api_base';

export function getApiBase() {
  if (typeof window !== 'undefined' && window.Capacitor) {
    let override = window.__DSH_API_BASE__ || null;
    if (!override) {
      try {
        const ls = window.localStorage;
        if (ls) override = ls.getItem(API_BASE_KEY);
      } catch (e) {
        // ignore
      }
    }
    if (override) return override.replace(/\/$/, '') + '/api';
    return 'http://192.168.111.18:3822/api';
  }
  return '/api';
}

// 读取当前保存的服务器地址（无则返回空串）
export function getSavedApiBase() {
  try {
    const ls = window.localStorage;
    return ls ? (ls.getItem(API_BASE_KEY) || '') : '';
  } catch (e) {
    return '';
  }
}

// 保存服务器地址并立即生效（刷新页面重新初始化）
export function saveApiBase(url) {
  try {
    const ls = window.localStorage;
    if (ls) {
      if (url) ls.setItem(API_BASE_KEY, url.replace(/\/$/, ''));
      else ls.removeItem(API_BASE_KEY);
    }
  } catch (e) {
    // ignore
  }
  window.location.reload();
}

// 检测当前是否在 Capacitor 原生环境
export function isNativeApp() {
  return typeof window !== 'undefined' && !!window.Capacitor;
}

// 把任意 host 归一化为可探测的局域网 IP 列表
// 输入 Tailscale 100.x / IPv6 / hostname / IP，输出探测候选
export function expandProbes(rawUrl) {
  let host = rawUrl.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  // 去端口
  host = host.replace(/:\d+$/, '');
  const probes = new Set();
  const add = (h) => { if (h && !/^\s*$/.test(h)) probes.add(h); };
  // IPv4 直接用
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    add(host);
    add(host.replace(/\.\d{1,3}$/, '.1'));
    add(host.replace(/\.\d{1,3}$/, '.188'));
    add(host.replace(/\.\d{1,3}$/, '.255'));
  } else if (/^100\./.test(host)) {
    // Tailscale：直接探测
    add(host);
  } else {
    // hostname / mDNS：先试自身，再试常见网段
    add(host);
    ['192.168.0.', '192.168.1.', '192.168.31.', '192.168.100.', '192.168.110.', '192.168.111.', '10.0.0.'].forEach(p => {
      add(p + '1');
    });
  }
  return Array.from(probes);
}

// 动态加载 Capacitor 原生 API（避免浏览器环境报错）
let capModulesPromise = null;
export function loadCapacitorModules() {
  if (!capModulesPromise) {
    capModulesPromise = Promise.all([
      import('@capacitor/camera'),
      import('@capacitor/preferences'),
    ]);
  }
  return capModulesPromise;
}
