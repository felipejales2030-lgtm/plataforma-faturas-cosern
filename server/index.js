const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const { pool, migrate, garantirGrupos } = require('./db');
const { calcularAlertas, normalizarFatura, normalizarUnidade } = require('./regras');
const { migrarTupi, sincronizarTupi, agendarTupi, exemploLocal } = require('./tupi');
const { montarPainel } = require('./painel');

const PORT = process.env.PORT || 3000;
const SENHA = process.env.APP_PASSWORD;
const SEGREDO = process.env.SESSION_SECRET || crypto.createHash('sha256').update('cosern:' + (SENHA || '')).digest('hex');

if (!SENHA) {
  console.error('Falta a variável APP_PASSWORD (senha para entrar na plataforma).');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20mb' }));
app.use(cookieParser(SEGREDO));

// ---------- Acesso: usuários e senhas ----------
const COOKIE = {
  signed: true,
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  maxAge: 1000 * 60 * 60 * 24 * 30,
};

function senhaDaPlataformaConfere(tentativa) {
  const a = crypto.createHash('sha256').update(String(tentativa || '')).digest();
  const b = crypto.createHash('sha256').update(SENHA).digest();
  return crypto.timingSafeEqual(a, b);
}

// Senhas guardadas só como "scrypt$sal$hash" (nunca a senha em si)
function gerarHash(senha) {
  const sal = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(senha), sal, 64);
  return `scrypt$${sal.toString('hex')}$${hash.toString('hex')}`;
}
function hashConfere(senha, guardado) {
  const [tipo, salHex, hashHex] = String(guardado || '').split('$');
  if (tipo !== 'scrypt' || !salHex || !hashHex) return false;
  const esperado = Buffer.from(hashHex, 'hex');
  const calculado = crypto.scryptSync(String(senha || ''), Buffer.from(salHex, 'hex'), esperado.length);
  return crypto.timingSafeEqual(esperado, calculado);
}
const HASH_FALSO = gerarHash(crypto.randomBytes(8).toString('hex'));

const normalizarUsuario = (u) => String(u || '').trim().toLowerCase();
function validarNovaSenha(senha) {
  if (String(senha || '').length < 8) return 'A senha precisa ter pelo menos 8 caracteres.';
  return null;
}
const USUARIO_VALIDO = /^[a-z0-9._-]{3,40}$/;

// Limite de tentativas: 10 erros seguidos bloqueiam por 15 minutos (por IP e por usuário)
const tentativas = new Map();
function bloqueado(chave) {
  const t = tentativas.get(chave);
  return !!(t && t.ate && t.ate > Date.now());
}
function registrarErro(chave) {
  const t = tentativas.get(chave) || { qtd: 0 };
  t.qtd += 1;
  if (t.qtd >= 10) { t.ate = Date.now() + 15 * 60 * 1000; t.qtd = 0; }
  tentativas.set(chave, t);
}

function abrirSessao(res, u) {
  res.cookie('sessao', `u:${u.id}:${u.senha_versao}`, COOKIE);
}

const rotaPublica = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ erro: e.message }); });

app.get('/api/acesso', rotaPublica(async (req, res) => {
  const { rows: [r] } = await pool.query('SELECT count(*)::int AS qtd FROM usuarios');
  res.json({ primeiro_acesso: r.qtd === 0 });
}));

// Primeiro acesso: só funciona enquanto não existe nenhum usuário, e pede a senha atual da plataforma
app.post('/api/primeiro-acesso', rotaPublica(async (req, res) => {
  const ip = 'ip:' + req.ip;
  if (bloqueado(ip)) return res.status(429).json({ erro: 'Muitas tentativas. Espere 15 minutos.' });
  const { rows: [r] } = await pool.query('SELECT count(*)::int AS qtd FROM usuarios');
  if (r.qtd > 0) return res.status(400).json({ erro: 'O primeiro acesso já foi feito. Entre com seu usuário.' });
  const b = req.body || {};
  if (!senhaDaPlataformaConfere(b.senha_plataforma)) {
    registrarErro(ip);
    return res.status(401).json({ erro: 'A senha atual da plataforma não confere.' });
  }
  const usuario = normalizarUsuario(b.usuario);
  const nome = String(b.nome || '').trim();
  if (!nome || !USUARIO_VALIDO.test(usuario)) {
    return res.status(400).json({ erro: 'Informe seu nome e um usuário com 3 a 40 letras, números, ponto ou traço (sem espaço).' });
  }
  const erroSenha = validarNovaSenha(b.senha);
  if (erroSenha) return res.status(400).json({ erro: erroSenha });
  const { rows: [u] } = await pool.query(
    'INSERT INTO usuarios (nome, usuario, senha_hash, admin, ultimo_acesso) VALUES ($1, $2, $3, true, now()) RETURNING *',
    [nome, usuario, gerarHash(b.senha)]);
  abrirSessao(res, u);
  res.json({ ok: true });
}));

app.post('/api/entrar', rotaPublica(async (req, res) => {
  const b = req.body || {};
  const usuario = normalizarUsuario(b.usuario);
  const ip = 'ip:' + req.ip;
  if (bloqueado(ip) || bloqueado('u:' + usuario)) return res.status(429).json({ erro: 'Muitas tentativas erradas. Espere 15 minutos.' });
  const { rows: [u] } = await pool.query('SELECT * FROM usuarios WHERE usuario = $1', [usuario]);
  const confere = hashConfere(b.senha, u ? u.senha_hash : HASH_FALSO);
  if (!u || !confere || !u.ativo) {
    registrarErro(ip);
    registrarErro('u:' + usuario);
    return res.status(401).json({ erro: u && confere && !u.ativo ? 'Este usuário está desativado.' : 'Usuário ou senha incorretos.' });
  }
  tentativas.delete(ip);
  tentativas.delete('u:' + usuario);
  await pool.query('UPDATE usuarios SET ultimo_acesso = now() WHERE id = $1', [u.id]);
  abrirSessao(res, u);
  res.json({ ok: true });
}));

app.post('/api/sair', (req, res) => {
  res.clearCookie('sessao');
  res.json({ ok: true });
});

// Toda rota /api daqui para baixo exige um usuário ativo
app.use('/api', (req, res, next) => {
  const m = /^u:(\d+):(\d+)$/.exec(req.signedCookies.sessao || '');
  if (!m) return res.status(401).json({ erro: 'Entre com seu usuário e senha' });
  pool.query('SELECT id, nome, usuario, admin, ativo, senha_versao FROM usuarios WHERE id = $1', [m[1]])
    .then(({ rows: [u] }) => {
      if (!u || !u.ativo || String(u.senha_versao) !== m[2]) {
        res.clearCookie('sessao');
        return res.status(401).json({ erro: 'Entre com seu usuário e senha' });
      }
      req.usuario = u;
      next();
    })
    .catch((e) => res.status(500).json({ erro: e.message }));
});

const soAdmin = (req, res, next) => (req.usuario.admin ? next() : res.status(403).json({ erro: 'Só administradores podem fazer isso.' }));

const rota = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ erro: e.message });
  });

const soDigitos = (s) => String(s || '').replace(/\D/g, '');

// ---------- Usuários ----------
// A extensão do navegador, para a equipe baixar (só quem entrou na plataforma)
app.get('/api/extensao.zip', (req, res) => {
  res.download(path.join(__dirname, 'arquivos', 'extensao-faturas-cosern.zip'), 'extensao-faturas-cosern.zip');
});

app.get('/api/eu', (req, res) => {
  const { id, nome, usuario, admin } = req.usuario;
  res.json({ id, nome, usuario, admin });
});

app.put('/api/eu/senha', rota(async (req, res) => {
  const b = req.body || {};
  const { rows: [u] } = await pool.query('SELECT * FROM usuarios WHERE id = $1', [req.usuario.id]);
  if (!hashConfere(b.atual, u.senha_hash)) return res.status(400).json({ erro: 'A senha atual não confere.' });
  const erro = validarNovaSenha(b.nova);
  if (erro) return res.status(400).json({ erro });
  const { rows: [novo] } = await pool.query(
    'UPDATE usuarios SET senha_hash = $2, senha_versao = senha_versao + 1 WHERE id = $1 RETURNING *', [u.id, gerarHash(b.nova)]);
  abrirSessao(res, novo); // continua entrado aqui; sessões antigas em outros aparelhos saem
  res.json({ ok: true });
}));

app.get('/api/usuarios', soAdmin, rota(async (req, res) => {
  const { rows } = await pool.query('SELECT id, nome, usuario, admin, ativo, ultimo_acesso, criado_em FROM usuarios ORDER BY nome');
  res.json(rows);
}));

app.post('/api/usuarios', soAdmin, rota(async (req, res) => {
  const b = req.body || {};
  const usuario = normalizarUsuario(b.usuario);
  const nome = String(b.nome || '').trim();
  if (!nome || !USUARIO_VALIDO.test(usuario)) {
    return res.status(400).json({ erro: 'Informe o nome e um usuário com 3 a 40 letras, números, ponto ou traço (sem espaço).' });
  }
  const erro = validarNovaSenha(b.senha);
  if (erro) return res.status(400).json({ erro });
  try {
    await pool.query('INSERT INTO usuarios (nome, usuario, senha_hash, admin) VALUES ($1, $2, $3, $4)',
      [nome, usuario, gerarHash(b.senha), !!b.admin]);
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ erro: 'Já existe alguém com esse usuário.' });
    throw e;
  }
  res.json({ ok: true });
}));

app.put('/api/usuarios/:id', soAdmin, rota(async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  if (b.senha !== undefined) {
    const erro = validarNovaSenha(b.senha);
    if (erro) return res.status(400).json({ erro });
    await pool.query('UPDATE usuarios SET senha_hash = $2, senha_versao = senha_versao + 1 WHERE id = $1', [id, gerarHash(b.senha)]);
    return res.json({ ok: true });
  }
  if ((b.ativo === false || b.admin === false) && id === req.usuario.id) {
    return res.status(400).json({ erro: 'Você não pode desativar nem tirar o administrador do seu próprio usuário.' });
  }
  if (b.ativo !== undefined) {
    await pool.query('UPDATE usuarios SET ativo = $2, senha_versao = senha_versao + CASE WHEN $2 THEN 0 ELSE 1 END WHERE id = $1', [id, !!b.ativo]);
  }
  if (b.admin !== undefined) await pool.query('UPDATE usuarios SET admin = $2 WHERE id = $1', [id, !!b.admin]);
  res.json({ ok: true });
}));

app.delete('/api/usuarios/:id', soAdmin, rota(async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.usuario.id) return res.status(400).json({ erro: 'Você não pode remover o seu próprio usuário.' });
  await pool.query('DELETE FROM usuarios WHERE id = $1', [id]);
  res.json({ ok: true });
}));


// ---------- Logins ----------
app.get('/api/logins', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT l.*, (SELECT count(*) FROM unidades u WHERE u.login_id = l.id)::int AS qtd_unidades
    FROM logins l ORDER BY l.nome`);
  res.json(rows);
}));

app.post('/api/logins', rota(async (req, res) => {
  const nome = String(req.body.nome || '').trim();
  const documento = soDigitos(req.body.documento);
  if (!nome || (documento.length !== 11 && documento.length !== 14)) {
    return res.status(400).json({ erro: 'Informe um nome e um CPF (11 números) ou CNPJ (14 números).' });
  }
  const { rows } = await pool.query(
    `INSERT INTO logins (nome, documento) VALUES ($1, $2)
     ON CONFLICT (documento) DO UPDATE SET nome = EXCLUDED.nome RETURNING *`,
    [nome, documento]
  );
  res.json(rows[0]);
}));

app.delete('/api/logins/:id', rota(async (req, res) => {
  await pool.query('DELETE FROM logins WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// ---------- Carregadores ----------
app.get('/api/carregadores', rota(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM carregadores ORDER BY nome');
  res.json(rows);
}));

app.post('/api/carregadores', rota(async (req, res) => {
  const nome = String(req.body.nome || '').trim();
  if (!nome) return res.status(400).json({ erro: 'Informe o nome do carregador.' });
  const { rows } = await pool.query(
    `INSERT INTO carregadores (nome) VALUES ($1)
     ON CONFLICT (nome) DO UPDATE SET nome = EXCLUDED.nome RETURNING *`,
    [nome]
  );
  res.json(rows[0]);
}));

app.delete('/api/carregadores/:id', rota(async (req, res) => {
  await pool.query('DELETE FROM carregadores WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// ---------- Contratos (custo do local) ----------
app.get('/api/contratos', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT ct.*, c.nome AS carregador_nome,
           (SELECT COUNT(*)::int FROM unidades u WHERE u.carregador_id = ct.carregador_id AND u.tipo <> 'usina'
              AND COALESCE(u.situacao, '') !~* 'deslig') AS unidades_cosern
    FROM contratos ct
    JOIN carregadores c ON c.id = ct.carregador_id
    ORDER BY c.nome, ct.inicio DESC`);
  res.json(rows);
}));

app.post('/api/contratos', rota(async (req, res) => {
  const carregadorId = Number(req.body.carregador_id);
  const inicio = String(req.body.inicio || '').slice(0, 7);
  const percentual = Math.max(0, Number(String(req.body.percentual || 0).replace(',', '.')) || 0);
  const aluguel = Math.max(0, Number(String(req.body.aluguel || 0).replace(',', '.')) || 0);
  const tarifa = Math.max(0, Number(String(req.body.tarifa_energia || 0).replace(',', '.')) || 0);
  if (!carregadorId || !/^\d{4}-\d{2}$/.test(inicio)) {
    return res.status(400).json({ erro: 'Escolha o carregador e o mês de início.' });
  }
  if (!percentual && !aluguel && !tarifa) {
    return res.status(400).json({ erro: 'Informe a % sobre as recargas, o aluguel fixo e/ou a tarifa de energia paga ao local.' });
  }
  const { rows } = await pool.query(
    `INSERT INTO contratos (carregador_id, inicio, percentual, aluguel, tarifa_energia, observacao) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (carregador_id, inicio) DO UPDATE SET percentual = EXCLUDED.percentual, aluguel = EXCLUDED.aluguel,
       tarifa_energia = EXCLUDED.tarifa_energia, observacao = EXCLUDED.observacao RETURNING *`,
    [carregadorId, inicio, percentual, aluguel, tarifa, String(req.body.observacao || '').trim() || null]
  );
  res.json(rows[0]);
}));

app.put('/api/contratos/:id', rota(async (req, res) => {
  const inicio = String(req.body.inicio || '').slice(0, 7);
  const num = (v) => Math.max(0, Number(String(v || 0).replace(/\./g, '').replace(',', '.')) || 0);
  const percentual = Math.max(0, Number(String(req.body.percentual || 0).replace(',', '.')) || 0);
  const aluguel = num(req.body.aluguel);
  const tarifa = Math.max(0, Number(String(req.body.tarifa_energia || 0).replace(',', '.')) || 0);
  if (!/^\d{4}-\d{2}$/.test(inicio)) return res.status(400).json({ erro: 'Escolha o mês de início.' });
  if (!percentual && !aluguel && !tarifa) {
    return res.status(400).json({ erro: 'Informe a % sobre as recargas, o aluguel fixo e/ou a tarifa de energia paga ao local.' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE contratos SET inicio = $2, percentual = $3, aluguel = $4, tarifa_energia = $5, observacao = $6 WHERE id = $1 RETURNING *`,
      [req.params.id, inicio, percentual, aluguel, tarifa, String(req.body.observacao || '').trim() || null]
    );
    if (!rows.length) return res.status(404).json({ erro: 'Regra não encontrada.' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ erro: 'Este carregador já tem outra regra começando nesse mês.' });
    throw err;
  }
}));

app.delete('/api/contratos/:id', rota(async (req, res) => {
  await pool.query('DELETE FROM contratos WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// ---------- Unidades ----------
app.get('/api/unidades', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT u.*, l.nome AS login_nome, c.nome AS carregador_nome
    FROM unidades u
    LEFT JOIN logins l ON l.id = u.login_id
    LEFT JOIN carregadores c ON c.id = u.carregador_id
    ORDER BY c.nome NULLS FIRST, u.endereco`);
  res.json(rows);
}));

app.put('/api/unidades/:uc', rota(async (req, res) => {
  const carregadorId = req.body.carregador_id ? Number(req.body.carregador_id) : null;
  await pool.query('UPDATE unidades SET carregador_id = $1 WHERE uc = $2', [carregadorId, req.params.uc]);
  res.json({ ok: true });
}));

// ---------- Faturas ----------
// Última fatura de cada unidade (ligada) deste login que ainda não teve o PDF baixado.
app.get('/api/faturas/para-baixar', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT DISTINCT ON (f.uc) f.numero, f.uc, f.mes_referencia, f.pdf_baixado_em, f.pdf_indisponivel_em,
           EXISTS (SELECT 1 FROM faturas_pdf p WHERE p.numero = f.numero) AS tem_pdf, u.endereco, u.login_id,
           l.documento, c.nome AS carregador_nome
    FROM faturas f
    JOIN unidades u ON u.uc = f.uc
    JOIN logins l ON l.id = u.login_id
    LEFT JOIN carregadores c ON c.id = u.carregador_id
    WHERE u.login_id = $1 AND COALESCE(u.situacao, '') !~* 'deslig'
    ORDER BY f.uc, f.mes_referencia DESC NULLS LAST, f.vencimento DESC NULLS LAST`, [req.query.login_id]);
  res.json(rows.filter((r) => !r.tem_pdf && !r.pdf_indisponivel_em));
}));

app.post('/api/faturas/:numero/baixada', rota(async (req, res) => {
  await pool.query('UPDATE faturas SET pdf_baixado_em = now(), pdf_indisponivel_em = NULL WHERE numero = $1', [req.params.numero]);
  res.json({ ok: true });
}));

// Guarda o PDF da fatura na plataforma (vem da extensão, em base64)
app.post('/api/faturas/:numero/pdf', rota(async (req, res) => {
  const bytes = Buffer.from(String(req.body.base64 || ''), 'base64');
  if (bytes.length < 100 || bytes.subarray(0, 4).toString() !== '%PDF') return res.status(400).json({ erro: 'Arquivo não é um PDF.' });
  await pool.query(
    `INSERT INTO faturas_pdf (numero, pdf, tamanho) VALUES ($1, $2, $3)
     ON CONFLICT (numero) DO UPDATE SET pdf = EXCLUDED.pdf, tamanho = EXCLUDED.tamanho, salvo_em = now()`,
    [req.params.numero, bytes, bytes.length]);
  await pool.query('UPDATE faturas SET pdf_baixado_em = now(), pdf_indisponivel_em = NULL WHERE numero = $1', [req.params.numero]);
  res.json({ ok: true, tamanho: bytes.length });
}));

// Abre o PDF guardado (no navegador, de qualquer lugar)
app.get('/api/faturas/:numero/pdf', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT p.pdf, f.uc, f.mes_referencia FROM faturas_pdf p JOIN faturas f ON f.numero = p.numero WHERE p.numero = $1`, [req.params.numero]);
  if (!rows.length) return res.status(404).send('Este PDF ainda não foi guardado na plataforma.');
  const nome = `${rows[0].mes_referencia || 'fatura'}_UC${String(rows[0].uc).replace(/^0+/, '')}.pdf`;
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `${req.query.baixar ? 'attachment' : 'inline'}; filename="${nome}"`);
  res.send(rows[0].pdf);
}));

// A Cosern não libera o PDF desta fatura no site ("Fatura indisponível no canal digital"):
// marca para o download automático não tentar de novo toda vez.
app.post('/api/faturas/:numero/indisponivel', rota(async (req, res) => {
  await pool.query('UPDATE faturas SET pdf_indisponivel_em = now() WHERE numero = $1', [req.params.numero]);
  res.json({ ok: true });
}));

app.get('/api/faturas', rota(async (req, res) => {
  const filtros = [];
  const valores = [];
  if (req.query.login_id) {
    valores.push(req.query.login_id);
    filtros.push(`u.login_id = $${valores.length}`);
  }
  if (req.query.mes) {
    valores.push(req.query.mes);
    filtros.push(`f.mes_referencia = $${valores.length}`);
  }
  if (req.query.uc) {
    valores.push(req.query.uc);
    filtros.push(`f.uc = $${valores.length}`);
  }
  if (req.query.carregador_id) {
    valores.push(req.query.carregador_id);
    filtros.push(`u.carregador_id = $${valores.length}`);
  }
  const where = filtros.length ? 'WHERE ' + filtros.join(' AND ') : '';
  const { rows } = await pool.query(`
    SELECT f.*, to_char(f.vencimento, 'YYYY-MM-DD') AS vencimento,
           EXISTS (SELECT 1 FROM faturas_pdf p WHERE p.numero = f.numero) AS tem_pdf,
           to_char(f.data_pagamento, 'YYYY-MM-DD') AS data_pagamento,
           u.endereco, u.codigo_aneel, u.login_id, u.carregador_id, u.tipo, l.documento, l.nome AS login_nome, c.nome AS carregador_nome
    FROM faturas f
    JOIN unidades u ON u.uc = f.uc
    LEFT JOIN logins l ON l.id = u.login_id
    LEFT JOIN carregadores c ON c.id = u.carregador_id
    ${where}
    ORDER BY f.mes_referencia DESC, c.nome NULLS LAST, u.endereco
    LIMIT 3000`, valores);
  res.json(rows);
}));

app.get('/api/meses', rota(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT DISTINCT mes_referencia FROM faturas WHERE mes_referencia IS NOT NULL ORDER BY mes_referencia DESC LIMIT 36'
  );
  res.json(rows.map((r) => r.mes_referencia));
}));

// Recebe o que a extensão puxou do site da Neoenergia
app.post('/api/sincronizar', rota(async (req, res) => {
  const loginId = Number(req.body.login_id);
  const unidades = Array.isArray(req.body.unidades) ? req.body.unidades : [];
  const faturasPorUc = req.body.faturas || {};
  if (!loginId) return res.status(400).json({ erro: 'login_id ausente' });

  const cliente = await pool.connect();
  let qtdFaturas = 0;
  try {
    await cliente.query('BEGIN');
    for (const bruta of unidades) {
      const u = normalizarUnidade(bruta);
      if (!u.uc) continue;
      await cliente.query(
        `INSERT INTO unidades (uc, login_id, codigo_aneel, endereco, situacao, atualizado_em)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (uc) DO UPDATE SET login_id = EXCLUDED.login_id, codigo_aneel = EXCLUDED.codigo_aneel,
           endereco = EXCLUDED.endereco, situacao = EXCLUDED.situacao, atualizado_em = now()`,
        [u.uc, loginId, u.codigo_aneel, u.endereco, u.situacao]
      );
      for (const fb of faturasPorUc[u.uc] || []) {
        const f = normalizarFatura(fb);
        if (!f.numero) continue;
        await cliente.query(
          `INSERT INTO faturas (numero, uc, mes_referencia, vencimento, valor, status, data_pagamento, periodo_inicio, periodo_fim, atualizado_em)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
           ON CONFLICT (numero) DO UPDATE SET mes_referencia = EXCLUDED.mes_referencia, vencimento = EXCLUDED.vencimento,
             valor = EXCLUDED.valor, status = EXCLUDED.status, data_pagamento = EXCLUDED.data_pagamento,
             periodo_inicio = COALESCE(EXCLUDED.periodo_inicio, faturas.periodo_inicio),
             periodo_fim = COALESCE(EXCLUDED.periodo_fim, faturas.periodo_fim), atualizado_em = now()`,
          [f.numero, u.uc, f.mes_referencia, f.vencimento, f.valor, f.status, f.data_pagamento, f.periodo_inicio, f.periodo_fim]
        );
        qtdFaturas++;
      }
    }
    await cliente.query('UPDATE logins SET ultima_sincronizacao = now() WHERE id = $1', [loginId]);
    await cliente.query('COMMIT');
  } catch (e) {
    await cliente.query('ROLLBACK');
    throw e;
  } finally {
    cliente.release();
  }
  res.json({ ok: true, unidades: unidades.length, faturas: qtdFaturas });
}));

// ---------- Configurações e alertas ----------
async function lerConfiguracoes() {
  const { rows } = await pool.query('SELECT chave, valor FROM configuracoes');
  return Object.fromEntries(rows.map((r) => [r.chave, Number(r.valor)]));
}

app.get('/api/configuracoes', rota(async (req, res) => res.json(await lerConfiguracoes())));

app.put('/api/configuracoes', rota(async (req, res) => {
  if (req.body.taxa_tupi !== undefined) {
    const t = Math.min(100, Math.max(0, Number(String(req.body.taxa_tupi).replace(',', '.')) || 0));
    await pool.query("INSERT INTO configuracoes (chave, valor) VALUES ('taxa_tupi', $1) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor", [String(t)]);
  }
  for (const chave of ['corte_qtd_vencidas', 'corte_dias_atraso', 'aviso_dias_antes']) {
    if (req.body[chave] !== undefined) {
      const n = Math.max(0, Math.round(Number(req.body[chave]) || 0));
      await pool.query('UPDATE configuracoes SET valor = $1 WHERE chave = $2', [String(n), chave]);
    }
  }
  res.json(await lerConfiguracoes());
}));

app.get('/api/alertas', rota(async (req, res) => {
  const config = await lerConfiguracoes();
  const { rows } = await pool.query(`
    SELECT f.numero, f.uc, f.mes_referencia, to_char(f.vencimento, 'YYYY-MM-DD') AS vencimento, f.valor, f.status,
           u.endereco, u.codigo_aneel, u.situacao, l.nome AS login_nome, c.nome AS carregador_nome
    FROM faturas f
    JOIN unidades u ON u.uc = f.uc
    LEFT JOIN logins l ON l.id = u.login_id
    LEFT JOIN carregadores c ON c.id = u.carregador_id`);
  // Protocolos abertos: marca as faturas contestadas e avisa sobre prazos
  const { rows: protos } = await pool.query(`
    SELECT p.*, to_char(p.prazo, 'YYYY-MM-DD') AS prazo, to_char(p.aberto_em, 'YYYY-MM-DD') AS aberto_em,
           u.endereco, u.codigo_aneel, c.nome AS carregador_nome
    FROM protocolos p JOIN unidades u ON u.uc = p.uc LEFT JOIN carregadores c ON c.id = u.carregador_id
    WHERE p.situacao = 'aberto'`);
  const protocoloDaFatura = new Map();
  for (const p of protos) for (const n of p.faturas || []) protocoloDaFatura.set(n, p.numero);
  for (const r of rows) r.protocolo = protocoloDaFatura.get(r.numero) || null;
  const resultado = calcularAlertas(rows, config);
  const hojeMs = Date.parse(resultado.hoje + 'T00:00:00Z');
  resultado.protocolos = protos
    .filter((p) => p.prazo)
    .map((p) => ({ ...p, dias: Math.round((Date.parse(p.prazo + 'T00:00:00Z') - hojeMs) / 86400000) }))
    .filter((p) => p.dias <= config.aviso_dias_antes)
    .sort((a, b) => a.dias - b.dias);
  res.json(resultado);
}));

// ---------- Protocolos abertos na Cosern ----------
const dataOuNulo = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);

app.get('/api/protocolos', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT p.*, to_char(p.prazo, 'YYYY-MM-DD') AS prazo, to_char(p.aberto_em, 'YYYY-MM-DD') AS aberto_em,
           u.endereco, u.codigo_aneel, u.situacao AS situacao_unidade, c.nome AS carregador_nome,
           COALESCE((SELECT json_agg(json_build_object('numero', f.numero, 'mes_referencia', f.mes_referencia,
                       'vencimento', to_char(f.vencimento, 'YYYY-MM-DD'), 'valor', f.valor, 'status', f.status) ORDER BY f.mes_referencia)
                     FROM faturas f WHERE f.numero = ANY(p.faturas)), '[]') AS faturas_detalhe
    FROM protocolos p JOIN unidades u ON u.uc = p.uc LEFT JOIN carregadores c ON c.id = u.carregador_id
    ORDER BY (p.situacao = 'aberto') DESC, p.prazo NULLS LAST, p.id DESC`);
  res.json(rows);
}));

function lerProtocolo(b) {
  return {
    uc: String(b.uc || '').trim(),
    numero: String(b.numero || '').trim(),
    faturas: Array.isArray(b.faturas) ? b.faturas.map(String) : [],
    aberto_em: dataOuNulo(b.aberto_em),
    prazo: dataOuNulo(b.prazo),
    observacao: String(b.observacao || '').trim() || null,
  };
}

app.post('/api/protocolos', rota(async (req, res) => {
  const p = lerProtocolo(req.body);
  if (!p.uc || !p.numero) return res.status(400).json({ erro: 'Escolha a unidade e informe o número do protocolo.' });
  if (!p.prazo) return res.status(400).json({ erro: 'Informe o prazo do protocolo.' });
  const { rows } = await pool.query(
    `INSERT INTO protocolos (uc, numero, faturas, aberto_em, prazo, observacao) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [p.uc, p.numero, p.faturas, p.aberto_em, p.prazo, p.observacao]);
  res.json(rows[0]);
}));

app.put('/api/protocolos/:id', rota(async (req, res) => {
  const b = req.body || {};
  if (b.situacao) {
    const situacao = b.situacao === 'resolvido' ? 'resolvido' : 'aberto';
    await pool.query(`UPDATE protocolos SET situacao = $2, resolvido_em = CASE WHEN $2 = 'resolvido' THEN now() ELSE NULL END WHERE id = $1`,
      [req.params.id, situacao]);
    return res.json({ ok: true });
  }
  const numero = String(b.numero || '').trim();
  const prazo = dataOuNulo(b.prazo);
  if (!numero || !prazo) return res.status(400).json({ erro: 'Informe o número e o prazo do protocolo.' });
  await pool.query('UPDATE protocolos SET numero = $2, prazo = $3, observacao = $4 WHERE id = $1',
    [req.params.id, numero, prazo, String(b.observacao || '').trim() || null]);
  res.json({ ok: true });
}));

app.delete('/api/protocolos/:id', rota(async (req, res) => {
  await pool.query('DELETE FROM protocolos WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// ---------- Tupi: estações e recargas ----------
app.get('/api/tupi/diagnostico', rota(async (req, res) => {
  const { rows: porEstacao } = await pool.query(`
    SELECT r.estacao_id, count(*)::int AS qtd, sum(r.valor)::float AS valor, sum(r.kwh)::float AS kwh,
           EXISTS (SELECT 1 FROM estacoes e WHERE e.id = r.estacao_id) AS existe
    FROM recargas r GROUP BY r.estacao_id ORDER BY qtd DESC LIMIT 8`);
  const { rows: amostra } = await pool.query('SELECT id, estacao_id, inicio, kwh, valor, status FROM recargas ORDER BY inicio DESC LIMIT 3');
  const { rows: codigos } = await pool.query('SELECT * FROM estacao_codigos LIMIT 5');
  const { rows: [semLocal] } = await pool.query(`SELECT count(*)::int AS qtd FROM recargas r WHERE NOT EXISTS (SELECT 1 FROM estacoes e WHERE e.id = r.estacao_id)`);
  const { rows: porMes } = await pool.query(`SELECT to_char(inicio AT TIME ZONE 'America/Fortaleza','YYYY-MM') AS mes, count(*)::int AS qtd,
      count(DISTINCT id)::int AS distintas, sum(valor)::float AS valor, sum(kwh)::float AS kwh, max(valor)::float AS maior
    FROM recargas WHERE coalesce(status,'') <> 'INVALID' GROUP BY 1 ORDER BY 1 DESC LIMIT 6`);
  const ex = exemploLocal.valor;
  res.json({ porMes, porEstacao, amostra, codigos, semLocal, exemplo: ex && { chaves: Object.keys(ex), evses: (ex.evses || []).slice(0, 2).map((e) => ({ uid: e.uid, evse_id: e.evse_id, chaves: Object.keys(e) })) } });
}));

app.get('/api/estacoes', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT e.*, c.nome AS carregador_nome,
      (SELECT count(*) FROM recargas r WHERE r.estacao_id = e.id)::int AS qtd_recargas,
      (SELECT max(r.inicio) FROM recargas r WHERE r.estacao_id = e.id) AS ultima_recarga
    FROM estacoes e LEFT JOIN carregadores c ON c.id = e.carregador_id
    ORDER BY e.nome`);
  res.json(rows);
}));

app.put('/api/estacoes/:id', rota(async (req, res) => {
  const carregadorId = req.body.carregador_id ? Number(req.body.carregador_id) : null;
  await pool.query('UPDATE estacoes SET carregador_id = $1 WHERE id = $2', [carregadorId, req.params.id]);
  res.json({ ok: true });
}));

// Tipo da unidade: 'consumo' (alimenta carregadores) ou 'usina' (geradora solar)
app.put('/api/unidades/:uc/tipo', rota(async (req, res) => {
  const tipo = req.body.tipo === 'usina' ? 'usina' : 'consumo';
  if (tipo === 'usina') {
    await pool.query("UPDATE unidades SET tipo = 'usina', carregador_id = NULL WHERE uc = $1", [req.params.uc]);
  } else {
    await pool.query("UPDATE unidades SET tipo = 'consumo' WHERE uc = $1", [req.params.uc]);
    await pool.query('DELETE FROM rateio_usina WHERE uc = $1', [req.params.uc]);
  }
  res.json({ ok: true });
}));

app.put('/api/unidades/:uc/geracao', rota(async (req, res) => {
  const n = Number(String(req.body.geracao_kwh_mes ?? '').replace(/\./g, '').replace(',', '.'));
  await pool.query('UPDATE unidades SET geracao_kwh_mes = $1 WHERE uc = $2', [Number.isFinite(n) && n > 0 ? n : null, req.params.uc]);
  res.json({ ok: true });
}));

// Rateio das geradoras solares: % da conta da usina que vai para cada carregador
app.get('/api/rateios', rota(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT r.uc, r.carregador_id, r.percentual::float AS percentual, c.nome AS carregador_nome
    FROM rateio_usina r JOIN carregadores c ON c.id = r.carregador_id ORDER BY c.nome`);
  res.json(rows);
}));

app.put('/api/rateios/:uc', rota(async (req, res) => {
  const itens = (req.body.itens || [])
    .map((i) => ({ carregador_id: Number(i.carregador_id), percentual: Number(String(i.percentual || 0).replace(',', '.')) || 0 }))
    .filter((i) => i.carregador_id && i.percentual > 0);
  const soma = itens.reduce((s, i) => s + i.percentual, 0);
  if (soma > 100.001) return res.status(400).json({ erro: `A soma passou de 100% (${soma.toLocaleString('pt-BR')}%).` });
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query('DELETE FROM rateio_usina WHERE uc = $1', [req.params.uc]);
    for (const i of itens) {
      await cliente.query(
        `INSERT INTO rateio_usina (uc, carregador_id, percentual) VALUES ($1, $2, $3)
         ON CONFLICT (uc, carregador_id) DO UPDATE SET percentual = rateio_usina.percentual + EXCLUDED.percentual`,
        [req.params.uc, i.carregador_id, i.percentual]
      );
    }
    await cliente.query('COMMIT');
  } catch (e) {
    await cliente.query('ROLLBACK');
    throw e;
  } finally {
    cliente.release();
  }
  res.json({ ok: true, soma });
}));

// Liga uma unidade consumidora a uma ou mais estações da Tupi.
// Unidade e estações ficam no mesmo "carregador" (grupo usado no painel e nos contratos).
app.put('/api/unidades/:uc/estacoes', rota(async (req, res) => {
  const uc = req.params.uc;
  const ids = [...new Set((req.body.estacoes || []).map(String).filter(Boolean))];
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    const { rows: [unidade] } = await cliente.query('SELECT carregador_id FROM unidades WHERE uc = $1', [uc]);
    if (!unidade) throw new Error('Unidade não encontrada');
    const antigo = unidade.carregador_id;

    if (!ids.length) {
      await cliente.query('UPDATE unidades SET carregador_id = NULL WHERE uc = $1', [uc]);
    } else {
      const { rows: estacoes } = await cliente.query('SELECT id, nome, carregador_id FROM estacoes WHERE id = ANY($1)', [ids]);
      // Se alguma estação já está num grupo (outra unidade do mesmo local), entra nesse grupo
      let alvo = (estacoes.find((e) => e.carregador_id) || {}).carregador_id || antigo;
      if (!alvo) {
        const { rows: [novo] } = await cliente.query(
          `INSERT INTO carregadores (nome) VALUES ($1) ON CONFLICT (nome) DO UPDATE SET nome = EXCLUDED.nome RETURNING id`,
          [estacoes.map((e) => (e.nome || e.id).trim()).join(' + ') || uc]
        );
        alvo = novo.id;
      }
      if (antigo === alvo) {
        await cliente.query('UPDATE estacoes SET carregador_id = NULL WHERE carregador_id = $1 AND NOT (id = ANY($2))', [alvo, ids]);
      }
      // Estação escolhida que já era de outro grupo: junta os grupos (mesmo local, mais de uma conta de energia)
      for (const outro of new Set(estacoes.map((e) => e.carregador_id).filter((c) => c && c !== alvo))) {
        await cliente.query('UPDATE unidades SET carregador_id = $1 WHERE carregador_id = $2', [alvo, outro]);
        await cliente.query('UPDATE estacoes SET carregador_id = $1 WHERE carregador_id = $2', [alvo, outro]);
        await cliente.query(
          `UPDATE contratos SET carregador_id = $1 WHERE carregador_id = $2
             AND inicio NOT IN (SELECT inicio FROM contratos WHERE carregador_id = $1)`, [alvo, outro]);
      }
      await cliente.query('UPDATE estacoes SET carregador_id = $1 WHERE id = ANY($2)', [alvo, ids]);
      await cliente.query('UPDATE unidades SET carregador_id = $1 WHERE uc = $2', [alvo, uc]);
      // Nome do grupo = nomes das estações
      const { rows: nomes } = await cliente.query('SELECT coalesce(nome, id) AS nome FROM estacoes WHERE carregador_id = $1 ORDER BY nome', [alvo]);
      const nome = nomes.map((n) => n.nome.trim()).join(' + ');
      const { rows: [conflito] } = await cliente.query('SELECT id FROM carregadores WHERE nome = $1 AND id <> $2', [nome, alvo]);
      if (nome && !conflito) await cliente.query('UPDATE carregadores SET nome = $1 WHERE id = $2', [nome, alvo]);
    }
    await garantirGrupos(cliente);
    // Apaga grupos que ficaram vazios e sem contrato
    await cliente.query(`
      DELETE FROM carregadores c WHERE NOT EXISTS (SELECT 1 FROM unidades u WHERE u.carregador_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM estacoes e WHERE e.carregador_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM contratos ct WHERE ct.carregador_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM rateio_usina r WHERE r.carregador_id = c.id)`);
    await cliente.query('COMMIT');
  } catch (e) {
    await cliente.query('ROLLBACK');
    throw e;
  } finally {
    cliente.release();
  }
  res.json({ ok: true });
}));

// Cria um carregador para cada estação da Tupi que ainda não tem carregador
app.post('/api/estacoes/criar-carregadores', rota(async (req, res) => {
  const { rows } = await pool.query('SELECT id, nome FROM estacoes WHERE carregador_id IS NULL');
  for (const e of rows) {
    const nome = (e.nome || e.id).trim();
    const { rows: [c] } = await pool.query(
      `INSERT INTO carregadores (nome) VALUES ($1) ON CONFLICT (nome) DO UPDATE SET nome = EXCLUDED.nome RETURNING id`,
      [nome]
    );
    await pool.query('UPDATE estacoes SET carregador_id = $1 WHERE id = $2', [c.id, e.id]);
  }
  res.json({ criados: rows.length });
}));

app.post('/api/tupi/sincronizar', rota(async (req, res) => {
  const desde = req.body && req.body.desde ? new Date(req.body.desde) : undefined;
  res.json(await sincronizarTupi({ desde }));
}));

app.get('/api/tupi/status', rota(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM sincronizacoes_tupi ORDER BY id DESC LIMIT 1');
  const { rows: [t] } = await pool.query('SELECT count(*)::int AS recargas, min(inicio) AS primeira_recarga, max(inicio) AS ultima_recarga FROM recargas');
  res.json({ configurado: !!process.env.TUPI_TOKEN, ultima: rows[0] || null, ...t });
}));

// ---------- Painel de lucro ----------
app.get('/api/painel', rota(async (req, res) => {
  const meses = Math.min(24, Math.max(1, Number(req.query.meses) || 12));
  res.json(await montarPainel(meses));
}));

// ---------- Site ----------
app.get('/saude', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, '..', 'public')));

migrate()
  .then(migrarTupi)
  .then(() => garantirGrupos())
  .then(() => {
    app.listen(PORT, () => console.log(`Plataforma no ar na porta ${PORT}`));
    agendarTupi();
  })
  .catch((e) => {
    console.error('Erro ao preparar o banco:', e);
    process.exit(1);
  });
