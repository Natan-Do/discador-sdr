import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { networkInterfaces } from 'node:os';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import { COOKIE_SESSAO, OPCOES_COOKIE, hashToken, renovarSessao, sessaoPorHash, type Usuario } from './sessao.js';

declare module 'fastify' {
  interface FastifyRequest {
    usuario: Usuario | null;
  }
}

/** Erro com status HTTP; o tratador de erros do app responde `{ erro: message }`. */
export class ErroHttp extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

/** Usuário autenticado da requisição (a guarda já garantiu em /api/*). */
export function exigirUsuario(req: FastifyRequest): Usuario {
  if (!req.usuario) throw new ErroHttp(401, 'Não autenticado');
  return req.usuario;
}

export function exigirGestor(req: FastifyRequest): Usuario {
  const u = exigirUsuario(req);
  if (u.papel !== 'gestor') throw new ErroHttp(403, 'Acesso restrito ao gestor');
  return u;
}

/** IPv4 de `ip` (aceita a forma IPv4 mapeada em IPv6), ou null. */
function ipv4(ip: string): number[] | null {
  const s = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const p = s.split('.');
  if (p.length !== 4) return null;
  const n = p.map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : NaN));
  return n.every((x) => x >= 0 && x <= 255) ? n : null;
}

/** Loopback ou rede Docker 172.16.0.0/12. */
export function ipLocal(ip: string): boolean {
  if (ip === '::1') return true;
  const n = ipv4(ip);
  if (!n) return false;
  return n[0] === 127 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31);
}

const semMapeamento = (ip: string) => (ip.toLowerCase().startsWith('::ffff:') && ipv4(ip) ? ip.slice(7) : ip.toLowerCase());

/** Endereços atribuídos agora às interfaces desta máquina (normalizados; barato o bastante para cada pedido). */
export function enderecosDaMaquina(): Set<string> {
  const s = new Set<string>();
  for (const lista of Object.values(networkInterfaces())) {
    for (const i of lista ?? []) s.add(semMapeamento(i.address.split('%')[0]));
  }
  return s;
}

/**
 * Origem local para `/interno/*`: loopback/rede Docker pelo IP resolvido (proxy-aware), ou a conexão vem
 * de um endereço desta máquina. Com o motor em rede do host, o Linux usa o IP principal (público) como
 * origem ao falar com 172.18.0.1; uma conexão com origem num endereço nosso só nasce aqui. Esse segundo
 * caso usa o endereço real do socket e só vale sem proxy no meio: IP resolvido = socket e nenhum
 * X-Forwarded-For (um proxy em rede do host, fora da lista confiável, sai de um endereço nosso e repassa
 * o cliente nesse cabeçalho). Um pedido pelo Caddy com cliente público no X-Forwarded-For é recusado.
 */
export function origemLocal(ipResolvido: string, ipSocket: string, nossos: Set<string>, comXff = false): boolean {
  if (ipLocal(ipResolvido)) return true;
  if (comXff) return false;
  const socket = semMapeamento(ipSocket);
  return socket === semMapeamento(ipResolvido) && nossos.has(socket);
}

/** Host (com porta) de uma URL de Origin; null se inválida. */
function hostDaOrigem(origem: string): string | null {
  try {
    const u = new URL(origem);
    return u.host || null;
  } catch {
    return null;
  }
}

function proibido(reply: FastifyReply, erro: string) {
  return reply.code(403).send({ erro });
}

/** Caminho da rota casada (padrão registrado) ou, sem rota, o caminho da URL. */
function caminho(req: FastifyRequest): string {
  return req.routeOptions.url ?? req.url.split('?')[0];
}

/**
 * Guarda global:
 * - `/interno/*`: só IP local (req.ip já resolvido pelo trustProxy).
 * - `/api/*` com método ≠ GET/HEAD: exige JSON e rejeita origem cruzada.
 * - `/api/*` exceto `/api/entrar`: exige sessão válida.
 */
export function registrarGuarda(app: FastifyInstance, pool: Pool, relogio: Relogio): void {
  app.decorateRequest('usuario', null);

  app.addHook('onRequest', async (req, reply) => {
    const rota = caminho(req);

    if (rota === '/interno' || rota.startsWith('/interno/')) {
      const comXff = req.headers['x-forwarded-for'] !== undefined;
      if (!origemLocal(req.ip, req.socket.remoteAddress ?? '', enderecosDaMaquina(), comXff)) return proibido(reply, 'Acesso negado');
      return;
    }

    if (rota !== '/api' && !rota.startsWith('/api/')) return;

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const tipo = String(req.headers['content-type'] ?? '').toLowerCase();
      if (!tipo.startsWith('application/json')) return proibido(reply, 'Requisição deve ser JSON');
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') return proibido(reply, 'Origem não permitida');
      const origem = req.headers.origin;
      if (origem !== undefined) {
        const host = hostDaOrigem(origem);
        if (!host || host.toLowerCase() !== String(req.headers.host ?? '').toLowerCase()) {
          return proibido(reply, 'Origem não permitida');
        }
      }
    }

    if (rota === '/api/entrar') return;

    const token = req.cookies[COOKIE_SESSAO];
    const agora = relogio();
    const sessao = token && token.length <= 100 ? await sessaoPorHash(pool, hashToken(token), agora) : null;
    if (!sessao) return reply.code(401).send({ erro: 'Não autenticado' });
    req.usuario = sessao.usuario;
    // Sessão deslizante: quem usa o sistema não é deslogado no meio do mês.
    if (await renovarSessao(pool, hashToken(token!), sessao.expiraEm, agora)) reply.setCookie(COOKIE_SESSAO, token!, OPCOES_COOKIE);
  });
}
