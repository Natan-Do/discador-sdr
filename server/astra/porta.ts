/** Sessão (número de WhatsApp) do motor, só com o que o discador usa. */
export interface SessaoAstra {
  id: string;
  state: string;
  paired: boolean;
  jid: string;
}

/** Porta para o motor de WhatsApp (AstraCalls). */
export interface AstraPorta {
  /** `telefone` = dígitos canônicos como o WhatsApp registrou (pode ter ou não o nono dígito). */
  checarNumero(sessao: string, tel: string): Promise<{ existe: boolean; telefone: string | null }>;
  /** Telefone real de um número/LID; `null` se o motor não resolver (nunca devolve os dígitos do LID). */
  resolverTelefone(sessao: string, jidOuLid: string): Promise<string | null>;
  ligar(sessao: string, tel: string, clienteId: string): Promise<{ callId: string }>;
  enviarSdp(sessao: string, callId: string, sdpOferta: string, clienteId: string): Promise<string>;
  desligar(sessao: string, callId: string, clienteId: string): Promise<void>;
  atender(sessao: string, callId: string, clienteId: string): Promise<void>;
  recusar(sessao: string, callId: string, clienteId: string): Promise<void>;
  criarSessao(nome: string): Promise<string>;
  parear(sessao: string): Promise<void>;
  desconectar(sessao: string): Promise<void>;
  configurarWebhook(sessao: string, url: string, segredo: string): Promise<void>;
  listarSessoes(): Promise<SessaoAstra[]>;
}

/** Emissor dos eventos do motor. */
export interface EmissorAstra {
  on(evento: string, ouvinte: (dados: any) => void): unknown;
  off(evento: string, ouvinte: (dados: any) => void): unknown;
}

/** Assinatura do fluxo de eventos: um emissor que também sabe se encerrar. */
export interface AssinaturaAstra extends EmissorAstra {
  /** Para para sempre (aborta a conexão e não reconecta). */
  fechar(): void;
}

/** Erro devolvido pelo motor; `status` é o código HTTP. */
export class ErroAstra extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ErroAstra';
    this.status = status;
  }
}
