import type { FastifyInstance, FastifyReply } from 'fastify';
import { ErroAstra, type EmissorAstra } from '../astra/porta.js';
import { ErroHttp, exigirGestor, exigirUsuario } from '../auth/guarda.js';
import type { Atendimento } from '../atendimento/estado.js';
import { guardaAutomatica } from '../automatica/servico.js';
import {
  ErroComCorpo, assinarEventosLigacao, corrigirResultado, encerrarLigacao, enviarAudio, iniciarLigacao, ligacaoAtual, listarMotivos,
  registrarSemWhatsapp, salvarResultado,
  type DepsLigacoes,
} from './servico.js';
import { criarRecebidas, type Recebidas } from './recebidas.js';

/** Códigos do motor repassados como estão (503 número desconectado, 429 limite...); o resto vira 502. */
const STATUS_DO_MOTOR = new Set([409, 422, 429, 502, 503, 504]);

/** Converte os erros com corpo próprio e os do motor (mensagem do motor ao usuário, mesmo se 5xx). */
async function responder<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ErroComCorpo) return reply.code(e.statusCode).send({ erro: e.message, ...e.extra });
    if (e instanceof ErroAstra) return reply.code(STATUS_DO_MOTOR.has(e.status) ? e.status : 502).send({ erro: e.message });
    throw e;
  }
}

const corpo = (b: unknown): Record<string, unknown> => (b && typeof b === 'object' ? (b as Record<string, unknown>) : {});

export function registrarRotasLigacoes(
  app: FastifyInstance, deps: DepsLigacoes & { eventos: EmissorAstra; atendimento: Atendimento },
): { recebidas: Recebidas } {
  const cancelar = assinarEventosLigacao(deps, app.log);
  const recebidas = criarRecebidas(deps, app.log);
  app.addHook('onClose', async () => { cancelar(); recebidas.fechar(); });
  const depsAuto = { ...deps, recebidas };

  app.post('/api/recebidas/:callId/atender', (req, reply) =>
    responder(reply, () => recebidas.atender(exigirUsuario(req), (req.params as { callId: string }).callId, req.log)));

  app.post('/api/recebidas/:callId/recusar', async (req) =>
    recebidas.recusar(exigirUsuario(req), (req.params as { callId: string }).callId));

  app.post('/api/ligacoes', (req, reply) =>
    responder(reply, async () => {
      const u = exigirUsuario(req);
      const c = corpo(req.body);
      if (c.automatica === undefined || c.automatica === false) return iniciarLigacao(deps, u, c, req.log);
      // Só o SDR tem discagem automática, e só de lead da fila (o gestor e o discar avulso são manuais).
      if (c.automatica !== true || u.papel !== 'sdr' || c.telefone !== undefined) {
        throw new ErroHttp(400, 'Ligação automática só para lead da fila');
      }
      return iniciarLigacao(deps, u, c, req.log, guardaAutomatica(depsAuto, u));
    }));

  app.post('/api/ligacoes/sem-whatsapp', (req, reply) =>
    responder(reply, () => registrarSemWhatsapp(deps, exigirUsuario(req), corpo(req.body))));

  app.get('/api/ligacoes/atual', async (req) => ligacaoAtual(deps, exigirUsuario(req)));

  app.post('/api/ligacoes/:id/audio', (req, reply) =>
    responder(reply, () => enviarAudio(deps, exigirUsuario(req), (req.params as { id: string }).id, corpo(req.body))));

  app.delete('/api/ligacoes/:id', (req, reply) =>
    responder(reply, () => encerrarLigacao(deps, exigirUsuario(req), (req.params as { id: string }).id, req.log)));

  app.post('/api/ligacoes/:id/resultado', (req, reply) =>
    responder(reply, () => salvarResultado(deps, exigirUsuario(req), (req.params as { id: string }).id, corpo(req.body), req.log)));

  app.put('/api/ligacoes/:id/resultado', (req, reply) =>
    responder(reply, () => corrigirResultado(deps, exigirGestor(req), (req.params as { id: string }).id, corpo(req.body))));

  app.get('/api/motivos', async (req) => listarMotivos(deps, exigirUsuario(req), corpo(req.query)));

  return { recebidas };
}
