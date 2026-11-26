import type { Pool } from '../db/pool.js';
import type { AlvoEvento, TempoReal } from '../tempoReal.js';
import type { Relogio } from '../relogio.js';
import { emTransacao } from '../leads/entrada.js';
import { travarUsuario } from '../ligacoes/servico.js';
import { saldoPausa, type Saldo } from './limite.js';

export const MOTIVOS_PAUSA = {
  almoco: 'Almoço', banheiro: 'Banheiro', reuniao: 'Reunião', presencial: 'Atendimento presencial',
} as const;
export type MotivoPausa = keyof typeof MOTIVOS_PAUSA;

/** Quem clicou em "Começar atendimento" e desde quando. */
export interface Atendimento {
  /** Já iniciado: mantém o horário do primeiro começo. `aba`: a aba do navegador onde foi o clique. */
  iniciar(usuarioId: number, agora: Date, aba?: string | null): void;
  /** Abas onde o usuário clicou em "Começar atendimento" (neste atendimento). */
  abas(usuarioId: number): ReadonlySet<string>;
  encerrar(usuarioId: number): void;
  iniciadoEm(usuarioId: number): Date | null;
  iniciados(): number[];
}

/**
 * Um por app, só em memória: reiniciar o serviço exige novo clique, o que o navegador já exige ao
 * recarregar a página (microfone e som).
 */
export function criarAtendimento(): Atendimento {
  const desde = new Map<number, Date>();
  const clicadas = new Map<number, Set<string>>();
  return {
    iniciar(usuarioId, agora, aba) {
      if (!desde.has(usuarioId)) desde.set(usuarioId, new Date(agora));
      if (aba) clicadas.set(usuarioId, (clicadas.get(usuarioId) ?? new Set()).add(aba));
    },
    abas: (usuarioId) => clicadas.get(usuarioId) ?? new Set(),
    encerrar(usuarioId) {
      desde.delete(usuarioId);
      clicadas.delete(usuarioId);
    },
    iniciadoEm: (usuarioId) => desde.get(usuarioId) ?? null,
    iniciados: () => [...desde.keys()],
  };
}

/**
 * Quem tem aberta ao menos uma aba onde clicou em "Começar atendimento". Quem recarregou a página (ou só a
 * abriu) segue com o atendimento no servidor, mas ali o discador não liga sozinho: para o painel está fora.
 * Só leitura: não encerra nada, porque a aba que clicou pode estar apenas reconectando.
 */
export function usuariosAtendendo(tempoReal: TempoReal, atendimento: Atendimento): Set<number> {
  return new Set([...tempoReal.usuariosConectados()].filter(
    (id) => tempoReal.abasDe(id).some((aba) => atendimento.abas(id).has(aba))));
}

export type PausaAberta = { id: number; motivo: MotivoPausa; inicio: Date; limite_em: Date | null; liberacao_id: number | null };

/**
 * Pausa aberta do usuário em `agora`. Passado o limite ela já não vale (mesmo antes de o servidor gravá-la como
 * encerrada): a ligação automática volta na hora certa.
 */
export async function pausaAberta(db: Pick<Pool, 'query'>, usuarioId: number, agora: Date): Promise<PausaAberta | null> {
  const { rows } = await db.query(
    `select id, motivo, inicio, limite_em, liberacao_id from pausas
      where usuario_id = $1 and fim is null and (limite_em is null or limite_em > $2)`, [usuarioId, agora]);
  return rows[0] ?? null;
}

/**
 * Fecha a pausa aberta do usuário; false se não havia. Passado o limite, o fim é o limite (`encerrada_por` =
 * limite): voltar, sair ou o navegador fechado depois do limite não somam tempo.
 */
export async function encerrarPausa(db: Pick<Pool, 'query'>, usuarioId: number, fim: Date, por: 'voltar' | 'saida'): Promise<boolean> {
  const r = await db.query(
    `update pausas set fim = case when limite_em <= $2 then limite_em else $2 end,
                       encerrada_por = case when limite_em <= $2 then 'limite' else $3 end
      where usuario_id = $1 and fim is null`, [usuarioId, fim, por]);
  return (r.rowCount ?? 0) > 0;
}

export type DepsAtendimento = { pool: Pool; atendimento: Atendimento; tempoReal: TempoReal; relogio: Relogio };

export type VisaoAtendimento = {
  iniciado: boolean;
  pausa: {
    id: number; motivo: MotivoPausa; motivoTexto: string; inicio: string;
    /** Quando a pausa termina sozinha; `segundosRestantes` pelo relógio do servidor (a tela conta a partir dele). */
    limiteEm: string | null; segundosRestantes: number | null;
    /** Pausa extra liberada pelo gestor com código. */
    liberada: boolean;
  } | null;
  saldo: Saldo;
};

export async function visaoAtendimento(deps: DepsAtendimento, usuarioId: number): Promise<VisaoAtendimento> {
  const agora = deps.relogio();
  const [p, saldo] = await Promise.all([pausaAberta(deps.pool, usuarioId, agora), saldoPausa(deps.pool, usuarioId, agora)]);
  return {
    iniciado: deps.atendimento.iniciadoEm(usuarioId) !== null,
    pausa: p && {
      id: p.id, motivo: p.motivo, motivoTexto: MOTIVOS_PAUSA[p.motivo], inicio: p.inicio.toISOString(),
      limiteEm: p.limite_em?.toISOString() ?? null,
      segundosRestantes: p.limite_em ? Math.max(0, Math.ceil((p.limite_em.getTime() - agora.getTime()) / 1000)) : null,
      liberada: p.liberacao_id !== null,
    },
    saldo,
  };
}

/** Gestores que acompanham o SDR da unidade dada (o gestor ligado a outra unidade não recebe). */
export function alvoGestores(unidadeId: number | null | undefined): AlvoEvento {
  return unidadeId == null ? { papel: 'gestor' } : { papel: 'gestor', soUnidade: unidadeId };
}

/** Avisa as abas do SDR (estado novo) e os gestores da unidade dele (a situação dele mudou). Devolve o estado publicado. */
export async function publicarAtendimento(deps: DepsAtendimento, usuarioId: number): Promise<VisaoAtendimento> {
  const [visao, u] = await Promise.all([
    visaoAtendimento(deps, usuarioId),
    deps.pool.query('select unidade_id from usuarios where id = $1', [usuarioId]),
  ]);
  deps.tempoReal.publicar({ usuarioId }, { tipo: 'atendimento', ...visao });
  deps.tempoReal.publicar(alvoGestores(u.rows[0]?.unidade_id), { tipo: 'situacao-sdr', usuarioId });
  return visao;
}

/**
 * Sair do sistema (botão ou navegador fechado): encerra a pausa aberta e o atendimento. True se havia algum.
 * Trava o usuário antes de encerrar a pausa, como pausar e usar o código: uma pausa sendo gravada noutra aba
 * termina antes e é encerrada aqui (sem a trava ela ficaria aberta). Ordem de travas: lead → usuário → ligação
 * (aqui só o usuário).
 */
export async function encerrarTudo(deps: DepsAtendimento, usuarioId: number, agora: Date): Promise<boolean> {
  const pausava = await emTransacao(deps.pool, async (c) => {
    await travarUsuario(c, usuarioId);
    return encerrarPausa(c, usuarioId, agora, 'saida');
  });
  const atendia = deps.atendimento.iniciadoEm(usuarioId) !== null;
  deps.atendimento.encerrar(usuarioId);
  if (pausava || atendia) await publicarAtendimento(deps, usuarioId);
  return pausava || atendia;
}
