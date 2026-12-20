// Plataforma de faturas Cosern x Carregadores
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const real = (n) => (n === null || n === undefined || n === '' ? '' : Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const dataBR = (s) => (s ? s.slice(0, 10).split('-').reverse().join('/') : '');
const mesBR = (s) => {
  if (!s) return '';
  const [a, m] = s.split('-');
  const nomes = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  return `${nomes[Number(m) - 1]}/${a}`;
};
const formatarDoc = (d) =>
  d.length === 11 ? d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4') : d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
// Mostra o "Número da Unidade Consumidora" como no site (ex.: 2.360.464.032-02)
const formatarUc = (item) => {
  const d = String((item && (item.codigo_aneel || item.uc)) || '').replace(/\D/g, '');
  if (d.length < 4) return d;
  const corpo = d.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${corpo}-${d.slice(-2)}`;
};
const estaPaga = (status) => /pag|m[ií]nima|quitad/i.test(status || '');
const hoje = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

async function api(caminho, opcoes = {}) {
  const r = await fetch('/api' + caminho, {
    method: opcoes.method || 'GET',
    headers: opcoes.body ? { 'Content-Type': 'application/json' } : {},
    body: opcoes.body ? JSON.stringify(opcoes.body) : undefined,
  });
  if (r.status === 401 && caminho !== '/entrar') {
    mostrarTela('entrar');
    throw new Error('Sessão expirada');
  }
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(dados.erro || 'Erro ' + r.status);
  return dados;
}

function mostrarTela(qual) {
  $('#tela-entrar').classList.toggle('escondido', qual !== 'entrar');
  $('#tela-app').classList.toggle('escondido', qual !== 'app');
}

// ---------- Ponte com a extensão do Chrome ----------
let extensaoOk = false;
function enviarExtensao(msg) {
  window.postMessage({ origem: 'cosern-plataforma', ...msg }, location.origin);
}
window.addEventListener('message', (ev) => {
  if (ev.source !== window || !ev.data || ev.data.origem !== 'cosern-extensao') return;
  const m = ev.data;
  if (m.tipo === 'PONG') {
    extensaoOk = true;
    const el = $('#status-extensao');
    el.textContent = 'Extensão conectada';
    el.className = 'etiqueta ok';
  } else if (m.tipo === 'STATUS') {
    log(m.texto);
  } else if (m.tipo === 'DADOS') {
    receberDados(m);
  } else if (m.tipo === 'BAIXOU') {
    log(m.ok ? `PDF baixado: ${m.arquivo}` : `Não consegui baixar ${m.numero}: ${m.erro}`);
  }
});
function verificarExtensao() {
  enviarExtensao({ tipo: 'PING' });
  setTimeout(() => {
    if (!extensaoOk) {
      const el = $('#status-extensao');
      el.textContent = 'Extensão não instalada';
      el.className = 'etiqueta falta';
    }
  }, 1500);
}
function log(texto) {
  const el = $('#log-extensao');
  const hora = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  el.textContent = `${hora}  ${texto}\n` + el.textContent.split('\n').slice(0, 12).join('\n');
}

async function receberDados(m) {
  log(`Recebi ${m.unidades.length} unidades. Salvando na plataforma…`);
  try {
    const r = await api('/sincronizar', { method: 'POST', body: { login_id: m.login_id, unidades: m.unidades, faturas: m.faturas } });
    log(`Pronto! ${r.unidades} unidades e ${r.faturas} faturas atualizadas.`);
    await carregarTudo();
  } catch (e) {
    log('Erro ao salvar: ' + e.message);
  }
}

// ---------- Dados ----------
const estado = { logins: [], carregadores: [], unidades: [], contratos: [], faturas: [], selecionadas: new Set() };

async function carregarTudo() {
  const [logins, carregadores, unidades, meses, contratos] = await Promise.all([
    api('/logins'), api('/carregadores'), api('/unidades'), api('/meses'), api('/contratos'),
  ]);
  Object.assign(estado, { logins, carregadores, unidades, contratos });
  preencherSelect('#contrato-carregador', carregadores.map((c) => [c.id, c.nome]), 'Carregador…');
  desenharContratos();
  preencherSelect('#filtro-login', logins.map((l) => [l.id, l.nome]), 'Todos os logins');
  preencherSelect('#filtro-mes', meses.map((m) => [m, mesBR(m)]), 'Todos os meses');
  preencherSelect('#filtro-carregador', carregadores.map((c) => [c.id, c.nome]), 'Todos os carregadores');
  desenharLogins();
  desenharCarregadores();
  desenharUnidades();
  await Promise.all([carregarFaturas(), carregarAlertas()]);
}

function preencherSelect(sel, opcoes, rotulo) {
  const el = $(sel);
  const atual = el.value;
  el.innerHTML = `<option value="">${rotulo}</option>` + opcoes.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  el.value = atual;
}

// ---------- Logins ----------
function desenharLogins() {
  const tb = $('#tabela-logins');
  if (!estado.logins.length) {
    tb.innerHTML = '<tr><td colspan="5" class="sem-dados">Nenhum login cadastrado ainda.</td></tr>';
    return;
  }
  tb.innerHTML = estado.logins.map((l) => `
    <tr>
      <td>${esc(l.nome)}</td>
      <td>${esc(formatarDoc(l.documento))}</td>
      <td>${l.qtd_unidades}</td>
      <td>${l.ultima_sincronizacao ? new Date(l.ultima_sincronizacao).toLocaleString('pt-BR') : 'nunca'}</td>
      <td>
        <button data-entrar="${l.id}">Entrar e atualizar</button>
        <button class="perigo" data-apagar-login="${l.id}">Remover</button>
      </td>
    </tr>`).join('');
}

$('#form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/logins', { method: 'POST', body: { nome: $('#login-nome').value, documento: $('#login-documento').value } });
    e.target.reset();
    await carregarTudo();
  } catch (err) { alert(err.message); }
});

$('#tabela-logins').addEventListener('click', async (e) => {
  const entrar = e.target.dataset.entrar;
  const apagar = e.target.dataset.apagarLogin;
  if (entrar) {
    if (!extensaoOk) return alert('Instale a extensão "Faturas Cosern" no Chrome primeiro (veja o arquivo LEIA-ME).');
    const l = estado.logins.find((x) => String(x.id) === entrar);
    enviarExtensao({ tipo: 'ENTRAR', login: { id: l.id, documento: l.documento, nome: l.nome } });
    log(`Abrindo o site da Cosern para "${l.nome}". Digite a senha lá.`);
  }
  if (apagar && confirm('Remover este login da plataforma? As unidades e faturas continuam salvas.')) {
    await api('/logins/' + apagar, { method: 'DELETE' });
    await carregarTudo();
  }
});

// ---------- Carregadores e unidades ----------
function desenharCarregadores() {
  $('#lista-carregadores').innerHTML = estado.carregadores.length
    ? estado.carregadores.map((c) => `<span class="chip">${esc(c.nome)}<button title="Remover" data-apagar-carregador="${c.id}">×</button></span>`).join('')
    : '<span class="sem-dados">Nenhum carregador cadastrado.</span>';
}

$('#form-carregador').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/carregadores', { method: 'POST', body: { nome: $('#nome-carregador').value } });
  e.target.reset();
  await carregarTudo();
});

$('#lista-carregadores').addEventListener('click', async (e) => {
  const id = e.target.dataset.apagarCarregador;
  if (id && confirm('Remover este carregador? As unidades ligadas a ele ficam sem carregador.')) {
    await api('/carregadores/' + id, { method: 'DELETE' });
    await carregarTudo();
  }
});

function desenharUnidades() {
  const tb = $('#tabela-unidades');
  if (!estado.unidades.length) {
    tb.innerHTML = '<tr><td colspan="5" class="sem-dados">As unidades aparecem aqui depois do primeiro "Entrar e atualizar".</td></tr>';
    return;
  }
  const opcoes = (sel) => '<option value="">— escolher —</option>' +
    estado.carregadores.map((c) => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.nome)}</option>`).join('');
  tb.innerHTML = estado.unidades.map((u) => `
    <tr>
      <td>${esc(formatarUc(u))}</td>
      <td>${esc(u.endereco)}</td>
      <td>${esc(u.situacao)}</td>
      <td>${esc(u.login_nome)}</td>
      <td><select data-uc="${esc(u.uc)}">${opcoes(u.carregador_id)}</select></td>
    </tr>`).join('');
}

$('#tabela-unidades').addEventListener('change', async (e) => {
  const uc = e.target.dataset.uc;
  if (!uc) return;
  await api('/unidades/' + uc, { method: 'PUT', body: { carregador_id: e.target.value || null } });
  await carregarTudo();
});

// ---------- Contratos ----------
function desenharContratos() {
  const tb = $('#tabela-contratos');
  if (!estado.contratos.length) {
    tb.innerHTML = '<tr><td colspan="6" class="sem-dados">Nenhuma regra cadastrada. Cadastre os carregadores na aba Unidades x Carregador primeiro.</td></tr>';
    return;
  }
  tb.innerHTML = estado.contratos.map((c) => `
    <tr>
      <td>${esc(c.carregador_nome)}</td>
      <td>${esc(mesBR(c.inicio))}</td>
      <td>${Number(c.percentual) ? esc(Number(c.percentual).toLocaleString('pt-BR')) + '%' : '—'}</td>
      <td>${Number(c.aluguel) ? esc(real(c.aluguel)) : '—'}</td>
      <td>${esc(c.observacao || '')}</td>
      <td><button class="perigo" data-apagar-contrato="${c.id}">Remover</button></td>
    </tr>`).join('');
}

$('#form-contrato').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/contratos', {
      method: 'POST',
      body: {
        carregador_id: $('#contrato-carregador').value,
        inicio: $('#contrato-inicio').value,
        percentual: $('#contrato-percentual').value,
        aluguel: $('#contrato-aluguel').value.replace(/\./g, ''),
        observacao: $('#contrato-obs').value,
      },
    });
    e.target.reset();
    await carregarTudo();
  } catch (err) { alert(err.message); }
});

$('#tabela-contratos').addEventListener('click', async (e) => {
  const id = e.target.dataset.apagarContrato;
  if (id && confirm('Remover esta regra?')) {
    await api('/contratos/' + id, { method: 'DELETE' });
    await carregarTudo();
  }
});

// ---------- Faturas ----------
async function carregarFaturas() {
  const p = new URLSearchParams();
  for (const [campo, sel] of [['login_id', '#filtro-login'], ['mes', '#filtro-mes'], ['carregador_id', '#filtro-carregador']]) {
    if ($(sel).value) p.set(campo, $(sel).value);
  }
  estado.faturas = await api('/faturas?' + p);
  desenharFaturas();
}

function situacaoDe(f) {
  if (estaPaga(f.status)) return ['paga', f.status];
  if (f.vencimento && f.vencimento < hoje()) return ['vencida', 'Vencida'];
  return ['aberta', f.status || 'Em aberto'];
}

function faturasVisiveis() {
  const filtro = $('#filtro-status').value;
  return estado.faturas.filter((f) => {
    if (filtro === 'paga') return estaPaga(f.status);
    if (filtro === 'aberta') return !estaPaga(f.status);
    return true;
  });
}

function desenharFaturas() {
  const lista = faturasVisiveis();
  const tb = $('#tabela-faturas');
  if (!lista.length) {
    tb.innerHTML = '<tr><td colspan="9" class="sem-dados">Nenhuma fatura com esses filtros.</td></tr>';
  } else {
    tb.innerHTML = lista.map((f) => {
      const [classe, texto] = situacaoDe(f);
      return `
      <tr>
        <td><input type="checkbox" data-numero="${esc(f.numero)}" ${estado.selecionadas.has(f.numero) ? 'checked' : ''}></td>
        <td>${esc(mesBR(f.mes_referencia))}</td>
        <td>${esc(f.carregador_nome || '—')}</td>
        <td>${esc(formatarUc(f))}<br><span class="ajuda">${esc(f.endereco)}</span></td>
        <td>${esc(dataBR(f.vencimento))}</td>
        <td class="num">${esc(real(f.valor))}</td>
        <td><span class="situacao ${classe}">${esc(texto)}</span></td>
        <td>${esc(f.login_nome)}</td>
        <td><button class="secundario" data-baixar-uma="${esc(f.numero)}">PDF</button></td>
      </tr>`;
    }).join('');
  }
  atualizarSelecao();
}

function atualizarSelecao() {
  const n = estado.selecionadas.size;
  $('#botao-baixar').disabled = n === 0;
  $('#info-selecao').textContent = n ? `${n} fatura(s) selecionada(s)` : '';
}

for (const sel of ['#filtro-login', '#filtro-mes', '#filtro-carregador']) {
  $(sel).addEventListener('change', () => { estado.selecionadas.clear(); carregarFaturas(); });
}
$('#filtro-status').addEventListener('change', () => { estado.selecionadas.clear(); desenharFaturas(); });

$('#marcar-todas').addEventListener('change', (e) => {
  estado.selecionadas.clear();
  if (e.target.checked) faturasVisiveis().forEach((f) => estado.selecionadas.add(f.numero));
  desenharFaturas();
});

$('#tabela-faturas').addEventListener('change', (e) => {
  const n = e.target.dataset.numero;
  if (!n) return;
  if (e.target.checked) estado.selecionadas.add(n);
  else estado.selecionadas.delete(n);
  atualizarSelecao();
});

$('#tabela-faturas').addEventListener('click', (e) => {
  const n = e.target.dataset.baixarUma;
  if (n) baixar([n]);
});
$('#botao-baixar').addEventListener('click', () => baixar([...estado.selecionadas]));

function baixar(numeros) {
  if (!extensaoOk) return alert('Instale a extensão "Faturas Cosern" no Chrome primeiro.');
  const porLogin = new Map();
  for (const n of numeros) {
    const f = estado.faturas.find((x) => x.numero === n);
    if (!f) continue;
    if (!porLogin.has(f.login_id)) porLogin.set(f.login_id, { id: f.login_id, documento: f.documento, itens: [] });
    porLogin.get(f.login_id).itens.push({
      numero: f.numero, uc: f.uc, mes: f.mes_referencia, carregador: f.carregador_nome || '', endereco: f.endereco || '',
    });
  }
  for (const grupo of porLogin.values()) {
    enviarExtensao({ tipo: 'BAIXAR', login: { id: grupo.id, documento: grupo.documento }, itens: grupo.itens });
  }
  alert(`Pedi ${numeros.length} PDF(s) para a extensão. Acompanhe na aba Logins Cosern.`);
}

// ---------- Alertas ----------
async function carregarAlertas() {
  const a = await api('/alertas');
  const form = $('#form-config');
  for (const k of ['corte_qtd_vencidas', 'corte_dias_atraso', 'aviso_dias_antes']) form.elements[k].value = a.config[k];

  const riscos = a.itens.filter((i) => i.nivel === 'risco_corte').length;
  const vencidas = a.itens.filter((i) => i.nivel !== 'a_vencer').length;
  const faixa = $('#faixa-alerta');
  faixa.classList.toggle('escondido', vencidas === 0);
  faixa.textContent = riscos
    ? `Atenção: ${riscos} unidade(s) com RISCO DE CORTE. Ao todo, ${vencidas} unidade(s) com fatura vencida.`
    : `${vencidas} unidade(s) com fatura vencida.`;

  const el = $('#lista-alertas');
  if (!a.itens.length) {
    el.innerHTML = '<p class="sem-dados">Nenhuma fatura vencida ou perto de vencer. 🎉</p>';
    return;
  }
  const titulo = { risco_corte: 'RISCO DE CORTE', vencida: 'Fatura vencida', a_vencer: 'Vence em breve' };
  el.innerHTML = a.itens.map((i) => {
    const linhas = [
      ...i.vencidas.map((f) => `<li>${esc(mesBR(f.mes_referencia))}: venceu ${esc(dataBR(f.vencimento))} (${f.dias} ${f.dias === 1 ? 'dia' : 'dias'} de atraso), ${esc(real(f.valor))}</li>`),
      ...i.a_vencer.map((f) => `<li>${esc(mesBR(f.mes_referencia))}: vence ${esc(dataBR(f.vencimento))}${f.dias === 0 ? ' (hoje)' : -f.dias === 1 ? ' (amanhã)' : ` (em ${-f.dias} dias)`}, ${esc(real(f.valor))}</li>`),
    ].join('');
    return `
      <div class="alerta ${i.nivel}">
        <h3>${titulo[i.nivel]}: ${esc(i.carregador_nome || 'Sem carregador')} · UC ${esc(formatarUc(i))}</h3>
        <div class="ajuda">${esc(i.endereco)} · login ${esc(i.login_nome)}${i.qtd_vencidas ? ` · ${i.qtd_vencidas} vencida(s), total ${esc(real(i.valor_vencido))}` : ''}</div>
        <ul>${linhas}</ul>
      </div>`;
  }).join('');
}

$('#form-config').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  await api('/configuracoes', {
    method: 'PUT',
    body: { corte_qtd_vencidas: f.corte_qtd_vencidas.value, corte_dias_atraso: f.corte_dias_atraso.value, aviso_dias_antes: f.aviso_dias_antes.value },
  });
  await carregarAlertas();
});

// ---------- Abas e entrada ----------
document.querySelectorAll('nav button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('ativa', x === b));
    document.querySelectorAll('.aba').forEach((s) => s.classList.toggle('escondido', s.id !== 'aba-' + b.dataset.aba));
  })
);

$('#form-entrar').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/entrar', { method: 'POST', body: { senha: $('#senha').value } });
    $('#erro-entrar').textContent = '';
    iniciar();
  } catch (err) {
    $('#erro-entrar').textContent = err.message;
  }
});

$('#botao-sair').addEventListener('click', async () => {
  await api('/sair', { method: 'POST' }).catch(() => {});
  mostrarTela('entrar');
});

async function iniciar() {
  try {
    await carregarTudo();
    mostrarTela('app');
    verificarExtensao();
  } catch (e) {
    mostrarTela('entrar');
  }
}

iniciar();
