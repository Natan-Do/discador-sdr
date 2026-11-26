import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, mensagemDe } from '../api';
import { ouvir } from '../tempoReal';
import { alertaAusencia as somAlerta } from '../toque';
import {
  aplicarEventoAusencia, deveNotificar, duracaoFora, notificacaoAusencia, textoFora, type AlertaAusencia, type EventoAusencia,
} from '../presenca';

const temNotificacao = () => typeof window !== 'undefined' && 'Notification' in window;
const permissaoAtual = (): NotificationPermission | null => (temNotificacao() ? Notification.permission : null);

/** Permissão de notificação do sistema; `pedir` só funciona dentro de um clique (o navegador exige o gesto). */
export function usePermissaoNotificacao() {
  const [permissao, setPermissao] = useState(permissaoAtual);
  const pedir = useCallback(() => {
    if (!temNotificacao()) return;
    Notification.requestPermission().then(setPermissao, () => setPermissao(permissaoAtual()));
  }, []);
  return { permissao, pedir };
}

/** Quanto tempo o aviso "voltou" fica na tela. */
const VOLTA_MS = 15_000;

/**
 * Alertas de SDR fora do discador na tela do gestor: carrega os abertos ao entrar e ao reconectar (o que chegou com
 * o discador fechado abre no próximo acesso), recebe os novos pelo evento `ausencia` (som; notificação do sistema
 * com a aba em segundo plano) e tira o que voltou ou que recebeu "Ciente".
 */
export function useAlertasAusencia(ativo: boolean, euId: number) {
  const [alertas, setAlertas] = useState<AlertaAusencia[]>([]);
  const [voltas, setVoltas] = useState<{ chave: number; texto: string }[]>([]);
  const [anuncio, setAnuncio] = useState('');
  const [erro, setErro] = useState('');
  const atual = useRef(alertas);
  const notificacoes = useRef(new Map<number, Notification>());

  const trocar = useCallback((l: AlertaAusencia[]) => {
    atual.current = l;
    setAlertas(l);
    // Notificação do sistema de quem já não está na lista (voltou ou ciente) sai também.
    for (const [id, n] of notificacoes.current) {
      if (l.some((a) => a.id === id)) continue;
      n.close();
      notificacoes.current.delete(id);
    }
  }, []);

  const chegou = useCallback((novos: AlertaAusencia[]) => {
    if (!novos.length) return;
    somAlerta();
    setAnuncio(novos.map((a) => `Alerta: ${a.nome}, ${a.unidade}, está fora do discador. ${a.situacao}.`).join(' '));
    if (!deveNotificar(document.hidden, permissaoAtual())) return;
    for (const a of novos) {
      try {
        const { titulo, corpo } = notificacaoAusencia(a);
        const n = new Notification(titulo, { body: corpo, tag: `ausencia-${a.id}`, requireInteraction: true });
        n.onclick = () => { window.focus(); n.close(); };
        notificacoes.current.set(a.id, n);
      } catch {
        /* navegador sem notificação fora de service worker (celular): ficam a janela e o som */
      }
    }
  }, []);

  useEffect(() => {
    if (!ativo) return;
    let vivo = true;
    let pedido = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const carregar = () => {
      const n = ++pedido; // resposta velha que chegue depois é descartada
      api<AlertaAusencia[]>('GET', '/api/presenca/alertas').then((l) => {
        if (!vivo || n !== pedido) return;
        const novos = l.filter((a) => !atual.current.some((x) => x.id === a.id));
        trocar(l);
        chegou(novos);
      }, () => undefined);
    };
    carregar();
    const cancelar = [
      ouvir('aberto', carregar),
      ouvir('ausencia', (ev: EventoAusencia) => {
        const r = aplicarEventoAusencia(atual.current, ev, euId);
        if (r.lista !== atual.current) trocar(r.lista);
        if (r.novo) chegou([r.novo]);
        if (r.voltou) {
          const chave = Date.now() + Math.random();
          const texto = `${r.voltou.nome} voltou ao discador depois de ${duracaoFora(r.voltou.segundos)} fora.`;
          setVoltas((v) => [...v, { chave, texto }]);
          setAnuncio(texto);
          timers.push(setTimeout(() => setVoltas((v) => v.filter((x) => x.chave !== chave)), VOLTA_MS));
        }
      }),
    ];
    return () => {
      vivo = false;
      cancelar.forEach((c) => c());
      timers.forEach(clearTimeout);
    };
  }, [ativo, euId, trocar, chegou]);

  const ciente = useCallback(async (id: number) => {
    const antes = atual.current;
    trocar(antes.filter((a) => a.id !== id));
    setErro('');
    try {
      await api('POST', `/api/presenca/alertas/${id}/ciente`, {});
    } catch (e) {
      trocar(antes);
      setErro(mensagemDe(e));
    }
  }, [trocar]);

  return { alertas, voltas, anuncio, erro, ciente };
}

/**
 * Janela que abre sozinha no canto da tela do gestor, um item por SDR (nome, unidade, desde quando e o que fazia),
 * cada um com "Ciente". Não prende o foco nem bloqueia a tela (o gestor pode estar numa ligação).
 */
export function AlertasAusencia({ alertas, voltas, anuncio, erro, aoCiente, permissao, aoPedirPermissao }: ReturnType<typeof useAlertasAusencia> & {
  aoCiente: (id: number) => void; permissao: NotificationPermission | null; aoPedirPermissao: () => void;
}) {
  const [agora, setAgora] = useState(() => Date.now());
  useEffect(() => {
    if (!alertas.length) return;
    setAgora(Date.now());
    const t = setInterval(() => setAgora(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [alertas.length]);

  return createPortal(
    <div className="alertas-ausencia">
      <p className="visualmente-oculto" aria-live="assertive">{anuncio}</p>
      {alertas.length > 0 && (
        <section className="alerta-ausencia" role="dialog" aria-modal="false" aria-labelledby="titulo-alerta-ausencia">
          <div className="alerta-ausencia-topo">
            <span className="alerta-ausencia-icone" aria-hidden="true">!</span>
            <h2 id="titulo-alerta-ausencia">{alertas.length === 1 ? 'SDR fora do discador' : `${alertas.length} SDRs fora do discador`}</h2>
          </div>
          <p className="pequeno alerta-ausencia-explica">Fechou o discador sem clicar em Sair. Some sozinho quando o SDR voltar.</p>
          <ul>
            {alertas.map((a) => (
              <li key={a.id}>
                <div className="alerta-ausencia-texto">
                  <span className="forte">{a.nome}</span>
                  <span className="pequeno suave">{a.unidade}</span>
                  <span className={a.fimPor === 'expediente' ? 'pequeno alerta-ausencia-tempo forte' : 'pequeno alerta-ausencia-tempo'}>{textoFora(a, agora)}</span>
                  <span className="pequeno">{a.situacao}</span>
                  {a.cientes.length > 0 && <span className="pequeno suave">Ciente: {a.cientes.join(', ')}</span>}
                </div>
                <button type="button" className="btn btn-primario btn-pequeno" onClick={() => aoCiente(a.id)} aria-label={`Ciente do alerta de ${a.nome}`}>
                  Ciente
                </button>
              </li>
            ))}
          </ul>
          {erro && <p className="erro" role="alert">{erro}</p>}
          {permissao === 'default' && (
            <button type="button" className="link pequeno" onClick={aoPedirPermissao}>Avisar também com o discador em segundo plano</button>
          )}
          {permissao === 'denied' && (
            <p className="pequeno suave">Notificações do sistema bloqueadas neste navegador (libere no cadeado ao lado do endereço).</p>
          )}
        </section>
      )}
      {voltas.map((v) => <p key={v.chave} className="volta-ausencia">{v.texto}</p>)}
    </div>,
    document.body,
  );
}
