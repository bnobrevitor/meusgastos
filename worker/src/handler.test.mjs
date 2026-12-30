import worker from './index.js';

const T = [];
const chk = (name, cond, extra) => T.push([name, !!cond, extra]);
const req = (path, opts = {}) => new Request('https://worker.example.com' + path, opts);

async function run() {
  // ---- OPTIONS (preflight CORS) não exige token ----
  let r = await worker.fetch(req('/sync', { method: 'OPTIONS' }), {});
  chk('OPTIONS responde sem exigir token', r.status === 200 || r.status === 204, r.status);
  chk('OPTIONS libera a origem certa', r.headers.get('Access-Control-Allow-Origin') === 'https://bnobrevitor.github.io');

  // ---- rota errada ----
  r = await worker.fetch(req('/qualquer-coisa'), { SHARED_TOKEN: 'abc' });
  chk('rota desconhecida = 404', r.status === 404);

  // ---- /webhook: rota pública exigida pela Pluggy pra aprovar acesso a dados reais ----
  r = await worker.fetch(req('/webhook', { method: 'POST' }), {});
  chk('webhook POST sem token nenhum = 200 (é a Pluggy chamando, não o app)', r.status === 200);
  r = await worker.fetch(req('/webhook', { method: 'GET' }), {});
  chk('webhook GET = 405 (só aceita POST)', r.status === 405);

  // ---- sem token ----
  r = await worker.fetch(req('/sync'), { SHARED_TOKEN: 'abc' });
  chk('sem header Authorization = 401', r.status === 401);

  // ---- token errado ----
  r = await worker.fetch(req('/sync', { headers: { Authorization: 'Bearer errado' } }), { SHARED_TOKEN: 'abc' });
  chk('token errado = 401', r.status === 401);

  // ---- token certo, mas Worker sem credenciais Pluggy configuradas ----
  r = await worker.fetch(req('/sync', { headers: { Authorization: 'Bearer abc' } }), { SHARED_TOKEN: 'abc' });
  chk('sem PLUGGY_CLIENT_ID/SECRET = 500 (nunca tenta chamar a Pluggy)', r.status === 500);

  // ---- token certo + credenciais presentes, mas Pluggy responde erro (simulado) ----
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/auth')) return new Response('erro', { status: 401 });
    throw new Error('não deveria chamar outra URL antes de autenticar');
  };
  r = await worker.fetch(req('/sync', { headers: { Authorization: 'Bearer abc' } }), {
    SHARED_TOKEN: 'abc', PLUGGY_CLIENT_ID: 'fake', PLUGGY_CLIENT_SECRET: 'fake',
  });
  const bodyErr = await r.json();
  chk('falha de auth na Pluggy = 502 com mensagem clara', r.status === 502 && bodyErr.error.includes('autenticar'));

  // ---- sem PLUGGY_ITEM_IDS configurado (credenciais ok, mas nenhum banco listado) ----
  global.fetch = async (url) => {
    if (String(url).includes('/auth')) return Response.json({ apiKey: 'token-fake-123' });
    throw new Error('não deveria chamar mais nada sem Item ID configurado: ' + url);
  };
  r = await worker.fetch(req('/sync', { headers: { Authorization: 'Bearer abc' } }), {
    SHARED_TOKEN: 'abc', PLUGGY_CLIENT_ID: 'fake', PLUGGY_CLIENT_SECRET: 'fake',
  });
  const noItemBody = await r.json();
  chk('sem PLUGGY_ITEM_IDS = 502 com mensagem clara', r.status === 502 && noItemBody.error.includes('Nenhum Item ID'));

  // ---- fluxo feliz completo, com 2 Item IDs configurados (2 bancos) ----
  const calledAccountsFor = [];
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/auth')) return Response.json({ apiKey: 'token-fake-123' });
    if (u.includes('/accounts')) {
      calledAccountsFor.push(new URL(u).searchParams.get('itemId'));
      return Response.json({ results: [{ id: 'acc1', name: 'Conta Corrente', balance: 1234.56 }] });
    }
    if (u.includes('/transactions')) return Response.json({
      results: [
        { id: 't1', date: '2026-07-15T00:00:00Z', description: 'UBER TRIP', amount: -45.9, type: 'DEBIT' },
        { id: 't2', date: '2026-07-05T00:00:00Z', description: 'SALARIO', amount: 4500, type: 'CREDIT' },
      ],
    });
    throw new Error('URL inesperada: ' + u);
  };
  r = await worker.fetch(req('/sync', { headers: { Authorization: 'Bearer abc' } }), {
    SHARED_TOKEN: 'abc', PLUGGY_CLIENT_ID: 'fake', PLUGGY_CLIENT_SECRET: 'fake', PLUGGY_ITEM_IDS: 'item1', PLUGGY_ITEM_IDS_EXTRA: 'item2, item1',
  });
  const body = await r.json();
  chk('fluxo feliz = 200', r.status === 200);
  chk('busca contas dos 2 Item IDs configurados (sem listar /items)', calledAccountsFor.length === 2 && calledAccountsFor[0] === 'item1' && calledAccountsFor[1] === 'item2');
  chk('2 contas retornadas (1 por item)', body.accounts.length === 2 && body.accounts[0].nome === 'Conta Corrente');
  chk('4 transações retornadas, já no formato do app', body.transactions.length === 4 && body.transactions[0].kind === 'tx');
  chk('resposta tem CORS liberado', r.headers.get('Access-Control-Allow-Origin') === 'https://bnobrevitor.github.io');

  global.fetch = origFetch;

  // ---- paginação por cursor em /v2/transactions: segue o campo "next" até achar uma
  // transação mais antiga que o corte de 90 dias, e para de buscar páginas depois disso ----
  let txCallCount = 0;
  const hoje = new Date().toISOString().slice(0, 10);
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/auth')) return Response.json({ apiKey: 'token-fake-123' });
    if (u.includes('/accounts')) return Response.json({ results: [{ id: 'acc1', name: 'Conta', balance: 100 }] });
    if (u.includes('/v2/transactions')) {
      txCallCount++;
      if (!u.includes('cursor=p2')) {
        return Response.json({
          results: [{ id: 't1', date: hoje, description: 'RECENTE', amount: -10, type: 'DEBIT' }],
          next: 'https://api.pluggy.ai/v2/transactions?accountId=acc1&cursor=p2',
        });
      }
      return Response.json({
        results: [{ id: 't2', date: '2020-01-01', description: 'MUITO ANTIGA', amount: -20, type: 'DEBIT' }],
        next: 'https://api.pluggy.ai/v2/transactions?accountId=acc1&cursor=p3',
      });
    }
    throw new Error('URL inesperada: ' + u);
  };
  r = await worker.fetch(req('/sync', { headers: { Authorization: 'Bearer abc' } }), {
    SHARED_TOKEN: 'abc', PLUGGY_CLIENT_ID: 'fake', PLUGGY_CLIENT_SECRET: 'fake', PLUGGY_ITEM_IDS: 'item1',
  });
  const pagBody = await r.json();
  chk('paginação: busca 2 páginas e para ao achar transação antiga', txCallCount === 2);
  chk('paginação: só mantém a transação dentro dos 90 dias', pagBody.transactions.length === 1 && pagBody.transactions[0].desc === 'RECENTE');

  global.fetch = origFetch;

  // ---- /connect-token: rota nova pra reconectar o banco pela NOSSA aplicação ----
  r = await worker.fetch(req('/connect-token'), { SHARED_TOKEN: 'abc' });
  chk('connect-token sem Authorization = 401', r.status === 401);

  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/auth')) return Response.json({ apiKey: 'token-fake-123' });
    if (u.includes('/connect_token')) return Response.json({ accessToken: 'connect-token-fake-456' });
    throw new Error('URL inesperada: ' + u);
  };
  r = await worker.fetch(req('/connect-token', { headers: { Authorization: 'Bearer abc' } }), {
    SHARED_TOKEN: 'abc', PLUGGY_CLIENT_ID: 'fake', PLUGGY_CLIENT_SECRET: 'fake',
  });
  const ctBody = await r.json();
  chk('connect-token feliz = 200 com connectToken', r.status === 200 && ctBody.connectToken === 'connect-token-fake-456');

  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/auth')) return Response.json({ apiKey: 'token-fake-123' });
    if (u.includes('/connect_token')) return new Response(JSON.stringify({ message: 'Client não autorizado a criar connect token' }), { status: 403 });
    throw new Error('URL inesperada: ' + u);
  };
  r = await worker.fetch(req('/connect-token', { headers: { Authorization: 'Bearer abc' } }), {
    SHARED_TOKEN: 'abc', PLUGGY_CLIENT_ID: 'fake', PLUGGY_CLIENT_SECRET: 'fake',
  });
  const ctErrBody = await r.json();
  chk('connect-token com erro da Pluggy = 502 com mensagem detalhada', r.status === 502 && ctErrBody.error.includes('não autorizado a criar'));

  // ---- /agent: teto diário de custo ----
  // KV falso em memória, só com o que checkAgentQuota usa (get/put)
  const fakeKV = (store = new Map()) => ({
    store,
    get: async k => (store.has(k) ? store.get(k) : null),
    put: async (k, v) => { store.set(k, v); },
  });
  global.fetch = async () => Response.json({ content: [{ type: 'text', text: 'resposta da IA' }] });

  const envAgent = { SHARED_TOKEN: 'abc', ANTHROPIC_API_KEY: 'fake' };
  const agentReq = () => req('/agent', {
    method: 'POST',
    headers: { Authorization: 'Bearer abc', 'Content-Type': 'application/json' },
    body: JSON.stringify({ system: 's', question: 'q' }),
  });

  // sem binding de KV o Worker segue funcionando (degrada sem teto, não quebra)
  r = await worker.fetch(agentReq(), envAgent);
  chk('/agent sem KV configurado continua funcionando', r.status === 200);

  // token errado é barrado ANTES de consumir cota (senão qualquer um esgotaria o limite alheio)
  const kvAuth = fakeKV();
  r = await worker.fetch(req('/agent', { method: 'POST', headers: { Authorization: 'Bearer errado' } }),
    { ...envAgent, AGENT_LIMITS: kvAuth });
  chk('/agent com token errado = 401', r.status === 401);
  chk('/agent com token errado não consome cota', kvAuth.store.size === 0, kvAuth.store.size);

  // limite de 2/dia: 2 passam, a 3ª é barrada
  const kv = fakeKV();
  const envLim = { ...envAgent, AGENT_LIMITS: kv, AGENT_DAILY_LIMIT: '2' };
  const s1 = (await worker.fetch(agentReq(), envLim)).status;
  const s2 = (await worker.fetch(agentReq(), envLim)).status;
  const r3 = await worker.fetch(agentReq(), envLim);
  const b3 = await r3.json();
  chk('/agent 1ª pergunta dentro do limite = 200', s1 === 200, s1);
  chk('/agent 2ª pergunta dentro do limite = 200', s2 === 200, s2);
  chk('/agent 3ª pergunta estoura o limite = 429', r3.status === 429, r3.status);
  chk('/agent mensagem de limite cita o teto', /Limite diário/.test(b3.error || '') && b3.error.includes('2'), b3.error);
  chk('/agent contador guardado na chave do dia', kv.store.has('agent:' + new Date().toISOString().slice(0, 10)));
  chk('/agent contador não passa do limite', Number(kv.store.get('agent:' + new Date().toISOString().slice(0, 10))) === 2);

  // o contador é por dia: chave de ontem cheia não afeta hoje
  const ontem = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const kvOntem = fakeKV(new Map([['agent:' + ontem, '999']]));
  r = await worker.fetch(agentReq(), { ...envAgent, AGENT_LIMITS: kvOntem, AGENT_DAILY_LIMIT: '2' });
  chk('/agent limite de ontem não bloqueia hoje', r.status === 200, r.status);

  global.fetch = origFetch;

  const falhas = T.filter(t => !t[1]);
  console.log(JSON.stringify(T, null, 0));
  console.log(falhas.length ? `\n${falhas.length} TESTE(S) FALHARAM` : `\nTODOS OS ${T.length} TESTES PASSARAM`);
  process.exit(falhas.length ? 1 : 0);
}

run();
