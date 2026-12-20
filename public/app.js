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
  let d = String((item && item.codigo_aneel) || '').replace(/\D/g, '');
  if (d.length < 4) d = String((item && item.uc) || '').replace(/\D/g, '');
  d = d.replace(/^0+(?=\d{3})/, '');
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
  if (r.status === 401 && !['/entrar', '/primeiro-acesso', '/eu'].includes(caminho)) {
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
let recarregarFaturasDepois = null;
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
    const qual = m.uc ? `UC ${formatarUc({ uc: m.uc })}${m.mes ? ' ' + mesBR(m.mes) : ''}` : m.numero;
    log(m.ok ? `PDF baixado: ${m.arquivo}` : `Não baixei ${qual}: ${m.erro}`);
    if (m.ok && m.base64) {
      api(`/faturas/${encodeURIComponent(m.numero)}/pdf`, { method: 'POST', body: { base64: m.base64 } })
        .then(() => log(`PDF guardado na plataforma: ${qual}`))
        .catch((e) => log(`Não consegui guardar o PDF de ${qual} na plataforma: ${e.message}`));
    } else if (m.ok) api(`/faturas/${encodeURIComponent(m.numero)}/baixada`, { method: 'POST', body: {} }).catch(() => {});
    if (!m.ok && m.indisponivel) api(`/faturas/${encodeURIComponent(m.numero)}/indisponivel`, { method: 'POST', body: {} }).catch(() => {});
    clearTimeout(recarregarFaturasDepois);
    recarregarFaturasDepois = setTimeout(() => carregarFaturas().catch(() => {}), 3000);
  } else if (m.tipo === 'APRENDEU') {
    if (m.login_id) baixarNovas(m.login_id).catch((e) => log('Erro: ' + e.message));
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
    await baixarNovas(m.login_id);
  } catch (e) {
    log('Erro ao salvar: ' + e.message);
  }
}

// Depois de entrar na Cosern, baixa sozinho o PDF da última fatura de cada unidade,
// só das que ainda não foram baixadas (não repete).
async function baixarNovas(loginId) {
  const novas = await api('/faturas/para-baixar?login_id=' + encodeURIComponent(loginId));
  if (!novas.length) {
    log('Nenhuma fatura nova para baixar: as últimas já estão baixadas.');
    return;
  }
  log(`Baixando automaticamente ${novas.length} fatura(s) nova(s)…`);
  enviarExtensao({
    tipo: 'BAIXAR',
    login: { id: loginId, documento: novas[0].documento },
    itens: novas.map((f) => ({ numero: f.numero, uc: f.uc, mes: f.mes_referencia, carregador: f.carregador_nome || '', endereco: f.endereco || '' })),
  });
}

// ---------- Dados ----------
const estado = { logins: [], carregadores: [], unidades: [], contratos: [], rateios: [], faturas: [], protocolos: [], selecionadas: new Set() };

async function carregarTudo() {
  const [logins, carregadores, unidades, meses, contratos, rateios] = await Promise.all([
    api('/logins'), api('/carregadores'), api('/unidades'), api('/meses'), api('/contratos'), api('/rateios'),
  ]);
  Object.assign(estado, { logins, carregadores, unidades, contratos, rateios });
  desenharUsinas();
  desenharContratos();
  preencherSelect('#filtro-login', logins.map((l) => [l.id, l.nome]), 'Todos os logins');
  preencherSelect('#filtro-mes', meses.map((m) => [m, mesBR(m)]), 'Todos os meses');
  desenharLogins();
  desenharUnidades();
  await Promise.all([carregarFaturas(), carregarAlertas(), carregarEstacoes(), carregarPainel(), carregarProtocolos()]);
  desenharInicio();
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
    if (!extensaoOk) return alert('Instale a extensão "Faturas Cosern" no Microsoft Edge primeiro (veja o manual).');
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
function desenharUnidades() {
  const tb = $('#tabela-unidades');
  if (!estado.unidades.length) {
    tb.innerHTML = '<tr><td colspan="6" class="sem-dados">As unidades aparecem aqui depois do primeiro "Entrar e atualizar" na aba Logins Cosern.</td></tr>';
    return;
  }
  const estacoes = estado.estacoes || [];
  const opcoes = (sel) => '<option value="">— escolher —</option>' +
    estacoes.map((e) => `<option value="${esc(e.id)}" ${e.id === sel ? 'selected' : ''}>${esc(e.nome || e.id)}</option>`).join('');
  // Unidades desligadas não aparecem aqui (as faturas pendentes delas continuam nos Alertas)
  tb.innerHTML = estado.unidades.filter((u) => !/desligad/i.test(u.situacao || '')).map((u) => {
    const ligadas = u.carregador_id ? estacoes.filter((e) => e.carregador_id === u.carregador_id).map((e) => e.id) : [];
    const selects = (ligadas.length ? ligadas : ['']).map((id) => `<select data-uc="${esc(u.uc)}" class="sel-estacao">${opcoes(id)}</select>`).join('<br>');
    const usina = u.tipo === 'usina';
    const mais = ligadas.length
      ? `<span class="salvo">✓ Salvo</span><br><button class="secundario mini" data-mais="${esc(u.uc)}">+ outro carregador</button>`
      : '<span class="ajuda pendente">ainda não escolhido</span>';
    const tipo = `<select class="sel-tipo" data-uc="${esc(u.uc)}">
        <option value="consumo" ${usina ? '' : 'selected'}>Carregador</option>
        <option value="usina" ${usina ? 'selected' : ''}>Geradora solar</option></select>`;
    return `
    <tr>
      <td class="nowrap">${esc(formatarUc(u))}</td>
      <td>${esc(u.endereco)}</td>
      <td>${esc(u.situacao)}</td>
      <td>${esc(u.login_nome)}</td>
      <td>${tipo}</td>
      <td class="estacoes-uc" data-uc="${esc(u.uc)}">${usina ? '<span class="ajuda">Geradora solar: defina o rateio na aba <b>Geradoras solares</b></span>' : selects + mais}</td>
    </tr>`;
  }).join('');
}

async function salvarEstacoesDaUnidade(uc) {
  const celula = document.querySelector(`td.estacoes-uc[data-uc="${uc}"]`);
  const ids = [...celula.querySelectorAll('select')].map((s) => s.value).filter(Boolean);
  celula.querySelectorAll('.salvo, .pendente').forEach((el) => el.remove());
  celula.insertAdjacentHTML('beforeend', '<span class="ajuda salvando">Salvando…</span>');
  await api(`/unidades/${uc}/estacoes`, { method: 'PUT', body: { estacoes: ids } });
  await carregarTudo();
}

$('#tabela-unidades').addEventListener('change', (e) => {
  if (e.target.matches('select.sel-tipo')) {
    api(`/unidades/${e.target.dataset.uc}/tipo`, { method: 'PUT', body: { tipo: e.target.value } })
      .then(carregarTudo).catch((err) => alert(err.message));
    return;
  }
  if (e.target.matches('select.sel-estacao')) salvarEstacoesDaUnidade(e.target.dataset.uc).catch((err) => alert(err.message));
});
$('#tabela-unidades').addEventListener('click', (e) => {
  const uc = e.target.dataset.mais;
  if (!uc) return;
  const s = document.createElement('select');
  s.className = 'sel-estacao';
  s.dataset.uc = uc;
  s.innerHTML = '<option value="">— escolher —</option>' + (estado.estacoes || []).map((x) => `<option value="${esc(x.id)}">${esc(x.nome || x.id)}</option>`).join('');
  e.target.before(s, document.createElement('br'));
});

// ---------- Geradoras solares ----------
function desenharUsinas() {
  const usinas = estado.unidades.filter((u) => u.tipo === 'usina' && !/desligad/i.test(u.situacao || ''));
  const el = $('#lista-usinas');
  if (!usinas.length) {
    el.innerHTML = '<p class="sem-dados">Nenhuma unidade marcada como geradora solar ainda.</p>';
    return;
  }
  const opcoes = (sel) => '<option value="">— carregador —</option>' +
    estado.carregadores.map((c) => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.nome)}</option>`).join('');
  const linha = (r = {}) => `<div class="linha-rateio">
      <select class="rateio-carregador">${opcoes(r.carregador_id)}</select>
      <input class="rateio-pct curto" inputmode="decimal" value="${r.percentual ? String(r.percentual).replace('.', ',') : ''}" placeholder="0"> %
      <button class="perigo mini" data-remover-linha>×</button></div>`;
  el.innerHTML = usinas.map((u) => {
    const rateio = estado.rateios.filter((r) => r.uc === u.uc);
    const soma = rateio.reduce((s, r) => s + r.percentual, 0);
    return `<div class="usina" data-uc="${esc(u.uc)}">
      <h3>UC ${esc(formatarUc(u))} <span class="ajuda">· ${esc(u.endereco)} · login ${esc(u.login_nome)}</span></h3>
      <label class="inline">Geração média: <input class="geracao curto" inputmode="decimal" value="${u.geracao_kwh_mes ? Number(u.geracao_kwh_mes).toLocaleString('pt-BR') : ''}" placeholder="0"> kWh por mês <span class="ajuda">(opcional, só informativo por enquanto)</span></label>
      <p class="ajuda" style="margin:8px 0 4px">Para quais carregadores vão os créditos desta usina, e quanto % para cada um:</p>
      <div class="linhas-rateio">${(rateio.length ? rateio : [{}]).map(linha).join('')}</div>
      <div class="acoes">
        <button class="secundario mini" data-mais-rateio>+ carregador</button>
        <button class="mini" data-salvar-rateio>Salvar</button>
        <span class="ajuda soma-rateio">${rateio.length ? `Soma: ${soma.toLocaleString('pt-BR')}%${soma < 100 ? ' (falta ' + (100 - soma).toLocaleString('pt-BR') + '%)' : ' ✓'}` : 'Sem rateio ainda'}</span>
      </div>
    </div>`;
  }).join('');
  el.dataset.modelo = linha();
}

$('#lista-usinas').addEventListener('click', async (e) => {
  const bloco = e.target.closest('.usina');
  if (!bloco) return;
  if (e.target.matches('[data-mais-rateio]')) {
    bloco.querySelector('.linhas-rateio').insertAdjacentHTML('beforeend', $('#lista-usinas').dataset.modelo);
  } else if (e.target.matches('[data-remover-linha]')) {
    e.target.closest('.linha-rateio').remove();
  } else if (e.target.matches('[data-salvar-rateio]')) {
    await api(`/unidades/${bloco.dataset.uc}/geracao`, { method: 'PUT', body: { geracao_kwh_mes: bloco.querySelector('.geracao').value } });
    const itens = [...bloco.querySelectorAll('.linha-rateio')].map((l) => ({
      carregador_id: l.querySelector('.rateio-carregador').value,
      percentual: l.querySelector('.rateio-pct').value,
    }));
    try {
      await api('/rateios/' + bloco.dataset.uc, { method: 'PUT', body: { itens } });
      await carregarTudo();
    } catch (err) { alert(err.message); }
  }
});

// ---------- Contratos ----------
$('#form-taxa-tupi').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/configuracoes', { method: 'PUT', body: { taxa_tupi: $('#taxa-tupi').value } });
  $('#taxa-salva').textContent = '✓ Salvo';
  await carregarPainel();
});

const numBR = (v, max = 2) => Number(v) ? Number(v).toLocaleString('pt-BR', { maximumFractionDigits: max }) : '';
let contratoEditando = null;

function desenharContratos() {
  // Só aparecem no seletor os carregadores que ainda não têm regra.
  const comRegra = new Set(estado.contratos.map((c) => String(c.carregador_id)));
  const semRegra = estado.carregadores.filter((c) => !comRegra.has(String(c.id)));
  preencherSelect('#contrato-carregador', semRegra.map((c) => [c.id, c.nome]),
    semRegra.length ? `Carregador sem regra (${semRegra.length})…` : 'Todos os carregadores já têm regra');

  const tb = $('#tabela-contratos');
  if (!estado.contratos.length) {
    tb.innerHTML = '<tr><td colspan="7" class="sem-dados">Nenhuma regra cadastrada ainda.</td></tr>';
    return;
  }
  tb.innerHTML = estado.contratos.map((c) => {
    if (String(c.id) === String(contratoEditando)) {
      return `
    <tr class="editando" data-id="${c.id}">
      <td><b>${esc(c.carregador_nome)}</b></td>
      <td><input type="month" class="ed-inicio" value="${esc(c.inicio)}"></td>
      <td><input type="text" class="ed-percentual curto" inputmode="decimal" value="${esc(numBR(c.percentual, 4))}" placeholder="0"> %</td>
      <td>R$ <input type="text" class="ed-aluguel curto" inputmode="decimal" value="${esc(numBR(c.aluguel))}" placeholder="0,00"></td>
      <td>R$ <input type="text" class="ed-tarifa curto" inputmode="decimal" value="${esc(numBR(c.tarifa_energia, 4))}" placeholder="0,00"> /kWh</td>
      <td><input type="text" class="ed-obs" value="${esc(c.observacao || '')}"></td>
      <td class="acoes-linha"><button data-salvar-contrato="${c.id}">Salvar</button> <button class="secundario" data-cancelar-contrato="1">Cancelar</button></td>
    </tr>`;
    }
    return `
    <tr>
      <td>${esc(c.carregador_nome)}</td>
      <td>${esc(mesBR(c.inicio))}</td>
      <td>${Number(c.percentual) ? esc(Number(c.percentual).toLocaleString('pt-BR')) + '%' : '—'}</td>
      <td>${Number(c.aluguel) ? esc(real(c.aluguel)) : '—'}</td>
      <td>${Number(c.tarifa_energia)
        ? 'R$ ' + esc(Number(c.tarifa_energia).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })) + ' por kWh'
        : (c.unidades_cosern ? '<span class="ajuda">Pelas contas da Cosern</span>'
          : '<span class="aviso-texto">Pelas contas da Cosern, mas nenhuma unidade ligada a este carregador</span>')}</td>
      <td>${esc(c.observacao || '')}</td>
      <td class="acoes-linha">
        <button class="secundario" data-editar-contrato="${c.id}">Alterar</button>
        <button class="secundario" data-novo-acordo="${c.carregador_id}" title="O acordo mudou: cria uma regra nova a partir de outro mês e mantém esta para os meses anteriores">Novo acordo</button>
        <button class="perigo" data-apagar-contrato="${c.id}">Remover</button>
      </td>
    </tr>`;
  }).join('');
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
        tarifa_energia: $('#contrato-tarifa').value,
        observacao: $('#contrato-obs').value,
      },
    });
    e.target.reset();
    await carregarTudo();
  } catch (err) { alert(err.message); }
});

$('#tabela-contratos').addEventListener('click', async (e) => {
  const d = e.target.dataset;
  try {
    if (d.editarContrato) {
      contratoEditando = d.editarContrato;
      desenharContratos();
    } else if (d.cancelarContrato) {
      contratoEditando = null;
      desenharContratos();
    } else if (d.salvarContrato) {
      const tr = e.target.closest('tr');
      await api('/contratos/' + d.salvarContrato, {
        method: 'PUT',
        body: {
          inicio: tr.querySelector('.ed-inicio').value,
          percentual: tr.querySelector('.ed-percentual').value,
          aluguel: tr.querySelector('.ed-aluguel').value,
          tarifa_energia: tr.querySelector('.ed-tarifa').value,
          observacao: tr.querySelector('.ed-obs').value,
        },
      });
      contratoEditando = null;
      await carregarTudo();
    } else if (d.novoAcordo) {
      // Mostra o carregador no seletor só para esta nova regra.
      const c = estado.carregadores.find((x) => String(x.id) === d.novoAcordo);
      const sel = $('#contrato-carregador');
      if (c && ![...sel.options].some((o) => o.value === d.novoAcordo)) {
        sel.insertAdjacentHTML('beforeend', `<option value="${esc(c.id)}">${esc(c.nome)} (novo acordo)</option>`);
      }
      sel.value = d.novoAcordo;
      $('#contrato-inicio').focus();
      sel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (d.apagarContrato && confirm('Remover esta regra?')) {
      await api('/contratos/' + d.apagarContrato, { method: 'DELETE' });
      await carregarTudo();
    }
  } catch (err) { alert(err.message); }
});

// ---------- Faturas ----------
async function carregarFaturas() {
  const p = new URLSearchParams();
  for (const [campo, sel] of [['login_id', '#filtro-login'], ['mes', '#filtro-mes']]) {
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

// Aba de carregador escolhida: '' = todos, 'sem' = unidades sem carregador, ou o id do carregador
estado.abaCarregador = '';
const chaveCarregador = (f) => (f.tipo === 'usina' ? 'usina' : f.carregador_id ? String(f.carregador_id) : 'sem');
const nomeGrupo = (f) => (f.tipo === 'usina' ? 'Geradoras solares' : f.carregador_nome || 'Sem carregador');

function faturasDoStatus() {
  const filtro = $('#filtro-status').value;
  return estado.faturas.filter((f) => {
    if (filtro === 'paga') return estaPaga(f.status);
    if (filtro === 'aberta') return !estaPaga(f.status);
    return true;
  });
}

function faturasVisiveis() {
  const lista = faturasDoStatus();
  return estado.abaCarregador ? lista.filter((f) => chaveCarregador(f) === estado.abaCarregador) : lista;
}

function desenharAbasCarregadores() {
  const grupos = new Map();
  for (const f of faturasDoStatus()) {
    const k = chaveCarregador(f);
    if (!grupos.has(k)) grupos.set(k, { nome: nomeGrupo(f), qtd: 0, vencidas: 0 });
    const g = grupos.get(k);
    g.qtd++;
    if (situacaoDe(f)[0] === 'vencida') g.vencidas++;
  }
  if (estado.abaCarregador && !grupos.has(estado.abaCarregador)) estado.abaCarregador = '';
  const ordenados = [...grupos.entries()].sort((a, b) => (a[0] === 'sem') - (b[0] === 'sem') || a[1].nome.localeCompare(b[1].nome));
  const botao = (k, nome, qtd, vencidas) => `<button class="aba-carregador ${estado.abaCarregador === k ? 'ativa' : ''}" data-aba-carregador="${esc(k)}">
      ${esc(nome)} <span class="contagem">${qtd}</span>${vencidas ? `<span class="contagem vencida">${vencidas} vencida(s)</span>` : ''}</button>`;
  $('#abas-carregadores').innerHTML = botao('', 'Todos', faturasDoStatus().length, 0) +
    ordenados.map(([k, g]) => botao(k, g.nome, g.qtd, g.vencidas)).join('');
}

$('#abas-carregadores').addEventListener('click', (e) => {
  const b = e.target.closest('[data-aba-carregador]');
  if (!b) return;
  estado.abaCarregador = b.dataset.abaCarregador;
  estado.selecionadas.clear();
  desenharFaturas();
});

function desenharFaturas() {
  desenharAbasCarregadores();
  const lista = faturasVisiveis();
  const tb = $('#tabela-faturas');
  if (!lista.length) {
    tb.innerHTML = '<tr><td colspan="8" class="sem-dados">Nenhuma fatura com esses filtros.</td></tr>';
  } else {
    // Agrupa por carregador, com um título e o total de cada um
    const grupos = new Map();
    for (const f of lista) {
      const k = chaveCarregador(f);
      if (!grupos.has(k)) grupos.set(k, { nome: nomeGrupo(f), itens: [] });
      grupos.get(k).itens.push(f);
    }
    const ordenados = [...grupos.entries()].sort((a, b) => (a[0] === 'sem') - (b[0] === 'sem') || a[1].nome.localeCompare(b[1].nome));
    tb.innerHTML = ordenados.map(([, g]) => {
      const total = g.itens.reduce((s, f) => s + Number(f.valor || 0), 0);
      const emAberto = g.itens.filter((f) => !estaPaga(f.status)).reduce((s, f) => s + Number(f.valor || 0), 0);
      return `<tr class="grupo"><td colspan="8">${esc(g.nome)} <span class="ajuda">· ${g.itens.length} fatura(s) · total ${esc(real(total))}${emAberto ? ` · em aberto ${esc(real(emAberto))}` : ''}</span></td></tr>` +
        g.itens.map(linhaFatura).join('');
    }).join('');
  }
  atualizarSelecao();
}

function linhaFatura(f) {
      const [classe, texto] = situacaoDe(f);
      return `
      <tr>
        <td><input type="checkbox" data-numero="${esc(f.numero)}" ${estado.selecionadas.has(f.numero) ? 'checked' : ''}></td>
        <td>${esc(mesBR(f.mes_referencia))}</td>
        <td><span class="nowrap">${esc(formatarUc(f))}</span><br><span class="ajuda">${esc(f.endereco)}</span></td>
        <td>${esc(dataBR(f.vencimento))}</td>
        <td class="num">${esc(real(f.valor))}</td>
        <td><span class="situacao ${classe}">${esc(texto)}</span></td>
        <td>${esc(f.login_nome)}</td>
        <td class="nowrap">${f.tem_pdf
          ? `<a class="botao-link" href="/api/faturas/${encodeURIComponent(f.numero)}/pdf" target="_blank" rel="noopener">Abrir PDF</a>`
          : `<button class="secundario" data-baixar-uma="${esc(f.numero)}" title="${f.pdf_indisponivel_em ? 'A Cosern não libera o PDF desta fatura no site. Clique para tentar de novo' : 'Buscar o PDF na Cosern e guardar na plataforma'}">Buscar PDF</button>${f.pdf_indisponivel_em ? '<br><span class="ajuda">indisponível na Cosern</span>' : ''}`}</td>
      </tr>`;
}

function atualizarSelecao() {
  const n = estado.selecionadas.size;
  $('#botao-baixar').disabled = n === 0;
  $('#info-selecao').textContent = n ? `${n} fatura(s) selecionada(s)` : '';
}

for (const sel of ['#filtro-login', '#filtro-mes']) {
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
  if (!extensaoOk) return alert('Instale a extensão "Faturas Cosern" no Microsoft Edge primeiro (veja o manual).');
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

// ---------- Tupi ----------
async function carregarEstacoes() {
  const [estacoes, st] = await Promise.all([api('/estacoes'), api('/tupi/status')]);
  estado.estacoes = estacoes;
  desenharUnidades();
  let txt = st.configurado ? '' : 'Falta a variável TUPI_TOKEN no Railway. ';
  txt += `${estacoes.length} carregadores e ${st.recargas} recargas guardados.`;
  if (st.ultima) {
    if (!st.ultima.terminada_em) txt += ' Buscando dados novos agora…';
    else if (st.ultima.erro) txt += ` Aviso da última busca: ${st.ultima.erro}`;
    else txt += ` Última busca: ${new Date(st.ultima.terminada_em).toLocaleString('pt-BR')}.`;
  }
  $('#status-tupi').textContent = txt;
}

$('#botao-tupi').addEventListener('click', async (e) => {
  const b = e.target;
  b.disabled = true;
  $('#status-tupi').textContent = 'Buscando na Tupi… pode levar alguns minutos na primeira vez.';
  try {
    const r = await api('/tupi/sincronizar', { method: 'POST', body: {} });
    $('#status-tupi').textContent = `Pronto: ${r.estacoes} estações e ${r.recargas} recargas recebidas.`;
    await carregarTudo();
  } catch (err) {
    $('#status-tupi').textContent = 'Erro: ' + err.message;
  } finally {
    b.disabled = false;
  }
});

// ---------- Painel ----------
let painel = null;
async function carregarPainel() {
  painel = await api('/painel?meses=12');
  const sel = $('#painel-mes');
  const atual = sel.value;
  sel.innerHTML = [...painel.meses].reverse().map((m) => `<option value="${m}">${mesBR(m)}${m === painel.mes_atual ? ' (atual)' : ''}</option>`).join('');
  // Por padrão mostra o último mês que já acabou
  const padrao = painel.meses[painel.meses.length - 2] || painel.meses[0];
  sel.value = atual && painel.meses.includes(atual) ? atual : padrao;
  desenharPainel();
}
$('#painel-mes').addEventListener('change', desenharPainel);

const etiquetaSituacao = (s) => s === 'fechado' ? '<span class="situacao fechado">Fechado</span>' : '<span class="situacao provisorio">Provisório</span>';
const pct = (n) => (n === null || n === undefined ? '—' : `${n.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`);
const kwh = (n) => Number(n || 0).toLocaleString('pt-BR', { maximumFractionDigits: 0 });

function desenharPainel() {
  if (!painel) return;
  const mes = $('#painel-mes').value;
  // Esconde carregadores sem nenhum movimento no mês
  const linhas = painel.carregadores.map((c) => ({ nome: c.nome, ...c.meses[mes] })).filter((l) => l.receita || l.energia || l.custo_local);
  const t = painel.totais[mes];
  const margem = t.receita_liquida ? (t.lucro / t.receita_liquida) * 100 : null;

  $('#taxa-tupi').value = painel.taxa_tupi ? String(painel.taxa_tupi).replace('.', ',') : '';
  $('#painel-resumo').innerHTML = [
    ['Receita bruta das recargas', real(t.receita)],
    [`Taxa Tupi (${pct(painel.taxa_tupi)})`, real(t.taxa_tupi)],
    ['Energia Cosern', real(t.energia)],
    ['Comissão/aluguel dos locais', real(t.custo_local)],
    ['Lucro', real(t.lucro), t.lucro < 0],
    ['Margem', pct(margem), margem !== null && margem < 0],
  ].map(([r, v, neg]) => `<div class="kpi"><div class="rotulo">${r}</div><div class="valor ${neg ? 'negativo' : ''}">${v}</div></div>`).join('') +
    `<div class="kpi"><div class="rotulo">Situação do mês</div><div class="valor">${t.provisorio ? 'Provisório' : 'Fechado'}</div></div>`;

  const p = painel.pendencias || {};
  const avisos = [];
  const semEnergia = linhas.filter((l) => l.receita > 0 && !l.tem_unidade && !l.tarifa_energia).map((l) => l.nome);
  if (semEnergia.length) avisos.push(`Sem custo de energia (ligue a unidade da Cosern ou informe a tarifa paga ao local): ${semEnergia.join(', ')}.`);
  if (p.usinas_sem_rateio) avisos.push(`${p.usinas_sem_rateio} geradora(s) solar(es) com rateio abaixo de 100%: parte da conta delas não entra no painel.`);
  if (p.unidades_sem_carregador) avisos.push(`${p.unidades_sem_carregador} unidade(s) da Cosern sem carregador: a energia delas não entra no painel.`);
  const semContrato = linhas.filter((l) => l.sem_contrato && l.receita > 0).map((l) => l.nome);
  if (semContrato.length) avisos.push(`Sem regra de comissão/aluguel: ${semContrato.join(', ')}.`);
  if (p.ultimo_erro_tupi) avisos.push(`Erro na última busca da Tupi: ${p.ultimo_erro_tupi}`);
  $('#painel-pendencias').innerHTML = avisos.map((a) => `<div class="pendencia">${esc(a)}</div>`).join('');

  const tb = $('#tabela-painel');
  if (!linhas.length) {
    tb.innerHTML = '<tr><td colspan="10" class="sem-dados">Cadastre os carregadores e ligue as estações e unidades a eles.</td></tr>';
    $('#rodape-painel').innerHTML = '';
  } else {
    linhas.sort((a, b) => b.lucro - a.lucro);
    tb.innerHTML = linhas.map((l) => `
      <tr>
        <td>${esc(l.nome)}</td>
        <td class="num">${l.recargas}</td>
        <td class="num">${kwh(l.kwh)}</td>
        <td class="num">${real(l.receita)}</td>
        <td class="num">${real(l.taxa_tupi)}</td>
        <td class="num">${real(l.energia)}${l.energia_estimada > 0 ? `<span class="estimado">${real(l.energia_estimada)} estimado</span>` : ''}${l.energia_local > 0 ? `<span class="ajuda" style="display:block">${real(l.energia_local)} pago ao local</span>` : ''}</td>
        <td class="num">${real(l.custo_local)}${l.comissao_percentual ? `<span class="ajuda" style="display:block">${pct(l.comissao_percentual)}${l.aluguel ? ' + aluguel' : ''}</span>` : l.aluguel ? '<span class="ajuda" style="display:block">aluguel</span>' : ''}</td>
        <td class="num ${l.lucro < 0 ? 'negativo' : ''}">${real(l.lucro)}</td>
        <td class="num">${pct(l.margem)}</td>
        <td>${etiquetaSituacao(l.situacao)}</td>
      </tr>`).join('');
    $('#rodape-painel').innerHTML = `
      <tr><td>Total</td><td class="num">${linhas.reduce((s, l) => s + l.recargas, 0)}</td><td class="num">${kwh(t.kwh)}</td>
      <td class="num">${real(t.receita)}</td><td class="num">${real(t.taxa_tupi)}</td><td class="num">${real(t.energia)}</td><td class="num">${real(t.custo_local)}</td>
      <td class="num ${t.lucro < 0 ? 'negativo' : ''}">${real(t.lucro)}</td><td class="num">${pct(margem)}</td><td></td></tr>`;
  }

  $('#tabela-historico').innerHTML = [...painel.meses].reverse().map((m) => {
    const x = painel.totais[m];
    return `<tr><td>${mesBR(m)}</td><td class="num">${kwh(x.kwh)}</td><td class="num">${real(x.receita)}</td><td class="num">${real(x.taxa_tupi)}</td><td class="num">${real(x.energia)}</td>
      <td class="num">${real(x.custo_local)}</td><td class="num ${x.lucro < 0 ? 'negativo' : ''}">${real(x.lucro)}</td>
      <td>${!x.receita && !x.energia ? '<span class="ajuda">sem dados</span>' : etiquetaSituacao(x.provisorio ? 'provisorio' : 'fechado')}</td></tr>`;
  }).join('');
}

// ---------- Alertas ----------
async function carregarAlertas() {
  const a = await api('/alertas');
  estado.alertas = a;
  const form = $('#form-config');
  for (const k of ['corte_qtd_vencidas', 'corte_dias_atraso', 'aviso_dias_antes']) form.elements[k].value = a.config[k];

  const riscos = a.itens.filter((i) => i.nivel === 'risco_corte').length;
  const vencidas = a.itens.filter((i) => i.nivel !== 'a_vencer').length;
  const faixa = $('#faixa-alerta');
  const protVencidos = (a.protocolos || []).filter((p) => p.dias < 0).length;
  const protPerto = (a.protocolos || []).length - protVencidos;
  faixa.classList.toggle('escondido', vencidas === 0 && !(a.protocolos || []).length);
  faixa.textContent = (riscos
    ? `Atenção: ${riscos} unidade(s) com RISCO DE CORTE. Ao todo, ${vencidas} unidade(s) com fatura vencida.`
    : vencidas ? `${vencidas} unidade(s) com fatura vencida.` : '')
    + (protVencidos ? ` ${protVencidos} protocolo(s) da Cosern com prazo VENCIDO.` : '')
    + (protPerto ? ` ${protPerto} protocolo(s) com prazo chegando.` : '');

  desenharAlertasProtocolos(a.protocolos || []);
  const el = $('#lista-alertas');
  if (!a.itens.length) {
    el.innerHTML = '<p class="sem-dados">Nenhuma fatura vencida ou perto de vencer. 🎉</p>';
    return;
  }
  const titulo = { risco_corte: 'RISCO DE CORTE', vencida: 'Fatura vencida', a_vencer: 'Vence em breve' };
  el.innerHTML = a.itens.map((i) => {
    const linhas = [
      ...i.vencidas.map((f) => `<li>${esc(mesBR(f.mes_referencia))}: venceu ${esc(dataBR(f.vencimento))} (${f.dias} ${f.dias === 1 ? 'dia' : 'dias'} de atraso), ${esc(real(f.valor))}${f.protocolo ? ` <span class="etiqueta-protocolo">em protocolo ${esc(f.protocolo)}</span>` : ''}</li>`),
      ...i.a_vencer.map((f) => `<li>${esc(mesBR(f.mes_referencia))}: vence ${esc(dataBR(f.vencimento))}${f.dias === 0 ? ' (hoje)' : -f.dias === 1 ? ' (amanhã)' : ` (em ${-f.dias} dias)`}, ${esc(real(f.valor))}</li>`),
    ].join('');
    return `
      <div class="alerta ${i.nivel}">
        <h3>${titulo[i.nivel]}: ${esc(i.carregador_nome || 'Sem carregador')} · UC ${esc(formatarUc(i))}${/desligad/i.test(i.situacao || '') ? ' · UNIDADE DESLIGADA' : ''}</h3>
        <div class="ajuda">${esc(i.endereco)} · login ${esc(i.login_nome)}${i.qtd_vencidas ? ` · ${i.qtd_vencidas} vencida(s), total ${esc(real(i.valor_vencido))}` : ''}</div>
        <ul>${linhas}</ul>
      </div>`;
  }).join('');
}

function textoPrazo(dias) {
  if (dias < 0) return `venceu há ${-dias} ${dias === -1 ? 'dia' : 'dias'}`;
  if (dias === 0) return 'vence hoje';
  if (dias === 1) return 'vence amanhã';
  return `vence em ${dias} dias`;
}

function desenharAlertasProtocolos(lista) {
  const el = $('#alertas-protocolos');
  if (!lista.length) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <div class="cartao">
      <h2>Protocolos da Cosern para cobrar</h2>
      ${lista.map((p) => `
        <div class="alerta ${p.dias < 0 ? 'risco_corte' : 'a_vencer'}">
          <h3>Protocolo ${esc(p.numero)}: prazo ${esc(dataBR(p.prazo))} (${esc(textoPrazo(p.dias))}) · ${esc(p.carregador_nome || 'Sem carregador')} · UC ${esc(formatarUc(p))}</h3>
          <div class="ajuda">${esc(p.endereco || '')}${p.observacao ? ' · ' + esc(p.observacao) : ''} · Entre em contato com a Cosern e, se ganhar novo prazo, atualize na aba Protocolos Cosern.</div>
        </div>`).join('')}
    </div>`;
}

// ---------- Protocolos ----------
let protocoloEditando = null;

async function carregarProtocolos() {
  estado.protocolos = await api('/protocolos');
  const ucs = estado.unidades.slice().sort((a, b) => String(a.carregador_nome || 'zzz').localeCompare(String(b.carregador_nome || 'zzz')));
  preencherSelect('#protocolo-uc', ucs.map((u) => [u.uc,
    `UC ${formatarUc(u)} · ${u.carregador_nome || 'sem carregador'}${/deslig/i.test(u.situacao || '') ? ' · DESLIGADA' : ''}`]), 'Unidade consumidora…');
  desenharProtocolos();
}

function desenharProtocolos() {
  const tb = $('#tabela-protocolos');
  if (!estado.protocolos.length) {
    tb.innerHTML = '<tr><td colspan="7" class="sem-dados">Nenhum protocolo cadastrado.</td></tr>';
    return;
  }
  const hoje = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Fortaleza' }));
  hoje.setHours(0, 0, 0, 0);
  tb.innerHTML = estado.protocolos.map((p) => {
    const aberto = p.situacao === 'aberto';
    const dias = p.prazo ? Math.round((new Date(p.prazo + 'T00:00:00') - hoje) / 86400000) : null;
    const faturas = (p.faturas_detalhe || []).map((f) => `${mesBR(f.mes_referencia)} ${real(f.valor)}`).join('<br>') || '—';
    const unidade = `${esc(p.carregador_nome || 'Sem carregador')}<br><span class="ajuda">UC ${esc(formatarUc(p))}</span>`;
    if (String(p.id) === String(protocoloEditando)) {
      return `<tr class="editando">
        <td>${unidade}</td>
        <td><input class="ed-numero curto" value="${esc(p.numero)}"></td>
        <td>${faturas}</td>
        <td>${esc(dataBR(p.aberto_em) || '—')}</td>
        <td><input type="date" class="ed-prazo" value="${esc(p.prazo || '')}"></td>
        <td><input class="ed-obs" value="${esc(p.observacao || '')}"></td>
        <td class="acoes-linha"><button data-salvar-protocolo="${p.id}">Salvar</button> <button class="secundario" data-cancelar-protocolo="1">Cancelar</button></td>
      </tr>`;
    }
    const prazo = !aberto ? `<span class="situacao paga">Resolvido</span>`
      : dias === null ? '—'
      : `${esc(dataBR(p.prazo))}<br><span class="situacao ${dias < 0 ? 'vencida' : dias <= 5 ? 'aberta' : 'paga'}">${esc(textoPrazo(dias))}</span>`;
    return `<tr class="${aberto ? '' : 'apagado'}">
      <td>${unidade}</td>
      <td><b>${esc(p.numero)}</b></td>
      <td>${faturas}</td>
      <td>${esc(dataBR(p.aberto_em) || '—')}</td>
      <td>${prazo}</td>
      <td>${esc(p.observacao || '')}</td>
      <td class="acoes-linha">
        ${aberto ? `<button class="secundario" data-editar-protocolo="${p.id}">Alterar prazo</button>
        <button class="secundario" data-resolver-protocolo="${p.id}">Resolvido</button>`
        : `<button class="secundario" data-reabrir-protocolo="${p.id}">Reabrir</button>`}
        <button class="perigo" data-apagar-protocolo="${p.id}">Remover</button>
      </td>
    </tr>`;
  }).join('');
}

$('#protocolo-uc').addEventListener('change', async (e) => {
  const el = $('#protocolo-faturas');
  if (!e.target.value) { el.innerHTML = 'Escolha a unidade para ver as faturas em aberto dela.'; return; }
  const faturas = (await api('/faturas?uc=' + encodeURIComponent(e.target.value)))
    .filter((f) => !/pag|m[ií]nima|quitad/i.test(f.status || ''))
    .sort((a, b) => String(a.mes_referencia).localeCompare(String(b.mes_referencia)));
  el.innerHTML = faturas.length
    ? '<b>Faturas contestadas neste protocolo:</b> ' + faturas.map((f) => `
        <label class="inline escolha-fatura"><input type="checkbox" value="${esc(f.numero)}" checked>
          ${esc(mesBR(f.mes_referencia))} · venc. ${esc(dataBR(f.vencimento))} · ${esc(real(f.valor))}</label>`).join('')
    : 'Esta unidade não tem faturas em aberto.';
});

$('#form-protocolo').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/protocolos', {
      method: 'POST',
      body: {
        uc: $('#protocolo-uc').value,
        numero: $('#protocolo-numero').value,
        aberto_em: $('#protocolo-aberto').value,
        prazo: $('#protocolo-prazo').value,
        observacao: $('#protocolo-obs').value,
        faturas: [...document.querySelectorAll('#protocolo-faturas input:checked')].map((i) => i.value),
      },
    });
    e.target.reset();
    $('#protocolo-faturas').innerHTML = 'Escolha a unidade para ver as faturas em aberto dela.';
    await Promise.all([carregarProtocolos(), carregarAlertas()]);
  } catch (err) { alert(err.message); }
});

$('#tabela-protocolos').addEventListener('click', async (e) => {
  const d = e.target.dataset;
  try {
    if (d.editarProtocolo) { protocoloEditando = d.editarProtocolo; desenharProtocolos(); return; }
    if (d.cancelarProtocolo) { protocoloEditando = null; desenharProtocolos(); return; }
    if (d.salvarProtocolo) {
      const tr = e.target.closest('tr');
      await api('/protocolos/' + d.salvarProtocolo, {
        method: 'PUT',
        body: { numero: tr.querySelector('.ed-numero').value, prazo: tr.querySelector('.ed-prazo').value, observacao: tr.querySelector('.ed-obs').value },
      });
      protocoloEditando = null;
    } else if (d.resolverProtocolo) {
      await api('/protocolos/' + d.resolverProtocolo, { method: 'PUT', body: { situacao: 'resolvido' } });
    } else if (d.reabrirProtocolo) {
      await api('/protocolos/' + d.reabrirProtocolo, { method: 'PUT', body: { situacao: 'aberto' } });
    } else if (d.apagarProtocolo) {
      if (!confirm('Remover este protocolo?')) return;
      await api('/protocolos/' + d.apagarProtocolo, { method: 'DELETE' });
    } else return;
    await Promise.all([carregarProtocolos(), carregarAlertas()]);
  } catch (err) { alert(err.message); }
});

$('#form-config').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  await api('/configuracoes', {
    method: 'PUT',
    body: { corte_qtd_vencidas: f.corte_qtd_vencidas.value, corte_dias_atraso: f.corte_dias_atraso.value, aviso_dias_antes: f.aviso_dias_antes.value },
  });
  await carregarAlertas();
});


// ---------- Início (resumo geral) ----------
const realCurto = (n) => {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e6) return 'R$ ' + (v / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mi';
  if (Math.abs(v) >= 1e3) return 'R$ ' + (v / 1e3).toLocaleString('pt-BR', { maximumFractionDigits: 0 }) + ' mil';
  return real(v);
};
const pctBR = (n) => (Number.isFinite(n) ? n.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%' : '—');
function variacao(atual, anterior) {
  if (!anterior) return '';
  const v = ((atual - anterior) / Math.abs(anterior)) * 100;
  if (!Number.isFinite(v)) return '';
  const sobe = v >= 0;
  return `<span class="variacao ${sobe ? 'sobe' : 'desce'}">${sobe ? '▲' : '▼'} ${pctBR(Math.abs(v))}</span><span class="vs">vs mês anterior</span>`;
}

function graficoMeses(meses, totais, mesAtual) {
  const W = 720, H = 240, esq = 58, dir = 12, topo = 16, base = 30;
  const larg = W - esq - dir, alt = H - topo - base;
  const valores = meses.map((m) => totais[m] || { receita: 0, lucro: 0 });
  const max = Math.max(1, ...valores.map((v) => v.receita));
  const min = Math.min(0, ...valores.map((v) => v.lucro));
  const escala = (v) => topo + alt - ((v - min) / (max - min)) * alt;
  const passo = larg / meses.length;
  const barra = Math.min(34, passo * 0.56);
  const linhas = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = min + (max - min) * f;
    const y = escala(v);
    return `<line x1="${esq}" x2="${W - dir}" y1="${y}" y2="${y}" stroke="#eef1ef"/><text x="${esq - 8}" y="${y + 4}" text-anchor="end" class="g-eixo">${realCurto(v).replace('R$ ', '')}</text>`;
  }).join('');
  const zero = escala(0);
  const barras = meses.map((m, i) => {
    const v = valores[i];
    const x = esq + passo * i + (passo - barra) / 2;
    const y = escala(v.receita);
    const atual = m === mesAtual;
    return `<rect x="${x}" y="${y}" width="${barra}" height="${Math.max(0, zero - y)}" rx="5" class="g-barra${atual ? ' atual' : ''}"><title>${mesBR(m)}: receita ${real(v.receita)}</title></rect>
      <text x="${x + barra / 2}" y="${H - 10}" text-anchor="middle" class="g-eixo">${mesBR(m).slice(0, 3)}</text>`;
  }).join('');
  const pontos = meses.map((m, i) => [esq + passo * i + passo / 2, escala(valores[i].lucro)]);
  const caminho = pontos.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const bolinhas = pontos.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="3.5" class="g-ponto"><title>${mesBR(meses[i])}: lucro ${real(valores[i].lucro)}</title></circle>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" class="grafico" role="img" aria-label="Receita e lucro por mês">
    ${linhas}<line x1="${esq}" x2="${W - dir}" y1="${zero}" y2="${zero}" stroke="#d5dcd8"/>
    ${barras}<path d="${caminho}" class="g-linha"/>${bolinhas}</svg>
    <div class="legenda"><span><i class="l-barra"></i>Receita bruta</span><span><i class="l-linha"></i>Lucro</span><span><i class="l-atual"></i>Mês atual (parcial)</span></div>`;
}

function desenharInicio() {
  if (!painel || !estado.alertas) return;
  const meses = painel.meses;
  const sel = $('#inicio-mes');
  const escolhido = sel.value;
  sel.innerHTML = [...meses].reverse().map((m) => `<option value="${m}">${mesBR(m)}${m === painel.mes_atual ? ' (até hoje)' : ''}</option>`).join('');
  const padrao = meses[meses.length - 2] || meses[0];
  const fechado = escolhido && meses.includes(escolhido) ? escolhido : padrao;
  sel.value = fechado;
  const anterior = meses[meses.indexOf(fechado) - 1];
  const t = painel.totais[fechado] || {};
  const tAnt = painel.totais[anterior] || {};
  const tAtual = painel.totais[painel.mes_atual] || {};
  const margem = t.receita_liquida ? (t.lucro / t.receita_liquida) * 100 : NaN;
  const margemAnt = tAnt.receita_liquida ? (tAnt.lucro / tAnt.receita_liquida) * 100 : NaN;
  const recargas = painel.carregadores.reduce((s, c) => s + ((c.meses[fechado] || {}).recargas || 0), 0);
  const recargasAnt = painel.carregadores.reduce((s, c) => s + ((c.meses[anterior] || {}).recargas || 0), 0);

  $('#inicio-titulo').textContent = `Resultado de ${mesBR(fechado)}`;
  const ehAtual = fechado === painel.mes_atual;
  $('#inicio-subtitulo').innerHTML = ehAtual
    ? '<span class="situacao provisorio">Mês em andamento</span> valores até hoje; a energia ainda é estimada'
    : `${t.provisorio ? '<span class="situacao provisorio">Provisório</span> ainda faltam contas da Cosern' : '<span class="situacao fechado">Fechado</span>'} · mês atual (${mesBR(painel.mes_atual)}) até hoje: receita ${esc(real(tAtual.receita || 0))}`;
  $('#inicio-kpis').innerHTML = [
    ['Receita bruta', real(t.receita), variacao(t.receita, tAnt.receita), ''],
    ['Lucro', real(t.lucro), variacao(t.lucro, tAnt.lucro), 'destaque'],
    ['Margem', pctBR(margem), Number.isFinite(margemAnt) ? `<span class="vs">${pctBR(margemAnt)} no mês anterior</span>` : '', ''],
    ['Recargas', recargas.toLocaleString('pt-BR'), variacao(recargas, recargasAnt), ''],
    ['Energia vendida', Math.round(t.kwh || 0).toLocaleString('pt-BR') + ' kWh', variacao(t.kwh, tAnt.kwh), ''],
  ].map(([r, v, d, cls]) => `<div class="kpi-grande ${cls}"><div class="rotulo">${r}</div><div class="valor${String(v).startsWith('-') ? ' negativo' : ''}">${esc(v)}</div><div class="delta">${d}</div></div>`).join('');

  $('#inicio-grafico').innerHTML = graficoMeses(meses, painel.totais, painel.mes_atual);

  // Ranking de carregadores no mês fechado
  const linhas = painel.carregadores
    .map((c) => ({ nome: c.nome, ...(c.meses[fechado] || {}) }))
    .filter((x) => x.receita > 0 || x.energia > 0);
  const ordenados = linhas.slice().sort((a, b) => b.lucro - a.lucro);
  const maior = Math.max(1, ...ordenados.map((x) => Math.abs(x.lucro)));
  const item = (x) => `<li><div class="rk-nome">${esc(x.nome)}</div>
      <div class="rk-barra"><span class="${x.lucro < 0 ? 'neg' : ''}" style="width:${Math.max(2, (Math.abs(x.lucro) / maior) * 100)}%"></span></div>
      <div class="rk-valor${x.lucro < 0 ? ' negativo' : ''}">${esc(real(x.lucro))}</div></li>`;
  const piores = ordenados.filter((x) => x.lucro < 0).reverse().slice(0, 5);
  $('#inicio-ranking').innerHTML = ordenados.length
    ? `<ol class="ranking">${ordenados.slice(0, 6).map(item).join('')}</ol>` +
      (piores.length ? `<h3 class="sub">Com prejuízo em ${esc(mesBR(fechado))}</h3><ol class="ranking">${piores.map(item).join('')}</ol>` : '')
    : '<p class="sem-dados">Sem recargas neste mês.</p>';

  // Pontos de atenção
  const a = estado.alertas;
  const riscos = a.itens.filter((i) => i.nivel === 'risco_corte');
  const vencidasValor = a.itens.reduce((s, i) => s + (i.valor_vencido || 0), 0);
  const unidadesVencidas = a.itens.filter((i) => i.nivel !== 'a_vencer').length;
  const aVencer = a.itens.reduce((s, i) => s + i.a_vencer.length, 0);
  const protVencidos = (a.protocolos || []).filter((p) => p.dias < 0).length;
  const protPerto = (a.protocolos || []).length - protVencidos;
  const p = painel.pendencias || {};
  const semContrato = linhas.filter((x) => x.sem_contrato && x.receita > 0).length;
  const atencao = [
    [riscos.length, 'unidade(s) com risco de corte', 'alertas', 'vermelho'],
    [unidadesVencidas, `unidade(s) com conta vencida · ${real(vencidasValor)}`, 'alertas', 'vermelho'],
    [protVencidos, 'protocolo(s) da Cosern com prazo vencido', 'protocolos', 'vermelho'],
    [protPerto, 'protocolo(s) com prazo chegando', 'protocolos', 'ambar'],
    [aVencer, `conta(s) vencendo nos próximos ${a.config.aviso_dias_antes} dias`, 'alertas', 'ambar'],
    [semContrato, 'carregador(es) com receita e sem contrato do local', 'contratos', 'ambar'],
    [p.unidades_sem_carregador || 0, 'unidade(s) da Cosern sem carregador', 'unidades', 'ambar'],
    [p.usinas_sem_rateio || 0, 'geradora(s) solar(es) com rateio abaixo de 100%', 'usinas', 'ambar'],
  ].filter(([n]) => n > 0);
  $('#inicio-atencao').innerHTML = atencao.length
    ? atencao.map(([n, txt, abaDestino, cor]) => `<button class="atencao ${cor}" data-ir="${abaDestino}"><b>${n}</b><span>${esc(txt)}</span><i>›</i></button>`).join('')
    : '<p class="tudo-certo">Tudo em dia: nenhuma conta vencida nem pendência.</p>';

  // Atualização dos dados
  const quando = (d) => (d ? new Date(d).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : 'nunca');
  const ultimaCosern = estado.logins.map((l) => l.ultima_sincronizacao).filter(Boolean).sort().pop();
  $('#inicio-dados').innerHTML = `
    <div><span class="rotulo">Recargas da Tupi</span><b>${esc(quando(p.ultima_tupi))}</b><span class="ajuda">atualiza sozinha a cada 6 horas</span></div>
    <div><span class="rotulo">Contas da Cosern</span><b>${esc(quando(ultimaCosern))}</b><span class="ajuda">em Logins Cosern › Entrar e atualizar</span></div>
    <div><span class="rotulo">Carregadores</span><b>${painel.carregadores.length}</b><span class="ajuda">${estado.unidades.length} unidades da Cosern</span></div>`;
}

$('#inicio-mes').addEventListener('change', desenharInicio);
$('#aba-inicio').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ir]');
  if (b) document.querySelector(`nav button[data-aba="${b.dataset.ir}"]`).click();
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
    await api('/entrar', { method: 'POST', body: { usuario: $('#entrar-usuario').value, senha: $('#senha').value } });
    $('#erro-entrar').textContent = '';
    $('#senha').value = '';
    iniciar();
  } catch (err) {
    $('#erro-entrar').textContent = err.message;
  }
});

$('#form-primeiro').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('#primeiro-senha').value !== $('#primeiro-senha2').value) {
    $('#erro-primeiro').textContent = 'As duas senhas novas não são iguais.';
    return;
  }
  try {
    await api('/primeiro-acesso', {
      method: 'POST',
      body: {
        senha_plataforma: $('#primeiro-senha-plataforma').value,
        nome: $('#primeiro-nome').value,
        usuario: $('#primeiro-usuario').value,
        senha: $('#primeiro-senha').value,
      },
    });
    e.target.reset();
    $('#erro-primeiro').textContent = '';
    iniciar();
  } catch (err) {
    $('#erro-primeiro').textContent = err.message;
  }
});

// ---------- Usuários ----------
async function carregarUsuarios() {
  if (!estado.eu || !estado.eu.admin) return;
  estado.usuarios = await api('/usuarios');
  desenharUsuarios();
}

function desenharUsuarios() {
  const tb = $('#tabela-usuarios');
  tb.innerHTML = estado.usuarios.map((u) => {
    const eu = u.id === estado.eu.id;
    const acesso = u.ultimo_acesso ? new Date(u.ultimo_acesso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : 'nunca entrou';
    return `<tr class="${u.ativo ? '' : 'apagado'}">
      <td>${esc(u.nome)}${eu ? ' <span class="ajuda">(você)</span>' : ''}</td>
      <td>${esc(u.usuario)}</td>
      <td>${u.admin ? 'Administrador' : 'Usuário'}</td>
      <td>${u.ativo ? '<span class="situacao paga">Ativo</span>' : '<span class="situacao vencida">Desativado</span>'}</td>
      <td>${esc(acesso)}</td>
      <td class="acoes-linha">${eu ? '' : `
        <button class="secundario" data-senha-usuario="${u.id}">Nova senha</button>
        <button class="secundario" data-admin-usuario="${u.id}" data-valor="${u.admin ? '0' : '1'}">${u.admin ? 'Tirar admin' : 'Tornar admin'}</button>
        <button class="secundario" data-ativo-usuario="${u.id}" data-valor="${u.ativo ? '0' : '1'}">${u.ativo ? 'Desativar' : 'Reativar'}</button>
        <button class="perigo" data-apagar-usuario="${u.id}">Remover</button>`}
      </td>
    </tr>`;
  }).join('');
}

$('#form-usuario').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/usuarios', {
      method: 'POST',
      body: { nome: $('#novo-nome').value, usuario: $('#novo-usuario').value, senha: $('#novo-senha').value, admin: $('#novo-admin').checked },
    });
    e.target.reset();
    await carregarUsuarios();
  } catch (err) { alert(err.message); }
});

$('#tabela-usuarios').addEventListener('click', async (e) => {
  const d = e.target.dataset;
  try {
    if (d.senhaUsuario) {
      const nova = prompt('Digite a nova senha provisória (mínimo 8 caracteres):');
      if (!nova) return;
      await api('/usuarios/' + d.senhaUsuario, { method: 'PUT', body: { senha: nova } });
      alert('Senha trocada. Passe a nova senha para a pessoa.');
    } else if (d.adminUsuario) {
      await api('/usuarios/' + d.adminUsuario, { method: 'PUT', body: { admin: d.valor === '1' } });
    } else if (d.ativoUsuario) {
      await api('/usuarios/' + d.ativoUsuario, { method: 'PUT', body: { ativo: d.valor === '1' } });
    } else if (d.apagarUsuario) {
      if (!confirm('Remover este usuário? Ele não conseguirá mais entrar.')) return;
      await api('/usuarios/' + d.apagarUsuario, { method: 'DELETE' });
    } else return;
    await carregarUsuarios();
  } catch (err) { alert(err.message); }
});

$('#form-minha-senha').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#minha-senha-ok').textContent = '';
  if ($('#minha-nova').value !== $('#minha-nova2').value) return alert('As duas senhas novas não são iguais.');
  try {
    await api('/eu/senha', { method: 'PUT', body: { atual: $('#minha-atual').value, nova: $('#minha-nova').value } });
    e.target.reset();
    $('#minha-senha-ok').textContent = '✓ Senha trocada';
  } catch (err) { alert(err.message); }
});

$('#botao-sair').addEventListener('click', async () => {
  await api('/sair', { method: 'POST' }).catch(() => {});
  mostrarTela('entrar');
});

async function iniciar() {
  try {
    estado.eu = await api('/eu');
  } catch (e) {
    const acesso = await fetch('/api/acesso').then((r) => r.json()).catch(() => ({}));
    $('#form-entrar').classList.toggle('escondido', !!acesso.primeiro_acesso);
    $('#form-primeiro').classList.toggle('escondido', !acesso.primeiro_acesso);
    mostrarTela('entrar');
    return;
  }
  $('#usuario-atual').textContent = estado.eu.nome;
  $('#usuario-atual').dataset.inicial = (estado.eu.nome || '?').trim().charAt(0).toUpperCase();
  $('#cartao-usuarios').classList.toggle('escondido', !estado.eu.admin);
  mostrarTela('app');
  verificarExtensao();
  try {
    await Promise.all([carregarTudo(), carregarUsuarios()]);
  } catch (e) {
    console.error(e);
  }
}

iniciar();
