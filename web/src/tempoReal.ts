import { api } from './api';

type Ouvinte = (dados: any) => void;

/**
 * Id desta aba (muda a cada carga da página). Vai no fluxo de eventos e no "Começar atendimento": assim o
 * servidor sabe se há aba aberta onde o atendimento foi começado (situação no painel do gestor).
 */
export const ABA = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/**
 * Eventos do servidor (`GET /api/eventos`, SSE). Cada mensagem é `{tipo, ...}`; `ouvir(tipo, fn)`
 * entrega as do tipo. Tipos locais: `aberto` (conectou ou reconectou) e `caiu` (perdeu a conexão).
 * Reconecta sozinho: o EventSource tenta de novo nas quedas de rede; quando desiste (ex.: 401/502),
 * confere a sessão e reabre com espera crescente.
 */
const ouvintes = new Map<string, Set<Ouvinte>>();
let fonte: EventSource | null = null;
let ativo = false;
let espera = 1000;
let relogio: ReturnType<typeof setTimeout> | null = null;

function emitir(tipo: string, dados: unknown): void {
  for (const fn of ouvintes.get(tipo) ?? []) {
    try {
      fn(dados);
    } catch (e) {
      console.error(e);
    }
  }
}

function conectar(): void {
  if (!ativo || fonte) return;
  const f = new EventSource(`/api/eventos?aba=${ABA}`);
  fonte = f;
  f.onopen = () => {
    espera = 1000;
    emitir('aberto', null);
  };
  f.onmessage = (ev) => {
    let d: unknown;
    try {
      d = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!d || typeof d !== 'object' || typeof (d as { tipo?: unknown }).tipo !== 'string') return;
    // Pulso do servidor (só às abas do SDR): responder mostra que a aba está viva. É um evento de rede, que o
    // navegador entrega na hora mesmo com a aba em segundo plano (temporizadores ali atrasam).
    if ((d as { tipo: string }).tipo === 'pulso') {
      api('POST', '/api/presenca/pulso', { aba: ABA }).catch(() => undefined);
      return;
    }
    emitir((d as { tipo: string }).tipo, d);
  };
  f.onerror = () => {
    emitir('caiu', null);
    if (f.readyState !== EventSource.CLOSED) return; // o próprio EventSource tenta de novo
    f.close();
    if (fonte === f) fonte = null;
    agendar();
  };
}

function agendar(): void {
  if (!ativo || relogio) return;
  relogio = setTimeout(() => {
    relogio = null;
    // 401 aqui leva ao login (api); erro de rede tenta de novo mais tarde.
    api('GET', '/api/eu').then(conectar, () => agendar());
  }, espera);
  espera = Math.min(espera * 2, 30_000);
}

/** Abre a conexão (depois do login). */
export function ligarTempoReal(): void {
  ativo = true;
  conectar();
}

/** Fecha a conexão (ao sair). */
export function desligarTempoReal(): void {
  ativo = false;
  if (relogio) clearTimeout(relogio);
  relogio = null;
  fonte?.close();
  fonte = null;
}

/** Assina um tipo de evento; devolve a função que cancela. */
export function ouvir(tipo: string, fn: Ouvinte): () => void {
  let s = ouvintes.get(tipo);
  if (!s) {
    s = new Set();
    ouvintes.set(tipo, s);
  }
  const conjunto = s;
  conjunto.add(fn);
  return () => {
    conjunto.delete(fn);
  };
}
