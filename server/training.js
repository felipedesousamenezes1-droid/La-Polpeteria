import crypto from 'node:crypto';
import { openDatabase } from './db.js';
import { createAudit } from './audit.js';
import { createAuth } from './auth.js';
import { createServices } from './services.js';
import { nowIso } from './util.js';

/** Fichas de sessão do modo treino começam com este prefixo (as reais são base64url e nunca têm ponto). */
export const TRAINING_PREFIX = 'treino.';
/** Sala do Socket.IO dos aparelhos em treino: só eles recebem os avisos do treino, e nunca os reais. */
export const TRAINING_ROOM = 'modo-treino';

export const isTrainingToken = (token) => typeof token === 'string' && token.startsWith(TRAINING_PREFIX);

/** O que o treino copia do banco real, uma vez, ao começar (somente leitura no banco real). */
const COPIED_TABLES = ['menu_categories', 'menu_items'];

/**
 * Modo treino: um banco à parte, que existe só na memória do servidor.
 *
 * - Ao começar, copia do banco real apenas as configurações, os PINs, as seções e o cardápio.
 * - Pedidos, contas, cozinha, relatórios e auditoria do treino ficam só aqui: nada vai para o arquivo
 *   do banco real, para os backups ou para as exportações diárias, e os aparelhos reais não recebem
 *   nenhum aviso do treino.
 * - "Recomeçar treino" troca por um banco novo (os aparelhos em treino continuam conectados).
 * - Reiniciar o servidor (ex.: nova versão publicada) apaga o treino inteiro.
 *
 * broadcast(event, message): envia só para a sala do treino.
 */
export function createTrainingSandbox({ sourceDb, broadcast }) {
  let ctx = null;

  const readSettings = sourceDb.prepare('SELECT key, value FROM settings');
  const readPins = sourceDb.prepare("SELECT key, value FROM settings WHERE key LIKE 'pin\\_%' ESCAPE '\\'");

  function insertAll(db, table, rows) {
    if (!rows.length) return;
    const cols = Object.keys(rows[0]);
    const ins = db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`);
    for (const row of rows) ins.run(row);
  }

  function build(sessions = []) {
    const db = openDatabase(':memory:');
    const audit = createAudit(db);
    const startedAt = nowIso();
    const resetId = crypto.randomUUID();
    // Leituras do banco real: síncronas, sem transação e sem nenhuma escrita nele.
    const settings = readSettings.all();
    const copies = COPIED_TABLES.map((table) => [table, sourceDb.prepare(`SELECT * FROM ${table}`).all()]);
    db.transaction(() => {
      insertAll(db, 'settings', settings);
      for (const [table, rows] of copies) insertAll(db, table, rows);
      insertAll(db, 'sessions', sessions);
      const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      // Início próprio do treino: os aparelhos descartam o que sobrou de um treino anterior.
      set.run('operation_started_at', startedAt);
      set.run('reset_id', resetId);
      audit.log(null, 'training.start', 'database', null, { acao: 'Modo treino: banco separado, só na memória' });
    })();
    const auth = createAuth({ db, audit, tokenPrefix: TRAINING_PREFIX });
    const emit = (event, payload) => broadcast(event, { rev: audit.lastId(), data: payload });
    const services = createServices({ db, audit, auth, emit });
    return { db, audit, auth, services, backups: null, training: true, startedAt, resetId };
  }

  /** Os PINs do treino são sempre os mesmos da operação real (trocas de PIN valem na hora). */
  function syncPins() {
    const pins = readPins.all();
    const set = ctx.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    ctx.db.transaction(() => {
      for (const p of pins) set.run(p.key, p.value);
    })();
  }

  /** Entrada no modo treino com o PIN de sempre. Cria o banco de treino na primeira vez. */
  function login({ pin, name, deviceId }) {
    ctx ??= build();
    syncPins();
    return { ...ctx.auth.login({ pin, name, deviceId }), training: true };
  }

  /** Apaga todo o movimento do treino e começa de novo, mantendo os aparelhos conectados. */
  function restart(actor) {
    const old = ctx;
    const sessions = old ? old.db.prepare('SELECT * FROM sessions WHERE revoked_at IS NULL').all() : [];
    ctx = build(sessions);
    ctx.db.transaction(() => ctx.audit.log(actor, 'training.restart', 'database', null, { acao: 'Treino recomeçado', aparelhos: sessions.length }))();
    old?.db.close();
    broadcast('settings:changed', { rev: ctx.audit.lastId(), data: ctx.services.settings() });
    broadcast('system:reset', { rev: ctx.audit.lastId(), data: { resetId: ctx.resetId, at: ctx.startedAt, training: true } });
    return { resetId: ctx.resetId, at: ctx.startedAt };
  }

  return {
    login,
    restart,
    /** Contexto atual do treino (null enquanto ninguém entrou no modo treino). */
    current: () => ctx,
    /** Agendador dos tempos do Menu Completo, também no treino. */
    tick(now) {
      ctx?.services.runScheduler(now);
    },
    close() {
      ctx?.db.close();
      ctx = null;
    },
  };
}
