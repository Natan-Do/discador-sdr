import { EventEmitter } from 'node:events';
import type { AssinaturaAstra } from './porta.js';

const ESPERA_INICIAL_MS = 1_000;
const ESPERA_MAXIMA_MS = 30_000;

/**
 * Assina o fluxo de eventos (SSE) do AstraCalls. Cada evento sai com o nome do seu `type`
 * (call-status, call-ended, incoming, incoming-claimed, call-list, session-qr, auth-state,
 * session-list); `conectado`/`desconectado` marcam o ciclo da conexão, que se refaz sozinha
 * com espera de 1 s dobrando até 30 s (zera após uma conexão bem-sucedida).
 */
export function assinarEventos(url: string, chave: string): AssinaturaAstra {
  const base = url.replace(/\/+$/, '');
  const emissor = new EventEmitter();
  const controle = new AbortController();
  let fechado = false;
  let espera = ESPERA_INICIAL_MS;
  let temporizador: NodeJS.Timeout | null = null;

  function despachar(texto: string) {
    let dado: unknown;
    try {
      dado = JSON.parse(texto);
    } catch {
      return; // payload que não é JSON: ignora
    }
    const tipo = (dado as { type?: unknown } | null)?.type;
    // Nomes reservados do EventEmitter não podem vir do motor.
    if (typeof tipo !== 'string' || !tipo || tipo === 'error') return;
    try {
      emissor.emit(tipo, dado);
    } catch {
      // um ouvinte que lança não pode derrubar a conexão com o motor
    }
  }

  /** Lê o corpo SSE: linhas `data:` acumulam e a linha em branco fecha o evento. */
  async function ler(corpo: ReadableStream<Uint8Array>) {
    const decodificador = new TextDecoder();
    const leitor = corpo.getReader();
    let resto = '';
    let dados: string[] = [];
    const linha = (l: string) => {
      if (l === '') {
        if (dados.length) despachar(dados.join('\n'));
        dados = [];
      } else if (l.startsWith('data:')) {
        const v = l.slice(5);
        dados.push(v.startsWith(' ') ? v.slice(1) : v);
      } // `:` (keepalive), event:, id:, retry: -> ignorados
    };
    for (;;) {
      const { done, value } = await leitor.read();
      if (done) break;
      resto += decodificador.decode(value, { stream: true });
      let i: number;
      while ((i = resto.search(/\r\n|\n|\r/)) >= 0) {
        const quebra = resto[i] === '\r' && resto[i + 1] === '\n' ? 2 : 1;
        // "\r" no fim do pedaço pode ser o começo de "\r\n": espera mais dados
        if (resto[i] === '\r' && i + 1 === resto.length) break;
        linha(resto.slice(0, i));
        resto = resto.slice(i + quebra);
      }
    }
  }

  async function conectar() {
    if (fechado) return;
    let conectou = false;
    try {
      const res = await fetch(`${base}/api/events?clientId=ligar-servidor`, {
        headers: { 'X-API-Key': chave, Accept: 'text/event-stream' },
        signal: controle.signal,
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      }
      conectou = true;
      espera = ESPERA_INICIAL_MS;
      emissor.emit('conectado', {});
      await ler(res.body);
    } catch {
      // queda ou erro de conexão: segue para o reagendamento
    }
    if (conectou && !fechado) emissor.emit('desconectado', {});
    if (fechado) return;
    temporizador = setTimeout(() => {
      temporizador = null;
      void conectar();
    }, espera);
    espera = Math.min(espera * 2, ESPERA_MAXIMA_MS);
  }

  void conectar();

  return {
    on(evento, ouvinte) {
      return emissor.on(evento, ouvinte);
    },
    off(evento, ouvinte) {
      return emissor.off(evento, ouvinte);
    },
    fechar() {
      if (fechado) return;
      fechado = true;
      if (temporizador) clearTimeout(temporizador);
      controle.abort();
    },
  };
}
