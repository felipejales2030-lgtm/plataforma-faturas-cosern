// Roda no site da Neoenergia (Agência Virtual).
// 1) preenche o CPF/CNPJ  2) espera você entrar  3) puxa unidades e faturas  4) baixa PDFs quando pedido.
const API = 'https://apineprd.neoenergia.com';
const DISTRIBUIDORA = 'COSERN';
const soDigitos = (s) => String(s || '').replace(/\D/g, '');
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const enviar = (msg) => chrome.runtime.sendMessage({ de: 'neoenergia', ...msg });

let tarefa = null;

// ---------- Aviso na tela ----------
function aviso(texto, cor = '#00873e') {
  let el = document.getElementById('faturas-cosern-aviso');
  if (!el) {
    el = document.createElement('div');
    el.id = 'faturas-cosern-aviso';
    el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:12px 16px;color:#fff;font:600 15px system-ui,sans-serif;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.25)';
    document.documentElement.appendChild(el);
  }
  el.style.background = cor;
  el.textContent = 'Faturas Cosern: ' + texto;
}
function status(texto) {
  enviar({ tipo: 'STATUS', texto });
}

// ---------- Sessão do site ----------
function tokenAtual() {
  let t = localStorage.getItem('token');
  if (t && t.startsWith('"')) {
    try { t = JSON.parse(t); } catch (e) { /* ignora */ }
  }
  if (!t || typeof t !== 'string' || !t.startsWith('ey')) return null;
  try {
    const dados = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (dados.exp && dados.exp * 1000 < Date.now()) return null;
    return { token: t, documento: soDigitos(dados.sub) };
  } catch (e) {
    return null;
  }
}

function protocolo() {
  const p = sessionStorage.getItem('protocolo');
  if (!p) return '123';
  try {
    const j = JSON.parse(p);
    return String(j.protocoloSalesforceStr || j.protocolo || j) || '123';
  } catch (e) {
    return p;
  }
}

async function chamar(caminho, parametros, token) {
  const url = `${API}${caminho}?${new URLSearchParams(parametros)}`;
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`o site respondeu ${r.status}`);
  return r;
}

// ---------- Preencher CPF ----------
function campoDocumento() {
  const campos = [...document.querySelectorAll('input')].filter((i) => i.offsetParent !== null && i.type !== 'password' && i.type !== 'hidden');
  return campos.find((i) => /cpf|cnpj|documento|usu[aá]rio|login/i.test([i.placeholder, i.name, i.id, i.getAttribute('formcontrolname'), i.getAttribute('aria-label')].join(' '))) || null;
}

function digitar(campo, valor) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  campo.focus();
  setter.call(campo, valor);
  campo.dispatchEvent(new Event('input', { bubbles: true }));
  campo.dispatchEvent(new Event('change', { bubbles: true }));
  campo.dispatchEvent(new Event('blur', { bubbles: true }));
}

async function preencherDocumento() {
  for (let i = 0; i < 120 && tarefa.fase === 'aguardando'; i++) {
    const campo = campoDocumento();
    if (campo && soDigitos(campo.value) !== tarefa.login.documento) {
      digitar(campo, tarefa.login.documento);
      const senha = document.querySelector('input[type=password]');
      if (senha) senha.focus();
      aviso(`CPF/CNPJ de "${tarefa.login.nome}" preenchido. Digite a senha e clique em Entrar.`);
    }
    if (tokenAtual()) return;
    await esperar(1000);
  }
}

// ---------- Puxar unidades e faturas ----------
async function sincronizar(sessao) {
  const { token, documento } = sessao;
  aviso('Login feito! Puxando unidades e faturas… não feche esta aba.');
  status('Login feito. Buscando as unidades consumidoras…');

  const r = await chamar(`/imoveis/1.1.0/clientes/${documento}/ucs`, {
    documento, canalSolicitante: 'AGR', distribuidora: DISTRIBUIDORA, usuario: 'WSO2_CONEXAO',
    indMaisUcs: 'X', protocolo: protocolo(), opcaoSSOS: 'S', tipoPerfil: '1',
  }, token);
  const unidades = ((await r.json()).ucs || []);
  status(`${unidades.length} unidades encontradas. Buscando as faturas de cada uma…`);

  const faturas = {};
  let n = 0;
  for (const u of unidades) {
    n++;
    aviso(`Puxando faturas: unidade ${n} de ${unidades.length}…`);
    try {
      const rf = await chamar('/multilogin/2.0.0/servicos/faturas/ucs/faturas', {
        codigo: u.uc, documento, canalSolicitante: 'AGR', usuario: 'WSO2_CONEXAO', protocolo: protocolo(),
        tipificacao: '', byPassActiv: 'X', documentoSolicitante: documento, documentoCliente: documento,
        distribuidora: DISTRIBUIDORA, tipoPerfil: '1',
      }, token);
      faturas[soDigitos(u.uc)] = (await rf.json()).faturas || [];
    } catch (e) {
      status(`Não consegui as faturas da unidade ${u.uc}: ${e.message}`);
      faturas[soDigitos(u.uc)] = [];
    }
    await esperar(400);
  }

  // Guarda as faturas como vieram do site, para montar o pedido do PDF igual ao site faz.
  const { faturasBrutas = {} } = await chrome.storage.local.get('faturasBrutas');
  for (const [uc, lista] of Object.entries(faturas)) {
    for (const f of lista) if (f.numeroFatura) faturasBrutas[String(f.numeroFatura)] = { ...f, uc_codigo: uc };
  }
  await chrome.storage.local.set({ faturasBrutas });

  enviar({ tipo: 'DADOS', unidades, faturas });
  await enviar({ tipo: 'FASE', fase: 'pronto' });
  tarefa.fase = 'pronto';
  aviso('Pronto! Os dados foram para a plataforma. Deixe esta aba aberta se quiser baixar PDFs.');
}

// ---------- PDF ----------
// O "modelo" é aprendido quando você clica em Baixar/Visualizar uma fatura no próprio site:
// quais parâmetros são fixos e quais mudam conforme a fatura (e de qual campo da fatura vêm).
async function modeloPdf() {
  const { modeloPdf: m } = await chrome.storage.local.get('modeloPdf');
  return m && m.versao === 2 ? m : null;
}

const PARAM_SESSAO = ['protocolo', 'documento', 'documentoSolicitante', 'documentoCliente'];

async function aprenderModelo({ id, parametros }) {
  const { faturasBrutas = {} } = await chrome.storage.local.get('faturasBrutas');
  const lista = Object.values(faturasBrutas);
  const igual = (a, b) => a != null && b != null && String(a) !== '' && String(a) === String(b);
  // Qual fatura foi clicada e qual campo dela vai no endereço
  let fatura = null;
  let campoId = null;
  for (const f of lista) {
    const campo = Object.keys(f).find((k) => igual(f[k], id));
    if (campo) { fatura = f; campoId = campo; break; }
  }
  const fixos = {};
  const porCampo = {};
  for (const [k, v] of Object.entries(parametros)) {
    if (PARAM_SESSAO.includes(k)) continue;
    const campo = fatura && Object.keys(fatura).find((c) => igual(fatura[c], v) && String(v).length > 3);
    if (campo) porCampo[k] = campo;
    else fixos[k] = v;
  }
  const sessao = PARAM_SESSAO.filter((k) => k in parametros);
  await chrome.storage.local.set({ modeloPdf: { versao: 2, campoId: campoId || 'numeroFatura', fixos, porCampo, sessao } });
  status('Aprendi como o site da Cosern baixa o PDF. Vou tentar de novo as faturas que faltam.');
  enviar({ tipo: 'APRENDEU' });
}

window.addEventListener('message', (ev) => {
  if (ev.source === window && ev.data && ev.data.origem === 'cosern-espiao' && ev.data.tipo === 'MODELO_PDF') {
    aprenderModelo(ev.data).catch((e) => console.warn('[Faturas Cosern]', e));
  }
});

function acharBase64(obj, profundidade = 0) {
  if (typeof obj === 'string') return obj.startsWith('JVBER') ? obj : null;
  if (!obj || typeof obj !== 'object' || profundidade > 4) return null;
  for (const v of Object.values(obj)) {
    const achou = acharBase64(v, profundidade + 1);
    if (achou) return achou;
  }
  return null;
}

async function baixarPdf(item) {
  const sessao = tokenAtual();
  if (!sessao) return { ok: false, erro: 'o login na Cosern expirou. Aperte "Entrar e atualizar" de novo.' };
  const { token, documento } = sessao;
  const modelo = await modeloPdf();
  if (!modelo) {
    return {
      ok: false, semModelo: true,
      erro: 'a extensão ainda não sabe como o site entrega o PDF. No site da Cosern, abra qualquer fatura e clique em BAIXAR uma vez (mesmo que dê erro). Depois disso eu tento de novo sozinho.',
    };
  }
  const { faturasBrutas = {} } = await chrome.storage.local.get('faturasBrutas');
  const bruta = faturasBrutas[String(item.numero)] || {};
  const parametros = { ...modelo.fixos, codigo: item.uc };
  for (const [k, campo] of Object.entries(modelo.porCampo)) if (bruta[campo] != null) parametros[k] = bruta[campo];
  const valoresSessao = { protocolo: protocolo(), documento, documentoSolicitante: documento, documentoCliente: documento };
  for (const k of modelo.sessao) parametros[k] = valoresSessao[k];
  const id = bruta[modelo.campoId] || item.numero;
  try {
    const r = await chamar(`/multilogin/2.0.0/servicos/faturas/${encodeURIComponent(id)}/pdf`, parametros, token);
    const tipo = r.headers.get('content-type') || '';
    let base64;
    if (tipo.includes('pdf')) {
      const bytes = new Uint8Array(await r.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      base64 = btoa(bin);
    } else {
      base64 = acharBase64(await r.json());
    }
    if (!base64) throw new Error('o site não devolveu o PDF');
    return { ok: true, base64 };
  } catch (e) {
    // Com o jeito certo já aprendido, erro do site = fatura indisponível no canal digital
    const indisponivel = /respondeu 5\d\d|não devolveu/.test(e.message);
    return { ok: false, indisponivel, erro: 'a Cosern não liberou o PDF desta fatura (' + e.message + ')' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, responder) => {
  if (msg && msg.tipo === 'PDF') {
    baixarPdf(msg.item).then(responder);
    return true;
  }
  return false;
});

// ---------- Início ----------
let sincronizando = false;

async function tentarSincronizar() {
  const sessao = tokenAtual();
  if (!sessao || sincronizando) return false;
  // Pergunta se algum login da plataforma está esperando este CPF/CNPJ (em qualquer aba)
  const t = await enviar({ tipo: 'SESSAO', documento: sessao.documento });
  if (!t) {
    if (tarefa && tarefa.fase === 'aguardando') {
      aviso('Você entrou com outro CPF/CNPJ. Saia e entre com o login certo.', '#b3261e');
    }
    return false;
  }
  tarefa = t;
  if (tarefa.fase === 'pronto') return true;
  sincronizando = true;
  try {
    await sincronizar(sessao);
  } catch (e) {
    console.warn('[Faturas Cosern]', e);
    aviso('Erro ao puxar as faturas: ' + e.message, '#b3261e');
    status('Erro ao puxar as faturas: ' + e.message);
  } finally {
    sincronizando = false;
  }
  return true;
}

(async () => {
  tarefa = await enviar({ tipo: 'QUAL_TAREFA' });

  if (tarefa && tarefa.fase === 'limpar') {
    // Sai de qualquer login anterior para entrar no CPF certo
    localStorage.removeItem('token');
    localStorage.removeItem('tokenNeSe');
    sessionStorage.clear();
    await enviar({ tipo: 'FASE', fase: 'aguardando' });
    location.href = 'https://agenciavirtual.neoenergia.com/#/login';
    location.reload();
    return;
  }

  if (tarefa && tarefa.fase === 'aguardando') {
    aviso(`Clique em LOGIN, escolha Rio Grande do Norte se pedir, e entre com o CPF/CNPJ de "${tarefa.login.nome}".`);
    status('Site da Cosern aberto. Esperando você digitar a senha…');
    preencherDocumento();
  } else if (tarefa && tarefa.fase === 'pronto') {
    aviso('Pronto! Deixe esta aba aberta se quiser baixar PDFs pela plataforma.');
  }

  // Fica de olho: quando houver login no site, avisa a plataforma
  while (true) {
    if (await tentarSincronizar()) break;
    await esperar(2000);
  }
})();
