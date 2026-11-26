import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import type { TempoReal } from '../tempoReal.js';
import { MOTIVOS_PAUSA, pausaAberta, type Atendimento, type MotivoPausa } from '../atendimento/estado.js';
import { janelaDe, type Horario } from '../dominio/horario.js';
import { formatarTelefone } from '../dominio/telefone.js';

/** Sem nenhum sinal de nenhuma aba por este tempo (dentro do horário e fora de pausa), o SDR está ausente. */
export const AUSENTE_MS = 30_000;
/** De quanto em quanto tempo o servidor confere quem sumiu (o alerta sai entre 30 e 35 s). */
export const VERIFICAR_MS = 5_000;

export type MotivoAusencia = 'fechou' | 'saiu';
export type FimAusencia = 'voltou' | 'expediente';

/** Alerta "SDR fora do discador" como o gestor vê. */
export type AlertaAusencia = {
  id: number; usuarioId: number; nome: string; unidadeId: number; unidade: string;
  /** Desde quando está fora (última aba, fim da pausa ou abertura da unidade). */
  inicio: string; alertaEm: string; situacao: string;
  fim: string | null; fimPor: FimAusencia | null;
  /** Gestores que já deram "Ciente", em ordem. */
  cientes: string[];
};

type Log = { error(obj: unknown, msg?: string): void };
export type DepsPresenca = { pool: Pool; relogio: Relogio; tempoReal: TempoReal; atendimento: Atendimento; log?: Log };

export interface Presenca {
  /** O SDR está aqui (aba abriu, respondeu ao pulso, começou o atendimento): fecha a ausência aberta. */
  sinal(usuarioId: number): void;
  /** Uma aba fechou: esteve aqui até `em` (não fecha ausência: fechar não é voltar). */
  visto(usuarioId: number, em: Date): void;
  /** Clicou em Sair (com atendimento ou pausa): aviso simples ao gestor, dentro do horário e sem outra aba aberta. */
  saiu(usuarioId: number): Promise<void>;
  /** Confere quem sumiu e fecha no fim do expediente as ausências abertas. */
  verificar(): Promise<void>;
  /** Ao subir: lê as ausências abertas (a volta do SDR as fecha). */
  carregar(): Promise<void>;
  /** Liga a conferência periódica. */
  iniciar(intervaloMs?: number): void;
  parar(): void;
  /** Espera o que está em andamento (testes). */
  ocioso(): Promise<void>;
}

const FUSO = 'America/Sao_Paulo';
const fmtHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
export const hora = (d: Date) => fmtHora.format(d);

/** "40 s", "12 min", "1 h 05 min". */
export function duracaoTexto(segundos: number): string {
  const s = Math.max(0, Math.round(segundos));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

const segundosEntre = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 1000);
const maior = (a: Date | null, b: Date | null): Date | null => (a && b ? (a > b ? a : b) : a ?? b);

/** Alerta a partir da linha de `ausencias` com `nome` e `unidade` (e `cientes` opcional). */
export function alertaDaLinha(r: Record<string, any>): AlertaAusencia {
  return {
    id: r.id, usuarioId: r.usuario_id, nome: r.nome, unidadeId: r.unidade_id, unidade: r.unidade,
    inicio: (r.inicio as Date).toISOString(), alertaEm: (r.alerta_em as Date).toISOString(), situacao: r.situacao,
    fim: r.fim ? (r.fim as Date).toISOString() : null, fimPor: r.fim_por ?? null, cientes: r.cientes ?? [],
  };
}

type Sdr = { id: number; nome: string; papel: string; ativo: boolean; unidade_id: number; unidade: string; horario: Horario | null };

/**
 * Presença do SDR, só em memória (o que fica no banco são as ausências). Quem está em atendimento (memória do app) e
 * fica 30 s sem sinal de nenhuma aba, dentro do horário da unidade e fora de pausa, vira um alerta ao gestor.
 * Sinal: aba que abre, resposta ao pulso, começar atendimento; aba que fecha conta até a hora em que fechou.
 * Reiniciar o serviço apaga a memória (ninguém está em atendimento até clicar de novo): não há alerta falso.
 */
export function criarPresenca(deps: DepsPresenca): Presenca {
  const { pool, tempoReal, atendimento } = deps;
  /** Última vez em que cada usuário deu sinal (nunca no futuro). */
  const marcas = new Map<number, Date>();
  /**
   * Pausa vista aberta desde o último sinal: a contagem só começa no fim dela (`fim`: o limite) e o texto da
   * situação diz quando acabou. Voltar, pulso e começar dão sinal e a apagam; se ela acabou antes do limite sem
   * sinal, deixa de valer na conferência seguinte.
   */
  const pausas = new Map<number, { motivo: MotivoPausa; fim: Date }>();
  /** Ausência aberta de cada SDR (id da linha). */
  const abertas = new Map<number, number>();
  const pendentes = new Set<Promise<unknown>>();
  let verificando: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let parado = false;

  const logar = (err: unknown, msg: string) => {
    try {
      if (deps.log) deps.log.error({ err }, msg);
      else console.error(msg, err);
    } catch { /* nunca lança */ }
  };
  const acompanhar = (p: Promise<unknown>) => {
    const q = p.catch((err) => logar(err, 'presença: falha ao gravar ausência'));
    pendentes.add(q);
    void q.finally(() => pendentes.delete(q));
  };
  const vistoDe = (id: number): Date | null => maior(tempoReal.vistoPelasConexoes(id), marcas.get(id) ?? null);

  async function sdr(id: number): Promise<Sdr | null> {
    const { rows } = await pool.query(
      `select u.id, u.nome, u.papel, u.ativo, u.unidade_id, un.nome as unidade, un.horario
         from usuarios u join unidades un on un.id = u.unidade_id where u.id = $1`, [id]);
    return rows[0] ?? null;
  }

  function avisar(unidadeId: number, texto: string, agora: Date): Promise<unknown> {
    return pool.query(`insert into avisos (unidade_id, papel, texto, criado_em) values ($1, 'gestor', $2, $3)`, [unidadeId, texto, agora])
      .then(() => tempoReal.publicar({ papel: 'gestor', soUnidade: unidadeId }, { tipo: 'aviso', texto }));
  }

  /** O que o SDR fazia quando sumiu (ligação sem resultado tem prioridade). */
  async function situacao(id: number): Promise<string> {
    const { rows } = await pool.query(
      `select g.encerrada_em, l.nome, l.telefone from ligacoes g join leads l on l.id = g.lead_id
        where g.sdr_id = $1 and g.resultado_em is null order by g.id desc limit 1`, [id]);
    const g = rows[0];
    if (g) {
      const quem = g.nome ?? (g.telefone ? formatarTelefone(g.telefone) : null) ?? 'lead sem nome';
      return g.encerrada_em ? `Ligação com ${quem} encerrada, sem resultado` : `Em ligação com ${quem}, sem resultado`;
    }
    const p = pausas.get(id);
    if (p) return `A pausa de ${MOTIVOS_PAUSA[p.motivo].toLowerCase()} terminou às ${hora(p.fim)}`;
    return 'Em atendimento, sem ligação';
  }

  async function abrirAlerta(u: Sdr, inicio: Date, agora: Date): Promise<void> {
    const texto = await situacao(u.id);
    const { rows } = await pool.query(
      `insert into ausencias (usuario_id, unidade_id, motivo, inicio, alerta_em, situacao)
       values ($1, $2, 'fechou', $3, $4, $5) on conflict do nothing returning *`, [u.id, u.unidade_id, inicio, agora, texto]);
    if (!rows[0]) return; // já havia uma aberta
    abertas.set(u.id, rows[0].id);
    pausas.delete(u.id);
    const alerta = alertaDaLinha({ ...rows[0], nome: u.nome, unidade: u.unidade });
    tempoReal.publicar({ papel: 'gestor', soUnidade: u.unidade_id }, { tipo: 'ausencia', acao: 'abriu', alerta });
    tempoReal.publicar({ papel: 'gestor', soUnidade: u.unidade_id }, { tipo: 'situacao-sdr', usuarioId: u.id });
    await avisar(u.unidade_id,
      `${u.nome} (${u.unidade}) está fora do discador desde ${hora(inicio)}, sem ter clicado em Sair. Situação: ${texto}.`, agora);
  }

  async function fechar(ausenciaId: number, usuarioId: number, fim: Date, por: FimAusencia, agora: Date): Promise<void> {
    const { rows } = await pool.query(
      `update ausencias a set fim = greatest($2::timestamptz, a.inicio), fim_por = $3 from usuarios u, unidades un
        where a.id = $1 and a.fim is null and u.id = a.usuario_id and un.id = a.unidade_id
        returning a.*, u.nome, un.nome as unidade`, [ausenciaId, fim, por]);
    if (abertas.get(usuarioId) === ausenciaId) abertas.delete(usuarioId);
    const r = rows[0];
    if (!r || r.motivo !== 'fechou') return; // a saída pelo botão só fica no histórico
    const segundos = segundosEntre(r.inicio, r.fim);
    const alvo = { papel: 'gestor' as const, soUnidade: r.unidade_id as number };
    tempoReal.publicar(alvo, { tipo: 'ausencia', acao: por, id: r.id, usuarioId, fim: (r.fim as Date).toISOString(), segundos });
    tempoReal.publicar(alvo, { tipo: 'situacao-sdr', usuarioId });
    await avisar(r.unidade_id, por === 'voltou'
      ? `${r.nome} (${r.unidade}) voltou ao discador às ${hora(r.fim)}, depois de ${duracaoTexto(segundos)} fora.`
      : `${r.nome} (${r.unidade}) não voltou ao discador até o fim do expediente (fora desde ${hora(r.inicio)}, ${duracaoTexto(segundos)}).`,
    agora);
  }

  /** Ausências abertas cujo expediente acabou: fim = fechamento da unidade no dia em que começaram. */
  async function fecharNoExpediente(agora: Date): Promise<void> {
    if (!abertas.size) return;
    const { rows } = await pool.query(
      `select a.id, a.usuario_id, a.inicio, un.horario from ausencias a join unidades un on un.id = a.unidade_id where a.fim is null`);
    for (const r of rows) {
      const fecha = janelaDe(r.inicio, (r.horario ?? {}) as Horario)?.fecha ?? r.inicio;
      if (agora >= fecha) await fechar(r.id, r.usuario_id, fecha, 'expediente', agora);
    }
  }

  async function conferir(): Promise<void> {
    const agora = deps.relogio();
    await fecharNoExpediente(agora);
    const ids = atendimento.iniciados().filter((id) => !abertas.has(id));
    if (!ids.length) return;
    const { rows } = await pool.query(
      `select u.id, u.nome, u.papel, u.ativo, u.unidade_id, un.nome as unidade, un.horario
         from usuarios u join unidades un on un.id = u.unidade_id where u.id = any($1::int[])`, [ids]);
    for (const u of rows as Sdr[]) {
      if (parado) return;
      if (u.papel !== 'sdr' || !u.ativo) continue;
      const visto = vistoDe(u.id);
      if (!visto) { // nunca visto (atendimento sem aba): conta daqui
        marcas.set(u.id, agora);
        continue;
      }
      const janela = janelaDe(agora, (u.horario ?? {}) as Horario);
      if (!janela) { // fora do horário não conta
        marcas.set(u.id, agora);
        pausas.delete(u.id);
        continue;
      }
      const p = await pausaAberta(pool, u.id, agora);
      if (p) { // em pausa não conta: a contagem recomeça quando ela acaba
        pausas.set(u.id, { motivo: p.motivo, fim: p.limite_em ?? agora });
        continue;
      }
      // Pausa vista antes: acabou no limite (a contagem começa nele) ou antes dele, sem sinal (já não vale).
      let base = visto;
      const vista = pausas.get(u.id);
      if (vista && vista.fim > agora) pausas.delete(u.id);
      else if (vista) base = maior(visto, vista.fim)!;
      const inicio = maior(base, janela.abre)!;
      if (agora.getTime() - inicio.getTime() < AUSENTE_MS) continue;
      await abrirAlerta(u, inicio, agora);
      // Voltou enquanto o alerta era gravado: fecha na hora.
      const depois = vistoDe(u.id);
      const id = abertas.get(u.id);
      if (id !== undefined && depois && depois > visto) await fechar(id, u.id, deps.relogio(), 'voltou', deps.relogio());
    }
  }

  function verificar(): Promise<void> {
    if (parado) return Promise.resolve();
    if (verificando) return verificando;
    verificando = conferir()
      .catch((err) => logar(err, 'presença: falha ao conferir ausências'))
      .finally(() => { verificando = null; });
    return verificando;
  }

  return {
    verificar,
    sinal(usuarioId) {
      if (parado) return;
      const agora = deps.relogio();
      marcas.set(usuarioId, agora);
      pausas.delete(usuarioId);
      const id = abertas.get(usuarioId);
      if (id === undefined) return;
      abertas.delete(usuarioId);
      acompanhar(fechar(id, usuarioId, agora, 'voltou', agora));
    },
    visto(usuarioId, em) {
      if (parado) return;
      marcas.set(usuarioId, maior(marcas.get(usuarioId) ?? null, em)!);
    },
    async saiu(usuarioId) {
      marcas.delete(usuarioId);
      pausas.delete(usuarioId);
      // Ainda com o discador aberto em outro navegador ou aparelho: não saiu.
      if (parado || tempoReal.usuariosConectados().has(usuarioId)) return;
      const agora = deps.relogio();
      const u = await sdr(usuarioId);
      if (!u || u.papel !== 'sdr' || !janelaDe(agora, (u.horario ?? {}) as Horario)) return;
      const { rows } = await pool.query(
        `insert into ausencias (usuario_id, unidade_id, motivo, inicio, situacao)
         values ($1, $2, 'saiu', $3, 'Saiu pelo botão Sair') on conflict do nothing returning id`, [u.id, u.unidade_id, agora]);
      if (!rows[0]) return;
      abertas.set(u.id, rows[0].id);
      await avisar(u.unidade_id, `${u.nome} (${u.unidade}) saiu do discador às ${hora(agora)}.`, agora);
    },
    async carregar() {
      const { rows } = await pool.query('select id, usuario_id from ausencias where fim is null');
      abertas.clear();
      for (const r of rows) abertas.set(r.usuario_id, r.id);
    },
    iniciar(intervaloMs = VERIFICAR_MS) {
      if (timer || parado) return;
      timer = setInterval(() => { void verificar(); }, intervaloMs);
      timer.unref();
    },
    parar() {
      parado = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    async ocioso() {
      while (pendentes.size || verificando) {
        await Promise.all([...pendentes, verificando]);
      }
    },
  };
}
