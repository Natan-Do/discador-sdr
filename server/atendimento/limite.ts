import type { Pool } from '../db/pool.js';
import type { DepsAtendimento } from './estado.js';
import { criarAtendimento, publicarAtendimento } from './estado.js';

type Consultor = Pick<Pool, 'query'>;

/** Agenda `fn` para daqui a `ms`; devolve a função que cancela. */
export type Temporizador = (fn: () => void, ms: number) => () => void;

/** setTimeout que não segura o processo (o limite de uma pausa cabe folgado nos ~24 dias do setTimeout). */
export const temporizadorPadrao: Temporizador = (fn, ms) => {
  const t = setTimeout(fn, Math.min(ms, 2 ** 31 - 1));
  t.unref();
  return () => clearTimeout(t);
};

/** Motivos que o SDR escolhe; cada um tem um saldo por dia (Reunião e Atendimento presencial são só de pausas antigas). */
export const MOTIVOS_COM_LIMITE = ['almoco', 'banheiro'] as const;
export type MotivoComLimite = typeof MOTIVOS_COM_LIMITE[number];
export const motivoComLimite = (v: unknown): v is MotivoComLimite =>
  typeof v === 'string' && (MOTIVOS_COM_LIMITE as readonly string[]).includes(v);

/** Minutos por dia de cada motivo (configuráveis pelo gestor). A pausa liberada pelo gestor dura até o do banheiro. */
export type Limites = Record<MotivoComLimite, number>;
export const LIMITES_PADRAO: Limites = { almoco: 60, banheiro: 25 };
export const CHAVES_LIMITE: Record<MotivoComLimite, string> = { almoco: 'pausa_almoco_min', banheiro: 'pausa_banheiro_min' };

export async function limitesPausa(db: Consultor): Promise<Limites> {
  const { rows } = await db.query('select chave, valor from config where chave = any($1)', [Object.values(CHAVES_LIMITE)]);
  const ler = (m: MotivoComLimite) => {
    const n = Number(rows.find((r) => r.chave === CHAVES_LIMITE[m])?.valor);
    return Number.isInteger(n) && n > 0 ? n : LIMITES_PADRAO[m];
  };
  return { almoco: ler('almoco'), banheiro: ler('banheiro') };
}

const FUSO = 'America/Sao_Paulo';
const DIA_DE_AGORA = `(($2::timestamptz at time zone '${FUSO}')::date)`;

/**
 * Milissegundos usados hoje (dia de São Paulo de `agora`) por usuário e motivo. Conta só as pausas do saldo (com
 * limite e sem liberação do gestor) que começaram hoje: a pausa que atravessa a meia-noite fica toda no dia em que
 * começou. Pausas antigas, sem limite (de antes do saldo), não contam. Pausa aberta conta até `agora`; nenhuma passa
 * do próprio limite.
 */
async function usadosMs(db: Consultor, ids: number[], agora: Date): Promise<Map<number, Record<MotivoComLimite, number>>> {
  const { rows } = await db.query(
    `select usuario_id, motivo,
            sum(greatest(extract(epoch from least(coalesce(fim, $2::timestamptz), limite_em) - inicio), 0) * 1000)::float8 as ms
       from pausas
      where usuario_id = any($1::int[]) and liberacao_id is null and limite_em is not null and motivo = any($3::text[])
        and inicio >= ${DIA_DE_AGORA}::timestamp at time zone '${FUSO}'
        and inicio < (${DIA_DE_AGORA} + 1)::timestamp at time zone '${FUSO}'
      group by usuario_id, motivo`, [ids, agora, MOTIVOS_COM_LIMITE]);
  const mapa = new Map<number, Record<MotivoComLimite, number>>();
  for (const id of ids) mapa.set(id, { almoco: 0, banheiro: 0 });
  for (const r of rows) mapa.get(r.usuario_id)![r.motivo as MotivoComLimite] = r.ms;
  return mapa;
}

/** O que resta hoje, em ms, de cada motivo. */
export async function restanteMs(db: Consultor, usuarioId: number, agora: Date, limites?: Limites): Promise<Limites> {
  const lim = limites ?? await limitesPausa(db);
  const u = (await usadosMs(db, [usuarioId], agora)).get(usuarioId)!;
  return { almoco: Math.max(0, lim.almoco * 60_000 - u.almoco), banheiro: Math.max(0, lim.banheiro * 60_000 - u.banheiro) };
}

/** Saldo para a tela: segundos que restam hoje de cada motivo e os limites configurados. */
export type Saldo = { almoco: number; banheiro: number; almocoMin: number; banheiroMin: number };

export async function saldosPausa(db: Consultor, ids: number[], agora: Date): Promise<Map<number, Saldo>> {
  const lim = await limitesPausa(db);
  const usados = await usadosMs(db, ids, agora);
  const seg = (m: MotivoComLimite, u: Record<MotivoComLimite, number>) => Math.max(0, Math.floor((lim[m] * 60_000 - u[m]) / 1000));
  return new Map([...usados].map(([id, u]) => [id, { almoco: seg('almoco', u), banheiro: seg('banheiro', u), almocoMin: lim.almoco, banheiroMin: lim.banheiro }]));
}

export async function saldoPausa(db: Consultor, usuarioId: number, agora: Date): Promise<Saldo> {
  return (await saldosPausa(db, [usuarioId], agora)).get(usuarioId)!;
}

/**
 * Grava como encerradas pelo limite as pausas abertas cujo limite já passou (o fim é o limite, nunca a hora em que
 * isto roda: serviço parado ou tique atrasado não somam tempo). Devolve os usuários afetados.
 */
export async function fecharVencidas(db: Consultor, agora: Date, usuarioId: number | null = null): Promise<number[]> {
  const { rows } = await db.query(
    `update pausas set fim = limite_em, encerrada_por = 'limite'
      where fim is null and limite_em <= $1 and ($2::int is null or usuario_id = $2)
      returning usuario_id`, [agora, usuarioId]);
  return rows.map((r) => r.usuario_id as number);
}

/** `fecharVencidas` e avisa as abas de cada SDR e o gestor. */
export async function encerrarPausasVencidas(deps: Omit<DepsAtendimento, 'atendimento'> & { atendimento?: DepsAtendimento['atendimento'] }, agora: Date): Promise<number> {
  const ids = await fecharVencidas(deps.pool, agora);
  const d: DepsAtendimento = { ...deps, atendimento: deps.atendimento ?? criarAtendimento() };
  for (const id of new Set(ids)) await publicarAtendimento(d, id);
  return ids.length;
}

/** Menor espera ao reagendar uma pausa que o temporizador achou ainda aberta. */
const REARME_MS = 1000;

export interface VigiaPausas {
  /** Agenda o fim da pausa no limite. */
  vigiar(pausaId: number, limiteEm: Date): void;
  /** Ao subir o serviço: encerra no limite as que venceram enquanto estava parado e agenda as abertas. */
  carregar(): Promise<void>;
  parar(): void;
}

/**
 * O servidor encerra cada pausa no limite, com a tela parada ou fechada: um temporizador por pausa, recarregado
 * ao subir o serviço; o tique do agendador encerra as que escaparam (o fim gravado é sempre o limite).
 */
export function criarVigiaPausas(
  deps: DepsAtendimento & { temporizador?: Temporizador; log?: { error(obj: unknown, msg?: string): void } },
): VigiaPausas {
  const temporizador = deps.temporizador ?? temporizadorPadrao;
  const timers = new Map<number, () => void>();
  let parado = false;
  const logar = (err: unknown) => {
    try {
      if (deps.log) deps.log.error({ err }, 'falha ao encerrar pausa no limite');
      else console.error('falha ao encerrar pausa no limite', err);
    } catch { /* nunca lança */ }
  };

  function agendar(pausaId: number, ms: number): void {
    if (parado) return;
    timers.get(pausaId)?.();
    timers.set(pausaId, temporizador(() => {
      timers.delete(pausaId);
      disparar(pausaId).catch(logar);
    }, ms));
  }

  async function disparar(pausaId: number): Promise<void> {
    const agora = deps.relogio();
    await encerrarPausasVencidas(deps, agora);
    // Disparou antes da hora (relógios diferentes): agenda o que falta.
    const { rows } = await deps.pool.query('select limite_em from pausas where id = $1 and fim is null and limite_em is not null', [pausaId]);
    if (rows[0]) agendar(pausaId, Math.max((rows[0].limite_em as Date).getTime() - agora.getTime(), REARME_MS));
  }

  return {
    vigiar(pausaId, limiteEm) {
      agendar(pausaId, Math.max(limiteEm.getTime() - deps.relogio().getTime(), 0));
    },
    async carregar() {
      const agora = deps.relogio();
      await encerrarPausasVencidas(deps, agora);
      const { rows } = await deps.pool.query('select id, limite_em from pausas where fim is null and limite_em is not null');
      for (const r of rows) agendar(r.id, Math.max((r.limite_em as Date).getTime() - agora.getTime(), 0));
    },
    parar() {
      parado = true;
      for (const cancelar of timers.values()) cancelar();
      timers.clear();
    },
  };
}
