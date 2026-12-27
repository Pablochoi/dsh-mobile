import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import './index.css';

// 键盘/视口高度兜底：Android WebView 软键盘弹起时 100dvh 可能不随之收缩，
// input-bar 会被键盘盖住。监听 visualViewport，把实际可视高度写进 --app-height，
// .app 优先用它，回退 100dvh。
(function setupViewportHeight() {
  function setHeight() {
    const h = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    document.documentElement.style.setProperty('--app-height', h + 'px');
  }
  setHeight();
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', setHeight);
    window.visualViewport.addEventListener('scroll', setHeight);
  }
  window.addEventListener('resize', setHeight);
})();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
