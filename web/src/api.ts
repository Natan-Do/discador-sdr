/** Erro de uma chamada à API: `status` HTTP (0 = sem conexão), mensagem do servidor e o corpo inteiro. */
export class ErroApi extends Error {
  constructor(public status: number, message: string, public corpo: Record<string, unknown> = {}) {
    super(message);
  }
}

let aoDeslogar: (() => void) | null = null;

/** Registra quem volta para o login quando o servidor responde 401. */
export function quandoDeslogar(fn: (() => void) | null): void {
  aoDeslogar = fn;
}

export type Metodo = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/**
 * Chamada JSON à API (mesma origem, com cookie). Todo método ≠ GET manda `content-type: application/json`
 * e um corpo JSON (`{}` quando não há dados: o servidor recusa corpo vazio). 401 → volta ao login.
 */
export async function api<T>(metodo: Metodo, caminho: string, corpo?: unknown): Promise<T> {
  const init: RequestInit = { method: metodo, credentials: 'same-origin', headers: { accept: 'application/json' } };
  if (metodo !== 'GET') {
    init.headers = { accept: 'application/json', 'content-type': 'application/json' };
    init.body = JSON.stringify(corpo ?? {});
  }
  let r: Response;
  try {
    r = await fetch(caminho, init);
  } catch {
    throw new ErroApi(0, 'Sem conexão com o servidor. Confira a internet e tente de novo.');
  }
  const dados = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  if (r.status === 401 && caminho !== '/api/entrar') aoDeslogar?.();
  if (!r.ok) {
    const msg = typeof dados?.erro === 'string' ? dados.erro : `Erro ${r.status}`;
    throw new ErroApi(r.status, msg, dados ?? {});
  }
  return dados as T;
}

export const mensagemDe = (e: unknown): string => (e instanceof Error ? e.message : 'Erro inesperado');

// ----- Tipos das respostas usadas pelo front -----

export type UnidadeEu = { id: number; nome: string; waConectado: boolean };
/** `fotoEm`: versão da foto do perfil (null sem foto; ausente na resposta do login). */
export type Usuario = {
  id: number; nome: string; login: string; papel: 'gestor' | 'sdr'; unidadeId: number | null; unidade?: UnidadeEu | null;
  fotoEm?: string | null;
};

/** Números do perfil (só do próprio usuário). */
export type NumerosPerfil = { ligacoes: number; atendidas: number; segundosFalados: number; marcadas: number };
/** `GET /api/eu/perfil`. `pausas` só para o SDR. */
export type PerfilUsuario = {
  id: number; nome: string; login: string; papel: 'gestor' | 'sdr'; fotoEm: string | null;
  unidade: { id: number; nome: string; waConectado: boolean; waNumero: string | null; horario: Record<string, { abre: string; fecha: string } | null> } | null;
  ligacoes: { hoje: NumerosPerfil; semana: NumerosPerfil };
  pausas: {
    saldo: { almoco: number; banheiro: number; almocoMin: number; banheiroMin: number };
    hoje: { id: number; motivoTexto: string; inicio: string; fim: string | null; segundos: number; aberta: boolean; liberada: boolean }[];
  } | null;
};

export type ItemFila = {
  id: number; nome: string | null; telefoneFormatado: string | null; estado: string; tentativas: number;
  selo: boolean; proximoContato: string | null; origem: string; entradaEm: string | null;
  /** Quando a ligação automática chega a este lead (`ordem`: posição entre os liberados); null = só manual. */
  automatica: AutomaticaItem | null;
} & Duplicado;

/**
 * Lead que é o mesmo contato de outro: `duplicadoDe` (número do outro lead) só vem quando o usuário pode vê-lo;
 * `duplicadoUnidade` é a unidade do outro lead quando ela é outra.
 */
export type Duplicado = { duplicado: boolean; duplicadoDe: number | null; duplicadoUnidade: string | null };

/** "Duplicado de #12" ou "Duplicado (lead de Santo André)". */
export function textoDuplicado(d: Duplicado): string {
  if (d.duplicadoDe !== null) return `Duplicado de #${d.duplicadoDe}${d.duplicadoUnidade ? ` (${d.duplicadoUnidade})` : ''}`;
  return `Duplicado (lead de ${d.duplicadoUnidade ?? 'outra unidade'})`;
}

export type EstadoLigacao = 'chamando' | 'em_ligacao' | 'encerrada';

export type Ligacao = {
  id: number; direcao: 'saida' | 'entrada'; callId: string | null;
  lead: { id: number; nome: string | null; telefoneFormatado: string | null };
  estado: EstadoLigacao; iniciadaEm: string; atendidaEm: string | null; encerradaEm: string | null;
  fimMotivo: string | null; atendida: boolean;
};

export type Lead = {
  id: number; nome: string | null; telefoneFormatado: string | null; origem: string; estado: string;
  tentativas: number; selo: boolean; unidadeId: number; unidadeNome: string; telefonePendente: boolean;
  travadoPor: number | null; entradaEm: string | null; primeiraMensagem: string | null;
  proximoContato: string | null; dataAvaliacao: string | null;
  historico: { id: number; quando: string; tipo: string; texto: string; usuarioNome: string | null }[];
} & Duplicado;

export type Efeito = 'marcou' | 'reagendar' | 'pedir_retorno' | 'perder' | 'manter' | 'reabrir';
export type Motivo = { id: number; nome: string; marcou: boolean; efeito: Efeito; exigeAtendida: boolean };



export type Numeros = {
  ligacoes: number; atendidas: number; taxaAtendimento: number; segundosFalados: number; mediaSegundosAtendida: number;
  marcadas: number; conversao: number; leadsNovos: number; naFilaAgora: number; leadsParados: number;
  segundosPausado: number;
};
/** `GET /api/painel/sdrs` (gestor): situação agora de cada SDR. `pausa.segundos`: duração pelo relógio do servidor. */
export type SituacaoSdr = {
  id: number; nome: string; unidade: string | null; situacao: 'disponivel' | 'em_ligacao' | 'resultado' | 'pausado' | 'fora';
  pausa: { motivoTexto: string; desde: string; segundos: number; limiteEm: string | null; restante: number | null } | null;
  /** Segundos de pausa que restam hoje a cada motivo. */
  saldoPausa: { almoco: number; banheiro: number };
  /** Ausência aberta: `fechou` (fechou o discador sem sair: alerta) ou `saiu` (botão Sair), desde quando. */
  ausente: { motivo: 'fechou' | 'saiu'; desde: string } | null;
};
/** `GET /api/painel/ausencias` (gestor): histórico de ausências no período. `segundos`: até o fim (ou até agora). */
export type ItemAusencia = {
  id: number; sdrId: number; sdrNome: string; unidade: string; motivo: 'fechou' | 'saiu';
  inicio: string; fim: string | null; fimPor: 'voltou' | 'expediente' | null; segundos: number; situacao: string;
};
export type Painel = {
  totais: Numeros;
  porSdr: (Numeros & { id: number; nome: string; unidadeId: number | null; unidade: string | null })[];
  porUnidade: (Numeros & { id: number; nome: string })[];
  motivosPerda: { motivo: string; qtd: number }[];
  porDia: { dia: string; ligacoes: number; marcadas: number }[];
  alertaParadoMin: number;
};

export type ItemLigacao = {
  id: number; leadId: number; leadNome: string | null; telefone: string | null; sdrId: number; sdrNome: string;
  unidadeId: number; unidade: string; direcao: string; iniciadaEm: string; atendidaEm: string | null;
  duracaoSegundos: number | null; motivo: string | null; marcou: boolean | null; observacao: string | null;
  pendente: boolean; telefoneFormatado: string | null; corrigidoEm: string | null;
  emAndamento: boolean; encerradaEm: string | null; fimMotivo: string | null; motivoId: number | null; retornoEm: string | null;
};
export type PaginaLigacoes = { itens: ItemLigacao[]; pagina: number; porPagina: number; total: number };

export type Horario = Record<string, { abre: string; fecha: string }>;
export type Unidade = {
  id: number; nome: string; slug: string; ativo: boolean; conectado: boolean; sessaoWa: string | null;
  frases: string[]; horario: Horario;
};
export type EstadoWa = { unidadeId: number; nome: string; slug: string; sessao: string | null; estado: string; conectado: boolean };
export type UsuarioGestor = { id: number; nome: string; login: string; papel: 'gestor' | 'sdr'; unidadeId: number | null; ativo: boolean };
export type MotivoGestor = { id: number; nome: string; marcou: boolean; efeito: Efeito; exigeAtendida: boolean; ordem: number; ativo: boolean; sistema: boolean };
export type PlanilhaConfig = { configurada: boolean; clientEmail: string | null; planilhaId: string | null; aba: string | null };
export type ItemFilaPlanilha = {
  leadId: number; nome: string | null; telefone: string | null; telefoneFormatado: string | null;
  desde: string; tentativas: number; proximaEm: string; erro: string | null;
};

export type Recebida = { callId: string; lead: { id: number; nome: string | null; telefoneFormatado: string | null }; unidadeId: number };
export type ConfigGestor = {
  nova_tentativa_1_min: number | null; nova_tentativa_2_min: number | null; nova_tentativa_3_min: number | null;
  selo_tentativas: number | null; alerta_lead_parado_min: number | null;
  pausa_almoco_min: number | null; pausa_banheiro_min: number | null;
};
/** `POST /api/painel/sdrs/:id/liberar-pausa`: o código aparece só nesta resposta. */
export type CodigoPausa = { codigo: string; expiraEm: string; sdr: { id: number; nome: string } };

// Ligação automática e atendimento (definidos junto da lógica da tela, que é testada sem o navegador).
export type { Bloqueio, EstadoAtendimento, ProximaAutomatica, SaldoPausa, SituacaoAutomatica, TipoAutomatica } from './automatica';
import type { AutomaticaItem } from './perfil';
export type { AutomaticaItem };
