import type pg from 'pg';
import type { Pool } from '../db/pool.js';
import type { Usuario } from '../auth/sessao.js';
import { ErroHttp } from '../auth/guarda.js';
import { ErroAstra } from '../astra/porta.js';
import type { Atendimento } from '../atendimento/estado.js';
import { pausaAberta } from '../atendimento/estado.js';
import {
  ESPERA_FALHA_MS, MAX_NAO_ATENDIDAS, liberacao, proximaAutomatica, type ItemAutomatica, type TipoAutomatica,
} from '../dominio/automatica.js';
import { dentroDoHorario, type Horario } from '../dominio/horario.js';
import { formatarTelefone } from '../dominio/telefone.js';
import { emTransacao } from '../leads/entrada.js';
import { leadParaAtualizar, registrarHistorico, type LeadLinha } from '../leads/repo.js';
// Ciclo de módulos com recebidas.ts (que chama registrarRecebidaPerdida): a constante só é lida dentro da função.
import { MOTOR_DETECTA_ATENDIMENTO_NO_CELULAR, type Recebidas } from '../ligacoes/recebidas.js';
import { ErroComCorpo, publicarFila, type DepsLigacoes } from '../ligacoes/servico.js';

type Consultor = Pool | pg.PoolClient;

/** Por que a contagem não pode começar (condições 1–6 do spec, nesta ordem; a 7, trava do lead, é da liberação). */
export type Bloqueio = 'sem_atendimento' | 'pausado' | 'em_ligacao' | 'resultado_pendente' | 'tocando' | 'whatsapp' | 'fora_do_horario';

export type DepsAutomatica = DepsLigacoes & { atendimento: Atendimento; recebidas: Recebidas };

export type ProximaAutomatica = {
  leadId: number; nome: string | null; telefoneFormatado: string | null; tipo: TipoAutomatica; liberadoEm: Date;
};

export type SituacaoAutomatica = { agora: Date; bloqueio: Bloqueio | null; proxima: ProximaAutomatica | null };

/** Linha de `leads` → item da discagem automática (colunas cruas; o retorno agendado vem do estado). */
export function itemAutomatica(l: LeadLinha): ItemAutomatica {
  return {
    id: l.id,
    estado: l.estado,
    entradaEm: l.entrada_em,
    ultimaMensagemEm: l.ultima_mensagem_em,
    proximoContato: l.proximo_contato,
    travadoPor: l.travado_por,
    retornoAgendado: l.estado === 'aguardando_retorno',
    tentativas: l.tentativas,
    naoAtendidas: l.nao_atendidas,
    temTelefone: l.telefone !== null,
    duplicado: l.duplicado_de !== null,
    retornoRecebidaEm: l.retorno_recebida_em,
    autoAdiadoAte: l.auto_adiado_ate,
    autoDesligado: l.auto_desligado,
  };
}

type UnidadeAutomatica = { horario: Horario; waConectado: boolean | null; sessao: string | null };

async function unidadeDe(db: Consultor, unidadeId: number): Promise<UnidadeAutomatica> {
  const { rows } = await db.query('select horario, wa_conectado, sessao_wa from unidades where id = $1', [unidadeId]);
  return { horario: (rows[0]?.horario ?? {}) as Horario, waConectado: rows[0]?.wa_conectado ?? null, sessao: rows[0]?.sessao_wa ?? null };
}

function unidadeDoSdr(u: Usuario): number {
  if (u.unidadeId === null) throw new ErroHttp(403, 'Usuário sem unidade');
  return u.unidadeId;
}

/**
 * Situação da discagem automática do SDR: o primeiro bloqueio (ou `null`) e o próximo lead da unidade com
 * a hora em que ele fica liberado. Só consulta: nada é travado nem reservado. `agora` é o relógio do
 * servidor (a tela conta por ele, não pelo relógio do computador).
 */
export async function situacaoAutomatica(deps: DepsAutomatica, u: Usuario): Promise<SituacaoAutomatica> {
  const unidadeId = unidadeDoSdr(u);
  const agora = deps.relogio();
  const un = await unidadeDe(deps.pool, unidadeId);

  const { rows } = await deps.pool.query<LeadLinha>(
    `select * from leads where unidade_id = $1 and estado not in ('marcou','perdido')`, [unidadeId]);
  const p = proximaAutomatica(rows.map(itemAutomatica), agora, MAX_NAO_ATENDIDAS, un.horario);
  const l = p && rows.find((r) => r.id === p.id)!;
  const proxima = p && l
    ? { leadId: p.id, nome: l.nome, telefoneFormatado: l.telefone ? formatarTelefone(l.telefone) : null, tipo: p.tipo, liberadoEm: p.liberadoEm }
    : null;

  return { agora, bloqueio: await bloqueioDe(deps, u, unidadeId, un, agora), proxima };
}

async function bloqueioDe(
  deps: DepsAutomatica, u: Usuario, unidadeId: number, un: UnidadeAutomatica, agora: Date,
): Promise<Bloqueio | null> {
  if (deps.atendimento.iniciadoEm(u.id) === null) return 'sem_atendimento';
  if (await pausaAberta(deps.pool, u.id, agora)) return 'pausado';
  const { rows } = await deps.pool.query('select encerrada_em from ligacoes where sdr_id = $1 and resultado_em is null', [u.id]);
  if (rows[0]) return rows[0].encerrada_em === null ? 'em_ligacao' : 'resultado_pendente';
  if (deps.recebidas.tocando(unidadeId)) return 'tocando';
  // Sem sessão do motor a ligação nunca sai (409 "não conectado"), mesmo com o último estado "conectado".
  if (un.waConectado !== true || !un.sessao) return 'whatsapp';
  if (!dentroDoHorario(agora, un.horario)) return 'fora_do_horario';
  return null;
}

const erroBloqueio = (b: Bloqueio) => new ErroComCorpo(409, 'Ligação automática bloqueada', { automatica: b });
const erroNaoLiberado = () =>
  new ErroComCorpo(409, 'Este lead não está liberado para ligação automática', { automatica: 'nao_liberado' });

/** Conferências da ligação automática dentro de `iniciarLigacao`. */
export type GuardaAutomatica = {
  /** Fora da transação: bloqueios do SDR e se o lead é o próximo, já liberado. */
  antes(leadId: number): Promise<void>;
  /**
   * Na 1ª transação, com o lead e o usuário travados: pausa, recebida tocando, WhatsApp, horário e liberação de
   * novo (alguém pode ter mexido no lead ou na unidade).
   */
  naTransacao(c: pg.PoolClient, l: LeadLinha, agora: Date): Promise<void>;
  /** O motor falhou ao checar o número (nada travado nem gravado). Só falha técnica conta. */
  aoFalhar(leadId: number, erro: unknown): Promise<void>;
  /**
   * Falha depois da 1ª transação (o motor não ligou, ou a ligação não foi gravada), contada na transação que
   * destrava o lead (`c`, lead já travado): outra tela não disca o lead entre a liberação e a falha.
   * Só falha técnica conta. Devolve o que publicar depois do commit.
   */
  falhaNaTransacao(c: pg.PoolClient, leadId: number, erro: unknown): Promise<(() => void) | null>;
};

/**
 * Erros do motor que não são do lead e não contam contra ele: 401/403 (chave ou permissão: configuração; contar
 * esvaziaria a automática da unidade inteira), 409 (ocupado), 429 (limite de ligações) e 503 (número da unidade
 * desconectado). Nesses casos a tela espera e tenta de novo; o lead fica onde está.
 */
const MOTOR_NAO_E_DO_LEAD = new Set([401, 403, 409, 429, 503]);

/**
 * Falha técnica, contada contra o lead: qualquer outro erro do motor (5xx; o cliente devolve rede fora como 502
 * e tempo esgotado como 504; e 4xx persistentes como 400/404/422, que senão travariam a fila da unidade nesse
 * lead para sempre) ou erro inesperado. Erros de regra (`ErroHttp`, `ErroComCorpo`) não contam.
 */
export const falhaTecnica = (e: unknown) =>
  e instanceof ErroAstra ? !MOTOR_NAO_E_DO_LEAD.has(e.status) : !(e instanceof ErroHttp || e instanceof ErroComCorpo);

export function guardaAutomatica(deps: DepsAutomatica, u: Usuario): GuardaAutomatica {
  return {
    async antes(leadId) {
      const s = await situacaoAutomatica(deps, u);
      if (s.bloqueio) throw erroBloqueio(s.bloqueio);
      if (s.proxima?.leadId !== leadId || s.proxima.liberadoEm > s.agora) throw erroNaoLiberado();
    },

    async naTransacao(c, l, agora) {
      // A pausa é gravada com a trava do usuário (que quem chama já tem): sem corrida com o botão Pausar.
      if (await pausaAberta(c, u.id, agora)) throw erroBloqueio('pausado');
      // O resto pode ter mudado desde `antes` (a espera pelas travas pode ser longa): leitura sem trava.
      if (deps.recebidas.tocando(l.unidade_id)) throw erroBloqueio('tocando');
      const un = await unidadeDe(c, l.unidade_id);
      if (un.waConectado !== true || !un.sessao) throw erroBloqueio('whatsapp');
      if (!dentroDoHorario(agora, un.horario)) throw erroBloqueio('fora_do_horario');
      const lib = liberacao(itemAutomatica(l), MAX_NAO_ATENDIDAS, un.horario);
      if (!lib || lib.liberadoEm > agora) throw erroNaoLiberado();
    },

    async aoFalhar(leadId, erro) {
      if (falhaTecnica(erro)) await registrarFalhaAutomatica(deps, leadId, deps.relogio());
    },

    async falhaNaTransacao(c, leadId, erro) {
      if (!falhaTecnica(erro)) return null;
      const r = await contarFalhaAutomatica(c, leadId, deps.relogio());
      return r && (() => publicarFalha(deps, leadId, r));
    },
  };
}

type FalhaContada = { desligado: boolean; aviso: string | null; unidadeId: number };

/**
 * Conta uma falha técnica só se o lead estava liberado para a automática neste momento (sem trava, não
 * desligado ou com chamada perdida, e sem adiamento futuro). Sem linha = outra tela já contou esta falha (duas
 * abas com o motor fora) ou acabou de discar o lead (trava): `null`, nada gravado. O `update` trava o lead e reavalia a condição depois de esperar a trava.
 */
async function contarFalhaAutomatica(c: pg.PoolClient, leadId: number, agora: Date): Promise<FalhaContada | null> {
  const { rows } = await c.query(
    `update leads set auto_falhas = auto_falhas + 1,
                      auto_desligado = auto_desligado or auto_falhas + 1 >= 2,
                      auto_adiado_ate = case when auto_falhas + 1 >= 2 then null else $2::timestamptz end,
                      retorno_recebida_em = case when auto_falhas + 1 >= 2 then null else retorno_recebida_em end,
                      atualizado_em = $3
      where id = $1 and travado_por is null
        and (not auto_desligado or retorno_recebida_em is not null)
        and (auto_adiado_ate is null or auto_adiado_ate <= $3)
      returning auto_falhas, nome, telefone, unidade_id, (select nome from unidades where id = leads.unidade_id) as unidade`,
    [leadId, new Date(agora.getTime() + ESPERA_FALHA_MS), agora]);
  const l = rows[0] as { auto_falhas: number; nome: string | null; telefone: string | null; unidade_id: number; unidade: string } | undefined;
  if (!l) return null;
  const desligado = l.auto_falhas >= 2;
  await registrarHistorico(c, leadId, 'automatica', desligado
    ? 'Ligação automática falhou de novo; o lead saiu da discagem automática'
    : 'Ligação automática falhou; nova tentativa em 5 minutos', agora);
  let aviso: string | null = null;
  if (desligado) {
    const quem = l.nome ?? (l.telefone ? formatarTelefone(l.telefone) : `Lead #${leadId}`);
    aviso = `Ligação automática para ${quem} falhou duas vezes; o lead saiu da discagem automática (${l.unidade})`;
    await c.query(`insert into avisos (unidade_id, papel, texto, criado_em) values (null, 'gestor', $1, $2)`, [aviso, agora]);
  }
  return { desligado, aviso, unidadeId: l.unidade_id };
}

function publicarFalha(deps: DepsLigacoes, leadId: number, r: FalhaContada): void {
  if (r.aviso) deps.tempoReal.publicar({ papel: 'gestor' }, { tipo: 'aviso', texto: r.aviso, unidadeId: r.unidadeId, leadId });
  publicarFila(deps, r.unidadeId, leadId);
}

/**
 * Falha técnica da ligação automática (não é tentativa: `tentativas` não muda). 1ª: adia a liberação por
 * `ESPERA_FALHA_MS`. 2ª: tira o lead da discagem automática (apaga também a chamada perdida que esperava
 * retorno; uma nova chamada perdida o traz de volta) e avisa o gestor. Histórico nos dois casos.
 * `ja_contada`: o lead não estava liberado (outra tela já contou a mesma falha); nada muda.
 */
export async function registrarFalhaAutomatica(
  deps: DepsLigacoes, leadId: number, agora: Date,
): Promise<'adiado' | 'desligado' | 'ja_contada'> {
  const r = await emTransacao(deps.pool, (c) => contarFalhaAutomatica(c, leadId, agora));
  if (!r) return 'ja_contada';
  publicarFalha(deps, leadId, r);
  return r.desligado ? 'desligado' : 'adiado';
}

/** Espera da chamada perdida até virar retorno quando o motor não diz se o celular atendeu (spec). */
export const ESPERA_RECEBIDA_MS = 5 * 60_000;

/**
 * Ligação recebida que acabou sem ninguém atender no discador (spec "Ligação recebida e não atendida").
 * Lead aberto: vira retorno automático (`retorno_recebida_em`), mesmo acima do limite de tentativas ou fora da
 * automática por falha técnica; várias chamadas perdidas mantêm o primeiro retorno. Também sobe na fila manual
 * (próximo contato futuro vira agora). Lead que marcou ou perdido: só aviso aos SDRs da unidade.
 * Lead que já está falando com a clínica (ligação aberta desde antes da oferta, ou ligação atendida depois
 * dela): nada além do histórico (`'em_conversa'`). Ligação já encerrada com resultado pendente não impede o retorno.
 */
export async function registrarRecebidaPerdida(
  deps: DepsLigacoes, leadId: number, agora: Date, ofertadaEm: Date,
): Promise<'retorno' | 'aviso' | 'em_conversa'> {
  const espera = MOTOR_DETECTA_ATENDIMENTO_NO_CELULAR ? 0 : ESPERA_RECEBIDA_MS;
  const r = await emTransacao(deps.pool, async (c) => {
    const l = await leadParaAtualizar(c, 'id', leadId);
    if (!l) return null;
    const conversa = await c.query(
      `select 1 from ligacoes
        where lead_id = $1 and (atendida_em >= $2 or (encerrada_em is null and iniciada_em <= $2)) limit 1`,
      [leadId, ofertadaEm]);
    if (conversa.rows[0]) return { tipo: 'em_conversa' as const, unidadeId: l.unidade_id, texto: null };
    if (l.estado === 'marcou' || l.estado === 'perdido') {
      const quem = l.nome ?? (l.telefone ? formatarTelefone(l.telefone) : `Lead #${leadId}`);
      const texto = `${quem} ligou e não foi atendido no discador`;
      await c.query(`insert into avisos (unidade_id, papel, texto, criado_em) values ($1, 'sdr', $2, $3)`, [l.unidade_id, texto, agora]);
      return { tipo: 'aviso' as const, unidadeId: l.unidade_id, texto };
    }
    await c.query(
      `update leads set retorno_recebida_em = coalesce(retorno_recebida_em, $2::timestamptz),
                        auto_falhas = 0, auto_adiado_ate = null, auto_desligado = false, nao_atendidas = 0,
                        proximo_contato = case when proximo_contato > $3 then $3 else proximo_contato end,
                        atualizado_em = $3
        where id = $1`,
      [leadId, new Date(agora.getTime() + espera), agora]);
    return { tipo: 'retorno' as const, unidadeId: l.unidade_id, texto: null };
  });
  if (!r) return 'retorno'; // lead não existe mais: nada a registrar
  if (r.tipo === 'em_conversa') return 'em_conversa';
  if (r.tipo === 'aviso') {
    deps.tempoReal.publicar({ unidadeId: r.unidadeId }, { tipo: 'aviso', texto: r.texto, unidadeId: r.unidadeId, leadId });
    return 'aviso';
  }
  publicarFila(deps, r.unidadeId, leadId);
  return 'retorno';
}
