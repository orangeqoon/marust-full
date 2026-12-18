const { ipcRenderer } = require('electron');
const settings = { version: 2, sites: ['youtube'], immediate: false, clipboardEnabled: false, targets: { youtube: { video: 'live', videoId: '' }, niconico: { video: 'live', videoId: '' } } };
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGo0AAAAASUVORK5CYII=';
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'marust:call') return;
  ipcRenderer.send('thumbnail-smoke-call', msg.method);
  let result = { ok: true };
  if (msg.method === 'thumbnail.status') result = { ok: true, mode: 'live', configured: true, settings, jobs: [], watcher: { running: false }, pendingFile: '' };
  if (msg.method === 'thumbnail.importBegin') result = { ok: true, importId: 'smoke-import' };
  if (msg.method === 'thumbnail.importCommit') result = { ok: true, file: 'smoke-image.png' };
  if (msg.method === 'thumbnail.check') result = { ok: true, width: 1, height: 1, bytes: 68 };
  if (msg.method === 'thumbnail.preview') result = { ok: true, width: 1280, height: 720, bytes: 68, previewDataUrl: pixel };
  window.postMessage({ type: 'marust:result', id: msg.id, result }, '*');
});
