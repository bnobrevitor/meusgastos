import { mapPluggyTransaction, mapPluggyAccount, mapPluggyInvestment, isAuthorized } from './index.js';

const T = [];
const chk = (name, cond, extra) => T.push([name, !!cond, extra]);

// ---- mapPluggyTransaction ----
chk('DEBIT vira despesa', mapPluggyTransaction({ id: '1', date: '2026-07-15T10:00:00.000Z', description: 'UBER TRIP', amount: -45.9, type: 'DEBIT' }).type === 'despesa');
chk('CREDIT vira receita', mapPluggyTransaction({ id: '2', date: '2026-07-05T10:00:00.000Z', description: 'SALARIO', amount: 4500, type: 'CREDIT' }).type === 'receita');
const tx = mapPluggyTransaction({ id: '3', date: '2026-07-15T10:00:00.000Z', description: 'UBER TRIP', amount: -45.9, type: 'DEBIT' });
chk('valor sempre positivo (abs)', tx.amount === 45.9);
chk('data cortada pra YYYY-MM-DD', tx.date === '2026-07-15');
chk('formato kind:tx (compatível com startReview do app)', tx.kind === 'tx');
chk('descrição vazia não quebra', mapPluggyTransaction({ id: '4', date: '2026-07-01', amount: 10, type: 'DEBIT' }).desc === '');
chk('amount ausente/inválido não quebra (vira 0)', mapPluggyTransaction({ id: '5', date: '2026-07-01', type: 'DEBIT' }).amount === 0);

// ---- mapPluggyAccount ----
chk('conta com name usa name', mapPluggyAccount({ id: 'a1', name: 'Conta Corrente', balance: 1500.5 }).nome === 'Conta Corrente');
chk('conta sem name cai pro marketingName', mapPluggyAccount({ id: 'a2', marketingName: 'Nubank', balance: 200 }).nome === 'Nubank');
chk('conta sem nenhum nome usa fallback', mapPluggyAccount({ id: 'a3', balance: 0 }).nome === 'Conta');
// conta de origem viaja junto com a transacao (sem isso o app mistura cartao e corrente)
const accCC = { id: 'acc-cc', name: 'Cartao Platinum', type: 'CREDIT', balance: -1200 };
const accCor = { id: 'acc-1', name: 'Conta Corrente', type: 'BANK', balance: 5000 };
const tCard = mapPluggyTransaction({ id: 'p1', date: '2026-07-10', description: 'MERCADO', amount: 90, type: 'DEBIT' }, accCC);
chk('transacao carrega o id da conta de origem', tCard.accountId === 'acc-cc', tCard.accountId);
chk('transacao carrega o nome da conta', tCard.accountName === 'Cartao Platinum');
chk('transacao marca cartao como CREDIT', tCard.accountType === 'CREDIT');
chk('conta corrente marcada como BANK', mapPluggyTransaction({ id: 'p2', date: '2026-07-10', description: 'PAGAMENTO FATURA', amount: 1200, type: 'DEBIT' }, accCor).accountType === 'BANK');
chk('sem conta informada nao quebra', mapPluggyTransaction({ id: 'p3', date: '2026-07-01', amount: 5, type: 'DEBIT' }).accountId === null);
chk('conta mapeada expoe o tipo', mapPluggyAccount(accCC).tipo === 'CREDIT');
chk('conta leva o nome do banco (sem banco = null)', mapPluggyAccount(accCC, 'Itaú').banco === 'Itaú' && mapPluggyAccount(accCC).banco === null);
chk('saldo preservado', mapPluggyAccount({ id: 'a4', name: 'X', balance: -300.25 }).saldo === -300.25);

// ---- mapPluggyInvestment ----
const invUsd = mapPluggyInvestment({ id: 'i1', name: 'VOO', balance: 100, amountOriginal: 80, currencyCode: 'USD', type: 'ETF', quantity: 2 }, 'item1', 5.5);
chk('investimento em USD vira reais', invUsd.saldo === 550 && invUsd.investido === 440 && invUsd.moeda === 'USD' && invUsd.saldoOriginal === 100);
chk('quantidade de cotas vem junto (ausente = null)', invUsd.quantidade === 2 && mapPluggyInvestment({ id: 'z', balance: 1 }, 'i').quantidade === null);
const invBrl = mapPluggyInvestment({ id: 'i2', code: 'CDB X', balance: 1000.456 }, 'item2');
chk('investimento em BRL sem nome usa code, sem custo vira null', invBrl.nome === 'CDB X' && invBrl.saldo === 1000.46 && invBrl.investido === null && invBrl.itemId === 'item2');

// ---- isAuthorized ----
const reqOk = { headers: { get: () => 'Bearer segredo123' } };
const reqWrong = { headers: { get: () => 'Bearer errado' } };
const reqMissing = { headers: { get: () => null } };
chk('token correto autoriza', isAuthorized(reqOk, 'segredo123') === true);
chk('token errado NÃO autoriza', isAuthorized(reqWrong, 'segredo123') === false);
chk('sem header NÃO autoriza', isAuthorized(reqMissing, 'segredo123') === false);
chk('sem SHARED_TOKEN configurado no Worker NÃO autoriza ninguém (fail-closed)', isAuthorized(reqOk, undefined) === false);

const falhas = T.filter(t => !t[1]);
console.log(JSON.stringify(T, null, 0));
console.log(falhas.length ? `\n${falhas.length} TESTE(S) FALHARAM` : `\nTODOS OS ${T.length} TESTES PASSARAM`);
process.exit(falhas.length ? 1 : 0);
