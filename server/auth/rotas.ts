import type { FastifyInstance } from 'fastify';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import type { TempoReal } from '../tempoReal.js';
import { encerrarTudo, type Atendimento } from '../atendimento/estado.js';
import { conferirSenha, hashSenha } from './senha.js';
import {
  COOKIE_SESSAO, OPCOES_COOKIE, criarSessao, encerrarOutrasSessoes, encerrarSessao, hashToken,
} from './sessao.js';
import { ErroHttp, exigirUsuario } from './guarda.js';
import { fotoEm } from '../perfil/rotas.js';
import type { Presenca } from '../presenca/servico.js';

const MSG_LOGIN = 'Login ou senha inválidos';
const MAX_FALHAS = 5;
const JANELA_MS = 15 * 60 * 1000;
const MAX_TEXTO = 200;

// Hash de uma senha qualquer: login inexistente também paga o custo do scrypt (tempo de resposta igual).
const HASH_FICTICIO = hashSenha('senha-ficticia-para-tempo-constante');

function texto(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXTO;
}

/** Limite de falhas de login em memória, por login (minúsculo) + IP. */
class LimiteLogin {
  private falhas = new Map<string, number[]>();

  constructor(private relogio: Relogio) {}

  private recentes(chave: string): number[] {
    const corte = this.relogio().getTime() - JANELA_MS;
    const lista = (this.falhas.get(chave) ?? []).filter((t) => t > corte);
    if (lista.length) this.falhas.set(chave, lista);
    else this.falhas.delete(chave);
    return lista;
  }

  /**
   * Checa e já registra a tentativa como falha, sem `await` no meio: requisições paralelas não
   * passam todas pela checagem. Devolve false se a chave está bloqueada (nada é registrado).
   * O login certo desfaz o registro com `zerar`.
   */
  tentar(chave: string): boolean {
    const lista = this.recentes(chave);
    if (lista.length >= MAX_FALHAS) return false;
    if (this.falhas.size > 10_000) this.limpar();
    this.falhas.set(chave, [...lista, this.relogio().getTime()]);
    return true;
  }

  zerar(chave: string): void {
    this.falhas.delete(chave);
  }

  private limpar(): void {
    for (const chave of [...this.falhas.keys()]) this.recentes(chave);
  }
}

export function registrarRotasAuth(
  app: FastifyInstance, pool: Pool, relogio: Relogio, tempoReal: TempoReal, atendimento: Atendimento, presenca?: Presenca,
): void {
  const limite = new LimiteLogin(relogio);

  app.post('/api/entrar', async (req, reply) => {
    const corpo = (req.body ?? {}) as { login?: unknown; senha?: unknown };
    if (!texto(corpo.login) || !texto(corpo.senha)) throw new ErroHttp(400, 'Informe login e senha');
    const login = corpo.login.trim().toLowerCase();
    const chave = `${login}|${req.ip}`;
    if (!limite.tentar(chave)) {
      throw new ErroHttp(429, 'Muitas tentativas. Aguarde 15 minutos e tente de novo.');
    }

    const { rows } = await pool.query(
      'select id, nome, login, papel, unidade_id, senha_hash, ativo from usuarios where lower(login) = $1', [login]);
    const u = rows[0];
    const ok = await conferirSenha(corpo.senha, u ? u.senha_hash : await HASH_FICTICIO);
    // A tentativa já foi contada como falha em `tentar`; o sucesso abaixo a desfaz.
    if (!u || !ok || !u.ativo) throw new ErroHttp(401, MSG_LOGIN);
    limite.zerar(chave);

    const token = await criarSessao(pool, u.id, relogio());
    reply.setCookie(COOKIE_SESSAO, token, OPCOES_COOKIE);
    return { id: u.id, nome: u.nome, login: u.login, papel: u.papel, unidadeId: u.unidade_id };
  });

  app.post('/api/sair', async (req, reply) => {
    const token = req.cookies[COOKIE_SESSAO];
    if (token) {
      await encerrarSessao(pool, token);
      tempoReal.encerrarSessao(hashToken(token));
    }
    // Encerra a pausa e o atendimento do usuário. Os fluxos desta sessão (todas as abas deste navegador, que
    // dividem o cookie) já foram fechados: o aviso chega ao gestor e às sessões do SDR em outros navegadores.
    const u = exigirUsuario(req);
    const atendia = await encerrarTudo({ pool, atendimento, tempoReal, relogio }, u.id, relogio());
    // Saída pelo botão: aviso simples ao gestor (sem alerta), só de quem estava em atendimento ou pausa. Se o
    // registro falhar, o SDR sai mesmo assim (cookie limpo, 200): o aviso é secundário.
    if (atendia && u.papel === 'sdr') {
      try {
        await presenca?.saiu(u.id);
      } catch (err) {
        req.log.error({ err }, 'presença: falha ao registrar a saída');
      }
    }
    reply.clearCookie(COOKIE_SESSAO, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    return { ok: true };
  });

  app.get('/api/eu', async (req) => {
    const u = exigirUsuario(req);
    let unidade: { id: number; nome: string; waConectado: boolean } | null = null;
    if (u.unidadeId !== null) {
      const { rows } = await pool.query('select id, nome, wa_conectado from unidades where id = $1', [u.unidadeId]);
      if (rows[0]) unidade = { id: rows[0].id, nome: rows[0].nome, waConectado: rows[0].wa_conectado === true };
    }
    // `fotoEm`: versão da foto (o topo monta /api/usuarios/:id/foto?v=...), ou null sem foto.
    return { ...u, unidade, fotoEm: await fotoEm(pool, u.id) };
  });

  app.post('/api/eu/senha', async (req) => {
    const u = exigirUsuario(req);
    const corpo = (req.body ?? {}) as { atual?: unknown; nova?: unknown };
    if (!texto(corpo.atual) || typeof corpo.nova !== 'string') throw new ErroHttp(400, 'Informe a senha atual e a nova');
    if (corpo.nova.length < 8) throw new ErroHttp(400, 'A nova senha precisa ter ao menos 8 caracteres');
    if (corpo.nova.length > MAX_TEXTO) throw new ErroHttp(400, 'A nova senha é longa demais');
    const { rows } = await pool.query('select senha_hash from usuarios where id = $1', [u.id]);
    if (!rows[0] || !(await conferirSenha(corpo.atual, rows[0].senha_hash))) {
      throw new ErroHttp(400, 'Senha atual incorreta');
    }
    await pool.query('update usuarios set senha_hash = $1 where id = $2', [await hashSenha(corpo.nova), u.id]);
    const atual = req.cookies[COOKIE_SESSAO] ?? '';
    await encerrarOutrasSessoes(pool, u.id, atual);
    tempoReal.encerrarUsuario(u.id, hashToken(atual));
    return { ok: true };
  });
}
