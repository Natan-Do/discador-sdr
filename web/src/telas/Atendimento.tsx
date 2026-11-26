import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, mensagemDe, type EstadoAtendimento, type SituacaoAutomatica, type TipoAutomatica } from '../api';
import { MSG_MICROFONE } from '../audio';
import {
  criarAbaAtendimento, criarAutomatica, criarAvisosPausa, duracaoPausa, faltaMinSeg, modoBloqueio, opcoesPausa,
  type Desfecho, type EstadoAba, type EstadoAutomatica, type MotivoEscolhido, type ProximaAutomatica,
} from '../automatica';
import { haQuanto } from '../formato';
import { barraPausa } from '../perfil';
import { ABA, ouvir } from '../tempoReal';
import { avisoPausa, bipeContagem, fimPausa, liberarSom } from '../toque';
import { usarFocoPreso } from './comum';
import logoBranco from '../assets/logo-branco.png';

/** Pede o microfone e o solta: só libera a permissão (o áudio de cada ligação abre o seu). */
async function pedirMicrofone(): Promise<void> {
  try {
    const fluxo = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of fluxo.getTracks()) t.stop();
  } catch {
    throw new Error(MSG_MICROFONE);
  }
}

/**
 * O atendimento desta aba e a pausa do SDR (a mesma em todas as abas). `habilitado`: só o SDR. `comecarJa`: a aba
 * nasceu do clique de Entrar (o gesto que libera som e microfone): começa sozinha. Sem esse gesto (recarregar,
 * outra aba, serviço reiniciado), a tela de bloqueio pede "Continuar atendimento".
 */
export function useAtendimento(habilitado: boolean, comecarJa = false) {
  const [estado, setEstado] = useState<EstadoAba>({ iniciado: false, pausa: null, saldo: null, microfoneNegado: false });
  const [ocupado, setOcupado] = useState(habilitado && comecarJa);
  const [erro, setErro] = useState('');
  const [aba] = useState(() => criarAbaAtendimento({
    buscar: () => api<EstadoAtendimento>('GET', '/api/atendimento'),
    comecar: () => api<EstadoAtendimento>('POST', '/api/atendimento/comecar', { aba: ABA }),
    pedirMicrofone,
    aoMudar: setEstado,
  }));

  useEffect(() => {
    if (!habilitado) return;
    const atualizar = () => void aba.atualizar().catch(() => undefined);
    atualizar();
    const cancelar = [
      // Reconectou: o serviço pode ter reiniciado ou encerrado o atendimento enquanto estava fora.
      ouvir('aberto', atualizar),
      ouvir('atendimento', (ev: EstadoAtendimento) => aba.receber({ iniciado: ev.iniciado, pausa: ev.pausa, saldo: ev.saldo ?? null })),
    ];
    return () => cancelar.forEach((c) => c());
  }, [habilitado, aba]);

  // Microfone retirado nas permissões do navegador: precisa começar de novo.
  useEffect(() => {
    if (!estado.iniciado) return;
    let permissao: PermissionStatus | null = null;
    let vivo = true;
    const conferir = () => {
      if (permissao?.state !== 'denied') return;
      aba.perder('microfone');
      setErro(MSG_MICROFONE);
    };
    navigator.permissions?.query({ name: 'microphone' as PermissionName }).then((p) => {
      if (!vivo) return;
      permissao = p;
      p.addEventListener('change', conferir);
      conferir();
    }, () => undefined); // navegador sem essa consulta: o áudio da ligação avisa
    return () => {
      vivo = false;
      permissao?.removeEventListener('change', conferir);
    };
  }, [estado.iniciado, aba]);

  // Quanto falta da pausa (segundos), contado na tela a partir do que o servidor disse; sons aos 2 min e no fim.
  // Passou 2 s do fim sem o servidor avisar (evento perdido): pede o estado de novo (não fica em "Faltam 0:00").
  const [restante, setRestante] = useState<number | null>(null);
  const avisos = useMemo(() => criarAvisosPausa({
    aviso: avisoPausa, fim: fimPausa, conferir: () => void aba.atualizar().catch(() => undefined),
  }), [aba]);
  const pausa = estado.pausa;
  useEffect(() => {
    // Roda a cada resposta nova do servidor (objeto novo): o relógio do computador só mede o tempo desde ela.
    const fim = pausa && pausa.segundosRestantes !== null ? Date.now() + pausa.segundosRestantes * 1000 : null;
    const passo = () => {
      const ms = fim === null ? null : fim - Date.now();
      setRestante(ms === null ? null : ms / 1000);
      avisos.atualizar(pausa ? { id: pausa.id, restanteMs: ms } : null);
    };
    passo();
    if (fim === null) return;
    const t = setInterval(passo, 1000);
    return () => clearInterval(t);
  }, [pausa, avisos]);

  const fazer = useCallback(async (acao: () => Promise<void>) => {
    setOcupado(true);
    setErro('');
    try {
      await acao();
    } catch (e) {
      setErro(mensagemDe(e));
    } finally {
      setOcupado(false);
    }
  }, []);

  // Entrou agora (com o clique de Entrar): começa sem pedir outro clique. Uma vez por aba.
  const comecou = useRef(false);
  useEffect(() => {
    if (!habilitado || !comecarJa || comecou.current) return;
    comecou.current = true;
    void fazer(() => aba.comecar());
  }, [habilitado, comecarJa, aba, fazer]);

  return {
    iniciado: estado.iniciado,
    /** Tela de bloqueio desta aba (sem atendimento iniciado aqui). */
    bloqueio: modoBloqueio(estado, ocupado),
    pausa: estado.pausa,
    saldo: estado.saldo,
    /** Segundos que faltam da pausa (contagem da tela); null sem pausa ou pausa sem limite. */
    restante,
    ocupado,
    erro,
    comecar: () => {
      liberarSom(); // dentro do clique: o navegador só libera som assim
      void fazer(() => aba.comecar());
    },
    pausar: (motivo: string) => {
      liberarSom(); // os avisos de fim da pausa tocam sem clique
      void fazer(async () => aba.receber(await api<EstadoAtendimento>('POST', '/api/pausa', { motivo })));
    },
    /** Pausa extra com o código de 6 dígitos do gestor. */
    usarCodigo: (codigo: string, motivo: string) => {
      liberarSom();
      void fazer(async () => aba.receber(await api<EstadoAtendimento>('POST', '/api/pausa/codigo', { codigo, motivo })));
    },
    voltar: () => {
      liberarSom();
      void fazer(async () => aba.receber(await api<EstadoAtendimento>('POST', '/api/pausa/voltar')));
    },
    perder: aba.perder,
  };
}

export type ControleAtendimento = ReturnType<typeof useAtendimento>;

const EVENTOS = ['atendimento', 'fila', 'ligacao', 'recebida', 'recebida-encerrada', 'wa', 'aberto', 'caiu'];
const PARADA: EstadoAutomatica = { situacao: null, contagem: null, proxima: null };

/**
 * Discagem automática desta aba (regras em ../automatica.ts). `ativo`: atendimento iniciado aqui. `livre`:
 * nada na tela impede a contagem. `aoZerar` pede a ligação e diz como acabou.
 */
export function useAutomatica(p: { ativo: boolean; livre: boolean; aoZerar: (leadId: number, nome: string) => Promise<Desfecho> }) {
  const [estado, setEstado] = useState<EstadoAutomatica>(PARADA);
  const motor = useRef<ReturnType<typeof criarAutomatica> | null>(null);
  const zerar = useRef(p.aoZerar);
  zerar.current = p.aoZerar;

  useEffect(() => {
    const m = criarAutomatica({
      consultar: () => api<SituacaoAutomatica>('GET', '/api/automatica'),
      disparar: (leadId, nome) => zerar.current(leadId, nome),
      bipe: bipeContagem,
      aoMudar: setEstado,
    });
    motor.current = m;
    const cancelar = EVENTOS.map((tipo) => ouvir(tipo, () => m.evento(tipo)));
    return () => {
      cancelar.forEach((c) => c());
      m.destruir();
      motor.current = null;
      setEstado(PARADA);
    };
  }, []);

  useEffect(() => {
    motor.current?.configurar({ ativo: p.ativo, livre: p.livre });
  }, [p.ativo, p.livre]);

  return estado;
}

/** Os motivos que o SDR escolhe (pausas antigas de Reunião e Atendimento presencial só aparecem nos registros). */
const MOTIVOS: { valor: MotivoEscolhido; texto: string }[] = [
  { valor: 'almoco', texto: 'Almoço' },
  { valor: 'banheiro', texto: 'Banheiro' },
];

export function haPausa(inicio: string, agora: number): string {
  return agora - Date.parse(inicio) < 60_000 ? 'há menos de 1 min' : haQuanto(inicio, agora);
}

/**
 * Faixa "Situação" do SDR: em atendimento, com o saldo de cada motivo em barra e um botão por motivo (só os que têm
 * ao menos 1 min de saldo hoje; o botão diz quanto a pausa vai durar); com algum saldo esgotado, o campo "Código do
 * gestor" (com 6 dígitos os dois botões usam o código e a pausa dura o limite do banheiro).
 * Em pausa, o motivo, o que falta e "Voltar ao atendimento". `agora` é a hora do servidor (estimada). `podePausar`:
 * sem ligação, resultado pendente ou contagem.
 */
export function BarraAtendimento({ atendimento: a, agora, podePausar, impedimento }: {
  atendimento: ControleAtendimento; agora: number; podePausar: boolean;
  /** Por que a automática está parada mesmo em atendimento (WhatsApp, horário). */
  impedimento: string | null;
}) {
  const [codigo, setCodigo] = useState('');
  const pausado = !!a.pausa;
  // Cada pausa pede o código de novo.
  useEffect(() => {
    if (pausado) setCodigo('');
  }, [pausado]);

  const op = opcoesPausa(a.saldo);
  const comCodigo = op.codigo && /^\d{6}$/.test(codigo);
  const pode = (m: MotivoEscolhido) => comCodigo || op.motivos.includes(m);
  const classe = a.pausa ? 'situacao em-pausa' : a.iniciado ? 'situacao' : 'situacao parado';

  return (
    <section className={classe} aria-labelledby="titulo-situacao">
      <div className="situacao-texto">
        <span className="rotulo">Situação</span>
        <div role="status">
          {a.pausa ? (
            <h2 id="titulo-situacao">Em pausa: {a.pausa.motivoTexto}{a.pausa.liberada ? ' (liberada pelo gestor)' : ''}</h2>
          ) : (
            <h2 id="titulo-situacao">{a.iniciado ? 'Em atendimento' : 'Atendimento parado'}</h2>
          )}
          {a.erro && <p className="erro">{a.erro}</p>}
        </div>
        {/* O tempo da pausa muda a cada segundo: fica fora da região anunciada pelo leitor de tela. */}
        {a.pausa ? (
          <span className="pequeno">
            {a.restante !== null
              ? `Faltam ${faltaMinSeg(a.restante)}. A pausa termina sozinha e o discador volta a ligar.`
              : `Começou ${haPausa(a.pausa.inicio, agora)}. A ligação automática está parada.`}
          </span>
        ) : a.iniciado && (
          <span className="pequeno suave">{impedimento ?? 'O discador liga sozinho quando um lead estiver na hora.'}</span>
        )}
      </div>
      <div className="acoes-pausa">
        {a.pausa ? (
          <button type="button" className="btn btn-primario" disabled={a.ocupado} onClick={a.voltar}>Voltar ao atendimento</button>
        ) : a.iniciado && (
          <>
            {MOTIVOS.map((m) => {
              const limite = a.saldo ? (m.valor === 'almoco' ? a.saldo.almocoMin : a.saldo.banheiroMin) : 0;
              const b = a.saldo ? barraPausa(a.saldo[m.valor], limite) : null;
              const esgotado = !op.motivos.includes(m.valor);
              const resta = a.saldo ? a.saldo[m.valor] : 0;
              const texto = b ? (esgotado ? (resta > 0 ? 'menos de 1 min: esgotado' : 'esgotado hoje') : b.texto) : '';
              // Quanto esta pausa vai durar: o saldo do motivo, ou o limite do banheiro com o código do gestor.
              const dura = comCodigo ? (a.saldo?.banheiroMin ?? 0) * 60 : pode(m.valor) ? resta : null;
              return (
                <div key={m.valor} className="pausa-motivo">
                  {b && (
                    <div className="cota">
                      <small><span>{m.texto}</span><span>{texto}</span></small>
                      <div className="barra" role="progressbar" aria-label={`${m.texto}: ${texto}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={b.pct}>
                        <i style={{ width: `${b.pct}%` }} />
                      </div>
                    </div>
                  )}
                  <button
                    type="button" className="btn" disabled={!podePausar || a.ocupado || !pode(m.valor)}
                    aria-label={`Pausar para ${m.texto.toLowerCase()}${dura !== null ? ` por ${duracaoPausa(dura)}` : ''}${comCodigo ? ' com o código do gestor' : ''}`}
                    onClick={() => (comCodigo ? a.usarCodigo(codigo, m.valor) : a.pausar(m.valor))}
                  >
                    {m.texto}{dura !== null ? ` · ${duracaoPausa(dura)}` : ''}{comCodigo ? ' (código)' : ''}
                  </button>
                </div>
              );
            })}
            {op.codigo && (
              <input
                className="campo-codigo" aria-label="Código do gestor" placeholder="Código do gestor" inputMode="numeric"
                autoComplete="one-time-code" maxLength={6} value={codigo} disabled={!podePausar || a.ocupado}
                onChange={(e) => setCodigo(e.target.value.replace(/\D/g, '').slice(0, 6))}
              />
            )}
            {op.semPausa && !comCodigo && <span className="pequeno suave">Sem pausa disponível hoje</span>}
          </>
        )}
      </div>
    </section>
  );
}

/** Desliga a página por trás de uma tela cheia (que fica fora de `#raiz`) enquanto ela está aberta. */
function useRaizInerte() {
  useEffect(() => {
    const raiz = document.getElementById('raiz');
    raiz?.setAttribute('inert', '');
    return () => raiz?.removeAttribute('inert');
  }, []);
}

/**
 * Tela de bloqueio do SDR sem atendimento nesta aba: nada funciona até continuar, exceto Sair. Aparece depois de
 * recarregar, numa aba nova, quando o serviço reiniciou ou encerrou o atendimento, e quando o microfone foi negado
 * ou retirado (aí explica como liberar). Fica fora de `#raiz`, que fica inerte enquanto ela está aberta.
 */
export function BloqueioAtendimento({ atendimento: a, aoSair, podeSair }: {
  atendimento: ControleAtendimento; aoSair: () => void;
  /** Sair no meio de uma ligação deixaria o lead ouvindo silêncio. */
  podeSair: boolean;
}) {
  if (a.bloqueio === 'nenhum') return null;
  return createPortal(<TelaBloqueio a={a} aoSair={aoSair} podeSair={podeSair} />, document.body);
}

function TelaBloqueio({ a, aoSair, podeSair }: { a: ControleAtendimento; aoSair: () => void; podeSair: boolean }) {
  const ref = useRef<HTMLElement>(null);
  useRaizInerte();
  usarFocoPreso(ref);
  const microfone = a.bloqueio === 'microfone';
  return (
    <div className="tela-cheia" onMouseDown={(ev) => { if (ev.target === ev.currentTarget) ev.preventDefault(); }}>
      <section
        ref={ref} tabIndex={-1} className="tela-cheia-caixa bloqueio-atendimento" role="alertdialog" aria-modal="true"
        aria-labelledby="titulo-bloqueio" aria-describedby="texto-bloqueio"
      >
        <img className="tela-cheia-logo" src={logoBranco} alt="Discador" width={121} height={46} />
        <h2 id="titulo-bloqueio">{microfone ? 'Libere o microfone' : 'Atendimento parado'}</h2>
        <p id="texto-bloqueio" className="suave">
          {microfone
            ? 'O navegador bloqueou o microfone e sem ele o discador não liga. Clique no cadeado ao lado do endereço, permita o microfone para este site e clique em "Tentar de novo".'
            : 'O discador precisa de um clique seu para liberar o microfone e o som (a página foi recarregada ou a conexão caiu).'}
        </p>
        {a.erro && !microfone && <p className="erro" role="alert">{a.erro}</p>}
        <button type="button" className="btn btn-amarelo btn-grande" disabled={a.bloqueio === 'iniciando'} onClick={a.comecar}>
          {a.bloqueio === 'iniciando' ? 'Iniciando…' : microfone ? 'Tentar de novo' : 'Continuar atendimento'}
        </button>
        <button type="button" className="btn btn-claro" disabled={!podeSair} onClick={aoSair} title={podeSair ? undefined : 'Desligue a ligação antes de sair'}>
          Sair
        </button>
      </section>
    </div>
  );
}

export const TIPOS: Record<TipoAutomatica, string> = {
  novo: 'Lead novo',
  retorno: 'Retorno agendado',
  tentativa: 'Nova tentativa',
  recebida: 'Ligou e não foi atendido no discador',
};

/**
 * Contagem em tela cheia: sem fechar, pular ou pausar (Esc não faz nada). Fica fora de `#raiz`, que fica
 * inerte enquanto ela está aberta.
 */
export function ContagemAutomatica({ proxima, segundos }: { proxima: ProximaAutomatica; segundos: number }) {
  return createPortal(<TelaContagem proxima={proxima} segundos={segundos} />, document.body);
}

function TelaContagem({ proxima, segundos }: { proxima: ProximaAutomatica; segundos: number }) {
  const ref = useRef<HTMLElement>(null);
  // Antes do foco preso: ao fechar, a tela deixa de ser inerte e só então o foco volta para ela.
  useRaizInerte();
  usarFocoPreso(ref);
  return (
    // Clique no fundo não tira o foco do aviso.
    <div className="tela-cheia" onMouseDown={(ev) => ev.preventDefault()}>
      <section
        ref={ref} tabIndex={-1} className="tela-cheia-caixa contagem" role="alertdialog" aria-modal="true"
        aria-labelledby="titulo-contagem" aria-describedby="texto-contagem"
      >
        <span className="rotulo">{segundos > 0 ? 'Ligando automaticamente em' : 'Ligação automática'}</span>
        <div className="contagem-numero" aria-hidden="true">{segundos}</div>
        <h2 id="titulo-contagem">{proxima.nome || 'Sem nome'}</h2>
        <p>{proxima.telefoneFormatado ?? 'Telefone pendente'} · {TIPOS[proxima.tipo]}</p>
        <p id="texto-contagem" className="suave" role="status">
          {segundos > 0 ? 'Coloque o fone. A ligação sai sozinha quando a contagem zerar.' : 'Ligando…'}
        </p>
      </section>
    </div>
  );
}

/**
 * Pausa em tela cheia (como na proposta): o que falta e "Voltar ao atendimento". "Ver o discador" (ou Esc) só
 * esconde esta tela; a pausa continua e a faixa "Situação" mostra o tempo e o Voltar. Quem decide quando ela
 * aparece é o discador (nunca por cima de uma ligação, resultado ou ligação recebida).
 */
export function PausaTelaCheia({ atendimento: a, agora, aoMinimizar }: {
  atendimento: ControleAtendimento; agora: number; aoMinimizar: () => void;
}) {
  if (!a.pausa) return null;
  return createPortal(<TelaPausa a={a} agora={agora} aoMinimizar={aoMinimizar} />, document.body);
}

function TelaPausa({ a, agora, aoMinimizar }: { a: ControleAtendimento; agora: number; aoMinimizar: () => void }) {
  const ref = useRef<HTMLElement>(null);
  const minimizar = useRef(aoMinimizar);
  minimizar.current = aoMinimizar;
  useRaizInerte();
  usarFocoPreso(ref, () => minimizar.current());
  const p = a.pausa!;
  return (
    <div className="tela-cheia">
      <section
        ref={ref} tabIndex={-1} className="tela-cheia-caixa" role="dialog" aria-modal="true"
        aria-labelledby="titulo-pausa" aria-describedby="texto-pausa"
      >
        <h2 id="titulo-pausa" className="rotulo">Pausa · {p.motivoTexto}{p.liberada ? ' (liberada pelo gestor)' : ''}</h2>
        <div className="relogio relogio-pausa" aria-hidden="true">
          {a.restante !== null ? faltaMinSeg(a.restante) : haPausa(p.inicio, agora)}
        </div>
        <p id="texto-pausa">
          {a.restante !== null
            ? 'Restam do limite de hoje. O discador volta a ligar quando o tempo acabar.'
            : 'A ligação automática fica parada até você voltar.'}
        </p>
        {a.erro && <p className="erro" role="alert">{a.erro}</p>}
        <button type="button" className="btn btn-amarelo btn-grande" disabled={a.ocupado} onClick={a.voltar}>Voltar ao atendimento</button>
        <button type="button" className="btn btn-claro" onClick={aoMinimizar}>Ver o discador</button>
      </section>
    </div>
  );
}

