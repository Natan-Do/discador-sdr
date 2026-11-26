import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ErroApi, api, mensagemDe, textoDuplicado,
  type ItemFila, type Lead, type Ligacao, type Numeros, type Painel, type Recebida, type Unidade, type Usuario,
} from '../api';
import { AudioCancelado, abrirAudio, MSG_REDE, type ConexaoAudio } from '../audio';
import { ouvir } from '../tempoReal';
import { tocar } from '../toque';
import { cronometro, haQuanto, horaOuDia, iniciais, origemTexto, tempoFalado } from '../formato';
import { IconeMicrofone, IconeTelefone } from './icones';
import { Resultado } from './Resultado';
import { DetalheLead } from './DetalheLead';
import { desfechoDoErro, telaLivre, type Bloqueio, type Desfecho, type ProximaAutomatica, type SituacaoAutomatica } from '../automatica';
import { textoAutomatica } from '../perfil';
import { confirmarAoFechar } from '../presenca';
import {
  BarraAtendimento, BloqueioAtendimento, ContagemAutomatica, PausaTelaCheia, TIPOS, useAtendimento, useAutomatica,
} from './Atendimento';
import { Topo } from './Topo';

type EstadoAudioTela = 'nenhum' | 'abrindo' | 'conectando' | 'conectado' | 'falhou';
type Aviso = { tipo: 'erro' | 'info'; texto: string } | null;
type Alvo = { leadId: number } | { telefone: string };

const CHAVE_UNIDADE = 'ligar.unidade';

function lerUnidadeSalva(): number | null {
  try {
    const v = Number(localStorage.getItem(CHAVE_UNIDADE));
    return Number.isInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

function salvarUnidade(id: number | null): void {
  try {
    if (id) localStorage.setItem(CHAVE_UNIDADE, String(id));
  } catch {
    /* sem armazenamento: só não lembra */
  }
}

/** Largura de celular (≤ 480 px): layout do esboço "Celular". */
export function useCelular(): boolean {
  const consulta = '(max-width: 480px)';
  const [cel, setCel] = useState(() => window.matchMedia(consulta).matches);
  useEffect(() => {
    const m = window.matchMedia(consulta);
    const mudou = () => setCel(m.matches);
    m.addEventListener('change', mudou);
    return () => m.removeEventListener('change', mudou);
  }, []);
  return cel;
}

function seloDoItem(item: ItemFila, emLigacao: number | null, agora: number): { texto: string; cor: string } {
  if (item.id === emLigacao) return { texto: 'Em ligação', cor: 'verde' };
  if (item.selo) return { texto: item.tentativas >= 3 ? '3+ tentativas' : `${item.tentativas} tentativas`, cor: 'vermelho' };
  if (item.estado === 'aguardando_retorno' && item.proximoContato) return { texto: `Retorno ${horaOuDia(item.proximoContato)}`, cor: 'amarelo' };
  if (item.estado === 'novo') return { texto: `Novo · ${haQuanto(item.entradaEm, agora)}`, cor: 'azul' };
  return { texto: item.tentativas === 1 ? '1 tentativa' : `${item.tentativas} tentativas`, cor: 'cinza' };
}

function detalheDoItem(item: ItemFila, agora: number, comTempo: boolean): string {
  const partes = [item.telefoneFormatado ?? 'Telefone pendente', origemTexto(item.origem)];
  if (comTempo && item.estado !== 'novo' && item.entradaEm) partes.push(`entrou ${haQuanto(item.entradaEm, agora)}`);
  return partes.join(' · ');
}

/** O que as outras telas mostram da ligação (indicador no topo, Sair/Senha bloqueados). */
export type SituacaoLigacao = { ativa: boolean; nome: string | null; recebidas: number };

type PropsDiscador = {
  eu: Usuario;
  aoSair: () => void;
  /** Esta tela está à vista? (Fica montada, escondida, quando o usuário vai a outra tela: a ligação não cai.) */
  visivel?: boolean;
  /** Pede para voltar a esta tela (resultado pendente; ligação recebida, só para o SDR). */
  aoPrecisarDeTela?: () => void;
  /** Avisa o app da ligação em curso e das recebidas (para o topo das outras telas). */
  aoMudarSituacao?: (s: SituacaoLigacao) => void;
  /** Menu de telas (topo) e sino de avisos, vindos do app. */
  menu?: ReactNode;
  sino?: ReactNode;
  /** SDR no celular: conteúdo das abas "Meu desempenho" e "Ligações". */
  desempenho?: ReactNode;
  ligacoes?: ReactNode;
  /** A tela nasceu do clique de Entrar: o atendimento do SDR começa sem outro clique. */
  comecarAoEntrar?: boolean;
  /** Abre a gaveta do perfil (clique no nome, no topo). */
  aoAbrirPerfil?: () => void;
  /** Fecha a gaveta do perfil: a contagem da automática e o resultado obrigatório não ficam atrás dela. */
  aoFecharPerfil?: () => void;
  /** Versão da foto do usuário (topo). */
  fotoEm?: string | null;
};

export function Discador({
  eu, aoSair, visivel = true, aoPrecisarDeTela, aoMudarSituacao, menu, sino, desempenho, ligacoes, comecarAoEntrar = false,
  aoAbrirPerfil, aoFecharPerfil, fotoEm = null,
}: PropsDiscador) {
  const gestor = eu.papel === 'gestor';
  const celular = useCelular();

  const [unidades, setUnidades] = useState<Unidade[]>([]);
  const [unidadeId, setUnidadeId] = useState<number | null>(gestor ? lerUnidadeSalva() : eu.unidadeId);
  const [nomeUnidade, setNomeUnidade] = useState(eu.unidade?.nome ?? '');
  // SDR: estado do número da própria unidade (vem de /api/eu e dos eventos `wa`).
  const [waSdr, setWaSdr] = useState<boolean | null>(eu.unidade ? eu.unidade.waConectado : null);
  const [fila, setFila] = useState<ItemFila[] | null>(null);
  const [erroFila, setErroFila] = useState('');
  const [numeros, setNumeros] = useState<Numeros | null>(null);
  const [ligacao, setLigacao] = useState<Ligacao | null>(null);
  const [sabeLigacao, setSabeLigacao] = useState(false);
  const [lead, setLead] = useState<Lead | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [aviso, setAviso] = useState<Aviso>(null);
  const [semWhats, setSemWhats] = useState<{ leadId: number; nome: string } | null>(null);
  const [recebidas, setRecebidas] = useState<Recebida[]>([]);
  const [audio, setAudio] = useState<EstadoAudioTela>('nenhum');
  const [erroAudio, setErroAudio] = useState('');
  const [mudo, setMudo] = useState(false);
  const [avulso, setAvulso] = useState('');
  const [aba, setAba] = useState<'fila' | 'avulso' | 'desempenho' | 'ligacoes'>('fila');
  const [detalhe, setDetalhe] = useState<number | null>(null);
  // Pausa cuja tela cheia o SDR escondeu ("Ver o discador"); cada pausa nova abre a tela de novo.
  const [pausaEscondida, setPausaEscondida] = useState<number | null>(null);
  const [agora, setAgora] = useState(() => Date.now());

  const conexao = useRef<ConexaoAudio | null>(null);
  const audioDe = useRef<number | null>(null);
  const fundo = useRef<HTMLDivElement>(null);

  // ----- áudio -----
  const fecharAudio = useCallback(() => {
    audioDe.current = null;
    conexao.current?.fechar();
    conexao.current = null;
    setAudio('nenhum');
    setErroAudio('');
    setMudo(false);
  }, []);

  // Ligações já vistas encerradas (nunca voltam a ativas) e com resultado salvo (nunca voltam).
  const encerradas = useRef(new Set<number>());
  const salvas = useRef(new Set<number>());
  // Sobe a cada estado mais novo que um GET em voo (evento SSE, resposta de POST/DELETE, resultado salvo):
  // a resposta de um `GET /api/ligacoes/atual` iniciado antes é descartada.
  const versao = useRef(0);
  const novaVersao = () => {
    versao.current += 1;
  };

  const conectarAudio = useCallback(async (ligacaoId: number) => {
    if (encerradas.current.has(ligacaoId) || salvas.current.has(ligacaoId)) return;
    fecharAudio();
    audioDe.current = ligacaoId;
    setAudio('abrindo');
    const cancelado = () => audioDe.current !== ligacaoId || encerradas.current.has(ligacaoId);
    try {
      const c = await abrirAudio(ligacaoId, (e) => {
        if (audioDe.current !== ligacaoId) return;
        setAudio(e);
        setErroAudio(e === 'falhou' ? MSG_REDE : '');
      }, cancelado);
      if (cancelado()) {
        c.fechar(); // a ligação acabou (ou outra começou) enquanto o áudio abria
        return;
      }
      conexao.current = c;
      setAudio((a) => (a === 'abrindo' ? 'conectando' : a));
    } catch (e) {
      if (e instanceof AudioCancelado || cancelado()) {
        if (audioDe.current === ligacaoId) fecharAudio();
        return;
      }
      audioDe.current = null;
      setAudio('nenhum');
      setErroAudio(mensagemDe(e));
    }
  }, [fecharAudio]);

  useEffect(() => () => fecharAudio(), [fecharAudio]);

  // ----- dados -----
  const aplicarLigacao = useCallback((l: Ligacao | null) => {
    // Estado velho de uma ligação: nunca volta de encerrada para ativa, nem reaparece depois de salva.
    if (l && salvas.current.has(l.id)) return;
    if (l && l.estado !== 'encerrada' && encerradas.current.has(l.id)) return;
    if (l && l.estado === 'encerrada') encerradas.current.add(l.id);
    setLigacao(l);
    setSabeLigacao(true);
    if (!l || l.estado === 'encerrada' || (audioDe.current !== null && audioDe.current !== l.id)) fecharAudio();
  }, [fecharAudio]);

  const atualizarLigacao = useCallback(async () => {
    const v = versao.current;
    try {
      const l = await api<Ligacao | null>('GET', '/api/ligacoes/atual');
      if (versao.current !== v) return; // chegou algo mais novo enquanto o GET estava em voo
      aplicarLigacao(l);
    } catch (e) {
      setAviso({ tipo: 'erro', texto: mensagemDe(e) });
    }
  }, [aplicarLigacao]);

  const carregarFila = useCallback(async () => {
    if (gestor && !unidadeId) {
      setFila([]);
      return;
    }
    try {
      const r = await api<{ itens: ItemFila[] }>('GET', gestor ? `/api/fila?unidade=${unidadeId}` : '/api/fila');
      setFila(r.itens);
      setErroFila('');
    } catch (e) {
      setErroFila(mensagemDe(e));
    }
  }, [gestor, unidadeId]);

  const carregarNumeros = useCallback(async () => {
    try {
      const p = await api<Painel>('GET', gestor ? `/api/painel?sdr=${eu.id}` : '/api/painel');
      setNumeros(p.totais);
      if (!gestor) setNomeUnidade((atual) => atual || (p.porSdr.find((s) => s.id === eu.id)?.unidade ?? ''));
    } catch {
      /* números são informativos: a tela segue sem eles */
    }
  }, [gestor, eu.id]);

  // Fila pedida várias vezes em sequência (eventos) vira uma só.
  const filaAgendada = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pedirFila = useCallback(() => {
    if (filaAgendada.current) clearTimeout(filaAgendada.current);
    filaAgendada.current = setTimeout(() => {
      filaAgendada.current = null;
      void carregarFila();
    }, 250);
  }, [carregarFila]);

  useEffect(() => {
    void atualizarLigacao();
    void carregarNumeros();
    if (gestor) {
      api<Unidade[]>('GET', '/api/gestor/unidades').then((us) => {
        const ativas = us.filter((u) => u.ativo);
        setUnidades(ativas);
        setUnidadeId((atual) => (atual && ativas.some((u) => u.id === atual) ? atual : ativas[0]?.id ?? null));
      }, (e) => setAviso({ tipo: 'erro', texto: mensagemDe(e) }));
    }
  }, [atualizarLigacao, carregarNumeros, gestor]);

  useEffect(() => {
    setFila(null);
    void carregarFila();
    if (gestor) salvarUnidade(unidadeId);
  }, [carregarFila, gestor, unidadeId]);

  // Ligação recebida de outra unidade não interessa ao gestor que está olhando esta.
  useEffect(() => {
    if (gestor) setRecebidas((rs) => rs.filter((r) => r.unidadeId === unidadeId));
  }, [gestor, unidadeId]);

  // ----- tempo real -----
  useEffect(() => {
    const cancelar = [
      // Conectou ou reconectou: o que aconteceu enquanto estava fora vem do servidor.
      ouvir('aberto', () => {
        void atualizarLigacao();
        pedirFila();
        // Eventos de estado do número perdidos enquanto estava fora.
        if (!gestor) api<Usuario>('GET', '/api/eu').then((u) => setWaSdr(u.unidade ? u.unidade.waConectado : null), () => undefined);
      }),
      ouvir('fila', (ev: { unidadeId?: number }) => {
        if (!gestor || ev.unidadeId === unidadeId) pedirFila();
      }),
      ouvir('ligacao', (ev: { ligacao: Ligacao | null }) => {
        novaVersao();
        aplicarLigacao(ev.ligacao);
        if (!ev.ligacao || ev.ligacao.estado === 'encerrada') void carregarNumeros();
      }),
      ouvir('recebida', (ev: Recebida) => {
        if (gestor && ev.unidadeId !== unidadeId) return;
        setRecebidas((rs) => (rs.some((r) => r.callId === ev.callId) ? rs : [...rs, ev]));
      }),
      ouvir('recebida-encerrada', (ev: { callId: string }) => {
        setRecebidas((rs) => rs.filter((r) => r.callId !== ev.callId));
      }),
      ouvir('wa', (ev: { unidadeId: number; conectado: boolean }) => {
        setUnidades((us) => us.map((u) => (u.id === ev.unidadeId ? { ...u, conectado: ev.conectado } : u)));
        if (!gestor && ev.unidadeId === eu.unidadeId) setWaSdr(ev.conectado);
      }),
    ];
    return () => cancelar.forEach((c) => c());
  }, [aplicarLigacao, atualizarLigacao, carregarNumeros, eu.unidadeId, gestor, pedirFila, unidadeId]);

  // ----- atendimento e ligação automática (só o SDR) -----
  const atendimento = useAtendimento(!gestor, comecarAoEntrar);
  // A faixa "Número sem WhatsApp: registrar" aberta também segura a contagem (senão a ligação sai por cima dela).
  const livre = telaLivre({
    iniciado: atendimento.iniciado, pausado: !!atendimento.pausa, atendimentoOcupado: atendimento.ocupado,
    sabeLigacao, temLigacao: !!ligacao, recebidas: recebidas.length, ocupado, semWhatsappAberto: semWhats !== null,
  });
  // `ligarAutomatica` é declarada junto das outras ações.
  const automatica = useAutomatica({ ativo: !gestor && atendimento.iniciado, livre, aoZerar: ligarAutomatica });
  const { situacao, contagem } = automatica;
  const bloqueio = situacao?.bloqueio ?? null;

  // O servidor não tem este atendimento (reiniciou, ou encerrou por ausência): volta ao botão.
  const perderAtendimento = atendimento.perder;
  useEffect(() => {
    if (bloqueio === 'sem_atendimento') perderAtendimento();
  }, [bloqueio, situacao, perderAtendimento]);

  // Sem bloqueio no servidor não há recebida tocando: some a que ficou presa (fim perdido numa reconexão).
  useEffect(() => {
    if (situacao && situacao.bloqueio === null) setRecebidas((rs) => (rs.length ? [] : rs));
  }, [situacao]);

  // Diferença entre o relógio do servidor e o deste computador, para o "há 12 min" da pausa.
  const desvio = useRef(0);
  useEffect(() => {
    if (situacao) desvio.current = Date.parse(situacao.agora) - Date.now();
  }, [situacao]);
  const inicioPausa = atendimento.pausa?.inicio;
  useEffect(() => setAgora(Date.now()), [inicioPausa]);

  // Resultado pendente não pode ficar escondido atrás de outra tela; ligação recebida e contagem também não, para o SDR.
  // O gestor usa outras telas (formulários abertos): a recebida toca e aparece no topo, sem tirá-lo de onde está.
  const precisaDeTela = (!!ligacao && ligacao.estado === 'encerrada') || (!gestor && (recebidas.length > 0 || contagem !== null));
  useEffect(() => {
    if (!visivel && precisaDeTela) aoPrecisarDeTela?.();
  }, [visivel, precisaDeTela, aoPrecisarDeTela]);

  const ativa = !!ligacao && ligacao.estado !== 'encerrada';
  const nomeNaLigacao = ligacao ? ligacao.lead.nome || ligacao.lead.telefoneFormatado || 'lead sem nome' : null;
  useEffect(() => {
    aoMudarSituacao?.({ ativa, nome: nomeNaLigacao, recebidas: recebidas.length });
  }, [aoMudarSituacao, ativa, nomeNaLigacao, recebidas.length]);
  // Fechar ou recarregar a aba no atendimento ou numa ligação: o navegador pede confirmação (não dá para impedir).
  const confirmar = confirmarAoFechar({ sdr: !gestor, atendimentoAqui: atendimento.iniciado, ligacaoAtiva: ativa });
  useEffect(() => {
    if (!confirmar) return;
    const pedir = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = ''; // navegadores antigos
    };
    window.addEventListener('beforeunload', pedir);
    return () => window.removeEventListener('beforeunload', pedir);
  }, [confirmar]);
  const pendente = !!ligacao && ligacao.estado === 'encerrada';
  const travado = !!ligacao || ocupado || !sabeLigacao || (gestor && !unidadeId);

  // Relógio: 1 s durante a ligação (cronômetro); 30 s fora dela ("há 3 min").
  useEffect(() => {
    const id = setInterval(() => setAgora(Date.now()), ativa ? 1000 : 30_000);
    return () => clearInterval(id);
  }, [ativa]);

  // Toque enquanto houver ligação recebida e o SDR estiver livre.
  const tocando = recebidas.length > 0 && !ligacao;
  useEffect(() => (tocando ? tocar() : undefined), [tocando]);

  // Histórico do lead da ligação.
  const leadDaLigacao = ligacao?.lead.id ?? null;
  useEffect(() => {
    setLead(null);
    if (leadDaLigacao === null) return;
    let vivo = true;
    api<Lead>('GET', `/api/leads/${leadDaLigacao}`).then((l) => vivo && setLead(l), () => undefined);
    return () => {
      vivo = false;
    };
  }, [leadDaLigacao]);

  // Com o resultado aberto, o resto da tela fica inerte (nem foco, nem leitor de tela).
  useEffect(() => {
    const el = fundo.current;
    if (!el) return;
    if (pendente) {
      el.setAttribute('inert', '');
      el.setAttribute('aria-hidden', 'true');
    } else {
      el.removeAttribute('inert');
      el.removeAttribute('aria-hidden');
    }
  }, [pendente]);

  // A gaveta do perfil não fica por cima do resultado obrigatório nem da contagem da automática.
  useEffect(() => {
    if (pendente || contagem !== null) aoFecharPerfil?.();
  }, [pendente, contagem, aoFecharPerfil]);

  // ----- ações -----
  async function ligar(alvo: Alvo, nome: string, automatico = false): Promise<Desfecho> {
    setOcupado(true);
    setAviso(null);
    setSemWhats(null);
    try {
      const corpo = 'telefone' in alvo && gestor ? { ...alvo, unidadeId } : alvo;
      const r = await api<{ ligacaoId: number }>('POST', '/api/ligacoes', automatico ? { ...corpo, automatica: true } : corpo);
      novaVersao();
      void conectarAudio(r.ligacaoId);
      if ('telefone' in alvo) setAvulso('');
      await atualizarLigacao();
      return 'iniciada';
    } catch (e) {
      if (automatico) {
        const d = e instanceof ErroApi ? desfechoDoErro(e.status, e.corpo) : 'falhou';
        // Outra aba, pausa ou lead já trabalhado: sem faixa de erro. Sem WhatsApp: abre o resultado.
        await atualizarLigacao();
        if (d === 'falhou') setAviso({ tipo: 'erro', texto: `A ligação automática para ${nome} não saiu: ${mensagemDe(e)}. O discador espera 1 minuto antes de tentar de novo.` });
        return d === 'sem_whatsapp' ? 'iniciada' : d;
      }
      if (e instanceof ErroApi && e.status === 409 && typeof e.corpo.pendente === 'number') {
        setAviso({ tipo: 'erro', texto: e.message });
        await atualizarLigacao();
      } else if (e instanceof ErroApi && e.status === 422 && e.corpo.semWhatsapp && typeof e.corpo.leadId === 'number') {
        setSemWhats({ leadId: e.corpo.leadId, nome });
      } else {
        setAviso({ tipo: 'erro', texto: mensagemDe(e) });
      }
      return 'falhou';
    } finally {
      setOcupado(false);
      pedirFila();
    }
  }

  /** A contagem zerou: o mesmo início da ligação manual, marcado como automática. */
  function ligarAutomatica(leadId: number, nome: string): Promise<Desfecho> {
    // Janelas abertas não podem ficar por cima da ligação que vai começar.
    setDetalhe(null);
    aoFecharPerfil?.();
    return ligar({ leadId }, nome, true);
  }

  async function registrarSemWhats() {
    if (!semWhats) return;
    setOcupado(true);
    try {
      await api('POST', '/api/ligacoes/sem-whatsapp', { leadId: semWhats.leadId });
      novaVersao();
      setSemWhats(null);
      await atualizarLigacao();
    } catch (e) {
      setAviso({ tipo: 'erro', texto: mensagemDe(e) });
      if (e instanceof ErroApi && typeof e.corpo.pendente === 'number') await atualizarLigacao();
    } finally {
      setOcupado(false);
    }
  }

  async function desligar() {
    if (!ligacao) return;
    setOcupado(true);
    try {
      const fim = await api<Ligacao>('DELETE', `/api/ligacoes/${ligacao.id}`);
      novaVersao();
      aplicarLigacao(fim);
    } catch (e) {
      setAviso({ tipo: 'erro', texto: mensagemDe(e) });
      await atualizarLigacao();
    } finally {
      setOcupado(false);
    }
  }

  async function atender(r: Recebida) {
    setOcupado(true);
    setAviso(null);
    try {
      const { ligacaoId } = await api<{ ligacaoId: number }>('POST', `/api/recebidas/${encodeURIComponent(r.callId)}/atender`);
      novaVersao();
      setRecebidas((rs) => rs.filter((x) => x.callId !== r.callId));
      void conectarAudio(ligacaoId);
      await atualizarLigacao();
    } catch (e) {
      setAviso({ tipo: 'erro', texto: mensagemDe(e) });
      if (e instanceof ErroApi && typeof e.corpo.pendente === 'number') await atualizarLigacao();
      else if (e instanceof ErroApi && (e.status === 409 || e.status === 404)) setRecebidas((rs) => rs.filter((x) => x.callId !== r.callId));
    } finally {
      setOcupado(false);
    }
  }

  function recusar(r: Recebida) {
    setRecebidas((rs) => rs.filter((x) => x.callId !== r.callId));
    api('POST', `/api/recebidas/${encodeURIComponent(r.callId)}/recusar`).catch(() => undefined);
  }

  function alternarMudo() {
    const novo = !mudo;
    conexao.current?.mudo(novo);
    setMudo(novo);
  }

  function discarAvulso(ev: FormEvent) {
    ev.preventDefault();
    const tel = avulso.trim();
    if (tel.replace(/\D/g, '').length < 10) {
      setAviso({ tipo: 'erro', texto: 'Digite o número com DDD' });
      return;
    }
    void ligar({ telefone: tel }, tel);
  }

  const resultadoSalvo = useCallback((ligacaoId: number) => {
    salvas.current.add(ligacaoId);
    novaVersao();
    aplicarLigacao(null);
    void atualizarLigacao();
    void carregarNumeros();
    pedirFila();
  }, [aplicarLigacao, atualizarLigacao, carregarNumeros, pedirFila]);

  // ----- partes da tela -----
  const unidade = unidades.find((u) => u.id === unidadeId) ?? null;
  const conectadoTopo: boolean | null = gestor ? (unidade ? unidade.conectado : null) : waSdr;
  const emLigacao = ligacao?.lead.id ?? null;
  const itens = fila ?? [];

  const botaoLigar = (item: ItemFila, grande = false) => (
    <button
      type="button"
      className={grande ? 'btn btn-ligar btn-grande' : 'btn btn-ligar'}
      disabled={travado}
      onClick={() => ligar({ leadId: item.id }, item.nome || item.telefoneFormatado || 'o lead')}
      aria-label={grande ? undefined : `Ligar para ${item.nome || item.telefoneFormatado || 'lead sem nome'}`}
    >
      {grande && <IconeTelefone tamanho={20} />}Ligar
    </button>
  );

  const formAvulso = (
    <form className="avulso" onSubmit={discarAvulso}>
      <label htmlFor="avulso">Discar avulso</label>
      <input
        id="avulso" type="tel" inputMode="tel" autoComplete="off" placeholder="(11) 9____-____"
        value={avulso} onChange={(e) => setAvulso(e.target.value)}
      />
      <button type="submit" className="btn btn-ligar" disabled={travado || !avulso.trim()}>Ligar</button>
    </form>
  );

  const painelLigacao = ligacao && (
    <section className="painel ligacao" aria-label="Ligação atual">
      <span className="rotulo">{ligacao.direcao === 'entrada' ? 'LIGAÇÃO RECEBIDA' : 'LIGAÇÃO'}</span>
      <div className="avatar" aria-hidden="true">{iniciais(ligacao.lead.nome)}</div>
      <div className="centro">
        <div className="nome-grande">{ligacao.lead.nome || 'Sem nome'}</div>
        <div className="suave">{ligacao.lead.telefoneFormatado ?? 'Telefone pendente'}</div>
      </div>
      <div className={`estado-ligacao estado-${ligacao.estado}`} role="status">
        <span className="ponto" />
        {ligacao.estado === 'chamando' && 'Chamando…'}
        {ligacao.estado === 'em_ligacao' &&
          `Em ligação · ${cronometro(ligacao.atendidaEm ? (agora - Date.parse(ligacao.atendidaEm)) / 1000 : 0)}`}
        {ligacao.estado === 'encerrada' && 'Ligação encerrada'}
      </div>

      {ativa && (
        <div className="audio-estado" aria-live="polite">
          {audio === 'abrindo' && <span className="suave">Abrindo o áudio…</span>}
          {audio === 'conectando' && <span className="suave">Conectando o áudio…</span>}
          {erroAudio && <span className="erro">{erroAudio}</span>}
          {(audio === 'nenhum' || audio === 'falhou') && (
            <>
              {!erroAudio && <span className="suave">O áudio desta ligação não está aberto neste navegador.</span>}
              <button type="button" className="btn" onClick={() => conectarAudio(ligacao.id)}>Reconectar áudio</button>
            </>
          )}
        </div>
      )}

      {ativa && (
        <div className="botoes-ligacao">
          <button
            type="button" className="btn btn-mudo" aria-pressed={mudo}
            disabled={audio !== 'conectando' && audio !== 'conectado'} onClick={alternarMudo}
          >
            <IconeMicrofone cortado={mudo} />{mudo ? 'Sem mudo' : 'Mudo'}
          </button>
          <button type="button" className="btn btn-desligar" disabled={ocupado} onClick={desligar}>Desligar</button>
        </div>
      )}

      {lead && lead.historico.length > 0 && (
        <div className="historico">
          <span className="rotulo">HISTÓRICO DO LEAD</span>
          {lead.historico.slice(-5).map((h) => (
            <div key={h.id} className="pequeno">{horaOuDia(h.quando)} · {h.texto}</div>
          ))}
        </div>
      )}
    </section>
  );

  const painelVazio = (
    <section className="painel ligacao ligacao-vazia" aria-label="Ligação atual">
      <span className="rotulo">LIGAÇÃO</span>
      <div className="avatar avatar-vazio" aria-hidden="true"><IconeTelefone tamanho={30} /></div>
      <p className="suave centro">Nenhuma ligação agora.<br />Escolha um lead da fila e clique em Ligar.</p>
    </section>
  );

  const listaFila = (itensMostrados: ItemFila[], compacta: boolean) => (
    <ul className={compacta ? 'lista-fila compacta' : 'lista-fila'}>
      {itensMostrados.map((item) => {
        const s = seloDoItem(item, emLigacao, agora);
        // Quando a ligação automática chega a este lead (o lead em ligação não precisa).
        const auto = item.id === emLigacao ? null : textoAutomatica(item.automatica ?? null, agora);
        return (
          <li key={item.id} className={item.id === emLigacao ? 'item-fila atual' : 'item-fila'}>
            <div className="item-texto">
              <button type="button" className="item-nome-botao" onClick={() => setDetalhe(item.id)} aria-label={`Ver o lead ${item.nome || 'sem nome'}`}>
                <span className="item-nome">{item.nome || 'Sem nome'}</span>
              </button>
              <span className="item-detalhe">{detalheDoItem(item, agora, !compacta)}</span>
            </div>
            <span className="selos-item">
              <span className={`selo selo-${s.cor}`}>{s.texto}</span>
              {auto && <span className={`selo selo-${auto.cor}`}>{auto.texto}</span>}
              {item.duplicado && <span className="selo selo-vermelho">{textoDuplicado(item)}</span>}
            </span>
            {!compacta && item.id !== emLigacao && (item.duplicado || !item.telefoneFormatado) && (
              <button type="button" className="btn btn-pequeno" onClick={() => setDetalhe(item.id)}>Encerrar…</button>
            )}
            {!compacta && item.id !== emLigacao && botaoLigar(item)}
          </li>
        );
      })}
    </ul>
  );

  const vazioFila = gestor && !unidadeId
    ? 'Escolha a unidade.'
    : erroFila || (fila === null ? 'Carregando…' : 'Fila vazia. Leads novos aparecem aqui sozinhos.');

  // Unidade e estado do número no topo: seletor (gestor) ou nome da unidade (SDR).
  const unidadeTopo = (
    <>
      {gestor ? (
        <select
          className="seletor-unidade" aria-label="Unidade" value={unidadeId ?? ''} disabled={!!ligacao}
          onChange={(e) => setUnidadeId(e.target.value ? Number(e.target.value) : null)}
        >
          {!unidadeId && <option value="">Escolha a unidade</option>}
          {unidades.map((u) => <option key={u.id} value={u.id}>{u.nome}</option>)}
        </select>
      ) : (
        nomeUnidade && <span className="pilula-topo">{nomeUnidade}</span>
      )}
      {conectadoTopo !== null && (
        <span
          className={conectadoTopo ? 'conexao ok' : 'conexao off'} role="status"
          title={conectadoTopo ? 'WhatsApp da unidade conectado' : 'WhatsApp da unidade desconectado'}
        >
          <span className="ponto" />
          {/* Gestor: ao lado do seletor de unidade, o texto curto basta (o topo dele tem 7 telas no menu). */}
          {conectadoTopo
            ? (celular || gestor ? 'Conectado' : 'WhatsApp conectado')
            : (celular || gestor ? 'Desconectado' : 'WhatsApp desconectado')}
        </span>
      )}
    </>
  );

  // Pausa em tela cheia: some por cima de ligação, resultado, ligação recebida, contagem e bloqueio.
  const pausa = atendimento.pausa;
  const mostrarPausa = !gestor && !!pausa && pausaEscondida !== pausa.id && !ligacao && recebidas.length === 0
    && contagem === null && atendimento.bloqueio === 'nenhum';

  const faixas = (
    <>
      {!gestor && (
        <BarraAtendimento
          atendimento={atendimento}
          agora={agora + desvio.current}
          podePausar={sabeLigacao && !ligacao && !ocupado && contagem === null}
          impedimento={bloqueio === 'whatsapp' ? 'WhatsApp da unidade desconectado: sem ligação automática.'
            : bloqueio === 'fora_do_horario' ? 'Fora do horário da unidade: sem ligação automática.' : null}
        />
      )}

      {recebidas.map((r) => (
        <div key={r.callId} className="faixa faixa-recebida" role="alert">
          <span className="pulso" aria-hidden="true"><IconeTelefone /></span>
          <div className="faixa-texto">
            <strong>Ligação recebida</strong>
            <span>{r.lead.nome || 'Sem nome'} · {r.lead.telefoneFormatado ?? 'número oculto'}</span>
            {ligacao && <span className="pequeno">Termine a ligação atual (e o resultado) para atender.</span>}
          </div>
          <button type="button" className="btn btn-ligar" disabled={!!ligacao || ocupado} onClick={() => atender(r)}>Atender</button>
          <button type="button" className="btn" onClick={() => recusar(r)}>Recusar</button>
        </div>
      ))}

      {aviso && (
        <div className={aviso.tipo === 'erro' ? 'faixa faixa-erro' : 'faixa'} role="alert">
          <span className="faixa-texto">{aviso.texto}</span>
          <button type="button" className="btn btn-pequeno" onClick={() => setAviso(null)}>OK</button>
        </div>
      )}

      {semWhats && (
        <div className="faixa faixa-alerta" role="alert">
          <div className="faixa-texto">
            <strong>Número sem WhatsApp</strong>
            <span>Não dá para ligar para {semWhats.nome}. Registre o resultado para liberar o lead.</span>
          </div>
          <button type="button" className="btn btn-primario" disabled={ocupado} onClick={registrarSemWhats}>Registrar “Número sem WhatsApp”</button>
          <button type="button" className="btn" onClick={() => setSemWhats(null)}>Agora não</button>
        </div>
      )}
    </>
  );

  // SDR: a próxima ligação automática, com a contagem até ela e "Ligar agora" (ligação manual).
  const cartaoProxima = !gestor && (
    <CartaoProxima
      situacao={situacao} proxima={automatica.proxima} desvio={desvio.current} travado={travado || contagem !== null}
      aoLigar={(p) => ligar({ leadId: p.leadId }, p.nome || p.telefoneFormatado || 'o lead')}
    />
  );

  return (
    <div className={celular ? 'app app-cel' : 'app'}>
      <div ref={fundo} className="app-conteudo">
        <Topo
          eu={eu} gestor={gestor} celular={celular} menu={menu} sino={sino} unidade={unidadeTopo} ativa={ativa}
          aoSair={aoSair} aoAbrirPerfil={() => aoAbrirPerfil?.()} fotoEm={fotoEm}
        >
          {celular && aba !== 'desempenho' && <Numeros4 numeros={numeros} celular />}
        </Topo>

        {celular ? (
          <main className="principal-cel">
            {faixas}
            {painelLigacao}
            {aba === 'fila' && (
              <>
                {!ligacao && cartaoProxima}
                {gestor && !ligacao && itens[0] && (
                  <section className="painel proximo" aria-label="Próximo lead">
                    <span className="rotulo">Próximo da fila</span>
                    <div>
                      <button type="button" className="item-nome-botao" onClick={() => setDetalhe(itens[0].id)} aria-label={`Ver o lead ${itens[0].nome || 'sem nome'}`}>
                        <span className="nome-grande">{itens[0].nome || 'Sem nome'}</span>
                      </button>
                      <div className="suave">{detalheDoItem(itens[0], agora, false)}</div>
                    </div>
                    {(() => {
                      const s = seloDoItem(itens[0], emLigacao, agora);
                      return <span className={`selo selo-${s.cor} alinhar-inicio`}>{s.texto}</span>;
                    })()}
                    {itens[0].duplicado && <span className="selo selo-vermelho alinhar-inicio">{textoDuplicado(itens[0])}</span>}
                    {(itens[0].duplicado || !itens[0].telefoneFormatado) && (
                      <button type="button" className="btn" onClick={() => setDetalhe(itens[0].id)}>Encerrar este lead…</button>
                    )}
                    {botaoLigar(itens[0], true)}
                  </section>
                )}
                {gestor ? (
                  <section className="painel" aria-label="Fila">
                    <div className="painel-topo">
                      <h2>{!ligacao && itens.length ? `Fila · ${itens.length - 1} depois deste` : `Fila · ${itens.length}`}</h2>
                    </div>
                    {(ligacao ? itens : itens.slice(1)).length
                      ? listaFila(ligacao ? itens : itens.slice(1), true)
                      : <p className="vazio">{itens.length === 1 ? 'Ninguém depois deste.' : vazioFila}</p>}
                  </section>
                ) : (
                  // SDR: a fila inteira, cada lead com o seu Ligar (a próxima automática está no cartão acima).
                  <section className="painel" aria-label="Fila">
                    <div className="painel-topo">
                      <h2>Fila · {itens.length === 1 ? '1 lead' : `${itens.length} leads`}</h2>
                    </div>
                    {itens.length ? listaFila(itens, false) : <p className="vazio">{vazioFila}</p>}
                  </section>
                )}
              </>
            )}
            {aba === 'avulso' && <section className="painel painel-avulso">{formAvulso}</section>}
            {aba === 'desempenho' && desempenho}
            {aba === 'ligacoes' && ligacoes}
          </main>
        ) : (
          <main className="miolo">
            {faixas}
            <div className="principal">
              {painelLigacao || cartaoProxima || painelVazio}
              <section className="painel fila" aria-labelledby="titulo-fila">
                <div className="painel-topo">
                  <h2 id="titulo-fila">Fila · {itens.length === 1 ? '1 lead' : `${itens.length} leads`}</h2>
                  <div className="espaco" />
                  <span className="pequeno suave">Ordem: retornos vencidos, depois os mais novos</span>
                </div>
                {itens.length ? listaFila(itens, false) : <p className="vazio">{vazioFila}</p>}
                <div className="espaco" />
                {formAvulso}
              </section>
            </div>
            <Numeros4 numeros={numeros} celular={false} />
          </main>
        )}

        {celular && (
          <nav className={`nav-cel ${desempenho && ligacoes ? 'nav-cel-4' : desempenho || ligacoes ? 'nav-cel-3' : ''}`} aria-label="Navegação">
            <button type="button" aria-current={aba === 'fila' ? 'page' : undefined} onClick={() => setAba('fila')}>Fila</button>
            <button type="button" aria-current={aba === 'avulso' ? 'page' : undefined} onClick={() => setAba('avulso')}>Avulso</button>
            {desempenho && (
              <button type="button" aria-current={aba === 'desempenho' ? 'page' : undefined} onClick={() => setAba('desempenho')}>{ligacoes ? 'Desempenho' : 'Meu desempenho'}</button>
            )}
            {ligacoes && (
              <button type="button" aria-current={aba === 'ligacoes' ? 'page' : undefined} onClick={() => setAba('ligacoes')}>Ligações</button>
            )}
          </nav>
        )}
      </div>

      {pendente && ligacao && <Resultado key={ligacao.id} ligacao={ligacao} aoSalvar={() => resultadoSalvo(ligacao.id)} />}
      {detalhe !== null && !pendente && (
        <DetalheLead leadId={detalhe} gestor={gestor} aoFechar={() => setDetalhe(null)} aoMudar={pedirFila} />
      )}
      {contagem !== null && automatica.proxima && <ContagemAutomatica proxima={automatica.proxima} segundos={contagem} />}
      {mostrarPausa && (
        <PausaTelaCheia atendimento={atendimento} agora={agora + desvio.current} aoMinimizar={() => setPausaEscondida(pausa!.id)} />
      )}
      {!gestor && <BloqueioAtendimento atendimento={atendimento} aoSair={aoSair} podeSair={!ativa} />}
    </div>
  );
}

const PARADA: Record<Bloqueio, string> = {
  sem_atendimento: 'Atendimento parado',
  pausado: 'Você está em pausa',
  em_ligacao: 'Termine a ligação atual',
  resultado_pendente: 'Salve o resultado da ligação',
  tocando: 'Ligação recebida tocando',
  whatsapp: 'WhatsApp da unidade desconectado',
  fora_do_horario: 'Fora do horário da unidade',
};

const fmtHora = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
const fmtDia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtDiaHora = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/**
 * Cartão da próxima ligação automática (dados de `GET /api/automatica`): até 1 h, a contagem mm:ss pelo relógio do
 * servidor; mais longe, a hora. "Ligar agora" começa a ligação como manual. O motivo de parada aparece por cima.
 */
function CartaoProxima({ situacao, proxima, desvio, travado, aoLigar }: {
  situacao: SituacaoAutomatica | null; proxima: ProximaAutomatica | null; desvio: number; travado: boolean;
  aoLigar: (p: ProximaAutomatica) => void;
}) {
  const [agora, setAgora] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setAgora(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const bloqueio = situacao?.bloqueio ?? null;

  if (!proxima) {
    return (
      <section className="cartao-proxima" aria-labelledby="titulo-proxima">
        <h2 className="rotulo" id="titulo-proxima">Próxima ligação automática</h2>
        <p className="proxima-vazia">
          {situacao ? 'Nenhum lead esperando a ligação automática. Leads novos aparecem aqui sozinhos.' : 'Carregando…'}
        </p>
      </section>
    );
  }

  const alvo = Date.parse(proxima.liberadoEm);
  const servidor = agora + desvio;
  const falta = alvo - servidor;
  let rotulo: string;
  let relogio: string;
  let hora = false;
  if (falta <= 0) {
    rotulo = bloqueio ? 'Liberada, esperando' : 'Na vez';
    relogio = '00:00';
  } else if (falta < 60 * 60_000) {
    rotulo = 'Liga em';
    relogio = cronometro(Math.ceil(falta / 1000));
  } else {
    rotulo = 'Liga às';
    hora = true;
    const d = new Date(alvo);
    relogio = fmtDia.format(d) === fmtDia.format(new Date(servidor)) ? fmtHora.format(d) : fmtDiaHora.format(d).replace(',', '');
  }
  const nome = proxima.nome || 'Sem nome';

  return (
    <section className="cartao-proxima" aria-labelledby="titulo-proxima">
      <h2 className="rotulo" id="titulo-proxima">Próxima ligação automática</h2>
      <div className={hora ? 'relogio relogio-hora' : 'relogio'} role="timer" aria-label={`${rotulo} ${relogio}`}>{relogio}</div>
      {bloqueio && <span className="proxima-motivo">{PARADA[bloqueio]}</span>}
      <h3 className="proxima-nome">{nome}</h3>
      <p>{proxima.telefoneFormatado ?? 'Telefone pendente'} · {TIPOS[proxima.tipo]}</p>
      <button
        type="button" className="btn btn-amarelo" disabled={travado} onClick={() => aoLigar(proxima)}
        aria-label={`Ligar agora para ${nome}`}
      >
        <IconeTelefone />Ligar agora
      </button>
    </section>
  );
}

function Numeros4({ numeros, celular }: { numeros: Numeros | null; celular: boolean }) {
  const n = numeros;
  const v = (x: number | undefined) => (x === undefined ? '–' : String(x));
  const cartoes: { rotulo: string; rotuloCel: string; valor: string; extra?: string; verde?: boolean }[] = [
    { rotulo: 'Ligações hoje', rotuloCel: 'Ligações', valor: v(n?.ligacoes) },
    {
      rotulo: 'Atendidas', rotuloCel: 'Atendidas', valor: v(n?.atendidas),
      extra: n && n.ligacoes ? `${Math.round(n.taxaAtendimento * 100)}%` : undefined,
    },
    { rotulo: 'Tempo falado', rotuloCel: 'Falado', valor: n ? tempoFalado(n.segundosFalados) : '–' },
    { rotulo: 'Avaliações marcadas', rotuloCel: 'Marcadas', valor: v(n?.marcadas), verde: true },
  ];
  return (
    <section className={celular ? 'numeros numeros-cel' : 'numeros'} aria-label="Números de hoje">
      {cartoes.map((c) => (
        <div key={c.rotulo} className="numero">
          <div className="numero-rotulo">{celular ? c.rotuloCel : c.rotulo}</div>
          <div className={c.verde ? 'numero-valor verde' : 'numero-valor'}>
            {c.valor}{!celular && c.extra && <span className="numero-extra"> {c.extra}</span>}
          </div>
        </div>
      ))}
    </section>
  );
}
