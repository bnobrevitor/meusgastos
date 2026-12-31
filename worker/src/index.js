// Worker "saldo-bank-sync" — ponte segura entre o app Saldo (GitHub Pages) e a API da Pluggy.
// A Client Secret da Pluggy só existe aqui (variável de ambiente secreta), nunca no navegador.

const PLUGGY_BASE = 'https://api.pluggy.ai';
const ALLOWED_ORIGIN = 'https://bnobrevitor.github.io';
const DAYS_BACK = 90; // janela de transações buscada a cada sincronização

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

// ===== funções puras (sem rede) — testáveis isoladamente =====

// Transação no formato da Pluggy -> linha no formato que a tela de revisão do Saldo já espera
// (o mesmo {kind:'tx', date, desc, amount, type} usado pelo importador de OFX/CSV/PDF)
// A conta de origem viaja junto: sem isso o app jogava compras do cartão e movimentos da
// conta corrente todos no mesmo lugar — e o pagamento da fatura virava uma despesa duplicada
// (a compra já tinha sido contada). accountType 'CREDIT' é o que identifica cartão na Pluggy.
function mapPluggyTransaction(t, acc) {
  const amount = Math.abs(Number(t.amount) || 0);
  const type = t.type === 'CREDIT' ? 'receita' : 'despesa';
  const date = String(t.date || '').slice(0, 10);
  return {
    kind: 'tx', date, desc: t.description || '', amount, type, pluggyId: t.id,
    accountId: acc ? acc.id : (t.accountId || null),
    accountName: acc ? accountLabel(acc) : null,
    accountType: acc ? (acc.type || null) : null,
  };
}

function accountLabel(a) {
  return a.name || a.marketingName || 'Conta';
}

function mapPluggyAccount(a, banco = null) {
  return { id: a.id, nome: accountLabel(a), saldo: a.balance, tipo: a.type || null, banco };
}

// posição de investimento já em reais (rate = cotação da moeda de origem; 1 para BRL)
function mapPluggyInvestment(i, itemId, rate = 1) {
  const conv = v => (v == null || isNaN(Number(v)) ? null : Math.round(Number(v) * rate * 100) / 100);
  return {
    pluggyId: i.id, itemId, nome: i.name || i.code || 'Investimento',
    tipo: i.type || null, subtipo: i.subtype || null,
    saldo: conv(i.balance) || 0, investido: conv(i.amountOriginal),
    quantidade: Number(i.quantity) > 0 ? Number(i.quantity) : null,
    moeda: i.currencyCode || 'BRL', saldoOriginal: Number(i.balance) || 0,
    investidoOriginal: Number(i.amountOriginal) > 0 ? Number(i.amountOriginal) : null,
  };
}

// cotação para reais de moedas estrangeiras (corretora americana manda em USD)
async function rateToBRL(cur, cache) {
  if (!cur || cur === 'BRL') return 1;
  if (cache[cur]) return cache[cur];
  // Conversão de reserva: o app refaz pela PTAX buscada do navegador, porque o Bacen
  // recusa pedidos vindos do Cloudflare (HTTP 403). Fica tentando a PTAX caso isso mude.
  const d = dt => String(dt.getUTCMonth() + 1).padStart(2, '0') + '-' + String(dt.getUTCDate()).padStart(2, '0') + '-' + dt.getUTCFullYear();
  const hoje = new Date();
  const ptax = 'https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoMoedaPeriodo(moeda=@moeda,dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)'
    + "?@moeda='" + encodeURIComponent(cur) + "'&@dataInicial='" + d(new Date(hoje - 10 * 86400000)) + "'&@dataFinalCotacao='" + d(hoje) + "'"
    + '&$format=json&$select=cotacaoVenda,tipoBoletim';
  const fontes = [
    [ptax, j => { const v = (j.value || []).filter(x => x.tipoBoletim === 'Fechamento'); return (v[v.length - 1] || (j.value || []).slice(-1)[0] || {}).cotacaoVenda; }],
    ['https://open.er-api.com/v6/latest/' + encodeURIComponent(cur), j => j.rates && j.rates.BRL],
  ];
  for (const [url, pega] of fontes) {
    try {
      const r = await fetch(url);
      const v = Number(r.ok ? pega(await r.json()) : 0);
      if (v > 0) return (cache[cur] = v);
      console.warn('cotação ' + cur + ' falhou em ' + url + ' (HTTP ' + r.status + ')');
    } catch (e) { console.warn('cotação ' + cur + ' falhou em ' + url + ': ' + e.message); }
  }
  throw new Error('sem cotação de ' + cur);
}

// comparação em tempo constante — evita vazar o token por diferença de tempo de resposta
function timingSafeEqual(a, b) {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function isAuthorized(request, sharedToken) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  return !!sharedToken && timingSafeEqual(token, sharedToken);
}

// ===== chamadas à API da Pluggy =====

async function pluggyAuth(clientId, clientSecret) {
  const r = await fetch(`${PLUGGY_BASE}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  if (!r.ok) throw new Error('Falha ao autenticar na Pluggy (HTTP ' + r.status + ')');
  const j = await r.json();
  if (!j.apiKey) throw new Error('Pluggy não retornou apiKey');
  return j.apiKey;
}

// aceita tanto um path relativo ("/accounts?...") quanto uma URL completa (o campo "next"
// que a Pluggy devolve pra paginação por cursor em /v2/transactions)
async function pluggyGet(pathOrUrl, apiKey) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${PLUGGY_BASE}${pathOrUrl}`;
  const r = await fetch(url, { headers: { 'X-API-KEY': apiKey } });
  if (!r.ok) {
    let detail = '';
    try { const j = await r.json(); detail = j.message || j.error || JSON.stringify(j); } catch (e) {}
    throw new Error('Erro na Pluggy em ' + pathOrUrl + ' (HTTP ' + r.status + ')' + (detail ? ': ' + detail : ''));
  }
  return r.json();
}

// /v2/transactions só pagina por cursor (campo "next" na resposta), sem filtro de data na
// query — então buscamos página a página e paramos assim que a página já trouxer alguma
// transação mais antiga que o corte (a API devolve as mais recentes primeiro).
const MAX_TX_PAGES = 10; // até 5.000 transações por conta, bem além do uso pessoal
async function fetchTransactionsSince(accountId, apiKey, fromDate) {
  const all = [];
  let next = `/v2/transactions?accountId=${encodeURIComponent(accountId)}`;
  for (let page = 0; next && page < MAX_TX_PAGES; page++) {
    const resp = await pluggyGet(next, apiKey);
    const txs = resp.results || [];
    all.push(...txs);
    if (txs.some(t => String(t.date || '').slice(0, 10) < fromDate)) break;
    next = resp.next || null;
  }
  return all.filter(t => String(t.date || '').slice(0, 10) >= fromDate);
}

// Gera um Connect Token vinculado à NOSSA aplicação (nosso clientId), pra reconectar o banco
// pelo widget oficial em vez de depender de um item criado por outro app (ex.: "Meu Pluggy").
async function pluggyCreateConnectToken(apiKey) {
  const r = await fetch(`${PLUGGY_BASE}/connect_token`, {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!r.ok) {
    let detail = '';
    try { const j = await r.json(); detail = j.message || j.error || JSON.stringify(j); } catch (e) {}
    throw new Error('Erro ao criar connect token na Pluggy (HTTP ' + r.status + ')' + (detail ? ': ' + detail : ''));
  }
  const j = await r.json();
  if (!j.accessToken) throw new Error('Pluggy não retornou accessToken');
  return j.accessToken;
}

// IDs das conexões (items) feitas no Meu Pluggy — GET /items (listar tudo) não é permitido
// pra essa aplicação, então usamos direto os Item IDs, um por banco conectado, vindos do secret
// PLUGGY_ITEM_IDS (separados por vírgula).
// PLUGGY_ITEM_IDS_EXTRA soma bancos novos sem precisar reescrever a lista original
// (o valor de um secret não pode ser lido de volta, então não dá pra só acrescentar nele).
function parseItemIds(env) {
  const ids = [env.PLUGGY_ITEM_IDS, env.PLUGGY_ITEM_IDS_EXTRA].map(v => String(v || '')).join(',')
    .split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set(ids)];
}

async function fetchAllBankData(env) {
  const apiKey = await pluggyAuth(env.PLUGGY_CLIENT_ID, env.PLUGGY_CLIENT_SECRET);
  const itemIds = parseItemIds(env);
  if (!itemIds.length) throw new Error('Nenhum Item ID configurado (secret PLUGGY_ITEM_IDS ausente ou vazio).');

  const accounts = [];
  const transactions = [];
  const investments = [];
  const invItems = [];   // conexões cujos investimentos vieram completos (o app só remove posições dessas)
  const rates = {};
  const from = new Date(Date.now() - DAYS_BACK * 24 * 3600 * 1000).toISOString().slice(0, 10);

  for (const itemId of itemIds) {
    const accResp = await pluggyGet(`/accounts?itemId=${encodeURIComponent(itemId)}`, apiKey);
    const accs = accResp.results || [];
    // nome do banco (a conta sozinha vem só "Conta Corrente"); sem ele a sincronização segue
    let banco = null;
    if (accs.length) {
      try { banco = ((await pluggyGet(`/items/${encodeURIComponent(itemId)}`, apiKey)).connector || {}).name || null; }
      catch (e) { console.warn('item ' + itemId.slice(0, 8) + ': sem nome do banco (' + e.message + ')'); }
    }
    for (const acc of accs) {
      accounts.push(mapPluggyAccount(acc, banco));
      const txs = await fetchTransactionsSince(acc.id, apiKey, from);
      for (const t of txs) transactions.push(mapPluggyTransaction(t, acc));
    }
    // investimentos falham por conexão sem derrubar a sincronização (nem todo banco tem)
    try {
      // shortcut: 1 página de 500 posições, paginar se alguém passar disso
      const invResp = await pluggyGet(`/investments?itemId=${encodeURIComponent(itemId)}&pageSize=500`, apiKey);
      const lote = [];
      for (const i of invResp.results || []) {
        if (i.status === 'TOTAL_WITHDRAWAL') continue;
        lote.push(mapPluggyInvestment(i, itemId, await rateToBRL(i.currencyCode, rates)));
      }
      investments.push(...lote);
      invItems.push(itemId);
      // diagnóstico (sem valores): quantas contas/posições cada conexão devolveu e com que status
      console.log('item ' + itemId.slice(0, 8) + ': ' + accs.length + ' contas, ' + (invResp.results || []).length
        + ' investimentos [' + (invResp.results || []).map(i => (i.type || '?') + '/' + (i.status || '?')).join(', ') + ']');
    } catch (e) {
      console.warn('investimentos do item ' + itemId + ' falharam:', e.message);
    }
  }
  return { accounts, transactions, investments, invItems };
}

// ===== agente financeiro (Claude Haiku 4.5) — chave nunca sai daqui =====
// custo pequeno por pergunta (~US$ 0,0025 sem busca) — trocado do Gemini porque o tier gratuito
// não liberava cota pra essa conta/projeto, algo fora do nosso controle.
const CLAUDE_MODEL = 'claude-haiku-4-5';
// busca web nativa da Anthropic (US$ 10/1.000 buscas = US$ 0,01/busca + tokens do conteúdo trazido).
// Claude só busca quando julga necessário (pergunta sobre algo atual/mutável) — perguntas normais
// não disparam busca nenhuma, então não têm custo extra. max_uses limita o pior caso por pergunta.
// web_search_20250305 é a versão básica, compatível com Haiku 4.5 (a versão com "dynamic filtering"
// só funciona em Opus/Sonnet 4.6+).
async function callClaude(system, question, apiKey) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 1536,
      system: system || '',
      messages: [{ role: 'user', content: question || '' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
    }),
  });
  if (!r.ok) {
    let detail = '';
    try { const j = await r.json(); detail = (j.error && j.error.message) || JSON.stringify(j); } catch (e) {}
    throw new Error('Erro na Claude (HTTP ' + r.status + ')' + (detail ? ': ' + detail : ''));
  }
  const j = await r.json();
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  if (!text) throw new Error('Claude não retornou texto (possível recusa por segurança)');
  return text;
}

// ===== teto de custo do /agent =====
// A chave da Anthropic é cobrada por uso e o token compartilhado hoje viaja junto com os dados
// sincronizados (Gist cifrado e backup JSON). Se um backup vazar, sem teto alguém poderia
// gastar a chave à vontade. Um contador diário no KV limita o pior caso.
// Degrada com elegância: sem o binding AGENT_LIMITS, o Worker segue funcionando sem teto.
const AGENT_DEFAULT_DAILY_LIMIT = 50;

async function checkAgentQuota(env) {
  if (!env.AGENT_LIMITS) return { ok: true };
  const limit = Number(env.AGENT_DAILY_LIMIT) || AGENT_DEFAULT_DAILY_LIMIT;
  const key = 'agent:' + new Date().toISOString().slice(0, 10);
  const used = Number(await env.AGENT_LIMITS.get(key)) || 0;
  if (used >= limit) return { ok: false, used, limit };
  // expira em 48h — o contador do dia seguinte começa do zero sozinho, sem limpeza manual
  await env.AGENT_LIMITS.put(key, String(used + 1), { expirationTtl: 172800 });
  return { ok: true, used: used + 1, limit };
}

// ===== handler =====

async function handleRequest(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders() });

  const url = new URL(request.url);

  // Endpoint público exigido pela Pluggy pra liberar acesso a dados reais (produção).
  // A sincronização em si é sob demanda (usuário clica "Atualizar do banco"), então aqui só
  // confirmamos o recebimento do evento — nenhuma credencial da Pluggy passa por essa rota.
  if (url.pathname === '/webhook') {
    if (request.method !== 'POST') return json({ error: 'método não suportado' }, 405);
    return new Response(null, { status: 200 });
  }

  if (url.pathname === '/agent') {
    if (request.method !== 'POST') return json({ error: 'método não suportado' }, 405);
    if (!isAuthorized(request, env.SHARED_TOKEN)) {
      return json({ error: 'não autorizado — token ausente ou incorreto' }, 401);
    }
    if (!env.ANTHROPIC_API_KEY) {
      return json({ error: 'Worker sem ANTHROPIC_API_KEY configurada (secret ausente)' }, 500);
    }
    const quota = await checkAgentQuota(env);
    if (!quota.ok) {
      return json({ error: 'Limite diário de perguntas à IA atingido (' + quota.limit + '). Tente de novo amanhã.' }, 429);
    }
    try {
      const body = await request.json();
      const text = await callClaude(body.system, body.question, env.ANTHROPIC_API_KEY);
      return json({ text });
    } catch (e) {
      return json({ error: e.message || 'erro desconhecido ao chamar a IA' }, 502);
    }
  }

  if (url.pathname !== '/sync' && url.pathname !== '/connect-token') return json({ error: 'not found' }, 404);
  if (request.method !== 'GET') return json({ error: 'método não suportado' }, 405);

  if (!isAuthorized(request, env.SHARED_TOKEN)) {
    return json({ error: 'não autorizado — token ausente ou incorreto' }, 401);
  }
  if (!env.PLUGGY_CLIENT_ID || !env.PLUGGY_CLIENT_SECRET) {
    return json({ error: 'Worker sem credenciais da Pluggy configuradas (secrets ausentes)' }, 500);
  }

  if (url.pathname === '/connect-token') {
    try {
      const apiKey = await pluggyAuth(env.PLUGGY_CLIENT_ID, env.PLUGGY_CLIENT_SECRET);
      const connectToken = await pluggyCreateConnectToken(apiKey);
      return json({ connectToken });
    } catch (e) {
      return json({ error: e.message || 'erro desconhecido ao criar connect token' }, 502);
    }
  }

  try {
    const data = await fetchAllBankData(env);
    return json(data);
  } catch (e) {
    return json({ error: e.message || 'erro desconhecido ao sincronizar' }, 502);
  }
}

export default { fetch: handleRequest };
export { mapPluggyTransaction, mapPluggyAccount, mapPluggyInvestment, rateToBRL, isAuthorized, pluggyCreateConnectToken };
