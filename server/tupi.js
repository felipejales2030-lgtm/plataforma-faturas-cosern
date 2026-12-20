// Integração com a Tupi pela API OCPI 2.2.1 (estações e recargas).
const { pool } = require('./db');

const BASE = 'https://ocpi.tupinrg.app/2.2.1';
const LIMITE = 100;

function token() {
  const t = (process.env.TUPI_TOKEN || '').trim();
  if (!t) throw new Error('Falta a variável TUPI_TOKEN no Railway.');
  return t.replace(/^Token\s+/i, '');
}

async function migrarTupi() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS estacoes (
      id TEXT PRIMARY KEY,
      nome TEXT,
      endereco TEXT,
      cidade TEXT,
      carregador_id INTEGER REFERENCES carregadores(id) ON DELETE SET NULL,
      atualizado_em TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS recargas (
      id TEXT PRIMARY KEY,
      estacao_id TEXT NOT NULL,
      inicio TIMESTAMPTZ,
      fim TIMESTAMPTZ,
      kwh NUMERIC(12,3),
      valor NUMERIC(12,2),
      status TEXT,
      atualizado_tupi TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS recargas_estacao_inicio_idx ON recargas(estacao_id, inicio);
    CREATE TABLE IF NOT EXISTS sincronizacoes_tupi (
      id SERIAL PRIMARY KEY,
      iniciada_em TIMESTAMPTZ DEFAULT now(),
      terminada_em TIMESTAMPTZ,
      estacoes INTEGER,
      recargas INTEGER,
      erro TEXT
    );
  `);
}

async function buscarTudo(caminho, parametros = {}) {
  const itens = [];
  let offset = 0;
  for (let pagina = 0; pagina < 500; pagina++) {
    const qs = new URLSearchParams({ ...parametros, limit: String(LIMITE), offset: String(offset) });
    const r = await fetch(`${BASE}/${caminho}?${qs}`, {
      headers: { Authorization: `Token ${token()}`, Accept: 'application/json' },
    });
    const corpo = await r.json().catch(() => ({}));
    if (!r.ok || (corpo.status_code && corpo.status_code !== 1000)) {
      throw new Error(`Tupi respondeu ${r.status}: ${corpo.status_message || 'erro'}`);
    }
    const dados = Array.isArray(corpo.data) ? corpo.data : [];
    itens.push(...dados);
    const total = Number(r.headers.get('x-total-count'));
    const temProxima = /rel="?next"?/.test(r.headers.get('link') || '');
    offset += dados.length;
    if (!dados.length || (!temProxima && (!total || offset >= total))) break;
  }
  return itens;
}

let rodando = null;

async function sincronizarTupi({ desde } = {}) {
  if (rodando) return rodando;
  rodando = (async () => {
    const { rows: [registro] } = await pool.query('INSERT INTO sincronizacoes_tupi DEFAULT VALUES RETURNING id');
    try {
      // Estações
      const locais = await buscarTudo('locations');
      for (const l of locais) {
        await pool.query(
          `INSERT INTO estacoes (id, nome, endereco, cidade, atualizado_em) VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (id) DO UPDATE SET nome = EXCLUDED.nome, endereco = EXCLUDED.endereco,
             cidade = EXCLUDED.cidade, atualizado_em = now()`,
          [String(l.id), l.name || null, l.address || null, l.city || null]
        );
      }

      // Recargas: da última sincronização (com folga de 3 dias) ou dos últimos 13 meses
      let inicio = desde;
      if (!inicio) {
        const { rows } = await pool.query('SELECT max(atualizado_tupi) AS ultima FROM recargas');
        const ultima = rows[0].ultima ? new Date(rows[0].ultima) : null;
        inicio = ultima
          ? new Date(ultima.getTime() - 3 * 86400000)
          : new Date(Date.now() - 395 * 86400000);
      }
      // Busca em janelas de 15 dias (a API da Tupi falha com períodos longos)
      const semMs = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
      const sessoes = [];
      const falhas = [];
      const agora = Date.now();
      for (let t = new Date(inicio).getTime(); t < agora; t += 15 * 86400000) {
        const de = new Date(t);
        const ate = new Date(Math.min(t + 15 * 86400000, agora));
        try {
          sessoes.push(...(await buscarTudo('sessions', { date_from: semMs(de), date_to: semMs(ate) })));
        } catch (e) {
          falhas.push(`${semMs(de).slice(0, 10)}: ${e.message}`);
          console.error('Tupi sessions', semMs(de), semMs(ate), e.message);
        }
      }
      if (falhas.length && !sessoes.length) throw new Error(falhas[0]);
      for (const s of sessoes) {
        const valor = s.total_cost ? (s.total_cost.incl_vat ?? s.total_cost.excl_vat) : null;
        await pool.query(
          `INSERT INTO recargas (id, estacao_id, inicio, fim, kwh, valor, status, atualizado_tupi)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO UPDATE SET estacao_id = EXCLUDED.estacao_id, inicio = EXCLUDED.inicio, fim = EXCLUDED.fim,
             kwh = EXCLUDED.kwh, valor = EXCLUDED.valor, status = EXCLUDED.status, atualizado_tupi = EXCLUDED.atualizado_tupi`,
          [String(s.id), String(s.location_id || s.evse_uid || ''), s.start_date_time || null, s.end_date_time || null,
            s.kwh ?? null, valor, s.status || null, s.last_updated || null]
        );
      }
      await pool.query(
        'UPDATE sincronizacoes_tupi SET terminada_em = now(), estacoes = $1, recargas = $2, erro = $3 WHERE id = $4',
        [locais.length, sessoes.length, falhas.length ? `Algumas janelas falharam: ${falhas.slice(0, 3).join('; ')}` : null, registro.id]
      );
      return { estacoes: locais.length, recargas: sessoes.length };
    } catch (e) {
      await pool.query('UPDATE sincronizacoes_tupi SET terminada_em = now(), erro = $1 WHERE id = $2', [e.message, registro.id]);
      throw e;
    }
  })();
  try {
    return await rodando;
  } finally {
    rodando = null;
  }
}

function agendarTupi() {
  if (!process.env.TUPI_TOKEN) return;
  const rodar = () => sincronizarTupi().catch((e) => console.error('Tupi:', e.message));
  setTimeout(rodar, 20 * 1000);
  setInterval(rodar, 6 * 60 * 60 * 1000); // a cada 6 horas
}

module.exports = { migrarTupi, sincronizarTupi, agendarTupi };
