import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import type { Pool } from './db/pool.js';
import type { Relogio } from './relogio.js';
import { exigirUsuario } from './auth/guarda.js';
import { COOKIE_SESSAO, hashToken, sessaoPorHash } from './auth/sessao.js';

/**
 * Quem recebe: casa com qualquer campo dado (gestor só quando `papel: 'gestor'` está no alvo). `soUnidade`
 * restringe o `papel: 'gestor'`: o gestor ligado a uma unidade só recebe se for esta (o sem unidade recebe sempre).
 */
export type AlvoEvento = { usuarioId?: number; unidadeId?: number; papel?: 'gestor'; soUnidade?: number };
/** Tipos em uso: `fila`, `ligacao`, `recebida`, `aviso`, `wa`, `atendimento`, `situacao-sdr`, `ausencia`, `pulso`. */
export type EventoTempoReal = { tipo: string; [k: string]: unknown };

/**
 * Um fluxo de eventos abriu ou fechou (não avisa os que o próprio servidor fecha ao desligar). `vistoEm`: até quando
 * a aba esteve viva (ao fechar, o último pulso se ele já estava atrasado: a conexão morta só cai no TCP muito depois).
 */
export type MudancaConexao = { usuarioId: number; papel: 'gestor' | 'sdr'; tipo: 'abriu' | 'fechou'; vistoEm: Date };

export interface TempoReal {
  publicar(alvo: AlvoEvento, evento: EventoTempoReal): void;
  /** Número de conexões abertas (diagnóstico/testes). */
  conexoes(): number;
  /** Ids dos usuários com ao menos um fluxo aberto. */
  usuariosConectados(): Set<number>;
  /** Abas (id dado em `?aba=`) dos fluxos abertos do usuário. */
  abasDe(usuarioId: number): string[];
  /** Ouve aberturas e fechamentos de fluxos; devolve a função que cancela. */
  observar(fn: (m: MudancaConexao) => void): () => void;
  /** A aba respondeu ao pulso (`aba` null: todos os fluxos do usuário). */
  pulsou(usuarioId: number, aba: string | null): void;
  /**
   * Até quando os fluxos abertos do usuário mostram que ele está aqui: `agora` se algum ainda não respondeu a
   * nenhum pulso (tela antiga, ou recém-aberta: vale o TCP); senão o pulso mais recente; null sem fluxo aberto.
   */
  vistoPelasConexoes(usuarioId: number): Date | null;
  /** Fecha os fluxos do usuário (desativado, papel/unidade trocados, senha nova), exceto os da sessão `manterSessao` (hash do token). */
  encerrarUsuario(usuarioId: number, manterSessao?: string): void;
  /** Fecha os fluxos de uma sessão (hash do token), ex.: ao sair. */
  encerrarSessao(tokenHash: string): void;
}

declare module 'fastify' {
  interface FastifyInstance {
    tempoReal: TempoReal;
  }
}

type Conexao = {
  usuarioId: number; unidadeId: number | null; papel: 'gestor' | 'sdr'; tokenHash: string; res: ServerResponse; conferindo: boolean;
  aba: string | null;
  /** Última resposta da aba ao pulso; null enquanto nenhuma chegou. */
  pulsoEm: Date | null;
};

/** Id de aba do navegador (gerado pela tela a cada carga da página); qualquer outra coisa é ignorada. */
export const lerAba = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v) ? v : null);

export const KEEPALIVE_MS = 25_000;
/**
 * Pulso das abas do SDR: o servidor manda `{tipo: 'pulso'}` e a aba responde em `POST /api/presenca/pulso`. Uma
 * conexão que morreu sem fechar (computador desligado, sem internet) só cai no TCP depois de muitos minutos; o
 * pulso que para de chegar mostra a ausência em segundos. Evento (não temporizador) na aba: o navegador não
 * atrasa eventos de rede em aba de fundo como atrasa os temporizadores.
 */
export const PULSO_MS = 10_000;

function casa(c: Conexao, alvo: AlvoEvento): boolean {
  return (alvo.usuarioId !== undefined && alvo.usuarioId === c.usuarioId)
    // Por unidade só SDRs: gestor (mesmo com unidade) recebe apenas alvos com papel 'gestor' ou seu id.
    || (alvo.unidadeId !== undefined && c.papel !== 'gestor' && c.unidadeId !== null && alvo.unidadeId === c.unidadeId)
    || (alvo.papel === 'gestor' && c.papel === 'gestor'
      && (alvo.soUnidade === undefined || c.unidadeId === null || c.unidadeId === alvo.soUnidade));
}

/**
 * Hub em memória de eventos servidor→navegador, um por app (não é singleton global).
 * Registra `GET /api/eventos` (SSE do usuário logado) e decora `app.tempoReal`.
 * A identidade de cada fluxo é a da sessão quando ele abriu; a cada keepalive a sessão é conferida de novo
 * no banco e o fluxo fecha se ela acabou ou se o papel/unidade do usuário mudou (o navegador reconecta e
 * passa pela guarda de novo).
 */
export function registrarTempoReal(
  app: FastifyInstance, deps: { pool: Pool; relogio: Relogio }, opcoes: { keepaliveMs?: number; pulsoMs?: number } = {},
): TempoReal {
  const abertas = new Set<Conexao>();
  const intervalo = opcoes.keepaliveMs ?? KEEPALIVE_MS;
  const pulso = opcoes.pulsoMs ?? PULSO_MS;
  const observadores = new Set<(m: MudancaConexao) => void>();
  let desligando = false;
  const avisar = (m: MudancaConexao) => {
    if (desligando) return;
    for (const fn of observadores) {
      try {
        fn(m);
      } catch (err) {
        app.log.error({ err }, 'falha num observador de conexões');
      }
    }
  };

  const fecharSe = (pred: (c: Conexao) => boolean) => {
    for (const c of [...abertas]) {
      if (!pred(c)) continue;
      abertas.delete(c);
      if (!c.res.writableEnded) c.res.end();
    }
  };

  const hub: TempoReal = {
    publicar(alvo, evento) {
      const linha = `data: ${JSON.stringify(evento)}\n\n`;
      for (const c of abertas) {
        if (casa(c, alvo) && !c.res.writableEnded) c.res.write(linha);
      }
    },
    conexoes: () => abertas.size,
    usuariosConectados: () => new Set([...abertas].map((c) => c.usuarioId)),
    abasDe: (usuarioId) => [...abertas].flatMap((c) => (c.usuarioId === usuarioId && c.aba ? [c.aba] : [])),
    observar(fn) {
      observadores.add(fn);
      return () => { observadores.delete(fn); };
    },
    pulsou(usuarioId, aba) {
      const agora = deps.relogio();
      for (const c of abertas) if (c.usuarioId === usuarioId && (aba === null || c.aba === aba)) c.pulsoEm = agora;
    },
    vistoPelasConexoes(usuarioId) {
      let visto: Date | null = null;
      for (const c of abertas) {
        if (c.usuarioId !== usuarioId) continue;
        if (c.pulsoEm === null) return deps.relogio();
        if (!visto || c.pulsoEm > visto) visto = c.pulsoEm;
      }
      return visto;
    },
    encerrarUsuario(usuarioId, manterSessao) {
      fecharSe((c) => c.usuarioId === usuarioId && c.tokenHash !== manterSessao);
    },
    encerrarSessao(tokenHash) {
      fecharSe((c) => c.tokenHash === tokenHash);
    },
  };
  app.decorate('tempoReal', hub);

  async function conferir(c: Conexao): Promise<void> {
    if (c.conferindo || !abertas.has(c)) return;
    c.conferindo = true;
    try {
      const s = await sessaoPorHash(deps.pool, c.tokenHash, deps.relogio());
      const valida = !!s && s.usuario.id === c.usuarioId && s.usuario.papel === c.papel && s.usuario.unidadeId === c.unidadeId;
      if (!valida) fecharSe((x) => x === c);
    } catch (err) {
      app.log.warn({ err }, 'falha ao conferir a sessão do fluxo de eventos'); // banco fora: tenta no próximo keepalive
    } finally {
      c.conferindo = false;
    }
  }

  app.get('/api/eventos', async (req, reply) => {
    const u = exigirUsuario(req);
    const token = req.cookies[COOKIE_SESSAO] ?? '';
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(':\n\n');
    const c: Conexao = { usuarioId: u.id, unidadeId: u.unidadeId, papel: u.papel, tokenHash: hashToken(token), res, conferindo: false,
      aba: lerAba((req.query as { aba?: unknown } | null)?.aba), pulsoEm: null,
    };
    abertas.add(c);
    avisar({ usuarioId: c.usuarioId, papel: c.papel, tipo: 'abriu', vistoEm: deps.relogio() });
    const vivo = setInterval(() => {
      if (!abertas.has(c)) { clearInterval(vivo); return; }
      if (!res.writableEnded) res.write(':\n\n');
      void conferir(c);
    }, intervalo);
    const pulsando = c.papel === 'sdr' ? setInterval(() => {
      if (abertas.has(c) && !res.writableEnded) res.write('data: {"tipo":"pulso"}\n\n');
    }, pulso) : null;
    let limpo = false;
    const limpar = () => {
      clearInterval(vivo);
      if (pulsando) clearInterval(pulsando);
      abertas.delete(c);
      if (limpo) return;
      limpo = true;
      const agora = deps.relogio();
      // Pulso atrasado: a conexão já estava morta e só agora o TCP percebeu.
      const atrasado = c.pulsoEm !== null && agora.getTime() - c.pulsoEm.getTime() > pulso * 1.5;
      avisar({ usuarioId: c.usuarioId, papel: c.papel, tipo: 'fechou', vistoEm: atrasado ? c.pulsoEm! : agora });
    };
    // Só a resposta: o 'close' do IncomingMessage dispara ao terminar de ler a requisição.
    res.on('close', limpar);
  });

  // preClose: o servidor só fecha depois que as conexões SSE (nunca ociosas) terminam. Fechar todas ao desligar
  // não é ausência de ninguém: os observadores não são avisados.
  app.addHook('preClose', async () => {
    desligando = true;
    for (const c of abertas) c.res.end();
    abertas.clear();
  });

  return hub;
}
