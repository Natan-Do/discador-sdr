import type pg from 'pg';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErroHttp, exigirUsuario } from '../auth/guarda.js';
import type { Usuario } from '../auth/sessao.js';
import { pendenteDe, travarUsuario } from '../ligacoes/servico.js';
import { emTransacao } from '../leads/entrada.js';
import { lerAba } from '../tempoReal.js';
import { alvoGestores, encerrarPausa, publicarAtendimento, visaoAtendimento, type DepsAtendimento } from './estado.js';
import { fecharVencidas, limitesPausa, motivoComLimite, restanteMs, type MotivoComLimite, type VigiaPausas } from './limite.js';
import { conferirCodigoPausa } from './liberacao.js';
import type { Presenca } from '../presenca/servico.js';

function exigirSdr(req: FastifyRequest): Usuario {
  const u = exigirUsuario(req);
  if (u.papel !== 'sdr') throw new ErroHttp(403, 'Só para SDR');
  return u;
}

const NOME_SALDO: Record<MotivoComLimite, string> = { almoco: 'almoço', banheiro: 'banheiro' };
/**
 * Menos que isto de saldo não abre pausa: ela acabaria em segundos, numa ligação automática com ninguém na mesa.
 * A tela usa o mesmo mínimo (MINIMO_PAUSA_S em web/src/automatica.ts).
 */
const MINIMO_MS = 60_000;

/**
 * Antes de gravar uma pausa, com o usuário travado (a trava serializa com o início de ligação, que trava
 * lead → usuário → ligação, com a outra aba e com o uso do código): sem ligação sem resultado e sem pausa aberta.
 * A pausa vencida e ainda não gravada como encerrada é fechada aqui, no limite.
 */
async function conferirAntesDePausar(c: pg.PoolClient, usuarioId: number, agora: Date): Promise<void> {
  await travarUsuario(c, usuarioId);
  if ((await pendenteDe(c, usuarioId)) !== null) throw new ErroHttp(409, 'Termine a ligação e o resultado antes de pausar');
  await fecharVencidas(c, agora, usuarioId);
  const aberta = await c.query('select 1 from pausas where usuario_id = $1 and fim is null', [usuarioId]);
  if (aberta.rowCount) throw new ErroHttp(409, 'Você já está em pausa');
}

async function inserirPausa(
  c: pg.PoolClient, usuarioId: number, motivo: MotivoComLimite, agora: Date, limiteEm: Date, liberacaoId: number | null,
): Promise<{ id: number; limiteEm: Date }> {
  const { rows } = await c.query(
    'insert into pausas (usuario_id, motivo, inicio, limite_em, liberacao_id) values ($1,$2,$3,$4,$5) returning id',
    [usuarioId, motivo, agora, limiteEm, liberacaoId]);
  return { id: rows[0].id, limiteEm };
}

function traduzirUnica(e: unknown): never {
  const pg = e as { code?: string; constraint?: string };
  if (pg.code === '23505' && pg.constraint === 'pausas_uma_aberta') throw new ErroHttp(409, 'Você já está em pausa');
  throw e;
}

/** "Começar atendimento" e pausa com motivo; só o SDR, sempre sobre ele mesmo. */
export function registrarRotasAtendimento(app: FastifyInstance, deps: DepsAtendimento & { vigia: VigiaPausas; presenca?: Presenca }): void {
  app.get('/api/atendimento', async (req) => visaoAtendimento(deps, exigirSdr(req).id));

  app.post('/api/atendimento/comecar', async (req) => {
    const u = exigirSdr(req);
    deps.presenca?.sinal(u.id); // clicou: está aqui
    const aba = lerAba((req.body as { aba?: unknown } | null)?.aba);
    if (deps.atendimento.iniciadoEm(u.id) !== null) {
      // Outra aba (ou a página recarregada) clicando: o atendimento é o mesmo, mas a situação no painel pode mudar.
      if (aba && !deps.atendimento.abas(u.id).has(aba)) {
        deps.atendimento.iniciar(u.id, deps.relogio(), aba);
        deps.tempoReal.publicar(alvoGestores(u.unidadeId), { tipo: 'situacao-sdr', usuarioId: u.id });
      }
      return visaoAtendimento(deps, u.id);
    }
    deps.atendimento.iniciar(u.id, deps.relogio(), aba);
    return publicarAtendimento(deps, u.id);
  });

  /** Pausa do saldo do dia: vai até o que resta do motivo (dia de São Paulo). */
  app.post('/api/pausa', async (req) => {
    const u = exigirSdr(req);
    deps.presenca?.sinal(u.id); // clicou: está aqui
    const motivo = (req.body as { motivo?: unknown } | null)?.motivo;
    if (!motivoComLimite(motivo)) throw new ErroHttp(400, 'Escolha o motivo da pausa');
    const agora = deps.relogio();
    const p = await emTransacao(deps.pool, async (c) => {
      await conferirAntesDePausar(c, u.id, agora);
      const resta = (await restanteMs(c, u.id, agora))[motivo];
      if (resta < MINIMO_MS) throw new ErroHttp(409, `Sem pausa de ${NOME_SALDO[motivo]} disponível hoje`);
      return inserirPausa(c, u.id, motivo, agora, new Date(agora.getTime() + resta), null);
    }).catch(traduzirUnica);
    deps.vigia.vigiar(p.id, p.limiteEm);
    return publicarAtendimento(deps, u.id);
  });

  /**
   * Pausa extra com o código do gestor: até o limite do banheiro, sem gastar o saldo. O código só é conferido (e
   * a tentativa errada só conta) depois das outras regras; a tentativa errada é gravada e o 422 sai depois.
   */
  app.post('/api/pausa/codigo', async (req) => {
    const u = exigirSdr(req);
    deps.presenca?.sinal(u.id); // clicou: está aqui
    const b = (req.body ?? {}) as { codigo?: unknown; motivo?: unknown };
    if (typeof b.codigo !== 'string' || !/^\d{6}$/.test(b.codigo)) throw new ErroHttp(400, 'Digite os 6 números do código');
    const motivo = b.motivo;
    if (!motivoComLimite(motivo)) throw new ErroHttp(400, 'Escolha o motivo da pausa');
    const codigo = b.codigo;
    const agora = deps.relogio();
    const r = await emTransacao(deps.pool, async (c) => {
      await conferirAntesDePausar(c, u.id, agora);
      const conferido = await conferirCodigoPausa(c, u.id, codigo, agora);
      if ('erro' in conferido) return conferido;
      const minutos = (await limitesPausa(c)).banheiro;
      return inserirPausa(c, u.id, motivo, agora, new Date(agora.getTime() + minutos * 60_000), conferido.liberacaoId);
    }).catch(traduzirUnica);
    if ('erro' in r) throw new ErroHttp(422, r.erro);
    deps.vigia.vigiar(r.id, r.limiteEm);
    return publicarAtendimento(deps, u.id);
  });

  app.post('/api/pausa/voltar', async (req) => {
    const u = exigirSdr(req);
    // Clicou: está aqui. Sem isso a presença ainda contaria até o limite da pausa e quem voltasse e fechasse a
    // aba antes do próximo pulso nunca geraria alerta.
    deps.presenca?.sinal(u.id);
    if (!(await encerrarPausa(deps.pool, u.id, deps.relogio(), 'voltar'))) return visaoAtendimento(deps, u.id);
    return publicarAtendimento(deps, u.id);
  });
}
