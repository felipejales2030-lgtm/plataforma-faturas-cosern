// Ponte entre a página da plataforma e a extensão.
window.addEventListener('message', (ev) => {
  if (ev.source !== window || !ev.data || ev.data.origem !== 'cosern-plataforma') return;
  const msg = ev.data;
  if (msg.tipo === 'PING') {
    window.postMessage({ origem: 'cosern-extensao', tipo: 'PONG', versao: chrome.runtime.getManifest().version }, location.origin);
    return;
  }
  chrome.runtime.sendMessage({ de: 'plataforma', ...msg });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.paraPlataforma) {
    const { paraPlataforma, ...resto } = msg;
    window.postMessage({ origem: 'cosern-extensao', ...resto }, location.origin);
  }
});
