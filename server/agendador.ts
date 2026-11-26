import type { Deps } from './app.js';
import type { Relogio } from './relogio.js';
import type { TempoReal } from './tempoReal.js';
import { leadsNovosEsperando, limiteParadoMin, passouDoLimite } from './leads/parados.js';
import { COM_LEAD, publicarFila, publicarLigacao } from './ligacoes/servico.js';
import { processarFilaPlanilha } from './planilha/fila.js';
import { criarAtendimento, encerrarTudo, type Atendimento } from './atendimento/estado.js';
import { encerrarPausasVencidas } from './atendimento/limite.js';
import { normalizarTelefone } from './dominio/telefone.js';
import type { Presenca } from './presenca/servico.js';

const MIN = 60_000;
const DIA = 24 * 60 * MIN;
const INTERVALO_MS = 60_000;
/** Ligação aberta há mais que isso é considerada perdida, haja ou não a chamada no motor. */
const LIMITE_ABERTA_MS = 3 * 60 * MIN;
/** Carência para o `call_id` aparecer na `call-list` (e para a ligação ganhar um `call_id`). */
const CARENCIA_MS = 2 * MIN;
/** A `call-list` só vale para ligações iniciadas ao menos isto antes de ela chegar (o motor pode ainda não listá-las). */
const MARGEM_LISTA_MS = 30_000;
/** Mensagens vistas (idempotência do webhook) guardadas por este tempo. */
const RETER_MENSAGENS_MS = 30 * DIA;

export interface EstadoAgendador {
  /** `callId`s da última `call-list` recebida do motor; null se nunca recebeu (a regra da lista só vale com uma lista recebida desde a última (re)conexão). */
  chamadas: Set<string> | null;
  /** Quando a última `call-list` chegou (o envio do motor pode falhar e a lista ficar velha). */
  listaRecebidaEm: Date | null;
  /** Fim da janela do último tique (para avisar retornos agendados que venceram). */
  ultimoTique: Date | null;
  /** Última faxina (mensagens vistas antigas, sessões vencidas): roda no máximo uma vez por dia. */
  ultimaFaxina: Date | null;
  rodando: boolean;
  /** Tiques seguidos em que o número de cada unidade apareceu desconectado (só em memória). */
  fora: Map<number, number>;
  /** Tiques seguidos em que cada SDR em atendimento ou pausa apareceu sem nenhuma conexão. */
  ausentes: Map<number, number>;
  /** Para de ouvir o motor. */
  parar(): void;
}

export type DepsAgendador = Deps & {
  tempoReal: TempoReal;
  /** Quem está em atendimento (o mesmo do app); sem ele, a etapa dos ausentes só encerra pausas. */
  atendimento?: Atendimento;
  /** Presença dos SDRs: o alerta de quem sumiu sai antes de o atendimento dele ser encerrado. */
  presenca?: Presenca;
  /** Memória do agendador. Sem ela, `tique` usa uma por pool (sem regra da `call-list`). */
  estado?: EstadoAgendador;
  log?: { error(obj: unknown, msg?: string): void };
};

/**
 * Guarda a última `call-list` com a hora em que chegou (`relogio`), descartada em `conectado`/`desconectado`,
 * e chama `aoNovaLista` a cada lista nova.
 */
export function criarEstado(eventos?: Deps['eventos'], aoNovaLista?: () => void, relogio: Relogio = () => new Date()): EstadoAgendador {
  const estado: EstadoAgendador = {
    chamadas: null, listaRecebidaEm: null, ultimoTique: null, ultimaFaxina: null, rodando: false, fora: new Map(),
    ausentes: new Map(), parar() {},
  };
  if (!eventos) return estado;
  const aoLista = (d: { calls?: unknown } | null) => {
    if (!d || !Array.isArray(d.calls)) return;
    const ids = new Set<string>();
    for (const c of d.calls as { callId?: unknown; id?: unknown }[]) {
      const id = c?.callId ?? c?.id;
      if (typeof id === 'string' && id) ids.add(id);
    }
    estado.chamadas = ids;
    estado.listaRecebidaEm = relogio();
    aoNovaLista?.();
  };
  const aoConexao = () => { estado.chamadas = null; estado.listaRecebidaEm = null; };
  eventos.on('call-list', aoLista);
  eventos.on('conectado', aoConexao);
  eventos.on('desconectado', aoConexao);
  estado.parar = () => {
    eventos.off('call-list', aoLista);
    eventos.off('conectado', aoConexao);
    eventos.off('desconectado', aoConexao);
  };
  return estado;
}

const padrao = new WeakMap<object, EstadoAgendador>();

// 1. Retornos agendados que venceram: a ordem da fila já os inclui; só avisa as telas.
async function avisarRetornos(deps: DepsAgendador, estado: EstadoAgendador, agora: Date): Promise<void> {
  const desde = estado.ultimoTique ?? new Date(agora.getTime() - INTERVALO_MS);
  const { rows } = await deps.pool.query(
    `select id, unidade_id from leads
      where proximo_contato > $1 and proximo_contato <= $2 and estado not in ('marcou','perdido')`, [desde, agora]);
  for (const r of rows) publicarFila(deps, r.unidade_id, r.id);
  estado.ultimoTique = agora;
}

// 2. Reconciliação de ligações cujo fim se perdeu.
/**
 * Encerra como `perdida` as ligações abertas sem fim confiável: (a) abertas há mais de 3 h; (b) há mais de
 * 2 min sem `call_id`, ou com `call_id` ausente da última `call-list` — esta só para ligações que já
 * existiam quando a lista foi montada (iniciadas antes de `listaRecebidaEm - 30 s`), porque a lista pode
 * ser velha (o motor descarta envios). Nunca toca em `resultado_em` nem destrava o lead.
 */
export async function reconciliar(deps: DepsAgendador, estado: EstadoAgendador): Promise<number> {
  const agora = deps.relogio();
  const ids = estado.chamadas && estado.listaRecebidaEm ? [...estado.chamadas] : null;
  const corteLista = estado.listaRecebidaEm ? new Date(estado.listaRecebidaEm.getTime() - MARGEM_LISTA_MS) : null;
  const { rows } = await deps.pool.query(
    `with g as (
       update ligacoes set encerrada_em = $1, fim_motivo = 'perdida'
        where encerrada_em is null and resultado_em is null
          and (iniciada_em < $2
               or (iniciada_em < $3 and (call_id is null
                   or ($4::text[] is not null and iniciada_em < $5::timestamptz and not (call_id = any($4::text[]))))))
        returning *)
     ${COM_LEAD}`,
    [agora, new Date(agora.getTime() - LIMITE_ABERTA_MS), new Date(agora.getTime() - CARENCIA_MS), ids, corteLista]);
  for (const r of rows) publicarLigacao(deps, r);
  return rows.length;
}

// 3. SDR que fechou o navegador sem clicar em Sair.
/** Tiques seguidos sem conexão para encerrar (recarregar a página reconecta antes disso). */
const TIQUES_PARA_AUSENTE = 2;

/**
 * Encerra a pausa e o atendimento de quem está há 2 tiques seguidos sem nenhum fluxo de eventos aberto. Quem está
 * fora durante uma pausa com limite fica em pausa até o limite (sair para o almoço com o computador fechado é
 * normal); acabada a pausa, conta como os outros. Antes, a presença confere quem sumiu (o alerta ao gestor sai
 * enquanto o atendimento ainda existe).
 */
async function encerrarAusentes(deps: DepsAgendador, estado: EstadoAgendador, agora: Date): Promise<void> {
  await deps.presenca?.verificar();
  const atendimento = deps.atendimento ?? criarAtendimento();
  const { rows } = await deps.pool.query('select usuario_id, limite_em from pausas where fim is null');
  const emPausa = new Set<number>(rows.filter((r) => r.limite_em !== null && r.limite_em > agora).map((r) => r.usuario_id as number));
  const abertos = new Set<number>([...rows.map((r) => r.usuario_id as number), ...atendimento.iniciados()]);
  for (const id of emPausa) {
    abertos.delete(id);
    estado.ausentes.delete(id);
  }
  let conectados = deps.tempoReal.usuariosConectados();
  // Reconectou ou não tem mais nada aberto: a contagem recomeça do zero.
  for (const id of estado.ausentes.keys()) {
    if (!abertos.has(id) || conectados.has(id)) estado.ausentes.delete(id);
  }
  for (const id of abertos) {
    // Lido de novo a cada um: encerrar os anteriores leva tempo e este pode ter reconectado.
    conectados = deps.tempoReal.usuariosConectados();
    if (conectados.has(id)) {
      estado.ausentes.delete(id);
      continue;
    }
    const tiques = (estado.ausentes.get(id) ?? 0) + 1;
    if (tiques < TIQUES_PARA_AUSENTE) {
      estado.ausentes.set(id, tiques);
      continue;
    }
    await encerrarTudo({ pool: deps.pool, atendimento, tempoReal: deps.tempoReal, relogio: deps.relogio }, id, agora);
    estado.ausentes.delete(id);
  }
}

// 4. Faxina diária: idempotência de mensagens com mais de 30 dias e sessões vencidas.
async function faxina(deps: DepsAgendador, estado: EstadoAgendador, agora: Date): Promise<void> {
  if (estado.ultimaFaxina && agora.getTime() - estado.ultimaFaxina.getTime() < DIA) return;
  await deps.pool.query('delete from mensagens_vistas where recebida_em < $1', [new Date(agora.getTime() - RETER_MENSAGENS_MS)]);
  await deps.pool.query('delete from sessoes where expira_em <= $1', [agora]);
  estado.ultimaFaxina = agora;
}

// 5. Lead novo esperando há mais que o limite (em minutos de funcionamento da unidade).
async function avisarLeadsParados(deps: DepsAgendador, agora: Date): Promise<void> {
  await deps.pool.query(`update leads set alerta_parado_em = null where alerta_parado_em is not null and estado <> 'novo'`);
  const limite = await limiteParadoMin(deps.pool);
  const rows = await leadsNovosEsperando(deps.pool, agora, { semAlerta: true });
  for (const l of rows) {
    if (!passouDoLimite(l, agora, limite)) continue;
    const quem = l.nome ?? l.telefone ?? 'Lead';
    const texto = `${quem} está esperando contato há mais de ${limite} min úteis (${l.unidade})`;
    // Reivindica o lead: só quem muda alerta_parado_em de nulo cria os avisos (sem duplicar).
    const gravou = await deps.pool.query(
      `with c as (update leads set alerta_parado_em = $2 where id = $1 and alerta_parado_em is null and estado = 'novo' returning id)
       insert into avisos (unidade_id, papel, texto, criado_em)
       select v.u, v.p, $3, $2 from c, (values (null::int, 'gestor'), ($4::int, 'sdr')) as v(u, p)
       returning id`, [l.id, agora, texto, l.unidade_id]);
    if (gravou.rowCount) deps.tempoReal.publicar({ papel: 'gestor', unidadeId: l.unidade_id }, { tipo: 'aviso', texto, leadId: l.id });
  }
}

// 6. Número de WhatsApp da unidade.

/** Telefone de um JID de usuário (`5511...:12@s.whatsapp.net` → dígitos com DDI); LID e outros domínios → null. */
function numeroDoJid(jid: string): string | null {
  const [usuario, dominio] = jid.split('@');
  if (dominio !== 's.whatsapp.net' || !usuario) return null;
  return normalizarTelefone(usuario);
}

/** Estado `open` + `paired` é o único conectado; uma queda só vale depois de 2 tiques seguidos (reconexão passa por `connecting`). */
const TIQUES_PARA_CAIR = 2;

async function conferirSessoes(deps: DepsAgendador, estado: EstadoAgendador, agora: Date): Promise<void> {
  const sessoes = await deps.astra.listarSessoes();
  const porId = new Map(sessoes.map((s) => [s.id, s]));
  const { rows } = await deps.pool.query(`select id, nome, sessao_wa, wa_conectado, wa_numero from unidades where sessao_wa is not null and ativo`);
  for (const u of rows) {
    const s = porId.get(u.sessao_wa);
    const aberto = !!s && s.paired === true && s.state === 'open';
    // Número da sessão aberta (perfil do SDR); quando cai, fica o último visto.
    const numero = aberto ? numeroDoJid(s.jid) : null;
    if (numero && numero !== u.wa_numero) await deps.pool.query('update unidades set wa_numero = $2 where id = $1', [u.id, numero]);
    if (aberto) estado.fora.delete(u.id);
    else estado.fora.set(u.id, (estado.fora.get(u.id) ?? 0) + 1);
    // Só muda o estado confirmado: conectado na hora, desconectado após 2 tiques.
    const conectado = aberto ? true : (estado.fora.get(u.id)! >= TIQUES_PARA_CAIR ? false : u.wa_conectado);
    if (conectado === null) continue;
    if (u.wa_conectado === conectado) continue;
    // Troca atômica: só quem vê o valor antigo grava e avisa (uma vez por queda).
    const r = await deps.pool.query(
      'update unidades set wa_conectado = $2 where id = $1 and wa_conectado is not distinct from $3', [u.id, conectado, u.wa_conectado]);
    if (!r.rowCount) continue;
    if (!conectado && u.wa_conectado === true) {
      const texto = `O número de WhatsApp de ${u.nome} desconectou`;
      await deps.pool.query(`insert into avisos (unidade_id, papel, texto, criado_em) values (null, 'gestor', $1, $2)`, [texto, agora]);
      deps.tempoReal.publicar({ papel: 'gestor' }, { tipo: 'aviso', texto, unidadeId: u.id });
    }
    // Gestores e SDRs da unidade (o topo do discador mostra o estado do número).
    deps.tempoReal.publicar({ papel: 'gestor', unidadeId: u.id }, { tipo: 'wa', unidadeId: u.id, conectado });
  }
}

function logar(deps: DepsAgendador, err: unknown, msg: string): void {
  try {
    if (deps.log) deps.log.error({ err }, msg);
    else console.error(msg, err);
  } catch { /* nunca lança */ }
}

/** Uma passada do agendador. Nunca lança; cada etapa falha sozinha. Ignora se a passada anterior não terminou. */
export async function tique(deps: DepsAgendador): Promise<void> {
  const estado = deps.estado ?? (padrao.get(deps.pool) ?? padrao.set(deps.pool, criarEstado()).get(deps.pool)!);
  if (estado.rodando) return;
  estado.rodando = true;
  try {
    const agora = deps.relogio();
    const etapas: [string, () => Promise<unknown>][] = [
      ['retornos', () => avisarRetornos(deps, estado, agora)],
      ['reconciliação', () => reconciliar(deps, estado)],
      // Rede de segurança do temporizador de cada pausa (serviço parado, temporizador perdido): o fim é o limite.
      ['pausas no limite', () => encerrarPausasVencidas(deps, agora)],
      ['ausentes', () => encerrarAusentes(deps, estado, agora)],
      ['planilha', () => processarFilaPlanilha(deps)],
      ['leads parados', () => avisarLeadsParados(deps, agora)],
      ['sessões', () => conferirSessoes(deps, estado, agora)],
      ['faxina', () => faxina(deps, estado, agora)],
    ];
    for (const [nome, fn] of etapas) {
      try { await fn(); } catch (err) { logar(deps, err, `agendador: falha em ${nome}`); }
    }
  } catch (err) {
    logar(deps, err, 'agendador: falha inesperada');
  } finally {
    estado.rodando = false;
  }
}

/** Roda `tique` a cada 60 s e reconcilia a cada `call-list` nova do motor. `parar()` desfaz tudo. */
export function iniciarAgendador(deps: DepsAgendador): { parar(): void } {
  let parado = false;
  const estado: EstadoAgendador = deps.estado ?? criarEstado(deps.eventos, () => {
    if (parado) return;
    reconciliar(d, estado).catch((err) => logar(deps, err, 'agendador: falha na reconciliação'));
  }, deps.relogio);
  const d: DepsAgendador = { ...deps, estado };
  const timer = setInterval(() => { void tique(d); }, INTERVALO_MS);
  timer.unref();
  return {
    parar() {
      parado = true;
      clearInterval(timer);
      estado.parar();
    },
  };
}
