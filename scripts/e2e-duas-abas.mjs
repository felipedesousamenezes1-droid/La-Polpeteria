// Teste ponta a ponta com navegador real: aba do GARÇOM (celular) + aba da COZINHA (tela grande)
// + aba do CAIXA. Inclui queda de rede no aparelho do garçom.
// Requer Playwright com Chromium instalado (npx playwright install chromium).
// Uso: npm run e2e            (sobe um servidor temporário)
//      CAPTURAS=docs/capturas npm run e2e   (salva capturas de tela)
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.CAPTURAS ? path.resolve(ROOT, process.env.CAPTURAS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
const ok = (msg) => {
  results.push(msg);
  console.log(`  ✔ ${msg}`);
};
function assert(cond, msg) {
  if (!cond) throw new Error(`FALHOU: ${msg}`);
  ok(msg);
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(process.env.E2E_TMPDIR || os.tmpdir(), 'polpeteria-e2e-'));
  const port = 3300 + Math.floor(Math.random() * 500);
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', (d) => {
      out += d;
      if (out.includes('LISTENING')) resolve();
    });
    proc.on('exit', (c) => reject(new Error(`servidor saiu (${c})`)));
  });
  return { base: `http://127.0.0.1:${port}`, stop: () => proc.kill('SIGTERM') };
}

async function login(page, base, pin, name) {
  await page.goto(base);
  if (name) await page.fill('#nome', name);
  for (const d of pin) await page.click(`button:text-is("${d}")`);
  await page.click('[data-testid=login-submit]');
}

const shot = async (page, name, opts = {}) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${name}.png`), ...opts });

const server = process.env.BASE_URL ? { base: process.env.BASE_URL, stop() {} } : await startServer();
const browser = await chromium.launch();
try {
  console.log(`\nServidor: ${server.base}\n`);
  const waiterCtx = await browser.newContext({ ...devices['Pixel 7'] });
  // Cozinha num MacBook (1440×900); mais adiante, também num tablet.
  const kitchenCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const cashierCtx = await browser.newContext({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 1 });
  const garcom = await waiterCtx.newPage();
  const cozinha = await kitchenCtx.newPage();
  const caixa = await cashierCtx.newPage();
  const errors = [];
  for (const [n, p] of [['garçom', garcom], ['cozinha', cozinha], ['caixa', caixa]]) p.on('pageerror', (e) => errors.push(`${n}: ${e.message}`));

  await login(garcom, server.base, '1111', 'Marco');
  await login(cozinha, server.base, '2222');
  await login(caixa, server.base, '4444');
  await garcom.waitForSelector('[data-testid=mesa-1]');
  await cozinha.waitForSelector('[data-testid=cozinha-pedidos]');
  ok('garçom, cozinha e caixa conectados (PIN 1111 / 2222 / 4444)');
  await garcom.waitForSelector('text=Sincronizado');

  // ---------------- Pedido com Menu Completo em 3 toques + bebida
  await garcom.click('[data-testid=mesa-5]'); // toque 1
  await garcom.click('button[data-testid^=item-]:has-text("Menu Completo")'); // toque 2: abre as escolhas (entrada única já vem marcada)
  await garcom.click('[data-testid^=combo-principal-]:has-text("Risotto alla Pera")'); // prato principal
  await shot(garcom, '03-garcom-menu-completo');
  await garcom.click('[data-testid^=combo-sobremesa-]:has-text("Tiramisu")'); // sobremesa: entra no pedido sozinho
  await garcom.click('button[data-testid^=item-]:has-text("Coca-Cola lata")');
  await shot(garcom, '02-garcom-cardapio');
  const t0 = Date.now();
  await garcom.click('[data-testid=enviar-cozinha]'); // toque 3: envia
  const BOARD5 = '[data-testid=cozinha-pedidos] article:has-text("Mesa 5")';
  const card5 = cozinha.locator(BOARD5);
  await card5.waitFor();
  const latency = Date.now() - t0;
  assert(latency < 1000, `pedido apareceu na cozinha em ${latency} ms (< 1 s)`);
  await garcom.waitForSelector('text=/pedido #1 enviado ✓/');
  ok('garçom viu "Enviado ✓" após confirmação do servidor');
  const cardText = await card5.textContent();
  assert(
    cardText.includes('Rotolini di Zucchine') && cardText.includes('Risotto alla Pera') && cardText.includes('Tiramisu'),
    'cozinha vê o Menu Completo INTEIRO num só cartão (entrada, prato principal e sobremesa)',
  );
  assert(!cardText.includes('Coca-Cola'), 'bebida não vai para a cozinha');
  const courseStatus = (course) => card5.locator(`[data-testid=curso-${course}]`).getAttribute('data-status');
  assert(
    (await courseStatus('entrada')) === 'novo' && (await courseStatus('principal')) === 'aguardando' && (await courseStatus('sobremesa')) === 'aguardando',
    'só a entrada é para fazer agora; prato principal e sobremesa aguardam',
  );
  const dessert5 = cozinha.locator('[data-testid=area-sobremesas] article:has-text("Mesa 5")');
  assert(
    (await dessert5.getAttribute('data-status')) === 'aguardando' && (await dessert5.textContent()).includes('Tiramisu'),
    'a sobremesa do Menu aparece na área própria "Sobremesas do Menu", sem descer sozinha',
  );
  await shot(cozinha, '04-cozinha-novo-pedido');

  // ---------------- Cozinha: Começar → Pronto (um toque cada); o prato pronto fica RISCADO
  await card5.locator('[data-testid=acao-pedido]').click();
  await cozinha.waitForSelector(`${BOARD5} [data-testid=curso-entrada][data-status=preparando]`);
  await card5.locator('[data-testid=acao-pedido]').click();
  await cozinha.waitForSelector(`${BOARD5} [data-testid=curso-entrada][data-feito=sim]`);
  assert((await card5.locator('[data-testid=curso-entrada] .line-through').count()) > 0, 'cozinha: Começar → Pronto; a entrada pronta fica RISCADA no cartão');
  await garcom.waitForSelector('[data-testid=alerta-pronto]:has-text("Entrada PRONTO")');
  assert((await garcom.getAttribute('[data-testid=mesa-5]', 'data-status')) === 'pronto', 'garçom recebeu alerta "Entrada PRONTO" e a mesa 5 ficou dourada');
  await shot(garcom, '05-garcom-alerta-pronto');
  await garcom.click('[data-testid=alerta-pronto] button:has-text("Entregue")');
  await garcom.waitForFunction(() => document.querySelector('[data-testid=mesa-5]')?.dataset.status === 'ocupada');
  ok('garçom deu o check de "Entregue" só na entrada');

  // ---------------- Prato principal sai SOZINHO (sem o garçom precisar lembrar); a sobremesa, não
  await garcom.click('[data-testid=mesa-5]');
  await garcom.click('[data-testid=ver-conta-mesa]');
  await garcom.waitForSelector('[data-testid=agenda-principal]');
  const agenda = await garcom.textContent('[data-testid=agenda-principal]');
  assert(/Sai sozinho às \d{2}:\d{2} \(em [45] min\)/.test(agenda), `garçom vê o envio automático do prato principal: "${agenda}"`);
  const agendaSob = await garcom.textContent('[data-testid=agenda-sobremesa]');
  assert(/A cozinha prepara quando for a hora/.test(agendaSob), `sobremesa não desce sozinha: "${agendaSob}"`);
  assert(
    (await garcom.locator('[data-testid=liberar-sobremesa]:has-text("Cliente pediu a sobremesa")').count()) === 1 &&
      (await garcom.locator('[data-testid=adiar-sobremesa]').count()) === 0,
    'na sobremesa, o garçom só tem o aviso opcional "Cliente pediu a sobremesa"',
  );
  await garcom.locator('[data-testid=tempo-sobremesa]').scrollIntoViewIfNeeded();
  await garcom.waitForFunction(() => !document.querySelector('div.fixed[aria-live=polite]'), null, { timeout: 10000 }); // avisos sumiram
  await shot(garcom, '10-garcom-tempos');
  assert(
    (await card5.getAttribute('data-situacao')) === 'waiting' && /sai às \d{2}:\d{2}/i.test(await card5.locator('[data-testid=curso-principal]').textContent()),
    'cozinha vê no próprio cartão a hora em que o prato principal sai',
  );
  await shot(cozinha, '12-cozinha-proximos');
  // Para não esperar 5 minutos no teste, o Admin encurta o intervalo para 0: o horário já passou e o prato sai sozinho.
  const adminRes = await fetch(`${server.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '3333' }) });
  const adminToken = (await adminRes.json()).token;
  const adminSettings = (body) =>
    fetch(`${server.base}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(body),
    });
  await adminSettings({ coursePrincipalDelay: 0 });
  await cozinha.waitForSelector(`${BOARD5} [data-testid=curso-principal][data-status=novo]`);
  assert(
    (await card5.getAttribute('data-situacao')) === 'active' && (await card5.locator('[data-testid=curso-entrada][data-feito=sim]').count()) === 1,
    'prato principal chegou sozinho na cozinha, no mesmo cartão, com a entrada já riscada',
  );
  await card5.locator('[data-testid=acao-pedido]').click(); // Começar · prato principal
  await cozinha.waitForSelector(`${BOARD5} [data-testid=curso-principal][data-status=preparando]`);
  await card5.locator('[data-testid=acao-pedido]').click(); // Pronto · prato principal
  await card5.waitFor({ state: 'detached' });
  ok('prato principal pronto: o cartão sai do quadro (vai para "Finalizados")');
  await garcom.waitForSelector('[data-testid=alerta-pronto]:has-text("Prato principal PRONTO")');
  await garcom.click('[data-testid=alerta-pronto] button:has-text("Entregue")');
  ok('garçom recebeu "Prato principal PRONTO" e deu o check de entregue');

  // ---------------- Sobremesa: a cozinha começa quando quiser; o garçom recebe o "pronto"
  assert((await dessert5.textContent()).includes('principal pronto às'), 'área de sobremesas mostra que o prato principal da mesa 5 já saiu');
  await dessert5.locator('[data-testid=acao-sobremesa]').click(); // Começar
  await cozinha.waitForSelector('[data-testid=area-sobremesas] article[data-status=preparando]:has-text("Mesa 5")');
  ok('cozinha começou a sobremesa com um toque (direto em "Preparando")');
  await dessert5.locator('[data-testid=acao-sobremesa]').click(); // Pronto
  await dessert5.waitFor({ state: 'detached' });
  await garcom.waitForSelector('[data-testid=alerta-pronto]:has-text("Sobremesa PRONTO")');
  ok('sobremesa pronta: sai da área de sobremesas e o garçom recebe "Sobremesa PRONTO"');
  await garcom.click('[data-testid=alerta-pronto] button:has-text("Entregue")');

  // ---------------- Finalizados: consultar e devolver à fila
  await cozinha.click('[data-testid=ver-finalizados]');
  await cozinha.waitForSelector('[data-testid=lista-finalizados]');
  const fin = await cozinha.textContent('[data-testid=lista-finalizados]');
  assert(fin.includes('Mesa 5') && ['Entrada', 'Prato principal', 'Sobremesa'].every((x) => fin.includes(x)), 'cozinha consulta os finalizados (entrada, prato principal e sobremesa da mesa 5)');
  await shot(cozinha, '16-cozinha-finalizados');
  const rowSob = cozinha.locator('[data-testid^=finalizado-]:has-text("Mesa 5"):has-text("Sobremesa")');
  await rowSob.locator('button:has-text("Voltar para a fila")').click();
  await rowSob.waitFor({ state: 'detached' });
  await cozinha.click('[data-testid=ver-pedidos]');
  await cozinha.waitForSelector('[data-testid=area-sobremesas] article[data-status=preparando]:has-text("Mesa 5")');
  ok('"Voltar para a fila": a sobremesa voltou para "Preparando" na cozinha');
  await dessert5.locator('[data-testid=acao-sobremesa]').click(); // Pronto de novo
  await dessert5.waitFor({ state: 'detached' });
  await garcom.waitForSelector('[data-testid=alerta-pronto]:has-text("Sobremesa PRONTO")');
  await garcom.click('[data-testid=alerta-pronto] button:has-text("Entregue")');
  ok('refeita e pronta de novo: o garçom recebe outro "Sobremesa PRONTO"');
  await adminSettings({ coursePrincipalDelay: 5 });
  await garcom.click('[data-testid=voltar-mesas]');

  // ---------------- Queda de internet no aparelho do garçom
  await waiterCtx.setOffline(true);
  await garcom.click('[data-testid=mesa-7]');
  await garcom.click('button[data-testid^=item-]:has-text("Pasta all\'Ortolana")');
  await garcom.click('[data-testid=enviar-cozinha]');
  await garcom.waitForSelector('[data-testid=sync-status]:has-text("1 pedido pendente")');
  ok('sem internet: pedido salvo no aparelho e indicador "1 pedido pendente"');
  assert((await garcom.getAttribute('[data-testid=mesa-7]', 'data-status')) === 'ocupada', 'mesa 7 marcada com pedido pendente');
  await shot(garcom, '06-garcom-offline-pendente');
  await cozinha.waitForTimeout(800);
  assert((await cozinha.locator('article:has-text("Mesa 7")').count()) === 0, 'cozinha ainda não recebeu (aparelho offline)');
  await garcom.reload(); // recarregar o app offline não perde o pedido
  await garcom.waitForSelector('[data-testid=sync-status]:has-text("1 pedido pendente")');
  ok('após recarregar a página offline, o pedido continua pendente no aparelho (IndexedDB)');
  await waiterCtx.setOffline(false);
  await cozinha.waitForSelector('article:has-text("Mesa 7")', { timeout: 15000 });
  await garcom.waitForSelector('[data-testid=sync-status]:has-text("Sincronizado")', { timeout: 15000 });
  ok('rede voltou: reenvio automático, cozinha recebeu e o garçom voltou a "Sincronizado"');
  await shot(cozinha, '07-cozinha-quadro');

  // ---------------- Caixa: conta da mesa 5
  await caixa.waitForSelector('[data-testid=conta-mesa-5]');
  await caixa.click('[data-testid=conta-mesa-5]');
  await caixa.waitForSelector('[data-testid=total-conta]');
  const total = (await caixa.textContent('[data-testid=total-conta]')).replace(/\s/g, ' ').trim();
  assert(/R\$\s?151,80/.test(total), `conta da mesa 5 = ${total} (Menu Completo R$ 130 + Coca-Cola R$ 8 + serviço 10%)`);
  await caixa.click('[data-testid=servico-caixa]');
  await caixa.waitForFunction(() => /138,00/.test(document.querySelector('[data-testid=total-conta]')?.textContent || ''));
  ok('caixa retirou os 10%: R$ 138,00');
  await caixa.click('[data-testid=servico-caixa]');
  await caixa.waitForFunction(() => /151,80/.test(document.querySelector('[data-testid=total-conta]')?.textContent || ''));
  ok('caixa incluiu os 10% de novo: R$ 151,80');
  await shot(caixa, '08-caixa-conta');
  await caixa.click('[data-testid=fechar-conta]');
  await caixa.click('button:has-text("Fechar · R$")');
  await caixa.waitForSelector('text=/Conta fechada às/');
  ok('caixa fechou a conta (mesa travada; reabrir exige PIN de Admin)');
  await garcom.waitForFunction(() => document.querySelector('[data-testid=mesa-5]')?.dataset.status === 'livre');
  ok('mesa 5 voltou a "Livre" no aparelho do garçom em tempo real');
  await shot(garcom, '01-garcom-mesas');

  // ---------------- Proprietário: painel de vendas
  const donoCtx = await browser.newContext({ viewport: { width: 1280, height: 1800 }, deviceScaleFactor: 1 });
  const dono = await donoCtx.newPage();
  dono.on('pageerror', (e) => errors.push(`proprietário: ${e.message}`));
  await login(dono, server.base, '5555');
  await dono.click('button:has-text("Hoje")');
  await dono.waitForSelector('[data-testid=kpis]');
  const kpis = await dono.textContent('[data-testid=kpis]');
  assert(kpis.includes('R$') && kpis.includes('206,00'), 'painel do Proprietário mostra as vendas do dia (R$ 206,00)');
  assert((await dono.locator('[data-testid=tabela-produtos] tbody tr:has-text("Menu Completo")').count()) === 1, 'tabela de produtos lista o Menu Completo');
  await shot(dono, '09-proprietario-painel');
  await dono.selectOption('select[aria-label="Trocar tela"]', 'admin');
  await dono.waitForSelector('[data-testid=nova-secao]');
  assert((await dono.locator('[data-testid="secao-Outros"]:has-text("Taxa de rolha")').count()) === 1, 'Admin: seção "Outros" com a taxa de rolha');
  await shot(dono, '11-admin-cardapio');

  // ---------------- Quadro cheio: muitos pedidos ao mesmo tempo, no MacBook e no tablet
  const apiDevice = async (pin, name) => {
    const r = await fetch(`${server.base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin, name, deviceId: randomUUID() }),
    });
    const { token } = await r.json();
    const call = async (method, p, body) => {
      const res = await fetch(`${server.base}${p}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`${method} ${p}: ${JSON.stringify(data)}`);
      return data;
    };
    return { get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b) };
  };
  const gApi = await apiDevice('1111', 'Lia');
  const kApi = await apiDevice('2222');
  const menuList = (await gApi.get('/api/state')).menu;
  const mid = (name) => menuList.find((m) => m.name === name).id;
  const MC = 'Menu Completo';
  const ROT = 'Rotolini di Zucchine';
  const RIS = 'Risotto alla Pera e Gorgonzola con Polpette al Vino Rosso';
  const TRA = 'Pasta al Pesto alla Trapanese con Polpette al Balsamico';
  const ORT = "Pasta all'Ortolana con Polpette al Sugo";
  const TIR = 'Tiramisu';
  const CHE = 'Cheesecake alla Ricotta con Composta di Pomodorini';
  const place = async (table, items) =>
    (
      await gApi.post('/api/orders', {
        id: randomUUID(),
        tableNumber: table,
        clientCreatedAt: new Date().toISOString(),
        items: items.map(([n, qty = 1, notes = '', comps]) => ({ menuItemId: mid(n), qty, notes, ...(comps ? { components: comps.map(mid) } : {}) })),
      })
    ).order;
  const tpath = (o, course, action = 'status') => `/api/tickets/${encodeURIComponent(`${o.id}:${course}`)}/${action}`;
  const kStart = (o, course) => kApi.post(tpath(o, course, 'start'));
  const kReady = (o, course) => kApi.post(tpath(o, course), { from: 'preparando', to: 'pronto' });
  await place(3, [[MC, 2, '', [ROT, RIS, TIR]]]);
  const o4 = await place(4, [[ROT, 1, 'sem pimenta'], [TRA, 2]]);
  await kStart(o4, 'unico');
  const o6 = await place(6, [[MC, 1, '', [ROT, ORT, CHE]]]);
  await kStart(o6, 'entrada');
  await kReady(o6, 'entrada');
  const o8 = await place(8, [[MC, 2, '', [ROT, TRA, TIR]]]);
  await kStart(o8, 'entrada');
  await kReady(o8, 'entrada');
  await kStart(o8, 'principal');
  const o10 = await place(10, [[MC, 1, '', [ROT, RIS, CHE]]]);
  for (const c of ['entrada', 'principal']) {
    await kStart(o10, c);
    await kReady(o10, c);
  }
  const o11 = await place(11, [[MC, 3, '', [ROT, ORT, TIR]]]);
  await gApi.post(tpath(o11, 'sobremesa', 'fire')); // garçom: "Cliente pediu a sobremesa"
  await place(12, [[RIS, 1], [ORT, 1, 'sem queijo']]);
  const o1 = await place(1, [[ROT, 3]]);
  await kStart(o1, 'unico');
  // O garçom leva à mesa o que já ficou pronto (limpa os alertas do celular dele).
  for (const [o, c] of [[o6, 'entrada'], [o8, 'entrada'], [o10, 'entrada'], [o10, 'principal']]) await gApi.post(tpath(o, c), { from: 'pronto', to: 'entregue' });
  await cozinha.waitForFunction(() => document.querySelectorAll('[data-testid=cozinha-pedidos] article').length >= 8);
  const boardCount = await cozinha.locator('[data-testid=cozinha-pedidos] article').count();
  const dessertCount = await cozinha.locator('[data-testid=area-sobremesas] article').count();
  assert(boardCount >= 8 && dessertCount >= 5, `quadro cheio: ${boardCount} pedidos e ${dessertCount} sobremesas na mesma tela`);
  const inView = await cozinha.evaluate(
    () => Array.from(document.querySelectorAll('[data-testid=cozinha-pedidos] article')).filter((a) => a.getBoundingClientRect().bottom <= window.innerHeight).length,
  );
  assert(inView >= 8, `no MacBook (1440×900), ${inView} pedidos cabem na tela sem rolar`);
  assert(
    (await cozinha.locator('[data-testid=area-sobremesas] article[data-status=novo]:has-text("Mesa 11")').textContent()).includes('Garçom pediu'),
    'sobremesa pedida pelo garçom aparece em destaque ("Garçom pediu") e no topo da área',
  );
  await shot(cozinha, '14-cozinha-macbook');
  const tabletCtx = await browser.newContext({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const tablet = await tabletCtx.newPage();
  tablet.on('pageerror', (e) => errors.push(`tablet: ${e.message}`));
  await login(tablet, server.base, '2222');
  await tablet.waitForFunction(() => document.querySelectorAll('[data-testid=cozinha-pedidos] article').length >= 8);
  await shot(tablet, '15-cozinha-tablet');
  ok('tablet da cozinha mostra o mesmo quadro (com a área de sobremesas ao lado)');
  await tabletCtx.close();

  // ---------------- Começar a operação do zero (Proprietário), com um celular offline guardando um pedido de teste
  await waiterCtx.setOffline(true);
  await garcom.click('[data-testid=mesa-9]');
  await garcom.click('button[data-testid^=item-]:has-text("Tiramisu")');
  await garcom.click('[data-testid=enviar-cozinha]');
  await garcom.waitForSelector('[data-testid=sync-status]:has-text("1 pedido pendente")');
  await garcom.waitForTimeout(6000);
  await dono.selectOption('select[aria-label="Trocar tela"]', 'dono');
  await dono.click('button:has-text("Zerar dados de teste")');
  await dono.fill('#zerar-pin', '5555');
  await dono.fill('#zerar-confirma', 'ZERAR');
  await shot(dono, '13-zerar-antes');
  await dono.click('[data-testid=zerar-executar]');
  await dono.waitForSelector('[data-testid=zerar-ok]');
  ok('Proprietário apagou os dados de teste (PIN + ZERAR, com backup antes)');
  await cozinha.waitForFunction(() => !document.querySelector('article'));
  ok('quadro da cozinha ficou vazio na hora');
  await caixa.waitForFunction(() => !document.querySelector('[data-testid^=conta-mesa-]'));
  ok('caixa sem contas (inclusive as abertas)');
  await waiterCtx.setOffline(false);
  await garcom.waitForSelector('[data-testid=sync-status]:has-text("Sincronizado")', { timeout: 15000 });
  await cozinha.waitForTimeout(2500);
  assert((await cozinha.locator('article:has-text("Mesa 9")').count()) === 0, 'pedido de teste que estava no celular offline NÃO foi reenviado');
  assert((await garcom.getAttribute('[data-testid=mesa-9]', 'data-status')) === 'livre', 'mesa 9 livre no garçom');
  await garcom.click('[data-testid=mesa-2]');
  await garcom.click('button[data-testid^=item-]:has-text("Rotolini di Zucchine")');
  await garcom.click('[data-testid=enviar-cozinha]');
  await cozinha.waitForSelector('article:has-text("Mesa 2")');
  assert((await cozinha.textContent('article:has-text("Mesa 2")')).includes('#1 ·'), 'primeiro pedido real chega à cozinha como #1');
  await dono.click('button:has-text("Ir para o painel")');
  await dono.waitForFunction(() => !Array.from(document.querySelectorAll('nav button')).some((b) => b.textContent.includes('Zerar')));
  ok('opção de zerar desaparece depois de usada');

  // ---------------- Modo treino: testar sem salvar nada, ao lado da operação real
  const treinoCtx = await browser.newContext({ ...devices['Pixel 7'] });
  const treinoCozinhaCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const tGarcom = await treinoCtx.newPage();
  const tCozinha = await treinoCozinhaCtx.newPage();
  for (const [n, p] of [['garçom (treino)', tGarcom], ['cozinha (treino)', tCozinha]]) p.on('pageerror', (e) => errors.push(`${n}: ${e.message}`));
  if (await garcom.locator('[data-testid=voltar-mesas]').count()) await garcom.click('[data-testid=voltar-mesas]');
  await tGarcom.goto(server.base);
  await tGarcom.fill('#nome', 'Ana');
  await tGarcom.check('[data-testid=modo-treino]');
  for (const d of '1111') await tGarcom.click(`button:text-is("${d}")`);
  await shot(tGarcom, '17-modo-treino-entrada', { fullPage: true });
  await tGarcom.click('[data-testid=login-submit]');
  await tGarcom.waitForSelector('[data-testid=faixa-treino]');
  await tGarcom.waitForSelector('[data-testid=mesa-2]');
  assert((await tGarcom.getAttribute('[data-testid=mesa-2]', 'data-status')) === 'livre', 'modo treino: faixa azul sempre visível e mesas livres (não vê a operação real)');
  assert((await tGarcom.title()).startsWith('TREINO'), 'a aba do navegador também avisa "TREINO"');
  const outraAba = await treinoCtx.newPage();
  await outraAba.goto(server.base);
  await outraAba.waitForSelector('[data-testid=login-submit]');
  assert((await outraAba.locator('[data-testid=faixa-treino]').count()) === 0, 'o treino vale só na aba em que se entrou');
  await outraAba.close();

  await tCozinha.goto(server.base);
  await tCozinha.check('[data-testid=modo-treino]');
  for (const d of '2222') await tCozinha.click(`button:text-is("${d}")`);
  await tCozinha.click('[data-testid=login-submit]');
  await tCozinha.waitForSelector('[data-testid=cozinha-pedidos]');
  await tCozinha.waitForSelector('[data-testid=faixa-treino]');
  assert((await tCozinha.locator('article:has-text("Mesa 2")').count()) === 0, 'cozinha de treino não mostra os pedidos reais');

  await tGarcom.click('[data-testid=mesa-4]');
  await tGarcom.click('button[data-testid^=item-]:has-text("Rotolini di Zucchine")');
  await tGarcom.click('[data-testid=enviar-cozinha]');
  const TCARD = tCozinha.locator('[data-testid=cozinha-pedidos] article:has-text("Mesa 4")');
  await TCARD.waitFor();
  await tGarcom.waitForSelector('text=/pedido #1 enviado ✓/');
  ok('pedido de treino chega à cozinha de treino');
  await TCARD.locator('[data-testid=acao-pedido]').click(); // Começar
  await tCozinha.waitForSelector('[data-testid=cozinha-pedidos] article:has-text("Mesa 4") [data-status=preparando]');
  await shot(tCozinha, '19-modo-treino-cozinha');
  await TCARD.locator('[data-testid=acao-pedido]').click(); // Pronto
  await tGarcom.waitForSelector('[data-testid=alerta-pronto]');
  ok('cozinha de treino marca pronto e o garçom de treino recebe o alerta');
  await shot(tGarcom, '18-modo-treino-garcom');
  await cozinha.waitForTimeout(1200);
  assert((await cozinha.locator('article:has-text("Mesa 4")').count()) === 0, 'cozinha REAL não recebe o pedido de treino');
  assert((await cozinha.locator('article:has-text("Mesa 2")').count()) === 1, 'cozinha real continua com o pedido real');
  assert((await caixa.locator('[data-testid=conta-mesa-4]').count()) === 0, 'caixa real não tem conta de treino');
  assert((await garcom.getAttribute('[data-testid=mesa-4]', 'data-status')) === 'livre', 'garçom real vê a mesa 4 livre');
  assert((await garcom.locator('[data-testid=alerta-pronto]').count()) === 0, 'garçom real não recebe alerta do treino');

  await tGarcom.click('[data-testid=alerta-pronto] button:has-text("Entregue")');
  await tGarcom.click('[data-testid=recomecar-treino]');
  await tGarcom.click('[role=dialog] button:has-text("Recomeçar")');
  await tGarcom.waitForSelector('text=/Treino recomeçado/');
  await tCozinha.waitForSelector('text=/Treino recomeçado/');
  await tCozinha.click('[data-testid=ver-finalizados]');
  await tCozinha.waitForFunction(() => !document.querySelector('[data-testid^=finalizado-]'));
  if (await tGarcom.locator('[data-testid=voltar-mesas]').count()) await tGarcom.click('[data-testid=voltar-mesas]');
  await tGarcom.waitForFunction(() => document.querySelector('[data-testid=mesa-4]')?.dataset.status === 'livre');
  assert((await cozinha.locator('article:has-text("Mesa 2")').count()) === 1, '"Recomeçar treino" apaga só o treino, nos dois aparelhos de treino; a operação real continua');

  await tGarcom.click('button[aria-label=Sair]');
  await tGarcom.click('[role=dialog] button:has-text("Sair do treino")');
  await tGarcom.waitForSelector('[data-testid=login-submit]');
  assert(!(await tGarcom.isChecked('[data-testid=modo-treino]')) && (await tGarcom.locator('[data-testid=faixa-treino]').count()) === 0, 'ao sair do treino, a entrada volta ao normal (treino desmarcado)');
  for (const d of '1111') await tGarcom.click(`button:text-is("${d}")`);
  await tGarcom.click('[data-testid=login-submit]');
  await tGarcom.waitForFunction(() => document.querySelector('[data-testid=mesa-2]') && document.querySelector('[data-testid=mesa-2]').dataset.status !== 'livre');
  assert((await tGarcom.locator('[data-testid=faixa-treino]').count()) === 0, 'mesmo celular, entrando sem o treino: volta a ver a operação real');
  await treinoCtx.close();
  await treinoCozinhaCtx.close();

  assert(errors.length === 0, `sem erros de JavaScript nas páginas${errors.length ? `: ${errors.join(' | ')}` : ''}`);
  console.log(`\nResultado: ${results.length} verificações OK\n`);
} catch (err) {
  console.error(`\n${err.stack || err}\n`);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.stop();
}
