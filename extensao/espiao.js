// Roda dentro da página da Neoenergia. Quando você baixa um PDF pelo próprio site,
// anota quais parâmetros o site usou, para a extensão repetir igual depois.
(() => {
  const original = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (metodo, url) {
    try {
      const u = new URL(url, location.href);
      if (/\/servicos\/faturas\/[^/]+\/pdf$/.test(u.pathname)) {
        window.postMessage({ origem: 'cosern-espiao', tipo: 'MODELO_PDF', parametros: Object.fromEntries(u.searchParams) }, location.origin);
      }
    } catch (e) { /* ignora */ }
    return original.apply(this, arguments);
  };
})();
