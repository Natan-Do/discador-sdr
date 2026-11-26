import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import estatico from '@fastify/static';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Pool } from './db/pool.js';
import type { AstraPorta, EmissorAstra } from './astra/porta.js';
import type { PlanilhaPorta } from './planilha/google.js';
import type { Relogio } from './relogio.js';
import { registrarGuarda } from './auth/guarda.js';
import { registrarRotasAuth } from './auth/rotas.js';
import { registrarTempoReal } from './tempoReal.js';
import { registrarRotasLeads } from './leads/rotas.js';
import { registrarRotasLigacoes } from './ligacoes/rotas.js';
import { registrarRotasPainel } from './painel/rotas.js';
import { registrarRotasGestor } from './gestor/rotas.js';
import { registrarRotasAvisos } from './avisos/rotas.js';
import { registrarRotasPerfil } from './perfil/rotas.js';
import { iniciarAgendador } from './agendador.js';
import { criarAtendimento, type Atendimento } from './atendimento/estado.js';
import { registrarRotasAtendimento } from './atendimento/rotas.js';
import { registrarRotasAutomatica } from './automatica/rotas.js';
import { criarVigiaPausas, type Temporizador } from './atendimento/limite.js';
import { criarPresenca, type Presenca } from './presenca/servico.js';
import { registrarRotasPresenca } from './presenca/rotas.js';

export type Deps = {
  pool: Pool;
  astra: AstraPorta;
  eventos: EmissorAstra;
  /** Fábrica: a configuração da planilha vem do banco e pode faltar. */
  planilha: () => Promise<PlanilhaPorta | null>;
  relogio: Relogio;
  segredos: { cifra: string };
  /** Pasta do build do front (padrão: WEB_DIR ou dist/web a partir do diretório atual). Sem index.html, o front não é servido. */
  web?: string;
  /** Endereço do discador visto pelo motor (padrão: WEBHOOK_BASE ou http://172.18.0.1:3020); o webhook é `<base>/interno/mensagens/<slug>`. */
  webhookBase?: string;
  /** Agenda o fim de cada pausa no limite (padrão: setTimeout). Os testes passam um falso. */
  temporizador?: Temporizador;
};

export const WEBHOOK_BASE_PADRAO = 'http://172.18.0.1:3020';

declare module 'fastify' {
  interface FastifyInstance {
    atendimento: Atendimento;
    presenca: Presenca;
  }
}

/** Raiz de composição: monta o app com cookie, guarda e rotas. Não chama `listen`. */
export async function criarApp(
  deps: Deps, opcoes: { logger?: boolean; agendador?: boolean; keepaliveMs?: number; pulsoMs?: number } = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opcoes.logger ?? false,
    // Caddy (container Docker) chega por 172.18.0.1; req.ip passa a ser o cliente real.
    trustProxy: ['127.0.0.1', '::1', '172.16.0.0/12'],
  });

  app.setErrorHandler((erro: FastifyError, req, reply) => {
    const status = erro.statusCode ?? 500;
    if (status >= 500) {
      req.log.error(erro);
      return reply.code(500).send({ erro: 'Erro interno' });
    }
    return reply.code(status).send({ erro: erro.message });
  });

  await app.register(cookie);
  registrarGuarda(app, deps.pool, deps.relogio);
  // Hub de eventos por app (decora app.tempoReal); rotas seguintes recebem-no nas dependências.
  const tempoReal = registrarTempoReal(app, { pool: deps.pool, relogio: deps.relogio }, { keepaliveMs: opcoes.keepaliveMs, pulsoMs: opcoes.pulsoMs });
  // Quem está em atendimento (memória, um por app; decora app.atendimento).
  const atendimento = criarAtendimento();
  app.decorate('atendimento', atendimento);
  // Presença do SDR (alerta ao gestor quando ele some sem sair); decora app.presenca.
  const presenca = criarPresenca({ pool: deps.pool, relogio: deps.relogio, tempoReal, atendimento, log: app.log });
  app.decorate('presenca', presenca);
  tempoReal.observar((m) => {
    if (m.papel !== 'sdr') return;
    if (m.tipo === 'abriu') presenca.sinal(m.usuarioId);
    else presenca.visto(m.usuarioId, m.vistoEm);
  });
  app.addHook('preClose', async () => presenca.parar());
  await presenca.carregar().catch((err) => app.log.error({ err }, 'falha ao ler as ausências abertas'));
  registrarRotasAuth(app, deps.pool, deps.relogio, tempoReal, atendimento, presenca);
  // O servidor encerra cada pausa no limite (temporizador por pausa, recarregado ao subir).
  const vigia = criarVigiaPausas({ pool: deps.pool, relogio: deps.relogio, tempoReal, atendimento, temporizador: deps.temporizador, log: app.log });
  app.addHook('onClose', async () => vigia.parar());
  await vigia.carregar().catch((err) => app.log.error({ err }, 'falha ao recarregar os limites das pausas'));
  registrarRotasAtendimento(app, { pool: deps.pool, relogio: deps.relogio, tempoReal, atendimento, vigia, presenca });
  registrarRotasPresenca(app, { pool: deps.pool, relogio: deps.relogio, tempoReal, presenca });
  registrarRotasLeads(app, { pool: deps.pool, astra: deps.astra, relogio: deps.relogio, tempoReal });
  const { recebidas } = registrarRotasLigacoes(app, {
    pool: deps.pool, astra: deps.astra, relogio: deps.relogio, tempoReal, eventos: deps.eventos, atendimento,
  });
  registrarRotasAutomatica(app, { pool: deps.pool, astra: deps.astra, relogio: deps.relogio, tempoReal, atendimento, recebidas });

  registrarRotasPainel(app, { pool: deps.pool, relogio: deps.relogio, tempoReal, atendimento });
  registrarRotasAvisos(app, { pool: deps.pool, relogio: deps.relogio });
  registrarRotasPerfil(app, { pool: deps.pool, relogio: deps.relogio });
  registrarRotasGestor(app, {
    pool: deps.pool, astra: deps.astra, eventos: deps.eventos, relogio: deps.relogio, tempoReal,
    planilha: deps.planilha, segredos: deps.segredos,
    webhookBase: deps.webhookBase ?? process.env.WEBHOOK_BASE ?? WEBHOOK_BASE_PADRAO,
  });

  await registrarFront(app, deps.web ?? process.env.WEB_DIR ?? 'dist/web');

  if (opcoes.agendador) {
    const agendador = iniciarAgendador({ ...deps, tempoReal, atendimento, presenca, log: app.log });
    app.addHook('onClose', async () => agendador.parar());
    // A conferência de quem sumiu (a cada 5 s) anda junto com o agendador (produção).
    presenca.iniciar();
  }

  return app;
}

const CACHE_ASSETS = 'public, max-age=31536000, immutable';
const RESERVADOS = /^\/(api|interno|assets)(\/|$)/;

/**
 * Caminho da URL (sem query) decodificado, minúsculo, com `\` virando `/` e barras repetidas colapsadas:
 * `/%61pi/x`, `/API/x` e `//api/x` também contam como `/api/...`. `%` malformado → null.
 */
function caminhoNormalizado(url: string): string | null {
  const bruto = url.split(/[?#]/, 1)[0];
  let c: string;
  try {
    c = decodeURIComponent(bruto);
  } catch {
    return null;
  }
  return c.replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
}

/**
 * Front (build do Vite): `/assets/*` com cache imutável; `/` e qualquer GET fora de `/api`, `/interno`
 * e `/assets` devolvem o index.html (fallback SPA, sem cache). Nada de rota curinga: um `/*` casaria
 * `/api/...` e a guarda (que decide pelo padrão da rota) deixaria de exigir sessão.
 */
async function registrarFront(app: FastifyInstance, pasta: string): Promise<void> {
  const dir = resolve(pasta);
  const indice = join(dir, 'index.html');
  const temIndice = existsSync(indice);
  if (temIndice) {
    const assets = join(dir, 'assets');
    const temAssets = existsSync(assets);
    await app.register(estatico, {
      root: temAssets ? assets : dir,
      prefix: '/assets/',
      serve: temAssets,
      cacheControl: false,
      // Vale também para o sendFile do index.html (que nunca pode ficar em cache).
      setHeaders: (res, caminho) => res.setHeader('cache-control', resolve(caminho) === indice ? 'no-cache' : CACHE_ASSETS),
    });
  }

  app.setNotFoundHandler((req, reply) => {
    if (!temIndice || (req.method !== 'GET' && req.method !== 'HEAD')) return reply.code(404).send({ erro: 'Não encontrado' });
    const caminho = caminhoNormalizado(req.url);
    if (caminho === null) return reply.code(400).send({ erro: 'Caminho inválido' });
    if (RESERVADOS.test(caminho)) return reply.code(404).send({ erro: 'Não encontrado' });
    return reply.sendFile('index.html', dir);
  });
}
