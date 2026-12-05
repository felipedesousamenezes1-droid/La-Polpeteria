import { useState } from 'react';
import { Logo } from '../components/Header.jsx';
import { PinPad } from '../components/ui.jsx';
import { login, useAppState, NAME_KEY } from '../lib/store.js';

export default function Login() {
  const s = useAppState();
  const [pin, setPin] = useState('');
  const [name, setName] = useState(() => localStorage.getItem(NAME_KEY) || '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [training, setTraining] = useState(false);
  // Pedido real ainda não enviado neste aparelho: primeiro entra na operação real para enviá-lo.
  const trainingBlocked = s.outbox.pending > 0;
  const wantsTraining = training && !trainingBlocked;

  async function submit(value = pin) {
    if (value.length < 4 || busy) return;
    setBusy(true);
    setError('');
    try {
      await login(value, name.trim(), { training: wantsTraining });
    } catch (e) {
      setError(e.message || 'Não foi possível entrar.');
      setPin('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-full flex-col">
      <div className={wantsTraining ? 'faixa-treino h-2' : 'tricolore h-2'} />
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 px-5 py-8">
        <div className="flex flex-col items-center text-center">
          <Logo size="lg" />
          <p className="mt-4 text-seppia">Sistema de pedidos</p>
        </div>

        {s.outbox.pending > 0 && (
          <div className="rounded-2xl border-2 border-oro-400 bg-oro-100 p-3 text-center text-sm font-semibold">
            {s.outbox.pending} pedido(s) salvo(s) neste aparelho aguardando envio. Entre com o PIN de Garçom para enviá-los.
          </div>
        )}

        <div className={`card p-5 ${wantsTraining ? 'ring-4 ring-treino-600' : ''}`}>
          <label className="label" htmlFor="nome">
            Seu nome (opcional, aparece no histórico)
          </label>
          <input id="nome" className="input mb-5" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Marco" autoComplete="off" />
          <p className="mb-3 text-center font-serif text-lg font-semibold">Digite seu PIN</p>
          <PinPad value={pin} onChange={setPin} onSubmit={submit} disabled={busy} />
          {error && <p className="mt-3 text-center font-semibold text-pomodoro-700" role="alert">{error}</p>}
          <button
            className={`btn-primary mt-4 w-full text-lg ${wantsTraining ? '!bg-treino-700 hover:!bg-treino-800' : ''}`}
            onClick={() => submit()}
            disabled={pin.length < 4 || busy}
            data-testid="login-submit"
          >
            {busy ? 'Entrando…' : wantsTraining ? 'Entrar no modo treino' : 'Entrar'}
          </button>
        </div>

        <label className={`card flex items-start gap-3 p-4 ${trainingBlocked ? 'opacity-70' : 'cursor-pointer'} ${wantsTraining ? 'border-treino-600 bg-treino-50' : ''}`}>
          <input
            type="checkbox"
            className="mt-0.5 h-6 w-6 shrink-0 accent-treino-700"
            checked={wantsTraining}
            disabled={trainingBlocked || busy}
            onChange={(e) => setTraining(e.target.checked)}
            data-testid="modo-treino"
          />
          <span className="text-sm leading-snug">
            <span className="block text-base font-bold">Modo treino</span>
            Para testar o sistema ou treinar a equipe. Os pedidos de treino não aparecem na cozinha de verdade, não entram nos relatórios e são apagados depois.
            {trainingBlocked && (
              <span className="mt-1 block font-semibold text-pomodoro-700">Há pedido real aguardando envio neste aparelho. Entre primeiro sem o modo treino para enviá-lo.</span>
            )}
          </span>
        </label>

        <p className="text-center text-xs text-seppia">O perfil fica lembrado neste aparelho até você sair. O modo treino vale só nesta tela e termina ao sair.</p>
      </main>
    </div>
  );
}
