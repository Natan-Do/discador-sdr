import type { FastifyInstance } from 'fastify';
import { ErroHttp, exigirUsuario } from '../auth/guarda.js';
import { situacaoAutomatica, type DepsAutomatica } from './servico.js';

/** `GET /api/automatica` (só SDR): bloqueio, próximo lead e o relógio do servidor, com datas ISO. */
export function registrarRotasAutomatica(app: FastifyInstance, deps: DepsAutomatica): void {
  app.get('/api/automatica', async (req) => {
    const u = exigirUsuario(req);
    if (u.papel !== 'sdr') throw new ErroHttp(403, 'Só para SDR');
    const s = await situacaoAutomatica(deps, u);
    return {
      agora: s.agora.toISOString(),
      bloqueio: s.bloqueio,
      proxima: s.proxima && { ...s.proxima, liberadoEm: s.proxima.liberadoEm.toISOString() },
    };
  });
}
