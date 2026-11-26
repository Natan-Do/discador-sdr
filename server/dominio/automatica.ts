/** Regras da discagem automática: se e quando cada lead fica liberado e qual é o próximo. */
import { ordenarFila, type ItemFila } from './fila.js';
import { ajustarParaAbertura, type Horario } from './horario.js';

/** Espera depois da mensagem de um lead novo. */
export const ESPERA_NOVO_MS = 5 * 60_000;
/** Espera para tentar de novo depois de uma falha técnica. */
export const ESPERA_FALHA_MS = 5 * 60_000;
/** Ligações seguidas sem resposta (a 1ª e as 3 novas tentativas) depois das quais o lead sai da discagem automática. */
/** Ligações seguidas sem resposta (a 1ª e as 3 novas tentativas) depois das quais o lead sai da discagem automática. */
export const MAX_NAO_ATENDIDAS = 4;

export type TipoAutomatica = 'recebida' | 'retorno' | 'novo' | 'tentativa';

export type ItemAutomatica = Omit<ItemFila, 'ultimaMensagemEm'> & {
  /** Coluna crua: `null` = lead avulso, nunca mandou mensagem (não usar `entradaEm` no lugar). */
  ultimaMensagemEm: Date | null;
  tentativas: number;
  /** Ligações seguidas sem resposta (zera com conversa, retorno agendado ou chamada perdida do lead). */
  naoAtendidas: number;
  temTelefone: boolean;
  duplicado: boolean;
  /** Chamada recebida e não atendida que ainda espera retorno. */
  retornoRecebidaEm: Date | null;
  autoAdiadoAte: Date | null;
  autoDesligado: boolean;
};

type Liberacao = { tipo: TipoAutomatica; liberadoEm: Date };
type Candidato = { item: ItemAutomatica; base: Date } & Liberacao;

function regra(i: ItemAutomatica, maxNaoAtendidas: number): { tipo: TipoAutomatica; base: Date } | null {
  // Qualquer trava vale: a do próprio SDR significa ligação dele ainda pendente.
  if (i.estado === 'marcou' || i.estado === 'perdido' || !i.temTelefone || i.duplicado || i.travadoPor !== null) return null;
  // Quem ligou demonstrou interesse: ignora a sequência sem resposta e o desligamento por falha.
  if (i.retornoRecebidaEm) return { tipo: 'recebida', base: i.retornoRecebidaEm };
  if (i.autoDesligado) return null;
  if (i.estado === 'aguardando_retorno' && i.proximoContato) return { tipo: 'retorno', base: i.proximoContato };
  if (i.estado === 'novo' && i.ultimaMensagemEm) {
    return { tipo: 'novo', base: new Date(i.ultimaMensagemEm.getTime() + ESPERA_NOVO_MS) };
  }
  if (i.estado === 'em_contato' && i.proximoContato && i.naoAtendidas < maxNaoAtendidas) {
    return { tipo: 'tentativa', base: i.proximoContato };
  }
  return null;
}

function calcular(i: ItemAutomatica, maxNaoAtendidas: number, h: Horario): (Liberacao & { base: Date }) | null {
  const r = regra(i, maxNaoAtendidas);
  if (!r) return null;
  const adiada = i.autoAdiadoAte && i.autoAdiadoAte > r.base ? i.autoAdiadoAte : r.base;
  return { tipo: r.tipo, base: r.base, liberadoEm: ajustarParaAbertura(adiada, h) };
}

/** Quando o lead pode ser discado sozinho, ou `null` se ele não entra na discagem automática. */
export function liberacao(i: ItemAutomatica, maxNaoAtendidas: number, h: Horario): Liberacao | null {
  const c = calcular(i, maxNaoAtendidas, h);
  return c && { tipo: c.tipo, liberadoEm: c.liberadoEm };
}

function candidatos(itens: ItemAutomatica[], maxNaoAtendidas: number, h: Horario): Candidato[] {
  return itens.flatMap((item) => {
    const c = calcular(item, maxNaoAtendidas, h);
    return c ? [{ item, ...c }] : [];
  });
}

const PRIORIDADE: Record<TipoAutomatica, number> = { recebida: 0, retorno: 1, novo: 2, tentativa: 3 };

/** Desempate determinístico: tipo, data base (sem adiamento nem horário) e id. */
const porTipoBaseId = (a: Candidato, b: Candidato) =>
  PRIORIDADE[a.tipo] - PRIORIDADE[b.tipo] || a.base.getTime() - b.base.getTime() || a.item.id - b.item.id;

const porLiberacao = (a: Candidato, b: Candidato) => a.liberadoEm.getTime() - b.liberadoEm.getTime() || porTipoBaseId(a, b);

/**
 * Já liberados: chamadas perdidas (liberadas há mais tempo primeiro) e depois a ordem da fila manual
 * (`ordenarFila`). A entrada vai pré-ordenada por tipo, data base e id: como o sort é estável, os empates
 * da fila saem sempre na mesma ordem. O retorno agendado vem do estado, nunca da flag do chamador.
 */
function ordenar(todos: Candidato[], agora: Date): Candidato[] {
  const liberados = todos.filter((c) => c.liberadoEm <= agora);
  const recebidas = liberados.filter((c) => c.tipo === 'recebida').sort(porLiberacao);
  const demais = liberados.filter((c) => c.tipo !== 'recebida').sort(porTipoBaseId);
  const porId = new Map(demais.map((c) => [c.item.id, c]));
  const fila = ordenarFila(
    demais.map(({ item }): ItemFila => ({
      id: item.id,
      estado: item.estado,
      entradaEm: item.entradaEm,
      ultimaMensagemEm: item.ultimaMensagemEm ?? item.entradaEm,
      proximoContato: item.proximoContato,
      travadoPor: item.travadoPor,
      retornoAgendado: item.estado === 'aguardando_retorno',
    })),
    agora,
    0, // nenhum liberado está travado
  );
  return [...recebidas, ...fila.map((i) => porId.get(i.id)!)];
}

/** Ids dos leads já liberados, na ordem em que devem ser discados. */
export function ordenarLiberados(itens: ItemAutomatica[], agora: Date, maxNaoAtendidas: number, h: Horario): number[] {
  return ordenar(candidatos(itens, maxNaoAtendidas, h), agora).map((c) => c.item.id);
}

/**
 * O próximo a discar; se ninguém está liberado, o que será liberado primeiro (para a tela saber quando voltar;
 * empate na liberação: tipo, data base e id).
 */
export function proximaAutomatica(
  itens: ItemAutomatica[], agora: Date, maxNaoAtendidas: number, h: Horario,
): ({ id: number } & Liberacao) | null {
  const todos = candidatos(itens, maxNaoAtendidas, h);
  const escolhido = ordenar(todos, agora)[0] ?? todos.filter((c) => c.liberadoEm > agora).sort(porLiberacao)[0];
  return escolhido ? { id: escolhido.item.id, tipo: escolhido.tipo, liberadoEm: escolhido.liberadoEm } : null;
}
