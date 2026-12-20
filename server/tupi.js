// Integração com a Tupi pela API OCPI 2.2.1 (estações e recargas).
const { pool, garantirGrupos } = require('./db');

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
    -- Nas recargas a Tupi manda o "stationID" (ex.: CPONENG10), que fica nos EVSEs do local, não o id do local.
    CREATE TABLE IF NOT EXISTS tupi_dias_falhos (dia DATE PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS estacao_codigos (
      codigo TEXT PRIMARY KEY,
      estacao_id TEXT NOT NULL REFERENCES estacoes(id) ON DELETE CASCADE
    );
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
const exemploLocal = { valor: null };

async function sincronizarTupi({ desde } = {}) {
  if (rodando) return rodando;
  rodando = (async () => {
    const { rows: [registro] } = await pool.query('INSERT INTO sincronizacoes_tupi DEFAULT VALUES RETURNING id');
    try {
      // Estações
      const locais = await buscarTudo('locations');
      exemploLocal.valor = locais[0] ? JSON.parse(JSON.stringify(locais[0], (k, v) => (k === 'coordinates' || k === 'images' ? undefined : v))) : null;
      for (const l of locais) {
        await pool.query(
          `INSERT INTO estacoes (id, nome, endereco, cidade, atualizado_em) VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (id) DO UPDATE SET nome = EXCLUDED.nome, endereco = EXCLUDED.endereco,
             cidade = EXCLUDED.cidade, atualizado_em = now()`,
          [String(l.id), l.name || null, l.address || null, l.city || null]
        );
      }

      // Códigos que as recargas usam para apontar para cada local (stationID dos EVSEs)
      const codigos = new Map();
      for (const l of locais) {
        const id = String(l.id);
        const lista = [l.station_id, l.stationID, l.stationId];
        for (const e of l.evses || []) lista.push(e.uid, e.evse_id, e.station_id, e.stationID);
        for (const c of lista) if (c && String(c) !== id) codigos.set(String(c), id);
      }
      for (const [codigo, estacaoId] of codigos) {
        await pool.query(
          `INSERT INTO estacao_codigos (codigo, estacao_id) VALUES ($1, $2)
           ON CONFLICT (codigo) DO UPDATE SET estacao_id = EXCLUDED.estacao_id`, [codigo, estacaoId]);
      }
      // Corrige recargas já gravadas com o código no lugar do id do local
      await pool.query(`UPDATE recargas r SET estacao_id = c.estacao_id FROM estacao_codigos c WHERE r.estacao_id = c.codigo`);
      const { rows: todosCodigos } = await pool.query('SELECT codigo, estacao_id FROM estacao_codigos');
      for (const c of todosCodigos) codigos.set(c.codigo, c.estacao_id);
      const traduzir = (s) => {
        const bruto = String(s.location_id || s.evse_uid || '');
        return codigos.get(bruto) || codigos.get(String(s.evse_uid || '')) || bruto;
      };

      await garantirGrupos();

      // Recargas: da última sincronização (com folga de 3 dias) ou dos últimos 13 meses
      let inicio = desde;
      // Uma vez só: busca de novo os últimos 13 meses inteiros, para preencher buracos de sincronizações antigas
      const { rows: [revisao] } = await pool.query("SELECT valor FROM configuracoes WHERE chave = 'tupi_revisao_completa'");
      const fazerRevisao = !inicio && !revisao;
      if (fazerRevisao) inicio = new Date(Date.now() - 395 * 86400000);
      if (!inicio) {
        const { rows } = await pool.query('SELECT max(atualizado_tupi) AS ultima FROM recargas');
        const ultima = rows[0].ultima ? new Date(rows[0].ultima) : null;
        inicio = ultima
          ? new Date(ultima.getTime() - 3 * 86400000)
          : new Date(Date.now() - 395 * 86400000);
      }
      // Busca em janelas de 15 dias (a API da Tupi falha com períodos longos).
      // Se uma janela falhar, tenta dia por dia. Grava cada janela assim que chega.
      const semMs = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
      const falhas = [];
      let qtd = 0;
      const gravar = async (lista) => {
        for (const s of lista) {
          const valor = s.total_cost ? (s.total_cost.incl_vat ?? s.total_cost.excl_vat) : null;
          await pool.query(
            `INSERT INTO recargas (id, estacao_id, inicio, fim, kwh, valor, status, atualizado_tupi)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (id) DO UPDATE SET estacao_id = EXCLUDED.estacao_id, inicio = EXCLUDED.inicio, fim = EXCLUDED.fim,
               kwh = EXCLUDED.kwh, valor = EXCLUDED.valor, status = EXCLUDED.status, atualizado_tupi = EXCLUDED.atualizado_tupi`,
            [String(s.id), traduzir(s), s.start_date_time || null, s.end_date_time || null,
              s.kwh ?? null, valor, s.status || null, s.last_updated || null]
          );
        }
        qtd += lista.length;
      };
      const janela = async (de, ate) => gravar(await buscarTudo('sessions', { date_from: semMs(de), date_to: semMs(ate) }));
      const agora = Date.now();
      for (let t = new Date(inicio).getTime(); t < agora; t += 15 * 86400000) {
        const fimJanela = Math.min(t + 15 * 86400000, agora);
        try {
          await janela(new Date(t), new Date(fimJanela));
        } catch (e) {
          console.error('Tupi: janela', semMs(new Date(t)), 'falhou, tentando dia por dia:', e.message);
          for (let d = t; d < fimJanela; d += 86400000) {
            try {
              await janela(new Date(d), new Date(Math.min(d + 86400000, fimJanela)));
            } catch (e2) {
              falhas.push(semMs(new Date(d)).slice(0, 10));
              console.error('Tupi: dia', semMs(new Date(d)).slice(0, 10), e2.message);
            }
          }
        }
      }
      // Dias que falharam antes: tenta de novo, um por um
      const { rows: pendentes } = await pool.query("SELECT to_char(dia, 'YYYY-MM-DD') AS dia FROM tupi_dias_falhos ORDER BY dia");
      for (const { dia } of pendentes) {
        if (falhas.includes(dia)) continue;
        const d = new Date(dia + 'T00:00:00Z').getTime();
        try {
          await janela(new Date(d), new Date(d + 86400000));
          await pool.query('DELETE FROM tupi_dias_falhos WHERE dia = $1', [dia]);
        } catch (e) {
          falhas.push(dia);
        }
      }
      for (const dia of falhas) await pool.query('INSERT INTO tupi_dias_falhos (dia) VALUES ($1) ON CONFLICT DO NOTHING', [dia]);
      if (fazerRevisao) {
        await pool.query("INSERT INTO configuracoes (chave, valor) VALUES ('tupi_revisao_completa', $1) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor", [new Date().toISOString()]);
      }

      // Recargas de estações que não estão mais na lista de locais da Tupi: cria a estação para não sumirem
      await pool.query(`
        INSERT INTO estacoes (id, nome, atualizado_em)
        SELECT DISTINCT r.estacao_id, 'Estação ' || r.estacao_id || ' (fora da lista atual da Tupi)', now()
        FROM recargas r
        WHERE r.estacao_id <> '' AND NOT EXISTS (SELECT 1 FROM estacoes e WHERE e.id = r.estacao_id)
        ON CONFLICT (id) DO NOTHING`);
      await garantirGrupos();

      if (falhas.length && !qtd) throw new Error('A Tupi não devolveu nenhuma recarga (erro 500).');
      const sessoes = { length: qtd };

      await pool.query(
        'UPDATE sincronizacoes_tupi SET terminada_em = now(), estacoes = $1, recargas = $2, erro = $3 WHERE id = $4',
        [locais.length, sessoes.length, falhas.length ? `A Tupi deu erro em ${falhas.length} dia(s), ex.: ${falhas.slice(0, 5).join(', ')}` : null, registro.id]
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

module.exports = { migrarTupi, sincronizarTupi, agendarTupi, exemploLocal };
