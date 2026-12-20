// Regras de negócio: como ler os dados da Neoenergia e quando alertar.

const soDigitos = (s) => String(s || '').replace(/\D/g, '');

function dataValida(s) {
  if (!s) return null;
  const txt = String(s).trim();
  let m = txt.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] === '0000' ? null : `${m[1]}-${m[2]}-${m[3]}`;
  m = txt.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

function numero(s) {
  if (s === null || s === undefined || s === '') return null;
  let txt = String(s).trim();
  if (txt.includes(',')) txt = txt.replace(/\./g, '').replace(',', '.');
  const n = Number(txt);
  return Number.isFinite(n) ? n : null;
}

function mesReferencia(f) {
  const bruto = f.mesReferencia || f.dataCompetencia || '';
  let m = String(bruto).match(/^(\d{4})[\/-](\d{2})/);
  if (m) return `${m[1]}-${m[2]}`;
  m = String(bruto).match(/^(\d{2})\/(\d{4})/);
  if (m) return `${m[2]}-${m[1]}`;
  return null;
}

function normalizarFatura(f) {
  return {
    numero: String(f.numeroFatura || '').trim() || null,
    mes_referencia: mesReferencia(f),
    vencimento: dataValida(f.dataVencimento),
    valor: numero(f.valorEmissao),
    status: String(f.statusFatura || '').trim() || null,
    data_pagamento: dataValida(f.dataPagamento),
    periodo_inicio: dataValida(f.dataInicioPeriodo),
    periodo_fim: dataValida(f.dataFimPeriodo),
  };
}

function normalizarUnidade(u) {
  const local = u.local || {};
  const endereco = [local.endereco, local.bairro, local.municipio].filter(Boolean).join(', ');
  return {
    uc: soDigitos(u.uc) || null,
    codigo_aneel: u.codigoUcAneel || null,
    endereco: endereco || null,
    situacao: u.status || null,
  };
}

const estaPaga = (status) => /pag|m[ií]nima|quitad/i.test(String(status || ''));

function hojeNoBrasil() {
  // Natal usa UTC-3 o ano todo
  const agora = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return agora.toISOString().slice(0, 10);
}

function diasEntre(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

// Agrupa as faturas em aberto por unidade e classifica o risco.
function calcularAlertas(faturas, config, hoje = hojeNoBrasil()) {
  const porUc = new Map();
  for (const f of faturas) {
    if (estaPaga(f.status) || !f.vencimento) continue;
    const atraso = diasEntre(f.vencimento, hoje);
    let item = porUc.get(f.uc);
    if (!item) {
      item = {
        uc: f.uc,
        codigo_aneel: f.codigo_aneel,
        situacao: f.situacao,
        endereco: f.endereco,
        login_nome: f.login_nome,
        carregador_nome: f.carregador_nome,
        vencidas: [],
        a_vencer: [],
      };
      porUc.set(f.uc, item);
    }
    const resumo = {
      protocolo: f.protocolo || null,
      numero: f.numero,
      mes_referencia: f.mes_referencia,
      vencimento: f.vencimento,
      valor: Number(f.valor),
      dias: atraso,
    };
    if (atraso > 0) item.vencidas.push(resumo);
    else if (-atraso <= config.aviso_dias_antes) item.a_vencer.push(resumo);
  }

  const lista = [];
  for (const item of porUc.values()) {
    if (!item.vencidas.length && !item.a_vencer.length) continue;
    item.qtd_vencidas = item.vencidas.length;
    // Faturas contestadas em protocolo aberto na Cosern aparecem, mas não contam para o risco de corte
    const semProtocolo = item.vencidas.filter((f) => !f.protocolo);
    item.qtd_em_protocolo = item.qtd_vencidas - semProtocolo.length;
    item.maior_atraso = item.vencidas.reduce((m, f) => Math.max(m, f.dias), 0);
    const maiorAtrasoSemProtocolo = semProtocolo.reduce((m, f) => Math.max(m, f.dias), 0);
    item.valor_vencido = item.vencidas.reduce((s, f) => s + (f.valor || 0), 0);
    if (
      semProtocolo.length > 0 &&
      (semProtocolo.length >= config.corte_qtd_vencidas || maiorAtrasoSemProtocolo >= config.corte_dias_atraso)
    ) {
      item.nivel = 'risco_corte';
    } else if (item.qtd_vencidas > 0) {
      item.nivel = 'vencida';
    } else {
      item.nivel = 'a_vencer';
    }
    lista.push(item);
  }
  const ordem = { risco_corte: 0, vencida: 1, a_vencer: 2 };
  lista.sort((a, b) => ordem[a.nivel] - ordem[b.nivel] || b.maior_atraso - a.maior_atraso);
  return { hoje, config, itens: lista };
}

module.exports = { calcularAlertas, normalizarFatura, normalizarUnidade, estaPaga };
