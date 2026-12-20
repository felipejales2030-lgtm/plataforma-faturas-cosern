const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Falta a variável DATABASE_URL (banco Postgres).');
  process.exit(1);
}

const pool = new Pool({
  connectionString,
  ssl: /sslmode=require|railway\.app|rlwy\.net/.test(connectionString) && !/localhost|\.internal/.test(connectionString)
    ? { rejectUnauthorized: false }
    : false,
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS logins (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      documento TEXT NOT NULL UNIQUE,
      ultima_sincronizacao TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS carregadores (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS unidades (
      uc TEXT PRIMARY KEY,
      login_id INTEGER REFERENCES logins(id) ON DELETE SET NULL,
      codigo_aneel TEXT,
      endereco TEXT,
      situacao TEXT,
      carregador_id INTEGER REFERENCES carregadores(id) ON DELETE SET NULL,
      atualizado_em TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS faturas (
      numero TEXT PRIMARY KEY,
      uc TEXT NOT NULL REFERENCES unidades(uc) ON DELETE CASCADE,
      mes_referencia TEXT,
      vencimento DATE,
      valor NUMERIC(12,2),
      status TEXT,
      data_pagamento DATE,
      atualizado_em TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS faturas_uc_idx ON faturas(uc);
    CREATE TABLE IF NOT EXISTS configuracoes (
      chave TEXT PRIMARY KEY,
      valor TEXT NOT NULL
    );
    ALTER TABLE faturas ADD COLUMN IF NOT EXISTS periodo_inicio DATE;
    ALTER TABLE faturas ADD COLUMN IF NOT EXISTS periodo_fim DATE;
    ALTER TABLE faturas ADD COLUMN IF NOT EXISTS pdf_baixado_em TIMESTAMPTZ;
    ALTER TABLE faturas ADD COLUMN IF NOT EXISTS pdf_indisponivel_em TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS contratos (
      id SERIAL PRIMARY KEY,
      carregador_id INTEGER NOT NULL REFERENCES carregadores(id) ON DELETE CASCADE,
      inicio TEXT NOT NULL,
      percentual NUMERIC(6,2) NOT NULL DEFAULT 0,
      aluguel NUMERIC(12,2) NOT NULL DEFAULT 0,
      observacao TEXT,
      UNIQUE (carregador_id, inicio)
    );
    ALTER TABLE unidades ADD COLUMN IF NOT EXISTS tipo TEXT NOT NULL DEFAULT 'consumo';
    ALTER TABLE unidades ADD COLUMN IF NOT EXISTS geracao_kwh_mes NUMERIC(12,1);
    CREATE TABLE IF NOT EXISTS rateio_usina (
      uc TEXT NOT NULL REFERENCES unidades(uc) ON DELETE CASCADE,
      carregador_id INTEGER NOT NULL REFERENCES carregadores(id) ON DELETE CASCADE,
      percentual NUMERIC(6,2) NOT NULL,
      PRIMARY KEY (uc, carregador_id)
    );
    ALTER TABLE contratos ADD COLUMN IF NOT EXISTS tarifa_energia NUMERIC(10,4) NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS usuarios (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      usuario TEXT NOT NULL UNIQUE,
      senha_hash TEXT NOT NULL,
      senha_versao INTEGER NOT NULL DEFAULT 1,
      admin BOOLEAN NOT NULL DEFAULT false,
      ativo BOOLEAN NOT NULL DEFAULT true,
      ultimo_acesso TIMESTAMPTZ,
      criado_em TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS faturas_pdf (
      numero TEXT PRIMARY KEY REFERENCES faturas(numero) ON DELETE CASCADE,
      pdf BYTEA NOT NULL,
      tamanho INTEGER,
      salvo_em TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS protocolos (
      id SERIAL PRIMARY KEY,
      uc TEXT NOT NULL REFERENCES unidades(uc) ON DELETE CASCADE,
      numero TEXT NOT NULL,
      faturas TEXT[] NOT NULL DEFAULT '{}',
      aberto_em DATE,
      prazo DATE,
      situacao TEXT NOT NULL DEFAULT 'aberto',
      observacao TEXT,
      criado_em TIMESTAMPTZ DEFAULT now(),
      resolvido_em TIMESTAMPTZ
    );
    INSERT INTO configuracoes (chave, valor) VALUES
      ('corte_qtd_vencidas', '2'),
      ('corte_dias_atraso', '30'),
      ('aviso_dias_antes', '5'),
      ('taxa_tupi', '0')
    ON CONFLICT (chave) DO NOTHING;
  `);
}

// Todo carregador da Tupi tem um grupo (usado no painel e nos contratos), mesmo sem conta da Cosern
async function garantirGrupos(cliente = pool) {
  const { rows } = await cliente.query('SELECT id, nome FROM estacoes WHERE carregador_id IS NULL');
  for (const e of rows) {
    const { rows: [c] } = await cliente.query(
      `INSERT INTO carregadores (nome) VALUES ($1) ON CONFLICT (nome) DO UPDATE SET nome = EXCLUDED.nome RETURNING id`,
      [(e.nome || e.id).trim()]
    );
    await cliente.query('UPDATE estacoes SET carregador_id = $1 WHERE id = $2', [c.id, e.id]);
  }
}

module.exports = { pool, migrate, garantirGrupos };
