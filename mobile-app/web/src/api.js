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
