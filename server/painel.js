// Painel de lucro por carregador, por MÊS DE USO.
// Receita: recargas iniciadas no mês. Energia: contas da Cosern rateadas pelos dias do período de leitura.
// Comissão: regra do contrato do local válida no mês (% das recargas e/ou aluguel fixo).
const { pool } = require('./db');

async function taxaTupi() {
  const { rows } = await pool.query("SELECT valor FROM configuracoes WHERE chave = 'taxa_tupi'");
  return rows.length ? Number(rows[0].valor) || 0 : 0;
}

const DIA = 86400000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const mesDe = (dataIso) => dataIso.slice(0, 7);

function hojeBR() {
  return iso(Date.now() - 3 * 3600 * 1000);
}

function ultimosMeses(qtd, ate = mesDe(hojeBR())) {
  const [a, m] = ate.split('-').map(Number);
  const lista = [];
  for (let i = qtd - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(a, m - 1 - i, 1));
    lista.push(d.toISOString().slice(0, 7));
  }
  return lista;
}

function diasDoMes(mes) {
  const [a, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}

// Período de consumo de uma fatura: [inicio, fim) em dias.
function periodoDaFatura(f) {
  if (f.periodo_inicio && f.periodo_fim && f.periodo_fim > f.periodo_inicio) {
    return [f.periodo_inicio, f.periodo_fim];
  }
  if (f.mes_referencia) {
    // Sem datas de leitura: considera o mês de referência inteiro
    const [a, m] = f.mes_referencia.split('-').map(Number);
    return [iso(Date.UTC(a, m - 1, 1)), iso(Date.UTC(a, m, 1))];
  }
  return null;
}

async function montarPainel(qtdMeses = 12) {
  const meses = ultimosMeses(qtdMeses);
  const taxa = await taxaTupi();
  const primeiroDia = meses[0] + '-01';
  const hoje = hojeBR();
  const mesAtual = mesDe(hoje);

  const [{ rows: carregadores }, { rows: contratos }, { rows: receitas }, { rows: faturas }, { rows: pend }] = await Promise.all([
    pool.query('SELECT id, nome FROM carregadores ORDER BY nome'),
    pool.query('SELECT carregador_id, inicio, percentual, aluguel, tarifa_energia FROM contratos ORDER BY inicio'),
    pool.query(`
      SELECT e.carregador_id, to_char(r.inicio AT TIME ZONE 'America/Fortaleza', 'YYYY-MM') AS mes,
             count(*)::int AS recargas, coalesce(sum(r.kwh), 0)::float AS kwh, coalesce(sum(r.valor), 0)::float AS valor
      FROM recargas r JOIN estacoes e ON e.id = r.estacao_id
      WHERE e.carregador_id IS NOT NULL AND r.inicio >= $1::date - interval '1 day'
        AND coalesce(r.status, '') NOT IN ('INVALID')
      GROUP BY 1, 2`, [primeiroDia]),
    pool.query(`
      -- Contas das unidades dos carregadores, e contas das geradoras solares divididas pelo rateio
      SELECT f.uc, u.carregador_id, f.valor::float AS valor, f.mes_referencia,
             to_char(f.periodo_inicio, 'YYYY-MM-DD') AS periodo_inicio, to_char(f.periodo_fim, 'YYYY-MM-DD') AS periodo_fim
      FROM faturas f JOIN unidades u ON u.uc = f.uc
      WHERE u.tipo <> 'usina' AND u.carregador_id IS NOT NULL AND f.valor IS NOT NULL
      UNION ALL
      SELECT f.uc || ':' || r.carregador_id, r.carregador_id, (f.valor * r.percentual / 100)::float, f.mes_referencia,
             to_char(f.periodo_inicio, 'YYYY-MM-DD'), to_char(f.periodo_fim, 'YYYY-MM-DD')
      FROM faturas f JOIN unidades u ON u.uc = f.uc JOIN rateio_usina r ON r.uc = u.uc
      WHERE u.tipo = 'usina' AND f.valor IS NOT NULL`),
    pool.query(`
      SELECT (SELECT count(*) FROM estacoes WHERE carregador_id IS NULL)::int AS estacoes_sem_carregador,
             (SELECT count(*) FROM unidades WHERE carregador_id IS NULL AND tipo <> 'usina' AND coalesce(situacao,'') <> 'DESLIGADA')::int AS unidades_sem_carregador,
             (SELECT count(*) FROM unidades u WHERE u.tipo = 'usina' AND coalesce(situacao,'') <> 'DESLIGADA'
                AND coalesce((SELECT sum(percentual) FROM rateio_usina r WHERE r.uc = u.uc), 0) < 100)::int AS usinas_sem_rateio,
             (SELECT max(terminada_em) FROM sincronizacoes_tupi WHERE erro IS NULL) AS ultima_tupi,
             (SELECT erro FROM sincronizacoes_tupi ORDER BY id DESC LIMIT 1) AS ultimo_erro_tupi`),
  ]);

  // Estrutura vazia
  const dados = new Map();
  for (const c of carregadores) {
    const porMes = {};
    for (const m of meses) {
      porMes[m] = { recargas: 0, kwh: 0, receita: 0, energia_real: 0, energia_estimada: 0, dias_sem_conta: 0 };
    }
    dados.set(c.id, { id: c.id, nome: c.nome, meses: porMes });
  }

  for (const r of receitas) {
    const item = dados.get(r.carregador_id);
    if (item && item.meses[r.mes]) {
      Object.assign(item.meses[r.mes], { recargas: r.recargas, kwh: r.kwh, receita: r.valor });
    }
  }

  // Energia: rateio diário por unidade consumidora
  const porUc = new Map();
  for (const f of faturas) {
    const p = periodoDaFatura(f);
    if (!p) continue;
    if (!porUc.has(f.uc)) porUc.set(f.uc, { carregador_id: f.carregador_id, faturas: [] });
    porUc.get(f.uc).faturas.push({ inicio: p[0], fim: p[1], valor: f.valor });
  }

  for (const { carregador_id, faturas: lista } of porUc.values()) {
    const item = dados.get(carregador_id);
    if (!item) continue;
    lista.sort((a, b) => a.inicio.localeCompare(b.inicio));
    const custoDia = new Map(); // dia -> custo
    for (const f of lista) {
      const dias = Math.round((Date.parse(f.fim) - Date.parse(f.inicio)) / DIA);
      if (dias <= 0) continue;
      for (let t = Date.parse(f.inicio); t < Date.parse(f.fim); t += DIA) {
        const d = iso(t);
        custoDia.set(d, (custoDia.get(d) || 0) + f.valor / dias);
      }
    }
    // Média diária das últimas 3 contas, para estimar dias ainda sem conta
    const ultimas = lista.slice(-3);
    const totalDias = ultimas.reduce((s, f) => s + Math.round((Date.parse(f.fim) - Date.parse(f.inicio)) / DIA), 0);
    const mediaDia = totalDias ? ultimas.reduce((s, f) => s + f.valor, 0) / totalDias : 0;
    const primeiroDiaUc = lista.length ? lista[0].inicio : null;

    for (const m of meses) {
      const alvo = item.meses[m];
      // No mês atual, só até hoje (para comparar com as recargas feitas até agora)
      const ultimoDiaConsiderado = m === mesAtual ? Number(hoje.slice(8, 10)) : diasDoMes(m);
      for (let dia = 1; dia <= ultimoDiaConsiderado; dia++) {
        const d = `${m}-${String(dia).padStart(2, '0')}`;
        if (primeiroDiaUc && d < primeiroDiaUc) continue;
        if (custoDia.has(d)) alvo.energia_real += custoDia.get(d);
        else {
          alvo.energia_estimada += mediaDia;
          alvo.dias_sem_conta += 1;
        }
      }
    }
  }

  // Contratos, lucro e situação
  const contratoNoMes = (carregadorId, mes) => {
    let vale = null;
    for (const c of contratos) if (c.carregador_id === carregadorId && c.inicio <= mes) vale = c;
    return vale;
  };

  const temUnidade = new Set([...porUc.values()].map((u) => u.carregador_id));
  const resultado = [];
  for (const item of dados.values()) {
    for (const m of meses) {
      const x = item.meses[m];
      const contrato = contratoNoMes(item.id, m);
      const pct = contrato ? Number(contrato.percentual) : 0;
      const aluguel = contrato ? Number(contrato.aluguel) : 0;
      const tarifa = contrato ? Number(contrato.tarifa_energia) : 0;
      x.tarifa_energia = tarifa;
      x.energia_local = x.kwh * tarifa; // energia paga ao dono do local (kWh da Tupi x tarifa)
      x.comissao_percentual = pct;
      x.comissao = (x.receita * pct) / 100;
      x.aluguel = aluguel;
      x.energia = x.energia_real + x.energia_estimada + x.energia_local;
      x.custo_local = x.comissao + x.aluguel;
      x.taxa_tupi = (x.receita * taxa) / 100; // take rate retido pela Tupi no repasse
      x.receita_liquida = x.receita - x.taxa_tupi;
      x.lucro = x.receita_liquida - x.energia - x.custo_local;
      x.margem = x.receita_liquida ? (x.lucro / x.receita_liquida) * 100 : null;
      x.sem_contrato = !contrato;
      x.tem_unidade = temUnidade.has(item.id);
      x.situacao = m >= mesAtual || x.dias_sem_conta > 0 ? 'provisorio' : 'fechado';
      for (const k of ['receita', 'taxa_tupi', 'receita_liquida', 'kwh', 'energia_real', 'energia_estimada', 'energia_local', 'energia', 'comissao', 'custo_local', 'lucro']) {
        x[k] = Math.round(x[k] * 100) / 100;
      }
    }
    resultado.push(item);
  }

  const totais = {};
  for (const m of meses) {
    const t = { receita: 0, taxa_tupi: 0, receita_liquida: 0, energia: 0, custo_local: 0, lucro: 0, kwh: 0, provisorio: false };
    for (const item of resultado) {
      const x = item.meses[m];
      t.receita += x.receita;
      t.taxa_tupi += x.taxa_tupi;
      t.receita_liquida += x.receita_liquida;
      t.energia += x.energia;
      t.custo_local += x.custo_local;
      t.lucro += x.lucro;
      t.kwh += x.kwh;
      if (x.situacao === 'provisorio') t.provisorio = true;
    }
    for (const k of ['receita', 'taxa_tupi', 'receita_liquida', 'energia', 'custo_local', 'lucro', 'kwh']) t[k] = Math.round(t[k] * 100) / 100;
    totais[m] = t;
  }

  return { meses, mes_atual: mesAtual, taxa_tupi: taxa, carregadores: resultado, totais, pendencias: pend[0] };
}

module.exports = { montarPainel, periodoDaFatura, ultimosMeses };
