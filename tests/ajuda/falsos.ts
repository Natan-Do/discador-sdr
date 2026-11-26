import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { criarApp, type Deps } from '../../server/app.js';
import type { AstraPorta, EmissorAstra } from '../../server/astra/porta.js';
import type { PlanilhaPorta } from '../../server/planilha/google.js';
import type { Pool } from '../../server/db/pool.js';
import type { Relogio } from '../../server/relogio.js';
import { hashSenha } from '../../server/auth/senha.js';
import { CABECALHO } from '../../server/planilha/linha.js';
import { bancoDeTeste } from './banco.js';

export function relogioFixo(iso: string): Relogio {
  const d = new Date(iso);
  return () => new Date(d);
}

type MetodoAstra = keyof AstraPorta;
type RetornoAstra<M extends MetodoAstra> = Awaited<ReturnType<AstraPorta[M]>>;

/**
 * Motor falso em memória. Registra cada chamada em `chamadas` e devolve o valor de `retornos[metodo]`
 * (um valor, ou uma função que recebe os argumentos); `erros[metodo]` faz o método rejeitar.
 * Sem configuração, devolve valores padrão plausíveis (número existe, call-1, sessão pareada...).
 */
export class AstraFalso implements AstraPorta {
  chamadas: { metodo: MetodoAstra; args: unknown[] }[] = [];
  retornos: { [M in MetodoAstra]?: RetornoAstra<M> | ((...args: Parameters<AstraPorta[M]>) => RetornoAstra<M>) } = {};
  erros: { [M in MetodoAstra]?: Error } = {};
  private contador = 0;

  /** Chamadas de um método, só com os argumentos. */
  de(metodo: MetodoAstra): unknown[][] {
    return this.chamadas.filter((c) => c.metodo === metodo).map((c) => c.args);
  }

  private async rodar<M extends MetodoAstra>(metodo: M, args: Parameters<AstraPorta[M]>, padrao: () => RetornoAstra<M>): Promise<RetornoAstra<M>> {
    this.chamadas.push({ metodo, args });
    const erro = this.erros[metodo];
    if (erro) throw erro;
    const r = this.retornos[metodo] as RetornoAstra<M> | ((...a: Parameters<AstraPorta[M]>) => RetornoAstra<M>) | undefined;
    if (r === undefined) return padrao();
    return typeof r === 'function' ? (r as (...a: Parameters<AstraPorta[M]>) => RetornoAstra<M>)(...args) : r;
  }

  checarNumero(...a: Parameters<AstraPorta['checarNumero']>) {
    return this.rodar('checarNumero', a, () => ({ existe: true, telefone: a[1] }));
  }
  resolverTelefone(...a: Parameters<AstraPorta['resolverTelefone']>) {
    return this.rodar('resolverTelefone', a, () => null);
  }
  ligar(...a: Parameters<AstraPorta['ligar']>) {
    return this.rodar('ligar', a, () => ({ callId: `call-${++this.contador}` }));
  }
  enviarSdp(...a: Parameters<AstraPorta['enviarSdp']>) {
    return this.rodar('enviarSdp', a, () => 'sdp-resposta');
  }
  desligar(...a: Parameters<AstraPorta['desligar']>) {
    return this.rodar('desligar', a, () => undefined);
  }
  atender(...a: Parameters<AstraPorta['atender']>) {
    return this.rodar('atender', a, () => undefined);
  }
  recusar(...a: Parameters<AstraPorta['recusar']>) {
    return this.rodar('recusar', a, () => undefined);
  }
  criarSessao(...a: Parameters<AstraPorta['criarSessao']>) {
    return this.rodar('criarSessao', a, () => `sessao-${++this.contador}`);
  }
  parear(...a: Parameters<AstraPorta['parear']>) {
    return this.rodar('parear', a, () => undefined);
  }
  desconectar(...a: Parameters<AstraPorta['desconectar']>) {
    return this.rodar('desconectar', a, () => undefined);
  }
  configurarWebhook(...a: Parameters<AstraPorta['configurarWebhook']>) {
    return this.rodar('configurarWebhook', a, () => undefined);
  }
  listarSessoes(...a: Parameters<AstraPorta['listarSessoes']>) {
    return this.rodar('listarSessoes', a, () => []);
  }
}

/** Emissor de eventos do motor, para os testes dispararem eventos com `emit`. */
export class EmissorFalso extends EventEmitter implements EmissorAstra {}

/**
 * Planilha falsa em memória: `linhas[i]` é a linha i+1 (a linha 1 é o cabeçalho) e a coluna A guarda o
 * ID do lead. Registra as chamadas; `falharNaProxima` faz a próxima chamada a qualquer método rejeitar.
 */
export class PlanilhaFalsa implements PlanilhaPorta {
  linhas: string[][] = [];
  chamadas: { metodo: string; args: unknown[] }[] = [];
  private proximoErro: Error | null = null;

  falharNaProxima(mensagem = 'Falha simulada da planilha'): void {
    this.proximoErro = new Error(mensagem);
  }

  /** Chamadas de um método, só com os argumentos. */
  de(metodo: string): unknown[][] {
    return this.chamadas.filter((c) => c.metodo === metodo).map((c) => c.args);
  }

  private entrar(metodo: string, args: unknown[]): void {
    this.chamadas.push({ metodo, args });
    if (this.proximoErro) {
      const e = this.proximoErro;
      this.proximoErro = null;
      throw e;
    }
  }

  async lerColunaA(): Promise<string[]> {
    this.entrar('lerColunaA', []);
    return this.linhas.map((l) => l[0] ?? '');
  }
  async escreverLinha(n: number, valores: string[]): Promise<void> {
    this.entrar('escreverLinha', [n, valores]);
    while (this.linhas.length < n) this.linhas.push([]);
    this.linhas[n - 1] = [...valores];
  }
  async acrescentar(valores: string[]): Promise<number> {
    this.entrar('acrescentar', [valores]);
    this.linhas.push([...valores]);
    return this.linhas.length;
  }
  async garantirCabecalho(): Promise<boolean> {
    this.entrar('garantirCabecalho', []);
    if ((this.linhas[0] ?? []).some((c) => c.trim() !== '')) return false;
    this.linhas[0] = [...CABECALHO];
    return true;
  }
}

/** App completo sobre um banco isolado; `parcial` substitui as dependências falsas. */
export async function appDeTeste(parcial: Partial<Deps> = {}, opcoes: Parameters<typeof criarApp>[1] = {}): Promise<{ app: FastifyInstance; pool: Pool; fechar(): Promise<void> }> {
  const b = await bancoDeTeste();
  const deps: Deps = {
    pool: b.pool,
    astra: new AstraFalso(),
    eventos: new EmissorFalso(),
    planilha: async () => null,
    relogio: () => new Date(),
    segredos: { cifra: randomBytes(32).toString('hex') },
    // Sem front por padrão (um dist/web de build antigo não interfere); quem testa o front passa `web`.
    web: join(tmpdir(), `ligar-sem-front-${randomBytes(4).toString('hex')}`),
    ...parcial,
  };
  const app = await criarApp(deps, opcoes);
  return {
    app,
    pool: deps.pool,
    async fechar() {
      await app.close();
      await b.fechar();
    },
  };
}

/** Cria um usuário com a senha dada; SDR vai para a primeira unidade. Devolve o id. */
export async function criarUsuario(
  pool: Pool,
  u: { login: string; senha: string; nome?: string; papel?: 'gestor' | 'sdr'; unidadeId?: number | null; ativo?: boolean },
): Promise<number> {
  const papel = u.papel ?? 'sdr';
  let unidadeId = u.unidadeId ?? null;
  if (papel === 'sdr' && unidadeId === null) {
    unidadeId = (await pool.query('select id from unidades order by id limit 1')).rows[0].id;
  }
  const { rows } = await pool.query(
    'insert into usuarios (nome, login, senha_hash, papel, unidade_id, ativo) values ($1,$2,$3,$4,$5,$6) returning id',
    [u.nome ?? u.login, u.login, await hashSenha(u.senha), papel, unidadeId, u.ativo ?? true]);
  return rows[0].id;
}
