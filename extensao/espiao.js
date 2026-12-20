// Roda dentro da página da Neoenergia. Quando você baixa ou visualiza um PDF pelo próprio site,
// anota o endereço e os parâmetros que o site usou, para a extensão repetir igual depois.
(() => {
  function anotar(url) {
    try {
      const u = new URL(String(url), location.href);
      const m = u.pathname.match(/\/servicos\/faturas\/([^/]+)\/pdf$/);
      if (m) {
        window.postMessage({
          origem: 'cosern-espiao', tipo: 'MODELO_PDF',
          caminho: u.pathname, id: decodeURIComponent(m[1]), parametros: Object.fromEntries(u.searchParams),
        }, location.origin);
      }
    } catch (e) { /* ignora */ }
  }
  const abrir = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (metodo, url) {
    anotar(url);
    return abrir.apply(this, arguments);
  };
  const buscar = window.fetch;
  window.fetch = function (entrada) {
    anotar(entrada && entrada.url ? entrada.url : entrada);
    return buscar.apply(this, arguments);
  };
})();
