import { useEffect, useMemo, useState } from 'react';
import { useAppState, actions, on, toast } from '../../lib/store.js';
import { playNewOrder, unlockAudio, audioReady } from '../../lib/sound.js';
import { elapsed, time } from '../../lib/util.js';
import { Icon, useNow, ComboParts } from '../../components/ui.jsx';

/*
 * Cozinha, versão compacta:
 * - um cartão por pedido, em grade (muitos pedidos visíveis no MacBook ou no tablet);
 * - Menu Completo inteiro no cartão; cada prato pronto fica RISCADO;
 * - coluna fixa "Sobremesas do Menu": não descem sozinhas, a cozinha começa quando quiser;
 * - "Finalizados hoje", com "Voltar para a fila".
 */

const ACTIVE = ['novo', 'preparando'];
const DONE = ['pronto', 'entregue'];
const CANCELLED_VISIBLE_MS = 2 * 60_000;
const isDessert = (t) => t.course === 'sobremesa'; // sobremesa dos pedidos com Menu Completo
const byTempo = (a, b) => a.tempo - b.tempo;
const AFTER = { entrada: 'depois da entrada', principal: 'depois do prato principal' };

function useWakeLock() {
  useEffect(() => {
    let lock = null;
    const request = async () => {
      try {
        if (document.visibilityState === 'visible' && navigator.wakeLock) lock = await navigator.wakeLock.request('screen');
      } catch {
        /* sem suporte ou negado */
      }
    };
    request();
    document.addEventListener('visibilitychange', request);
    return () => {
      document.removeEventListener('visibilitychange', request);
      lock?.release?.();
    };
  }, []);
}

/** Um toque por vez: evita toque duplo e mostra o erro, se houver. */
function useBusy() {
  const [busy, setBusy] = useState(false);
  const act = (fn) => async () => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return [busy, act];
}

/** Situação do cartão no quadro (a sobremesa do Menu fica na área própria). */
function boardInfo(order, serverNow) {
  const all = order.tickets || [];
  const main = all.filter((t) => !isDessert(t));
  if (!main.length) return null;
  const live = main.filter((t) => !t.fullyCancelled);
  const active = live.filter((t) => ACTIVE.includes(t.status)).sort(byTempo);
  if (active.length) return { kind: 'active', current: active[0] };
  const waiting = live.filter((t) => t.status === 'aguardando').sort(byTempo);
  if (waiting.length) return { kind: 'waiting', current: waiting[0] };
  if (all.every((t) => t.fullyCancelled) && serverNow - new Date(order.lastCancelledAt || 0).getTime() < CANCELLED_VISIBLE_MS) {
    return { kind: 'cancelled' };
  }
  return null; // tudo pronto: vai para "Finalizados"
}

function courseStatusText(t, order) {
  if (t.fullyCancelled) return 'cancelado';
  if (t.status === 'entregue') return 'entregue';
  if (t.status === 'pronto') return 'pronto';
  if (t.status === 'preparando') return 'preparando';
  if (t.status === 'novo') return 'novo';
  if (isDessert(t)) return 'na área de sobremesas';
  if (t.scheduledAt) return `sai às ${time(t.scheduledAt)}`;
  const prev = order.tickets.filter((x) => x.tempo < t.tempo && !x.fullyCancelled).pop();
  return AFTER[prev?.course] || 'aguardando';
}

/** Marca "(Menu Completo)" só quando o mesmo cartão mistura prato do Menu com prato avulso. */
const mixesCombo = (lines) => lines.some((l) => l.fromCombo) && lines.some((l) => !l.fromCombo);

function Lines({ ticket, struck, showCombo }) {
  return (
    <ul className="space-y-0.5">
      {ticket.lines.map((l, idx) => {
        const off = struck || l.qty === 0;
        return (
          <li key={`${l.itemId}-${idx}`} className="text-base leading-snug">
            <span className={off ? 'text-seppia line-through decoration-2' : ''}>
              <span className="font-bold">{l.qty || l.sentQty}×</span> {l.name}
            </span>
            {showCombo && l.fromCombo && !off && <span className="ml-1 text-xs font-semibold text-oro-700">({l.fromCombo})</span>}
            {!off && <ComboParts components={l.components} className="ml-5 text-sm" />}
            {l.notes && !off && (
              <span className="ml-1 inline-block rounded bg-pomodoro-600 px-1.5 text-xs font-bold text-white uppercase">{l.notes}</span>
            )}
            {l.cancelledQty > 0 && <span className="ml-1 text-xs font-bold text-pomodoro-700 uppercase">{l.cancelledQty} cancel.</span>}
          </li>
        );
      })}
    </ul>
  );
}

function OrderCard({ order, info, serverNow, settings, flash }) {
  const [busy, act] = useBusy();
  const split = order.tickets.length > 1;
  const cur = info.current;
  const age = info.kind === 'active' && cur.firedAt ? serverNow - new Date(cur.firedAt).getTime() : 0;
  const late = info.kind === 'active' && age >= settings.lateMinutes * 60_000;
  const warn = info.kind === 'active' && !late && age >= settings.warnMinutes * 60_000;
  const tone =
    info.kind === 'cancelled'
      ? 'border-pomodoro-600 bg-pomodoro-50'
      : late
        ? 'border-pomodoro-600 bg-pomodoro-100'
        : warn
          ? 'border-oro-500 bg-oro-100'
          : info.kind === 'waiting'
            ? 'border-dashed border-crema-400 bg-crema-50'
            : 'border-crema-300 bg-white';
  const suffix = split && cur ? ` · ${cur.label.toLowerCase()}` : '';
  const allLines = order.tickets.flatMap((t) => t.lines);
  const comboName = allLines.find((l) => l.fromCombo)?.fromCombo;
  const showCombo = mixesCombo(allLines);

  return (
    <article
      className={`flex flex-col rounded-xl border-2 p-3 shadow-sm ${tone} ${flash ? 'flash-new' : ''}`}
      data-testid={`pedido-${order.id}`}
      data-situacao={info.kind}
    >
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-serif text-xl leading-none font-bold">Mesa {order.tableNumber}</p>
        {info.kind === 'active' && (
          <p className={`text-lg font-bold tabular-nums ${late ? 'text-pomodoro-700' : warn ? 'text-oro-700' : ''}`} title="tempo desde que chegou na cozinha">
            {elapsed(age)}
          </p>
        )}
      </div>
      <p className="mb-2 text-xs text-seppia">
        #{order.seq} · {time(order.receivedAt)}
        {order.createdBy.name ? ` · ${order.createdBy.name}` : ''}
        {comboName && <span className="ml-1.5 rounded bg-oro-100 px-1.5 py-px text-[11px] font-bold text-oro-700 uppercase">{comboName}</span>}
      </p>
      {info.kind === 'cancelled' && <p className="mb-2 rounded bg-pomodoro-600 px-2 py-1 text-center text-sm font-bold text-white">PEDIDO CANCELADO</p>}

      <div className="flex-1 space-y-1.5">
        {order.tickets.map((t) => {
          const done = DONE.includes(t.status);
          const highlight = split && info.kind === 'active' && t.id === cur.id;
          return (
            <div
              key={t.id}
              data-testid={`curso-${t.course}`}
              data-status={t.status}
              data-feito={done ? 'sim' : 'nao'}
              className={`${split ? 'rounded-lg px-2 py-1' : ''} ${highlight ? 'bg-oro-100 ring-1 ring-oro-400' : ''} ${isDessert(t) && !done ? 'opacity-60' : ''}`}
            >
              {split && (
                <p className={`flex items-center gap-1 text-[11px] font-bold tracking-wide uppercase ${done ? 'text-basilico-700' : 'text-seppia'}`}>
                  {done && <Icon name="check" className="h-3.5 w-3.5" />}
                  {t.label} · {courseStatusText(t, order)}
                </p>
              )}
              <Lines ticket={t} struck={done || t.fullyCancelled} showCombo={showCombo} />
            </div>
          );
        })}
      </div>

      {info.kind === 'active' && cur.status === 'novo' && (
        <button className="btn-danger mt-3 w-full !min-h-11" disabled={busy} onClick={act(() => actions.setTicketStatus(cur, 'preparando'))} data-testid="acao-pedido">
          Começar{suffix}
        </button>
      )}
      {info.kind === 'active' && cur.status === 'preparando' && (
        <>
          <button className="btn-primary mt-3 w-full !min-h-11" disabled={busy} onClick={act(() => actions.setTicketStatus(cur, 'pronto'))} data-testid="acao-pedido">
            <Icon name="check" className="h-5 w-5" /> Pronto{suffix}
          </button>
          <button className="mt-1 self-start text-xs font-semibold text-seppia underline" disabled={busy} onClick={act(() => actions.setTicketStatus(cur, 'novo'))}>
            voltar para “novo”
          </button>
        </>
      )}
      {info.kind === 'waiting' && (
        <button className="btn-ghost mt-3 w-full !min-h-11 text-sm" disabled={busy} onClick={act(() => actions.startTicket(cur))} data-testid="acao-pedido">
          Fazer {cur.label.toLowerCase()} agora
        </button>
      )}
    </article>
  );
}

/** Coluna "Sobremesas do Menu": a cozinha decide quando começar. */
function DessertCard({ order, ticket, flash }) {
  const [busy, act] = useBusy();
  const principal = order.tickets.find((x) => x.course === 'principal' && !x.fullyCancelled);
  const context = !principal
    ? ''
    : DONE.includes(principal.status)
      ? `principal pronto às ${time(principal.readyAt || principal.statusChangedAt)}`
      : ACTIVE.includes(principal.status)
        ? 'principal na cozinha'
        : 'principal ainda não saiu';
  const tone = ticket.status === 'novo' ? 'border-pomodoro-600 bg-pomodoro-50' : ticket.status === 'preparando' ? 'border-oro-500 bg-oro-100' : 'border-crema-300 bg-white';
  return (
    <article className={`rounded-xl border-2 p-2.5 shadow-sm ${tone} ${flash ? 'flash-new' : ''}`} data-testid={`sobremesa-${ticket.id}`} data-status={ticket.status}>
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-serif text-lg leading-none font-bold">Mesa {order.tableNumber}</p>
        <span className="text-xs text-seppia">#{order.seq}</span>
      </div>
      {ticket.status === 'novo' && <p className="mt-1 text-xs font-bold text-pomodoro-700 uppercase">Garçom pediu</p>}
      <div className="mt-1">
        <Lines ticket={ticket} struck={false} showCombo={mixesCombo(ticket.lines)} />
      </div>
      {context && <p className="mt-1 text-xs text-seppia">{context}</p>}
      {ticket.status === 'preparando' ? (
        <>
          <button className="btn-primary mt-2 w-full !min-h-11" disabled={busy} onClick={act(() => actions.setTicketStatus(ticket, 'pronto'))} data-testid="acao-sobremesa">
            <Icon name="check" className="h-5 w-5" /> Pronto
          </button>
          <button className="mt-1 text-xs font-semibold text-seppia underline" disabled={busy} onClick={act(() => actions.setTicketStatus(ticket, 'novo'))}>
            voltar
          </button>
        </>
      ) : (
        <button className="btn-danger mt-2 w-full !min-h-11" disabled={busy} onClick={act(() => actions.startTicket(ticket))} data-testid="acao-sobremesa">
          Começar
        </button>
      )}
    </article>
  );
}

function FinishedRow({ order, ticket }) {
  const [busy, act] = useBusy();
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-white px-3 py-1.5" data-testid={`finalizado-${ticket.id}`}>
      <span className="w-11 text-sm text-seppia tabular-nums">{time(ticket.readyAt || ticket.statusChangedAt)}</span>
      <span className="font-bold">Mesa {order.tableNumber}</span>
      <span className="text-xs text-seppia">#{order.seq}</span>
      {order.tickets.length > 1 && <span className="text-xs font-bold text-seppia uppercase">{ticket.label}</span>}
      <span className="min-w-0 flex-1 basis-48 truncate text-sm text-seppia line-through">
        {ticket.lines.filter((l) => l.qty > 0).map((l) => `${l.qty}× ${l.name}`).join(' · ')}
      </span>
      <span className="text-xs text-seppia">{ticket.status === 'entregue' ? 'entregue' : 'pronto'}</span>
      <button
        className="btn-ghost !min-h-10 !px-3 text-sm"
        disabled={busy}
        onClick={act(async () => {
          await actions.requeueTicket(ticket);
          toast(`Mesa ${order.tableNumber}: ${order.tickets.length > 1 ? `${ticket.label.toLowerCase()} ` : ''}voltou para a fila`, 'ok');
        })}
        data-testid={`voltar-${ticket.id}`}
      >
        <Icon name="undo" className="h-4 w-4" /> Voltar para a fila
      </button>
    </li>
  );
}

export default function KitchenScreen() {
  const s = useAppState();
  const now = useNow(1000);
  const serverNow = now + s.serverOffset;
  const [view, setView] = useState('pedidos'); // pedidos | sobremesas (telas estreitas) | finalizados
  const [flash, setFlash] = useState(() => new Set());
  const [soundOk, setSoundOk] = useState(audioReady());
  useWakeLock();

  useEffect(
    () =>
      on('ticket:new', ({ order, ticket }) => {
        playNewOrder();
        const key = isDessert(ticket) ? ticket.id : order.id;
        setFlash((f) => new Set(f).add(key));
        setTimeout(
          () =>
            setFlash((f) => {
              const n = new Set(f);
              n.delete(key);
              return n;
            }),
          3500,
        );
      }),
    [],
  );
  useEffect(() => {
    const t = setInterval(() => setSoundOk(audioReady()), 1000);
    return () => clearInterval(t);
  }, []);

  const tick = Math.floor(serverNow / 10_000);
  const { board, desserts, finished } = useMemo(() => {
    const boardList = [];
    const dessertList = [];
    const finishedList = [];
    for (const o of Object.values(s.orders)) {
      if (!o.tickets?.length) continue;
      // Conta fechada (ou de outro dia): o que ainda aguardava não vai mais sair.
      const tab = s.tabs[o.tabId];
      const tabGone = !tab || tab.status === 'closed';
      const info = boardInfo(o, serverNow);
      if (info && !(info.kind === 'waiting' && tabGone)) boardList.push({ order: o, info });
      for (const t of o.tickets) {
        if (isDessert(t) && !t.fullyCancelled && !DONE.includes(t.status) && !(tabGone && t.status === 'aguardando')) {
          dessertList.push({ order: o, ticket: t });
        }
        if (DONE.includes(t.status) && !t.fullyCancelled && o.businessDate === s.today) finishedList.push({ order: o, ticket: t });
      }
    }
    const rank = { active: 0, waiting: 1, cancelled: 2 };
    const since = (x) =>
      x.info.kind === 'active' ? x.info.current.firedAt || x.order.receivedAt : x.info.kind === 'waiting' ? x.info.current.scheduledAt || '9' : x.order.receivedAt;
    boardList.sort((a, b) => rank[a.info.kind] - rank[b.info.kind] || since(a).localeCompare(since(b)));
    const drank = { novo: 0, preparando: 1, aguardando: 2 };
    const principalKey = (o) => {
      const p = o.tickets.find((x) => x.course === 'principal' && !x.fullyCancelled);
      if (!p || DONE.includes(p.status)) return `0${p?.readyAt || ''}`; // principal já saiu: a sobremesa vem logo
      return ACTIVE.includes(p.status) ? `1${p.firedAt || ''}` : '2';
    };
    dessertList.sort(
      (a, b) => drank[a.ticket.status] - drank[b.ticket.status] || principalKey(a.order).localeCompare(principalKey(b.order)) || a.order.seq - b.order.seq,
    );
    const doneAt = (x) => x.ticket.readyAt || x.ticket.statusChangedAt;
    finishedList.sort((a, b) => doneAt(b).localeCompare(doneAt(a)));
    return { board: boardList, desserts: dessertList, finished: finishedList.slice(0, 150) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.orders, s.tabs, s.today, tick]);

  const chip = (active) => `chip !min-h-11 ${active ? 'border-basilico-700 bg-basilico-700 text-white' : 'border-crema-300 bg-white'}`;
  const pending = board.filter((b) => b.info.kind !== 'cancelled').length;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-crema-200">
      <div className="flex flex-wrap items-center gap-2 border-b border-crema-300 bg-crema-100 px-3 py-1.5">
        <button className={chip(view === 'pedidos')} onClick={() => setView('pedidos')} data-testid="ver-pedidos">
          Pedidos ({pending})
        </button>
        <button className={`${chip(view === 'sobremesas')} md:hidden`} onClick={() => setView('sobremesas')} data-testid="ver-sobremesas">
          Sobremesas ({desserts.length})
        </button>
        <button className={chip(view === 'finalizados')} onClick={() => setView('finalizados')} data-testid="ver-finalizados">
          Finalizados hoje ({finished.length})
        </button>
        {!soundOk && (
          <button
            className="btn-gold ml-auto !min-h-11 text-sm"
            onClick={() => {
              unlockAudio();
              setSoundOk(audioReady());
            }}
          >
            <Icon name="sound" className="h-5 w-5" /> Ativar som
          </button>
        )}
      </div>

      {view === 'finalizados' ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {finished.length ? (
            <ul className="mx-auto max-w-5xl space-y-1.5" data-testid="lista-finalizados">
              {finished.map(({ order, ticket }) => (
                <FinishedRow key={ticket.id} order={order} ticket={ticket} />
              ))}
            </ul>
          ) : (
            <p className="py-10 text-center text-seppia">Nada finalizado hoje ainda.</p>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <main className={`${view === 'sobremesas' ? 'hidden md:block' : 'block'} min-w-0 flex-1 overflow-y-auto p-3`} data-testid="cozinha-pedidos">
            {board.length ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] items-start gap-3">
                {board.map(({ order, info }) => (
                  <OrderCard key={order.id} order={order} info={info} serverNow={serverNow} settings={s.settings} flash={flash.has(order.id)} />
                ))}
              </div>
            ) : (
              <p className="py-10 text-center text-seppia">Nenhum pedido na cozinha.</p>
            )}
          </main>
          <aside
            className={`${view === 'sobremesas' ? 'flex' : 'hidden md:flex'} w-full shrink-0 flex-col gap-2 overflow-y-auto border-crema-300 bg-crema-100 p-3 md:w-64 md:border-l`}
            data-testid="area-sobremesas"
          >
            <h2 className="font-serif text-lg leading-tight font-bold">Sobremesas do Menu ({desserts.length})</h2>
            <p className="-mt-1 text-xs text-seppia">Não descem sozinhas: comece quando for a hora.</p>
            {desserts.map(({ order, ticket }) => (
              <DessertCard key={ticket.id} order={order} ticket={ticket} flash={flash.has(ticket.id)} />
            ))}
            {!desserts.length && <p className="py-4 text-center text-sm text-seppia">Nenhuma sobremesa pendente.</p>}
          </aside>
        </div>
      )}
    </div>
  );
}
