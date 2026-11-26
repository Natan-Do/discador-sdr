import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { haQuanto } from '../formato';

const SELETOR_FOCAVEL = 'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focaveis(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(SELETOR_FOCAVEL)].filter((x) => x.offsetParent !== null || x === document.activeElement);
}

/** Diálogos abertos, do mais antigo ao mais novo: só o de cima prende o foco e atende o Esc. */
const pilha: HTMLElement[] = [];

/**
 * Prende o foco (Tab e Shift+Tab circulam dentro) no diálogo enquanto ele estiver aberto e devolve o foco
 * a quem o tinha ao fechar. Esc chama `aoEsc`; sem `aoEsc`, o Esc não faz nada (diálogo que não fecha assim).
 */
export function usarFocoPreso(ref: RefObject<HTMLElement>, aoEsc?: () => void) {
  // `aoEsc` costuma ser uma função nova a cada render do pai: guardada à parte para não roubar o foco do campo.
  const esc = useRef(aoEsc);
  esc.current = aoEsc;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const anterior = document.activeElement as HTMLElement | null;
    pilha.push(el);
    if (!el.contains(document.activeElement)) el.focus();
    const noTopo = () => pilha[pilha.length - 1] === el;
    const tecla = (ev: KeyboardEvent) => {
      if (!noTopo()) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        esc.current?.();
        return;
      }
      if (ev.key !== 'Tab') return;
      const f = focaveis(el);
      if (!f.length) {
        ev.preventDefault();
        return;
      }
      const primeiro = f[0];
      const ultimo = f[f.length - 1];
      const ativo = document.activeElement;
      if (!ativo || ativo === el || !el.contains(ativo)) {
        ev.preventDefault();
        (ev.shiftKey ? ultimo : primeiro).focus();
      } else if (ev.shiftKey && ativo === primeiro) {
        ev.preventDefault();
        ultimo.focus();
      } else if (!ev.shiftKey && ativo === ultimo) {
        ev.preventDefault();
        primeiro.focus();
      }
    };
    const foco = (ev: FocusEvent) => {
      if (noTopo() && ev.target instanceof Node && !el.contains(ev.target)) el.focus();
    };
    document.addEventListener('keydown', tecla, true);
    document.addEventListener('focusin', foco);
    return () => {
      document.removeEventListener('keydown', tecla, true);
      document.removeEventListener('focusin', foco);
      const i = pilha.lastIndexOf(el);
      if (i >= 0) pilha.splice(i, 1);
      if (anterior && document.contains(anterior)) anterior.focus?.();
    };
  }, [ref]);
}

/**
 * Janela de diálogo: o foco entra e fica nela; Esc fecha (salvo `fecharComEsc={false}`, para janelas que só
 * fecham pelo botão, como a da senha mostrada uma vez). O fundo da página não rola.
 */
export function Janela({ titulo, aoFechar, children, estreita = false, gaveta = false, fecharComEsc = true }: {
  titulo: string; aoFechar: () => void; children: ReactNode; estreita?: boolean;
  /** Painel lateral (detalhe do lead): encostado à direita no computador, tela cheia no celular. */
  gaveta?: boolean;
  fecharComEsc?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const fechar = useRef(aoFechar);
  fechar.current = aoFechar;
  usarFocoPreso(ref, fecharComEsc ? () => fechar.current() : undefined);
  return (
    <div className={gaveta ? 'fundo-modal fundo-gaveta' : 'fundo-modal'} onPointerDown={gaveta ? (ev) => { if (ev.target === ev.currentTarget) fechar.current(); } : undefined}>
      <section
        ref={ref} tabIndex={-1} className={gaveta ? 'modal gaveta' : estreita ? 'modal modal-estreito' : 'modal'}
        role="dialog" aria-modal="true" aria-label={titulo}
      >
        <div className="modal-corpo">
          <h2>{titulo}</h2>
          {children}
        </div>
      </section>
    </div>
  );
}

/** Confirmação de uma ação (ex.: desconectar). */
export function Confirmar({ titulo, texto, rotulo, aoConfirmar, aoFechar, trabalhando = false }: {
  titulo: string; texto: string; rotulo: string; aoConfirmar: () => void; aoFechar: () => void; trabalhando?: boolean;
}) {
  return (
    <Janela titulo={titulo} aoFechar={aoFechar} estreita>
      <p style={{ margin: 0 }}>{texto}</p>
      <div className="linha-botoes">
        <button type="button" className="btn" onClick={aoFechar}>Cancelar</button>
        <button type="button" className="btn btn-perigo" disabled={trabalhando} onClick={aoConfirmar}>
          {trabalhando ? 'Aguarde…' : rotulo}
        </button>
      </div>
    </Janela>
  );
}

export type AvisoRecebido = { id: number; texto: string; em: string; lido: boolean };

/** Sino com a contagem de avisos não lidos; fechar a lista marca tudo como lido (no servidor, para este usuário). */
export function Sino({ avisos, aoLer }: { avisos: AvisoRecebido[]; aoLer: () => void }) {
  const [aberto, setAberto] = useState(false);
  const caixa = useRef<HTMLDivElement>(null);
  const naoLidos = avisos.filter((a) => !a.lido).length;

  useEffect(() => {
    if (!aberto) return;
    const fora = (ev: PointerEvent) => {
      if (caixa.current && !caixa.current.contains(ev.target as Node)) {
        setAberto(false);
        aoLer();
      }
    };
    const tecla = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setAberto(false);
        aoLer();
      }
    };
    document.addEventListener('pointerdown', fora);
    document.addEventListener('keydown', tecla);
    return () => {
      document.removeEventListener('pointerdown', fora);
      document.removeEventListener('keydown', tecla);
    };
  }, [aberto, aoLer]);

  return (
    <div className="sino-caixa" ref={caixa}>
      <button
        type="button" className="sino" aria-expanded={aberto} aria-haspopup="true"
        aria-label={naoLidos ? `Avisos (${naoLidos} ${naoLidos === 1 ? 'novo' : 'novos'})` : 'Avisos'}
        onClick={() => {
          if (aberto) aoLer();
          setAberto(!aberto);
        }}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {naoLidos > 0 && <span className="sino-contagem">{naoLidos > 9 ? '9+' : naoLidos}</span>}
      </button>
      {aberto && (
        <div className="sino-lista" role="region" aria-label="Avisos recebidos">
          {avisos.length === 0 ? (
            <p className="vazio">Nenhum aviso novo.</p>
          ) : (
            <ul>
              {avisos.map((a) => (
                <li key={a.id} className={a.lido ? undefined : 'nao-lido'}>
                  <span>{a.texto}</span>
                  <span className="pequeno suave">{haQuanto(a.em)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
