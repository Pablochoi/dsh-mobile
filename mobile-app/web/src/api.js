// API base URL: relative /api in browser dev, absolute in Capacitor
export function getApiBase() {
  if (typeof window !== 'undefined' && window.Capacitor) {
    let override = window.__DSH_API_BASE__ || null;
    if (!override) {
      try {
        const ls = window.localStorage;
        if (ls) override = ls.getItem('dsh_api_base');
      } catch (e) {
        // ignore
      }
    }
    if (override) return override.replace(/\/$/, '') + '/api';
    return 'http://192.168.111.18:3822/api';
  }
  return '/api';
}
