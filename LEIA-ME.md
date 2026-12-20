# Plataforma de faturas Cosern x Carregadores (piloto)

Site para puxar as faturas de energia da Neoenergia Cosern de vários logins, ligar cada
unidade consumidora (UC) a um carregador, baixar os PDFs e avisar sobre faturas vencidas.

São duas partes:

1. **Site** (pasta `server` + `public`): fica no Railway. Guarda logins (só o CPF/CNPJ, nunca a senha),
   carregadores, unidades, faturas e as regras de alerta, num banco Postgres.
2. **Extensão do Chrome** (pasta `extensao`): fica no seu Chrome. Abre o site da Cosern, preenche o
   CPF/CNPJ, espera você digitar a senha e então puxa as unidades e faturas e baixa os PDFs.
   Ela é necessária porque o site da Cosern tem o teste "não sou um robô".

## Como instalar a extensão no Chrome

1. Baixe a pasta `extensao` para o seu computador.
2. No Chrome, abra `chrome://extensions`.
3. Ligue o **Modo do desenvolvedor** (canto de cima, à direita).
4. Clique em **Carregar sem compactação** e escolha a pasta `extensao`.
5. Abra o site da plataforma: no topo deve aparecer "Extensão conectada".

## Como usar todo mês

1. Aba **Logins Cosern**: cadastre cada CPF/CNPJ uma vez.
2. Aperte **Entrar e atualizar**. O site da Cosern abre com o CPF preenchido; digite a senha e entre.
   A extensão puxa tudo e volta para a plataforma.
3. Aba **Unidades x Carregador**: na primeira vez, cadastre os carregadores e escolha o carregador de cada UC.
4. Aba **Faturas**: filtre pelo mês, marque as faturas e clique em **Baixar PDFs selecionados**.
   Os arquivos vão para `Downloads/Cosern/<carregador>/<mês>_UC<número>.pdf`.
5. Aba **Alertas**: mostra faturas vencidas, dias de atraso e o risco de corte (as regras são ajustáveis).

Se o PDF não baixar na primeira vez: no site da Cosern, abra uma fatura qualquer e clique em
**Download** uma vez. A extensão aprende o jeito que o site pede o PDF e passa a funcionar.

## Configuração no Railway

Variáveis do serviço:

| Variável | O que é |
|---|---|
| `DATABASE_URL` | Vem do banco Postgres do Railway (use a referência `${{Postgres.DATABASE_URL}}`) |
| `APP_PASSWORD` | Senha para entrar na plataforma |
| `NODE_ENV` | `production` |

## Rodar no computador (para testes)

```
npm install
DATABASE_URL=postgres://... APP_PASSWORD=uma-senha npm start
```
