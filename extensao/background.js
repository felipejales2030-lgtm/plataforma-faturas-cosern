// Coordena: plataforma <-> aba da Neoenergia <-> downloads.
const URL_LOGIN = 'https://agenciavirtual.neoenergia.com/#/login';

async function lerTarefas() {
  const { tarefas } = await chrome.storage.session.get('tarefas');
  return tarefas || {};
}
async function salvarTarefas(tarefas) {
  await chrome.storage.session.set({ tarefas });
}

function avisarPlataforma(tabId, msg) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { paraPlataforma: true, ...msg }).catch(() => {});
}

function limparNome(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9 _.-]/g, '').trim().replace(/\s+/g, '_') || 'Sem_carregador';
}

async function abaDoLogin(loginId) {
  const tarefas = await lerTarefas();
  for (const [tabId, t] of Object.entries(tarefas)) {
    if (t.login.id === loginId) {
      try {
        await chrome.tabs.get(Number(tabId));
        return Number(tabId);
      } catch (e) { /* aba fechada */ }
    }
  }
  return null;
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const tarefas = await lerTarefas();
  if (tarefas[tabId]) {
    delete tarefas[tabId];
    await salvarTarefas(tarefas);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, responder) => {
  (async () => {
    // ---- vindo da plataforma ----
    if (msg.de === 'plataforma' && msg.tipo === 'ENTRAR') {
      const tarefas = await lerTarefas();
      // Fecha abas antigas deste mesmo login
      for (const [id, t] of Object.entries(tarefas)) {
        if (t.login.id === msg.login.id) {
          chrome.tabs.remove(Number(id)).catch(() => {});
          delete tarefas[id];
        }
      }
      const aba = await chrome.tabs.create({ url: URL_LOGIN, active: true });
      tarefas[aba.id] = { login: msg.login, plataformaTabId: sender.tab.id, fase: 'limpar' };
      await salvarTarefas(tarefas);
      return;
    }

    if (msg.de === 'plataforma' && msg.tipo === 'BAIXAR') {
      const plataformaTabId = sender.tab.id;
      const abaNeo = await abaDoLogin(msg.login.id);
      if (!abaNeo) {
        avisarPlataforma(plataformaTabId, {
          tipo: 'STATUS',
          texto: 'Para baixar, primeiro aperte "Entrar e atualizar" no login dessas faturas e entre no site da Cosern.',
        });
        return;
      }
      avisarPlataforma(plataformaTabId, { tipo: 'STATUS', texto: `Baixando ${msg.itens.length} PDF(s)…` });
      for (const item of msg.itens) {
        let resposta;
        try {
          resposta = await chrome.tabs.sendMessage(abaNeo, { tipo: 'PDF', item });
        } catch (e) {
          resposta = { ok: false, erro: 'a aba da Cosern não respondeu (recarregue e entre de novo)' };
        }
        if (!resposta || !resposta.ok) {
          avisarPlataforma(plataformaTabId, {
            tipo: 'BAIXOU', ok: false, numero: item.numero, uc: item.uc, mes: item.mes,
            indisponivel: !!(resposta && resposta.indisponivel), erro: resposta ? resposta.erro : 'sem resposta',
          });
          if (resposta && resposta.semModelo) break; // a mesma mensagem valeria para todas
          continue;
        }
        const pasta = limparNome(item.carregador || 'Sem_carregador');
        const arquivo = `Cosern/${pasta}/${item.mes || 'sem-mes'}_UC${item.uc}.pdf`;
        await chrome.downloads.download({
          url: 'data:application/pdf;base64,' + resposta.base64,
          filename: arquivo,
          conflictAction: 'overwrite',
        });
        avisarPlataforma(plataformaTabId, { tipo: 'BAIXOU', ok: true, numero: item.numero, uc: item.uc, mes: item.mes, arquivo, base64: resposta.base64 });
      }
      return;
    }

    // ---- vindo da aba da Neoenergia ----
    if (sender.tab && msg.de === 'neoenergia') {
      const tarefas = await lerTarefas();
      const tarefa = tarefas[sender.tab.id];
      if (msg.tipo === 'QUAL_TAREFA') {
        responder(tarefa || null);
        return;
      }
      if (msg.tipo === 'SESSAO') {
        // Acha a tarefa deste CPF/CNPJ, mesmo que tenha sido aberta em outra aba
        let achada = tarefa && tarefa.login.documento === msg.documento ? tarefa : null;
        if (!achada) {
          for (const [id, t] of Object.entries(tarefas)) {
            if (t.login.documento === msg.documento) {
              achada = t;
              delete tarefas[id];
              tarefas[sender.tab.id] = t;
              await salvarTarefas(tarefas);
              break;
            }
          }
        }
        responder(achada);
        return;
      }
      if (!tarefa) { responder(null); return; }
      if (msg.tipo === 'FASE') {
        tarefa.fase = msg.fase;
        await salvarTarefas(tarefas);
        responder(true);
        return;
      }
      if (msg.tipo === 'STATUS' || msg.tipo === 'DADOS' || msg.tipo === 'APRENDEU') {
        avisarPlataforma(tarefa.plataformaTabId, { ...msg, login_id: tarefa.login.id });
        if (msg.tipo === 'DADOS') {
          // volta para a plataforma
          chrome.tabs.update(tarefa.plataformaTabId, { active: true }).catch(() => {});
        }
      }
    }
  })();
  return true; // resposta assíncrona
});
