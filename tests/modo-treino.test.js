// Modo treino: testar o sistema sem que nada entre na operação real (banco, relatórios, auditoria, cozinha).
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { io } from 'socket.io-client';
import { createOutbox, createHttpSender, memoryStorage } from '../client/src/lib/outbox-core.js';
import { startServer, tmpDataDir, login, device, newOrder, ID, PINS, ticketPath, sleep, stripVolatile } from './helpers.js';

const T = { timeout: 60_000 };
const servers = [];
after(async () => {
  for (const s of servers) await s.stop().catch(() => {});
});

/** Entra no modo treino com o PIN de sempre (o aparelho manda "treino: true"). */
async function loginTreino(base, role, pin = PINS[role]) {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin, name: `Treino ${role}`, deviceId: `treino-${role}`, treino: true }),
  });
  const data = await r.json();
  if (!r.ok) return { status: r.status, data };
  assert.equal(data.training, true, 'servidor confirma o modo treino');
  assert.ok(data.token.startsWith('treino.'), 'ficha de treino tem prefixo próprio');
  return device(base, data.token, data.role);
}

const pedidoTreino = (mesa, itens) => ({ ...newOrder(mesa, itens), treino: true });
const semHorario = ({ generatedAt, ...resto }) => resto;

function connect(base, token) {
  const socket = io(base, { auth: { token }, transports: ['websocket'] });
  const events = [];
  socket.onAny((event, payload) => events.push({ event, data: payload?.data }));
  return new Promise((resolve, reject) => {
    socket.on('connect', () => resolve({ socket, events }));
    socket.on('connect_error', reject);
  });
}

describe('Modo treino', () => {
  test('pedidos, contas, cozinha e relatórios do treino nunca chegam à operação real', T, async (t) => {
    const dataDir = tmpDataDir('treino');
    const srv = await startServer({ dataDir });
    servers.push(srv);
    const [garcom, cozinha, admin, dono] = await Promise.all(['garcom', 'cozinha', 'admin', 'dono'].map((r) => login(srv.base, r)));

    // Operação real em andamento: mesa 1 com um pedido.
    const real = (await garcom.post('/api/orders', newOrder(1, [[ID.risotto, 1], [ID.refri, 2]]))).data.order;
    const today = (await garcom.get('/api/state')).data.today;
    const relatorioAntes = semHorario((await dono.get(`/api/owner/report?from=${today}&to=${today}`)).data);
    const estadoAntes = stripVolatile((await garcom.get('/api/state')).data);
    const auditoriaAntes = (await admin.get('/api/admin/audit/verify')).data;
    assert.ok(auditoriaAntes.ok);

    const realSocket = await connect(srv.base, cozinha.token);
    t.after(() => realSocket.socket.close());

    // Treino: mesmo PIN, banco separado.
    const tGarcom = await loginTreino(srv.base, 'garcom');
    const tCozinha = await loginTreino(srv.base, 'cozinha');
    const tCaixa = await loginTreino(srv.base, 'caixa');
    const tDono = await loginTreino(srv.base, 'dono');
    const treinoSocket = await connect(srv.base, tCozinha.token);
    t.after(() => treinoSocket.socket.close());

    const estadoTreino0 = (await tGarcom.get('/api/state')).data;
    assert.equal(estadoTreino0.orders.length, 0, 'treino começa vazio (não vê os pedidos reais)');
    assert.deepEqual(
      estadoTreino0.menu.map((m) => [m.id, m.name, m.priceCents]),
      estadoAntes.menu.map((m) => [m.id, m.name, m.priceCents]),
      'treino usa o mesmo cardápio',
    );

    // Pedido de treino na MESMA mesa 1 da operação real: não conflita.
    const r1 = await tGarcom.post('/api/orders', pedidoTreino(1, [[ID.risotto, 2], [ID.agua, 1]]));
    assert.equal(r1.status, 201, JSON.stringify(r1.data));
    const ordemTreino = r1.data.order;
    assert.notEqual(ordemTreino.tabId, real.tabId);
    await tCozinha.post(ticketPath(ordemTreino.id), { from: 'novo', to: 'preparando' });
    await tCozinha.post(ticketPath(ordemTreino.id), { from: 'preparando', to: 'pronto' });
    const conta = (await tCaixa.get(`/api/tabs/${ordemTreino.tabId}/bill`)).data;
    const fechada = await tCaixa.post(`/api/tabs/${ordemTreino.tabId}/close`, { expectedTotalCents: conta.grandTotalCents });
    assert.equal(fechada.status, 200, JSON.stringify(fechada.data));

    // O relatório DO TREINO mostra a venda de treino...
    const relatorioTreino = (await tDono.get(`/api/owner/report?from=${today}&to=${today}`)).data;
    assert.equal(relatorioTreino.kpis.closedTabs, 1, JSON.stringify(relatorioTreino.kpis));
    assert.equal(relatorioTreino.kpis.closedRevenueCents, conta.grandTotalCents);
    // ...e a operação real continua exatamente igual.
    await sleep(300);
    assert.deepEqual(stripVolatile((await garcom.get('/api/state')).data), estadoAntes, 'estado real idêntico');
    assert.deepEqual(semHorario((await dono.get(`/api/owner/report?from=${today}&to=${today}`)).data), relatorioAntes, 'relatório real idêntico');
    assert.deepEqual((await admin.get('/api/admin/audit/verify')).data, auditoriaAntes, 'auditoria real sem nenhuma linha nova');

    // Avisos em tempo real: cada lado só recebe o seu.
    assert.ok(treinoSocket.events.some((e) => e.event === 'order:upsert' && e.data.id === ordemTreino.id), 'cozinha de treino recebe o pedido de treino');
    assert.ok(!realSocket.events.some((e) => e.data?.id === ordemTreino.id || e.data?.id === ordemTreino.tabId), 'cozinha real não recebe nada do treino');
    const real2 = (await garcom.post('/api/orders', newOrder(2, [[ID.agua, 1]]))).data.order;
    await sleep(300);
    assert.ok(realSocket.events.some((e) => e.event === 'order:upsert' && e.data.id === real2.id), 'cozinha real recebe o pedido real');
    assert.ok(!treinoSocket.events.some((e) => e.data?.id === real2.id), 'treino não recebe pedidos reais');

    // Trava de segurança no envio: pedido de treino nunca entra no banco real, e vice-versa.
    const cruzado1 = await garcom.post('/api/orders', pedidoTreino(3, [[ID.agua, 1]]));
    assert.equal(cruzado1.status, 403);
    assert.equal(cruzado1.data.error, 'MODE_MISMATCH');
    const cruzado2 = await tGarcom.post('/api/orders', newOrder(3, [[ID.agua, 1]]));
    assert.equal(cruzado2.status, 403);
    assert.equal(cruzado2.data.error, 'MODE_MISMATCH');

    // O que não faz sentido no treino fica bloqueado (sem tocar em nada real).
    const tAdmin = await loginTreino(srv.base, 'admin');
    assert.equal((await tAdmin.put('/api/admin/pins/garcom', { pin: '9876' })).data.error, 'TRAINING_MODE');
    assert.equal((await tAdmin.post('/api/admin/backups')).data.error, 'TRAINING_MODE');
    assert.equal((await tAdmin.get('/api/admin/backups')).data.training, true);
    assert.equal((await tDono.post('/api/owner/reset', { pin: PINS.dono, confirm: 'ZERAR' })).data.error, 'TRAINING_MODE');
    const exp = await fetch(`${srv.base}/api/owner/export?from=${today}&to=${today}&format=csv`, { headers: { Authorization: `Bearer ${tDono.token}` } });
    assert.match(exp.headers.get('content-disposition'), /TREINO_/);
    assert.equal((await login(srv.base, 'garcom', { name: 'PIN antigo' })).role, 'garcom', 'PIN real do garçom não mudou');
    const backupsAntes = fs.readdirSync(path.join(dataDir, 'backups')).length;

    // Arquivo do banco real: só os pedidos reais, nenhuma sessão ou auditoria de treino.
    const file = new Database(path.join(dataDir, 'polpeteria.db'), { readonly: true });
    t.after(() => file.close());
    assert.equal(file.prepare('SELECT COUNT(*) FROM orders').pluck().get(), 2);
    assert.equal(file.prepare("SELECT COUNT(*) FROM tabs WHERE status = 'closed'").pluck().get(), 0);
    assert.equal(file.prepare("SELECT COUNT(*) FROM sessions WHERE token LIKE 'treino.%'").pluck().get(), 0);
    assert.equal(file.prepare("SELECT COUNT(*) FROM audit_log WHERE action LIKE 'training.%' OR details LIKE '%Treino%'").pluck().get(), 0);
    assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).length, backupsAntes, 'nenhum backup gerado pelo treino');

    // Recomeçar treino: só os aparelhos em treino são avisados; as fichas de treino continuam valendo.
    assert.equal((await garcom.post('/api/training/restart')).status, 404, 'aparelho real não tem essa ação');
    const recomeco = await tGarcom.post('/api/training/restart');
    assert.equal(recomeco.status, 200, JSON.stringify(recomeco.data));
    await sleep(300);
    assert.ok(treinoSocket.events.some((e) => e.event === 'system:reset' && e.data.resetId === recomeco.data.resetId));
    assert.ok(!realSocket.events.some((e) => e.event === 'system:reset'), 'aparelhos reais não recebem o recomeço do treino');
    const estadoTreino1 = (await tCozinha.get('/api/state')).data;
    assert.equal(estadoTreino1.orders.length, 0, 'treino vazio de novo');
    assert.equal(estadoTreino1.tabs.length, 0);
    assert.equal(estadoTreino1.settings.resetId, recomeco.data.resetId);
    assert.equal((await garcom.get('/api/state')).data.orders.length, 2, 'operação real intacta');
  });

  test('o treino usa sempre os PINs reais atuais, tem agendador próprio e some quando o servidor reinicia', T, async () => {
    const dataDir = tmpDataDir('treino-reinicio');
    let srv = await startServer({ dataDir });
    servers.push(srv);
    const admin = await login(srv.base, 'admin');
    const garcom = await login(srv.base, 'garcom');

    assert.equal((await loginTreino(srv.base, 'garcom', '0000')).status, 401, 'PIN errado também é recusado no treino');
    assert.equal((await admin.put('/api/admin/pins/garcom', { pin: '7777' })).status, 200);
    assert.equal((await loginTreino(srv.base, 'garcom', PINS.garcom)).status, 401, 'PIN antigo deixa de valer no treino');
    const tGarcom = await loginTreino(srv.base, 'garcom', '7777');
    const tCozinha = await loginTreino(srv.base, 'cozinha');
    const tAdmin = await loginTreino(srv.base, 'admin');

    // Configuração mexida no treino vale só no treino.
    await tAdmin.put('/api/admin/settings', { coursePrincipalDelay: 0 });
    assert.equal((await tAdmin.get('/api/state')).data.settings.coursePrincipalDelay, 0);
    assert.equal((await admin.get('/api/state')).data.settings.coursePrincipalDelay, 5, 'configuração real não muda');

    // Menu Completo no treino: com intervalo 0, o prato principal sai sozinho depois que a entrada fica pronta.
    const combo = (await tGarcom.post('/api/orders', pedidoTreino(4, [[ID.combo, 1, '', [ID.rotolini, ID.trapanese, ID.tiramisu]]]))).data.order;
    await tCozinha.post(ticketPath(combo.id, 'entrada'), { from: 'novo', to: 'preparando' });
    await tCozinha.post(ticketPath(combo.id, 'entrada'), { from: 'preparando', to: 'pronto' });
    let principal;
    for (let i = 0; i < 30 && principal?.status !== 'novo'; i++) {
      principal = (await tCozinha.get('/api/state')).data.orders.find((o) => o.id === combo.id).tickets.find((x) => x.course === 'principal');
      if (principal.status !== 'novo') await sleep(250);
    }
    assert.equal(principal.status, 'novo', 'agendador do treino funciona');

    // Reinício do servidor (nova versão publicada): o treino desaparece; a operação real continua.
    const realAntes = stripVolatile((await garcom.get('/api/state')).data);
    await srv.stop();
    srv = await startServer({ dataDir });
    servers.push(srv);
    const garcomDepois = device(srv.base, garcom.token, 'garcom');
    assert.deepEqual(stripVolatile((await garcomDepois.get('/api/state')).data), realAntes, 'operação real intacta após reiniciar');
    const expirado = await device(srv.base, tGarcom.token, 'garcom').get('/api/state');
    assert.equal(expirado.status, 401, 'ficha de treino antiga não vale mais');
    assert.match(expirado.data.message, /treino/i);
    const novo = await loginTreino(srv.base, 'garcom', '7777');
    assert.equal((await novo.get('/api/state')).data.orders.length, 0, 'treino novo começa vazio');
    assert.equal((await novo.get('/api/state')).data.settings.coursePrincipalDelay, 5, 'treino novo copia a configuração real');
  });

  test('fila do aparelho: pedido de treino só sai no treino, pedido real só na operação real', T, async () => {
    const srv = await startServer({ dataDir: tmpDataDir('treino-fila') });
    servers.push(srv);
    const garcom = await login(srv.base, 'garcom');
    const tGarcom = await loginTreino(srv.base, 'garcom');
    const mesas = async (who) => (await who.get('/api/state')).data.orders.map((o) => o.tableNumber).sort();

    // O mesmo código do navegador: a sessão atual decide quais pedidos da fila podem sair.
    let session = { token: garcom.token, training: false };
    const entry = (table, training) => ({
      id: crypto.randomUUID(),
      tableNumber: table,
      tabId: null,
      clientCreatedAt: new Date().toISOString(),
      items: [{ menuItemId: ID.agua, qty: 1, notes: '', components: [] }],
      ...(training ? { training: true } : {}),
    });
    const outbox = createOutbox({
      storage: memoryStorage(),
      send: createHttpSender({ baseUrl: srv.base, getToken: () => session.token }),
      canSendEntry: (e) => !!e.training === session.training,
      backoff: [50],
    });
    const real5 = await outbox.enqueue(entry(5, false));
    const treino6 = await outbox.enqueue(entry(6, true));
    await outbox.flush();
    assert.equal(outbox.get(real5.id).status, 'sent');
    assert.equal(outbox.get(treino6.id).status, 'pending', 'pedido de treino espera enquanto o aparelho está na operação real');
    assert.deepEqual(await mesas(garcom), [5]);

    // Entrou no modo treino: só o pedido de treino sai, e vai para o treino.
    session = { token: tGarcom.token, training: true };
    const real7 = await outbox.enqueue(entry(7, false)); // ex.: criado antes da troca
    await outbox.retryNow();
    assert.equal(outbox.get(treino6.id).status, 'sent');
    assert.equal(outbox.get(real7.id).status, 'pending', 'pedido real nunca sai com a ficha de treino');
    assert.deepEqual(await mesas(tGarcom), [6]);
    assert.deepEqual(await mesas(garcom), [5]);

    // De volta à operação real: o pedido real guardado sai para a operação real.
    session = { token: garcom.token, training: false };
    await outbox.retryNow();
    assert.equal(outbox.get(real7.id).status, 'sent');
    assert.deepEqual(await mesas(garcom), [5, 7]);
    assert.deepEqual(await mesas(tGarcom), [6]);

    // Rede de segurança do servidor: mesmo que o aparelho errasse, pedido de treino não entra na operação real.
    const semFiltro = createOutbox({ storage: memoryStorage(), send: createHttpSender({ baseUrl: srv.base, getToken: () => garcom.token }), backoff: [50] });
    const vazado = await semFiltro.enqueue(entry(8, true));
    await semFiltro.flush();
    assert.equal(semFiltro.get(vazado.id).status, 'pending', 'fica guardado no aparelho, não é perdido nem gravado');
    assert.equal(semFiltro.get(vazado.id).lastError.code, 'MODE_MISMATCH');
    assert.deepEqual(await mesas(garcom), [5, 7]);
  });
});
