/**
 * Lógica da ligação automática na tela, sem React nem DOM (testada em tests/web-automatica.test.ts):
 * quando consultar o servidor, contar, cancelar e esperar; e o "Começar atendimento" desta aba.
 * Não importa nada: o typecheck dos testes (sem DOM) passa por aqui.
 */

export type Bloqueio = 'sem_atendimento' | 'pausado' | 'em_ligacao' | 'resultado_pendente' | 'tocando' | 'whatsapp' | 'fora_do_horario';
export type TipoAutomatica = 'recebida' | 'retorno' | 'novo' | 'tentativa';
export type ProximaAutomatica = {
  leadId: number; nome: string | null; telefoneFormatado: string | null; tipo: TipoAutomatica; liberadoEm: string;
};
/** `GET /api/automatica`. */
export type SituacaoAutomatica = { agora: string; bloqueio: Bloqueio | null; proxima: ProximaAutomatica | null };
/** `GET /api/atendimento` (e o evento `atendimento`). */
/** Segundos de pausa que restam hoje a cada motivo e os limites configurados. */
export type SaldoPausa = { almoco: number; banheiro: number; almocoMin: number; banheiroMin: number };
export type PausaAtual = {
  id: number; motivo: string; motivoTexto: string; inicio: string;
  /** Fim pelo limite; `segundosRestantes` pelo relógio do servidor, na hora da resposta. */
  limiteEm: string | null; segundosRestantes: number | null;
  /** Pausa extra liberada pelo gestor. */
  liberada: boolean;
};
export type EstadoAtendimento = { iniciado: boolean; pausa: PausaAtual | null; saldo: SaldoPausa | null };

export const SEGUNDOS_CONTAGEM = 10;
export const INTERVALO_CONSULTA_MS = 30_000;
/** Espera depois de um início automático que não deu certo (motor fora não queima a fila em segundos). */
export const ESPERA_APOS_FALHA_MS = 60_000;
/** Vários eventos seguidos viram uma consulta só. */
const JUNTAR_MS = 200;
/** Menor espera até o `liberadoEm` (o temporizador do navegador pode disparar um pouco antes). */
const MINIMO_LIBERACAO_MS = 250;

/**
 * Como acabou o pedido de ligação automática: `iniciada` (a ligação existe, inclusive a "sem WhatsApp"),
 * `recusada` (409 de regra: outra tela, pausa, lead mudou) ou `falhou` (qualquer outro erro).
 */
export type Desfecho = 'iniciada' | 'recusada' | 'falhou';

export function desfechoDoErro(status: number, corpo: Record<string, unknown>): 'sem_whatsapp' | 'recusada' | 'falhou' {
  if (status === 422 && corpo.semWhatsapp && typeof corpo.ligacaoId === 'number') return 'sem_whatsapp';
  if (status === 409 && (typeof corpo.automatica === 'string' || typeof corpo.pendente === 'number')) return 'recusada';
  return 'falhou';
}

/** O que a tela do SDR tem aberto ou em curso; a contagem só começa com tudo livre. */
export type SituacaoTela = {
  iniciado: boolean;
  pausado: boolean;
  /** Pedido de começar, pausar ou voltar em curso. */
  atendimentoOcupado: boolean;
  /** A tela já sabe se há ligação (primeira consulta respondeu). */
  sabeLigacao: boolean;
  temLigacao: boolean;
  recebidas: number;
  /** Pedido de ligação em curso. */
  ocupado: boolean;
  /** Faixa "Número sem WhatsApp: registrar" aberta (ligação manual que não saiu). */
  semWhatsappAberto: boolean;
};

export function telaLivre(t: SituacaoTela): boolean {
  return t.iniciado && !t.pausado && !t.atendimentoOcupado && t.sabeLigacao && !t.temLigacao && t.recebidas === 0 && !t.ocupado
    && !t.semWhatsappAberto;
}

export type EstadoAutomatica = {
  situacao: SituacaoAutomatica | null;
  /** Segundos que faltam (10 → 0; 0 = pedindo a ligação); `null` = sem aviso na tela. */
  contagem: number | null;
  /** O lead da contagem; sem contagem, o próximo informado pelo servidor. */
  proxima: ProximaAutomatica | null;
};

export type DepsAutomaticaTela = {
  consultar(): Promise<SituacaoAutomatica>;
  disparar(leadId: number, nome: string): Promise<Desfecho>;
  bipe(): void;
  aoMudar(e: EstadoAutomatica): void;
};

type Relogio = ReturnType<typeof setTimeout>;

/**
 * A contagem só nasce da resposta de uma consulta feita com a tela livre; qualquer coisa que a cancele
 * invalida as consultas em voo. A hora da liberação vem só do relógio do servidor (`liberadoEm - agora`);
 * o relógio do computador não é lido.
 */
export function criarAutomatica(d: DepsAutomaticaTela) {
  let ativo = false;
  let livre = false;
  /** Fluxo de eventos de pé: sem ele não se sabe de uma ligação recebida. */
  let conectado = true;
  let situacao: SituacaoAutomatica | null = null;
  let contando: ProximaAutomatica | null = null;
  let contagem: number | null = null;
  let disparando = false;
  /** Pausa geral depois de uma falha: nem consulta nem conta. */
  let espera: Relogio | null = null;
  /** Leads recusados que o servidor seguiu propondo: retidos para não repetir o pedido em laço. */
  const retidos = new Map<number, Relogio>();
  /** Lead recusado no último pedido, a conferir na próxima resposta. */
  let recusado: number | null = null;
  let versao = 0;
  let juntar: Relogio | null = null;
  let aLiberar: Relogio | null = null;
  let periodica: ReturnType<typeof setInterval> | null = null;
  let segundos: ReturnType<typeof setInterval> | null = null;

  const mudou = () => d.aoMudar({ situacao, contagem, proxima: contando ?? situacao?.proxima ?? null });

  /** Fecha o aviso e para a contagem. */
  function fechar(): void {
    if (segundos) clearInterval(segundos);
    segundos = null;
    if (contagem === null && contando === null) return;
    contando = null;
    contagem = null;
    mudou();
  }

  /** Descarta consultas em voo e agendadas. */
  function invalidar(): void {
    versao++;
    if (juntar) clearTimeout(juntar);
    juntar = null;
    if (aLiberar) clearTimeout(aLiberar);
    aLiberar = null;
  }

  function pedir(): void {
    if (!ativo || espera) return;
    versao++; // a resposta de uma consulta anterior ao que motivou esta já nasce velha
    if (juntar) return;
    juntar = setTimeout(() => {
      juntar = null;
      const v = versao;
      d.consultar().then(
        (r) => {
          if (v === versao && ativo) aplicar(r);
        },
        () => undefined, // sem rede ou servidor fora: a consulta periódica tenta de novo
      );
    }, JUNTAR_MS);
  }

  function aplicar(r: SituacaoAutomatica): void {
    situacao = r;
    const falta = r.proxima ? Date.parse(r.proxima.liberadoEm) - Date.parse(r.agora) : null;
    if (aLiberar) clearTimeout(aLiberar);
    // Mais longe que o intervalo, a consulta periódica cuida.
    aLiberar = falta !== null && falta > 0 && falta <= INTERVALO_CONSULTA_MS
      ? setTimeout(pedir, Math.max(falta, MINIMO_LIBERACAO_MS)) : null;
    const liberada = r.bloqueio === null && r.proxima && falta !== null && falta <= 0 ? r.proxima : null;

    // Recusado e o servidor continua propondo o mesmo: espera, senão o pedido se repete sem fim.
    if (recusado !== null) {
      const id = recusado;
      recusado = null;
      if (liberada?.leadId === id) reter(id);
    }
    if (disparando) return mudou();

    const alvo = liberada && livre && conectado && !retidos.has(liberada.leadId) ? liberada : null;
    if (contando && alvo?.leadId === contando.leadId) return mudou();
    fechar();
    if (alvo) iniciar(alvo);
    else mudou();
  }

  function reter(leadId: number): void {
    const antes = retidos.get(leadId);
    if (antes) clearTimeout(antes);
    retidos.set(leadId, setTimeout(() => {
      retidos.delete(leadId);
      pedir();
    }, ESPERA_APOS_FALHA_MS));
  }

  function iniciar(alvo: ProximaAutomatica): void {
    contando = alvo;
    contagem = SEGUNDOS_CONTAGEM;
    mudou();
    d.bipe();
    // Um passo por segundo (nunca salta): mesmo com a aba atrasada, o aviso é visto antes de discar.
    segundos = setInterval(() => {
      contagem = (contagem ?? 1) - 1;
      if (contagem > 0) {
        mudou();
        d.bipe();
        return;
      }
      void disparar(alvo);
    }, 1000);
  }

  async function disparar(alvo: ProximaAutomatica): Promise<void> {
    if (segundos) clearInterval(segundos);
    segundos = null;
    disparando = true;
    mudou();
    let desfecho: Desfecho;
    try {
      desfecho = await d.disparar(alvo.leadId, alvo.nome || alvo.telefoneFormatado || 'o lead');
    } catch {
      desfecho = 'falhou';
    }
    disparando = false;
    invalidar(); // o que foi consultado durante o pedido não vale mais
    fechar();
    if (desfecho === 'falhou') {
      espera = setTimeout(() => {
        espera = null;
        pedir();
      }, ESPERA_APOS_FALHA_MS);
      return;
    }
    if (desfecho === 'recusada') recusado = alvo.leadId;
    pedir();
  }

  return {
    /** `ativo`: atendimento iniciado nesta aba. `livre`: nada na tela impede a contagem. */
    configurar(p: { ativo: boolean; livre: boolean }): void {
      const estavaAtivo = ativo;
      const estavaLivre = livre;
      ativo = p.ativo;
      livre = p.livre;
      if (!ativo) {
        if (!estavaAtivo) return;
        invalidar();
        if (periodica) clearInterval(periodica);
        periodica = null;
        situacao = null;
        recusado = null;
        fechar();
        mudou();
        return;
      }
      if (!periodica) periodica = setInterval(pedir, INTERVALO_CONSULTA_MS);
      // Durante o pedido a tela fica ocupada: o aviso continua até a resposta.
      if (!livre && !disparando) {
        invalidar();
        fechar();
      }
      if (!estavaAtivo || livre !== estavaLivre) pedir();
    },

    /** Evento do tempo real (`aberto` e `caiu` são os locais da conexão). */
    evento(tipo: string): void {
      if (tipo === 'caiu') {
        conectado = false;
        invalidar();
        fechar();
        return;
      }
      if (tipo === 'aberto') conectado = true;
      if (tipo === 'recebida') {
        invalidar();
        fechar();
      }
      pedir();
    },

    destruir(): void {
      ativo = false;
      invalidar();
      if (periodica) clearInterval(periodica);
      periodica = null;
      if (segundos) clearInterval(segundos);
      segundos = null;
      if (espera) clearTimeout(espera);
      espera = null;
      for (const t of retidos.values()) clearTimeout(t);
      retidos.clear();
    },
  };
}

/** Estado do atendimento nesta aba: o do servidor, `iniciado` só se começou aqui, e se o microfone foi negado. */
export type EstadoAba = EstadoAtendimento & { microfoneNegado: boolean };

export type DepsAbaAtendimento = {
  buscar(): Promise<EstadoAtendimento>;
  comecar(): Promise<EstadoAtendimento>;
  /** Pede o microfone (e o solta); rejeita se negado. */
  pedirMicrofone(): Promise<void>;
  aoMudar(e: EstadoAba): void;
};

/**
 * O atendimento desta aba: `iniciado` só depois de começar aqui, com um gesto do usuário (o clique de Entrar ou
 * o de "Continuar atendimento": o navegador exige o gesto para microfone e som), e deixa de valer quando o
 * servidor diz que não há atendimento. A pausa é a do servidor.
 */
export function criarAbaAtendimento(d: DepsAbaAtendimento) {
  let aqui = false;
  let microfoneNegado = false;
  let pausa: EstadoAtendimento['pausa'] = null;
  let saldo: EstadoAtendimento['saldo'] = null;
  let versao = 0;
  const mudou = () => d.aoMudar({ iniciado: aqui, pausa, saldo, microfoneNegado });

  /** Estado vindo do servidor (resposta de pausa/voltar ou evento `atendimento`). */
  function receber(s: EstadoAtendimento): void {
    versao++;
    if (!s.iniciado) aqui = false;
    pausa = s.pausa;
    saldo = s.saldo ?? saldo;
    mudou();
  }

  return {
    receber,
    /** Ao montar e ao reconectar. A resposta que chega depois de um estado mais novo é descartada. */
    async atualizar(): Promise<void> {
      const v = versao;
      const s = await d.buscar();
      if (v === versao) receber(s);
    },
    /** Pede o microfone e começa no servidor (que não mexe na pausa aberta). Microfone negado: rejeita. */
    async comecar(): Promise<void> {
      try {
        await d.pedirMicrofone();
      } catch (e) {
        microfoneNegado = true;
        mudou();
        throw e;
      }
      microfoneNegado = false;
      const s = await d.comecar();
      aqui = true;
      receber(s);
    },
    /** Volta à tela de bloqueio ("Continuar atendimento"); `microfone`: a permissão foi retirada. */
    perder(motivo?: 'microfone'): void {
      if (motivo === 'microfone') microfoneNegado = true;
      if (!aqui && motivo !== 'microfone') return;
      versao++;
      aqui = false;
      mudou();
    },
  };
}

/**
 * Tela de bloqueio do SDR sem atendimento nesta aba (nada além de Sair funciona até começar): `iniciando` com o
 * pedido em curso, `microfone` se o navegador negou o microfone, `continuar` sem gesto (recarregou, reconectou,
 * serviço reiniciou ou o servidor encerrou o atendimento).
 */
export function modoBloqueio(e: { iniciado: boolean; microfoneNegado: boolean }, ocupado: boolean): 'nenhum' | 'iniciando' | 'microfone' | 'continuar' {
  if (e.iniciado) return 'nenhum';
  if (ocupado) return 'iniciando';
  return e.microfoneNegado ? 'microfone' : 'continuar';
}

// ----- limite de pausa -----

/** Quanto antes do fim da pausa a tela avisa com som. */
export const AVISO_PAUSA_MS = 2 * 60_000;
/** A pausa sumiu (o servidor encerrou) com no máximo isto na contagem da tela: foi o limite, toca o som do fim. */
const FOLGA_FIM_MS = 5000;

/** A contagem da tela passou do fim e o servidor ainda não disse que a pausa acabou: pede o estado depois disto... */
const CONFERIR_FIM_MS = 2000;
/** ...e de novo a cada isto, enquanto continuar assim (o pedido pode falhar). */
const REPETIR_CONFERIR_MS = 10_000;

/**
 * Sons da pausa com limite: um aviso quando faltam 2 minutos (ou ao começar, se já falta menos) e um no fim.
 * `atualizar` recebe a pausa atual com o que falta pela contagem da tela, ou `null` sem pausa. `conferir`: a
 * contagem passou 2 s do fim e a pausa continua na tela (o evento do servidor se perdeu): pede o estado de novo,
 * e repete a cada 10 s, para a tela não ficar parada em "Faltam 0:00".
 */
export function criarAvisosPausa(d: { aviso(): void; fim(): void; conferir?(): void }) {
  let ultima: { id: number; restanteMs: number | null } | null = null;
  const avisadas = new Set<number>();
  const encerradas = new Set<number>();
  /** Pausa e contagem (ms) da última vez em que pediu o estado. */
  let conferida: { id: number; restanteMs: number } | null = null;
  return {
    atualizar(p: { id: number; restanteMs: number | null } | null): void {
      if (!p) {
        if (ultima && ultima.restanteMs !== null && ultima.restanteMs <= FOLGA_FIM_MS && !encerradas.has(ultima.id)) {
          encerradas.add(ultima.id);
          d.fim();
        }
        ultima = null;
        conferida = null;
        return;
      }
      ultima = p;
      if (p.restanteMs === null) return;
      if (p.restanteMs <= -CONFERIR_FIM_MS && d.conferir
        && (conferida?.id !== p.id || p.restanteMs <= conferida.restanteMs - REPETIR_CONFERIR_MS)) {
        conferida = { id: p.id, restanteMs: p.restanteMs };
        d.conferir();
      }
      if (p.restanteMs <= 0) {
        avisadas.add(p.id);
        if (!encerradas.has(p.id)) {
          encerradas.add(p.id);
          d.fim();
        }
        return;
      }
      if (p.restanteMs <= AVISO_PAUSA_MS && !avisadas.has(p.id)) {
        avisadas.add(p.id);
        d.aviso();
      }
    },
  };
}

export type MotivoEscolhido = 'almoco' | 'banheiro';

/**
 * Menor saldo (segundos) que abre pausa: com menos ela acabaria em segundos, numa ligação automática com ninguém na
 * mesa. O servidor usa o mesmo mínimo (MINIMO_MS em server/atendimento/rotas.ts).
 */
export const MINIMO_PAUSA_S = 60;

/**
 * O que a faixa oferece: os motivos com ao menos 1 minuto de saldo hoje; `semPausa` quando os dois acabaram ("Sem
 * pausa disponível hoje"); `codigo` (campo "Código do gestor") quando algum acabou.
 */
export function opcoesPausa(s: SaldoPausa | null): { motivos: MotivoEscolhido[]; semPausa: boolean; codigo: boolean } {
  if (!s) return { motivos: [], semPausa: false, codigo: false };
  const motivos = (['almoco', 'banheiro'] as const).filter((m) => s[m] >= MINIMO_PAUSA_S);
  return { motivos, semPausa: motivos.length === 0, codigo: motivos.length < 2 };
}

/**
 * Quanto a pausa vai durar, para o botão: "25 min", "9 min 05 s" (abaixo de 10 min mostra os segundos), "1 h 02 min".
 * Arredonda para baixo: a pausa nunca dura menos que o mostrado.
 */
export function duracaoPausa(segundos: number): string {
  const s = Math.max(0, Math.floor(segundos));
  const min = Math.floor(s / 60);
  if (min < 10) return s % 60 ? `${min} min ${String(s % 60).padStart(2, '0')} s` : `${min} min`;
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${String(min % 60).padStart(2, '0')} min` : `${h} h`;
}

/** Segundos que faltam como "m:ss" (arredonda para cima: "0:00" só no fim). */
export function faltaMinSeg(segundos: number): string {
  const s = Math.max(0, Math.ceil(segundos));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
