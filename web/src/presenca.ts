/** Regras da tela para o alerta de SDR fora do discador (sem React: testadas à parte). */

const FUSO = 'America/Sao_Paulo';
const fmtHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
const hora = (iso: string) => fmtHora.format(new Date(iso));

/** Alerta como o servidor manda (`GET /api/presenca/alertas` e evento `ausencia` com `acao: 'abriu'`). */
export type AlertaAusencia = {
  id: number; usuarioId: number; nome: string; unidadeId: number; unidade: string;
  inicio: string; alertaEm: string; situacao: string; fim: string | null; fimPor: 'voltou' | 'expediente' | null;
  cientes: string[];
};

export type EventoAusencia =
  | { acao: 'abriu'; alerta: AlertaAusencia }
  | { acao: 'voltou' | 'expediente'; id: number; usuarioId: number; fim: string; segundos: number }
  | { acao: 'ciente'; id: number; gestorId: number; gestorNome: string };

/** "40 s", "12 min", "1 h 05 min". */
export function duracaoFora(segundos: number): string {
  const s = Math.max(0, Math.round(segundos));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

/**
 * A lista de alertas abertos na tela deste gestor depois de um evento. `novo`: alerta que acabou de chegar (som e
 * notificação); `voltou`: quem voltou (aviso curto na tela). Ciente deste gestor tira da lista; de outro, só anota.
 */
export function aplicarEventoAusencia(lista: AlertaAusencia[], ev: EventoAusencia, euId: number): {
  lista: AlertaAusencia[]; novo: AlertaAusencia | null; voltou: { nome: string; segundos: number } | null;
} {
  switch (ev.acao) {
    case 'abriu':
      if (lista.some((a) => a.id === ev.alerta.id)) return { lista, novo: null, voltou: null };
      return { lista: [...lista, ev.alerta], novo: ev.alerta, voltou: null };
    case 'voltou': {
      const a = lista.find((x) => x.id === ev.id);
      return { lista: lista.filter((x) => x.id !== ev.id), novo: null, voltou: a ? { nome: a.nome, segundos: ev.segundos } : null };
    }
    case 'expediente':
      return { lista: lista.map((a) => (a.id === ev.id ? { ...a, fim: ev.fim, fimPor: 'expediente' as const } : a)), novo: null, voltou: null };
    case 'ciente':
      if (ev.gestorId === euId) return { lista: lista.filter((a) => a.id !== ev.id), novo: null, voltou: null };
      return {
        lista: lista.map((a) => (a.id === ev.id && !a.cientes.includes(ev.gestorNome) ? { ...a, cientes: [...a.cientes, ev.gestorNome] } : a)),
        novo: null, voltou: null,
      };
    default:
      return { lista, novo: null, voltou: null };
  }
}

/** "Fora desde 14:02 (há 3 min)" ou, sem volta até o fechamento, "Não voltou até o fim do expediente (...)". */
export function textoFora(a: AlertaAusencia, agora: number): string {
  if (a.fimPor === 'expediente' && a.fim) {
    return `Não voltou até o fim do expediente (fora desde ${hora(a.inicio)}, ${duracaoFora((Date.parse(a.fim) - Date.parse(a.inicio)) / 1000)})`;
  }
  return `Fora desde ${hora(a.inicio)} (há ${duracaoFora((agora - Date.parse(a.inicio)) / 1000)})`;
}

/** Título e texto da notificação do sistema (discador do gestor em segundo plano). */
export function notificacaoAusencia(a: AlertaAusencia): { titulo: string; corpo: string } {
  return {
    titulo: `${a.nome} está fora do discador`,
    corpo: `${a.unidade} · fechou sem sair às ${hora(a.inicio)}. ${a.situacao}.`,
  };
}

/** Notificação do sistema só com a aba escondida (com ela à vista basta a janela e o som) e permissão dada. */
export function deveNotificar(abaEscondida: boolean, permissao: string | null): boolean {
  return abaEscondida && permissao === 'granted';
}

/**
 * O navegador pede confirmação ao fechar ou recarregar: SDR com atendimento começado nesta aba, ou qualquer um com
 * ligação em andamento (fechar no meio derruba o áudio).
 */
export function confirmarAoFechar(s: { sdr: boolean; atendimentoAqui: boolean; ligacaoAtiva: boolean }): boolean {
  return s.ligacaoAtiva || (s.sdr && s.atendimentoAqui);
}
