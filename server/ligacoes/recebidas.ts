import type { FastifyBaseLogger } from 'fastify';
import type { Usuario } from '../auth/sessao.js';
import { ErroHttp } from '../auth/guarda.js';
import type { EmissorAstra } from '../astra/porta.js';
import { chaveTelefone, formatarTelefone, normalizarTelefone } from '../dominio/telefone.js';
import { emTransacao } from '../leads/entrada.js';
import { leadParaAtualizar, registrarHistorico } from '../leads/repo.js';
import { registrarRecebidaPerdida } from '../automatica/servico.js';
import {
  COM_LEAD, clienteDoUsuario, conferirLead, erroPendente, pendenteDe, publicarFila, publicarLigacao, traduzirPendente, travarUsuario,
  type DepsLigacoes,
} from './servico.js';

/** Tempo máximo que uma oferta fica na memória sem fim da chamada (rede de segurança). */
export const VALIDADE_OFERTA_MS = 90_000;

/** Até quando uma chamada que passou de 90 s continua vigiada esperando o `call-ended`. */
export const LIMITE_VIGIA_MS = 3 * 60 * 60_000;

/** Prefixo dos `X-Client-Id` do discador (o mesmo de `clienteDoUsuario`). */
const PREFIXO_CLIENTE = 'ligar-sdr-';

const ERRO_JA_ATENDEU = 'Outra pessoa já atendeu';

/**
 * O motor (AstraCalls v1.1.6) não diz de forma confiável que uma chamada recebida foi atendida no celular:
 * `incoming-claimed` só sai quando um cliente da API, um agente SIP ou um ramal atende (nunca o celular), e o
 * `reason` do `call-ended` vem do `<terminate>` do WhatsApp — quando o celular atende ele pode chegar junto de
 * outros nós e virar `user_ended`, igual a quem desligou sem ser atendido. Sem sinal, a chamada que acaba em até
 * 90 s sem ninguém atender no discador vira retorno liberado 5 minutos depois (spec "Ligação recebida e não
 * atendida"); a que passa de 90 s é tratada como atendida no celular da clínica (Ruling 25: nunca vira retorno
 * no meio da conversa). Reconferir se trocar a versão do motor.
 */
export const MOTOR_DETECTA_ATENDIMENTO_NO_CELULAR = false;

/** O evento de fim diz que o celular atendeu? Sem sinal confiável no motor, nunca. */
export function atendidaNoCelular(_ev: { owner?: unknown; reason?: unknown }): boolean {
  return false;
}

type Oferta = { unidadeId: number; leadId: number; ofertadaEm: Date };

export interface Recebidas {
  /** `POST /api/recebidas/:callId/atender`: o primeiro a chamar assume a ligação. */
  atender(u: Usuario, callId: string, log?: FastifyBaseLogger): Promise<{ ligacaoId: number }>;
  /** `POST /api/recebidas/:callId/recusar`: só some da tela de quem recusou; o motor não é avisado. */
  recusar(u: Usuario, callId: string): { ok: true };
  /** Há ligação recebida de lead tocando no discador da unidade (oferta na memória). */
  tocando(unidadeId: number): boolean;
  /** Para de ouvir o motor e limpa as ofertas e os temporizadores. */
  fechar(): void;
}

const EM_TODA_A_UNIDADE = (unidadeId: number) => ({ unidadeId, papel: 'gestor' as const });

/**
 * Ligações recebidas de leads (spec §6.5). As ofertas ficam só na memória desta instância: o motor
 * avisa (`incoming`), o discador toca para os SDRs da unidade e o primeiro que atender assume.
 * Quem não é lead da unidade (paciente, fornecedor) nunca toca no discador.
 */
export function criarRecebidas(deps: DepsLigacoes & { eventos: EmissorAstra }, log: FastifyBaseLogger): Recebidas {
  const ofertas = new Map<string, Oferta>();
  /**
   * Ofertas que passaram de 90 s sem fim (Ruling 25): pararam de tocar, mas a chamada segue vigiada até o
   * `call-ended` (ou `LIMITE_VIGIA_MS`). Quem fala tanto tempo foi atendido no celular da clínica.
   */
  const vigiadas = new Map<string, Oferta>();
  /** Toda chamada vista, lead ou não, com o temporizador de segurança (evita oferta tardia de chamada que já acabou). */
  const vivas = new Map<string, NodeJS.Timeout>();
  let fechado = false;

  const publicarEncerrada = (callId: string, unidadeId: number) =>
    deps.tempoReal.publicar(EM_TODA_A_UNIDADE(unidadeId), { tipo: 'recebida-encerrada', callId });

  /** Tira a chamada da memória (síncrono). Devolve a oferta, se havia, e se ela ainda tocava. */
  function descartar(callId: string): { o: Oferta; tocava: boolean } | undefined {
    const t = vivas.get(callId);
    if (t) clearTimeout(t);
    vivas.delete(callId);
    const o = ofertas.get(callId);
    const v = vigiadas.get(callId);
    ofertas.delete(callId);
    vigiadas.delete(callId);
    if (o) return { o, tocava: true };
    return v && { o: v, tocava: false };
  }

  /** Grava o histórico; se ninguém atendeu (nem fora do discador), a chamada perdida vira retorno ou aviso. */
  async function naoAtendida(o: Oferta, perdida: boolean): Promise<void> {
    const agora = deps.relogio();
    await registrarHistorico(deps.pool, o.leadId, 'recebida_nao_atendida', 'Ligação recebida, não atendida no discador', agora);
    if (perdida) await registrarRecebidaPerdida(deps, o.leadId, agora, o.ofertadaEm);
  }

  /** Chamada que passou de 90 s: tratada como atendida fora do discador (só histórico; sem retorno nem aviso). */
  async function atendidaFora(o: Oferta, texto: string): Promise<void> {
    await registrarHistorico(deps.pool, o.leadId, 'recebida_nao_atendida', texto, deps.relogio());
  }

  /** 90 s sem fim: a oferta para de tocar (e de bloquear a automática), mas a chamada continua vigiada. */
  function expirarOferta(callId: string): void {
    const o = ofertas.get(callId);
    if (!o) {
      descartar(callId); // não era lead (ou ainda procurava o lead): nada a vigiar
      return;
    }
    ofertas.delete(callId);
    vigiadas.set(callId, o);
    publicarEncerrada(callId, o.unidadeId);
    const limite = setTimeout(() => {
      const d = descartar(callId);
      if (d) seguro(() => atendidaFora(d.o, 'Ligação recebida sem fim informado pelo motor; tratada como atendida fora do discador'))(null);
    }, LIMITE_VIGIA_MS);
    limite.unref();
    vivas.set(callId, limite);
  }

  async function aoChegar(d: { sessionId?: unknown; id?: unknown; peer?: unknown } | null): Promise<void> {
    if (!d || typeof d.sessionId !== 'string' || typeof d.id !== 'string' || !d.id || typeof d.peer !== 'string') return;
    const callId = d.id;
    if (vivas.has(callId) || fechado) return;
    const timer = setTimeout(() => expirarOferta(callId), VALIDADE_OFERTA_MS);
    timer.unref();
    vivas.set(callId, timer);

    const [usuario, dominio] = d.peer.split('@');
    const ehLid = dominio === 'lid';
    // LID nunca é telefone: só casa pelo `lid` do lead.
    const tel = ehLid ? null : normalizarTelefone(d.peer);
    const lid = ehLid && usuario ? `${usuario.split(':')[0]}@lid` : null;
    if (!tel && !lid) return;

    const { rows } = await deps.pool.query(
      `select l.id, l.nome, l.telefone, un.id as unidade_id
         from unidades un join leads l on l.unidade_id = un.id
        where un.sessao_wa = $1 and (($2::text is not null and l.telefone_chave = $2) or ($3::text is not null and l.lid = $3))
        limit 1`,
      [d.sessionId, tel ? chaveTelefone(tel) : null, lid]);
    const r = rows[0] as { id: number; nome: string | null; telefone: string | null; unidade_id: number } | undefined;
    if (!r) return;
    // A chamada pode ter acabado ou ter sido atendida no celular enquanto procurávamos o lead.
    if (fechado || !vivas.has(callId)) return;
    ofertas.set(callId, { unidadeId: r.unidade_id, leadId: r.id, ofertadaEm: deps.relogio() });
    deps.tempoReal.publicar(EM_TODA_A_UNIDADE(r.unidade_id), {
      tipo: 'recebida',
      callId,
      lead: { id: r.id, nome: r.nome, telefoneFormatado: r.telefone ? formatarTelefone(r.telefone) : null },
      unidadeId: r.unidade_id,
    });
  }

  async function aoAtenderEmOutroLugar(d: { id?: unknown; owner?: unknown } | null): Promise<void> {
    if (!d || typeof d.id !== 'string' || !d.id) return;
    const r = descartar(d.id);
    if (!r) return;
    if (r.tocava) publicarEncerrada(d.id, r.o.unidadeId);
    // Um cliente do discador atendeu (a rota já cuida do registro). Outro dono (cliente da API, agente SIP,
    // ramal) atendeu fora do discador: fica no histórico, mas não é chamada perdida.
    if (typeof d.owner === 'string' && d.owner.startsWith(PREFIXO_CLIENTE)) return;
    await naoAtendida(r.o, false);
  }

  async function aoEncerrar(d: { id?: unknown; owner?: unknown; reason?: unknown } | null): Promise<void> {
    if (!d || typeof d.id !== 'string' || !d.id) return;
    const r = descartar(d.id);
    if (!r) return;
    // Acabou depois dos 90 s: alguém falou com o lead (o celular da clínica atendeu). Nunca vira retorno.
    if (!r.tocava) return atendidaFora(r.o, 'Ligação recebida, atendida fora do discador (passou de 90 s)');
    publicarEncerrada(d.id, r.o.unidadeId);
    await naoAtendida(r.o, !atendidaNoCelular(d));
  }

  const seguro = (fn: (d: any) => Promise<void>) => (d: unknown) => {
    fn(d as never).catch((err) => log.error({ err }, 'falha ao tratar evento de ligação recebida'));
  };
  const ouvintes: [string, (d: unknown) => void][] = [
    ['incoming', seguro(aoChegar)],
    ['incoming-claimed', seguro(aoAtenderEmOutroLugar)],
    ['call-ended', seguro(aoEncerrar)],
  ];
  for (const [nome, f] of ouvintes) deps.eventos.on(nome, f);

  return {
    async atender(u, callId, logReq) {
      const visto = ofertas.get(callId);
      if (!visto) throw new ErroHttp(409, ERRO_JA_ATENDEU);
      if (u.papel !== 'gestor' && visto.unidadeId !== u.unidadeId) throw new ErroHttp(404, 'Ligação não encontrada');

      // Conferências que não gastam a oferta: o SDR pendente ou o lead ocupado não a tiram dos outros.
      const pendente = await pendenteDe(deps.pool, u.id);
      if (pendente !== null) throw erroPendente(pendente);
      const { rows } = await deps.pool.query(
        `select l.id, l.unidade_id, l.telefone, l.lid, l.estado, l.travado_por, un.sessao_wa
           from leads l join unidades un on un.id = l.unidade_id where l.id = $1`, [visto.leadId]);
      const lead = rows[0];
      if (!lead) throw new ErroHttp(409, ERRO_JA_ATENDEU);
      conferirLead(lead, u.id, true);
      if (!lead.sessao_wa) throw new ErroHttp(409, 'Número da unidade não conectado');

      // Reivindica a oferta de forma síncrona: só um chamador chega daqui em diante.
      if (!ofertas.has(callId)) throw new ErroHttp(409, ERRO_JA_ATENDEU);
      const { o } = descartar(callId)!;
      const cliente = clienteDoUsuario(u.id);
      const sessao = lead.sessao_wa as string;

      // O motor primeiro: se falhar, nada vai para o banco (o celular continua tocando).
      await deps.astra.atender(sessao, callId, cliente);

      const agora = deps.relogio();
      let ligacaoId: number;
      try {
        ligacaoId = await emTransacao(deps.pool, async (c) => {
          // Ordem de travas: lead → usuário → ligação.
          const l = await leadParaAtualizar(c, 'id', o.leadId);
          if (!l) throw new ErroHttp(409, 'Lead alterado; tente de novo');
          await travarUsuario(c, u.id);
          conferirLead(l, u.id, true);
          // Atendida no discador: a chamada perdida que esperava retorno automático já foi resolvida.
          await c.query('update leads set travado_por = $1, alerta_parado_em = null, retorno_recebida_em = null where id = $2', [u.id, o.leadId]);
          const ins = await c.query(
            `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, call_id, iniciada_em, atendida_em)
             values ($1,$2,$3,'entrada',$4,$5,$5) returning id`, [o.leadId, o.unidadeId, u.id, callId, agora]);
          await registrarHistorico(c, o.leadId, 'ligacao', 'Ligação recebida atendida', agora, u.id);
          return ins.rows[0].id as number;
        });
      } catch (e) {
        // O motor já passou a chamada para este SDR: sem registro ela não pode ficar aberta.
        await deps.astra.desligar(sessao, callId, cliente).catch((err) => logReq?.warn({ err }, 'falha ao desligar no motor'));
        return traduzirPendente(deps, u.id, e);
      }

      publicarEncerrada(callId, o.unidadeId);
      publicarFila(deps, o.unidadeId, o.leadId);
      const { rows: g } = await deps.pool.query(`with g as (select * from ligacoes where id = $1) ${COM_LEAD}`, [ligacaoId]);
      if (g[0]) publicarLigacao(deps, g[0]);
      return { ligacaoId };
    },

    recusar(u, callId) {
      deps.tempoReal.publicar({ usuarioId: u.id }, { tipo: 'recebida-encerrada', callId });
      return { ok: true };
    },

    tocando(unidadeId) {
      for (const o of ofertas.values()) if (o.unidadeId === unidadeId) return true;
      return false;
    },

    fechar() {
      fechado = true;
      for (const [nome, f] of ouvintes) deps.eventos.off(nome, f);
      for (const t of vivas.values()) clearTimeout(t);
      vivas.clear();
      ofertas.clear();
      vigiadas.clear();
    },
  };
}
