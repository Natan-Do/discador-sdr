import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ErroHttp, exigirGestor, exigirUsuario } from '../auth/guarda.js';
import type { Usuario } from '../auth/sessao.js';
import { ordenarFila, type ItemFila } from '../dominio/fila.js';
import { formatarTelefone } from '../dominio/telefone.js';
import { emTransacao, processarMensagem, type DadosMensagem, type DepsLeads } from './entrada.js';
import { leadParaAtualizar, limiteSelo, nomeUnidade, registrarHistorico, segredoWebhook, visaoDuplicado } from './repo.js';
import { enfileirarPlanilha } from '../planilha/fila.js';
import { MAX_NAO_ATENDIDAS, liberacao, ordenarLiberados } from '../dominio/automatica.js';
import type { Horario } from '../dominio/horario.js';
import { itemAutomatica } from '../automatica/servico.js';
import type { LeadLinha } from './repo.js';

const MAX_NOME = 120;
const LIMITE_CORPO_WEBHOOK = 5 * 1024 * 1024;

/** Confere `sha256=<hex>` = HMAC-SHA256(segredo, corpo bruto), em tempo constante. */
export function assinaturaValida(segredo: string, bruto: Buffer, cabecalho: unknown): boolean {
  if (typeof cabecalho !== 'string' || !cabecalho.startsWith('sha256=')) return false;
  const recebida = Buffer.from(cabecalho.slice(7), 'hex');
  const esperada = createHmac('sha256', segredo).update(bruto).digest();
  return recebida.length === esperada.length && timingSafeEqual(recebida, esperada);
}

function idDe(v: unknown): number | null {
  return typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Lead visível para o usuário: gestor vê todos; SDR só os da sua unidade. Outro caso → 404. */
async function leadVisivel(deps: DepsLeads, u: Usuario, idBruto: unknown): Promise<{ id: number; unidade_id: number; nome: string | null; travado_por: number | null }> {
  const id = idDe(idBruto);
  if (id === null) throw new ErroHttp(404, 'Lead não encontrado');
  const { rows } = await deps.pool.query('select id, unidade_id, nome, travado_por from leads where id = $1', [id]);
  const l = rows[0];
  if (!l || (u.papel !== 'gestor' && l.unidade_id !== u.unidadeId)) throw new ErroHttp(404, 'Lead não encontrado');
  return l;
}

async function unidadeDaFila(deps: DepsLeads, req: FastifyRequest, u: Usuario): Promise<number> {
  if (u.papel !== 'gestor') {
    if (u.unidadeId === null) throw new ErroHttp(403, 'Usuário sem unidade');
    return u.unidadeId;
  }
  const bruto = (req.query as { unidade?: unknown }).unidade;
  if (bruto === undefined || bruto === '') throw new ErroHttp(400, 'Informe a unidade');
  const id = idDe(bruto);
  if (id === null || !(await nomeUnidade(deps.pool, id))) throw new ErroHttp(404, 'Unidade não encontrada');
  return id;
}

export function registrarRotasLeads(app: FastifyInstance, deps: DepsLeads): void {
  // Webhook de mensagens do motor: corpo bruto para conferir a assinatura (contexto encapsulado).
  app.register(async (sub) => {
    sub.removeAllContentTypeParsers();
    sub.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: LIMITE_CORPO_WEBHOOK }, (_req, corpo, feito) => feito(null, corpo));

    sub.post('/interno/mensagens/:unidadeSlug', async (req) => {
      const { unidadeSlug } = req.params as { unidadeSlug: string };
      const achada = await segredoWebhook(deps.pool, unidadeSlug);
      if (!achada) throw new ErroHttp(404, 'Unidade não encontrada');
      const bruto = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!assinaturaValida(achada.segredo, bruto, req.headers['x-webhook-signature'])) {
        throw new ErroHttp(401, 'Assinatura inválida');
      }
      let corpo: { session?: unknown; event?: unknown; data?: unknown };
      try {
        corpo = JSON.parse(bruto.toString('utf8'));
      } catch {
        throw new ErroHttp(400, 'JSON inválido');
      }
      if (!corpo || corpo.event !== 'message' || !corpo.data || typeof corpo.data !== 'object') {
        return { resultado: 'ignorada' };
      }
      const unidade = {
        ...achada.unidade,
        sessaoWa: achada.unidade.sessaoWa ?? (typeof corpo.session === 'string' ? corpo.session : null),
      };
      return { resultado: await processarMensagem(deps, unidade, corpo.data as DadosMensagem) };
    });
  });

  app.get('/api/fila', async (req) => {
    const u = exigirUsuario(req);
    const unidadeId = await unidadeDaFila(deps, req, u);
    const { rows } = await deps.pool.query(
      `select l.*, coalesce(l.ultima_mensagem_em, l.entrada_em) as ultima,
              d.unidade_id as dup_unidade_id, du.nome as dup_unidade
         from leads l left join leads d on d.id = l.duplicado_de left join unidades du on du.id = d.unidade_id
        where l.unidade_id = $1 and l.estado not in ('marcou','perdido')`, [unidadeId]);
    const selo = await limiteSelo(deps.pool);
    const agora = deps.relogio();
    // retornoAgendado vem do estado (não da coluna), para não divergir.
    const itens: ItemFila[] = rows.map((r) => ({
      id: r.id, estado: r.estado, entradaEm: r.entrada_em, ultimaMensagemEm: r.ultima,
      proximoContato: r.proximo_contato, travadoPor: r.travado_por, retornoAgendado: r.estado === 'aguardando_retorno',
    }));
    const porId = new Map(rows.map((r) => [r.id as number, r]));
    // Quando a ligação automática chega a cada lead (mesmas regras de GET /api/automatica) e a posição dos já liberados.
    const horario = ((await deps.pool.query('select horario from unidades where id = $1', [unidadeId])).rows[0]?.horario ?? {}) as Horario;
    const auto = rows.map((r) => itemAutomatica(r as LeadLinha));
    const posicao = new Map(ordenarLiberados(auto, agora, MAX_NAO_ATENDIDAS, horario).map((id, i) => [id, i + 1]));
    const automaticaDe = (r: LeadLinha) => {
      const lib = liberacao(itemAutomatica(r), MAX_NAO_ATENDIDAS, horario);
      return lib && { tipo: lib.tipo, liberadoEm: lib.liberadoEm.toISOString(), ordem: posicao.get(r.id) ?? null };
    };
    return {
      itens: ordenarFila(itens, agora, u.id).map((i) => {
        const r = porId.get(i.id)!;
        return {
          id: r.id, nome: r.nome, telefoneFormatado: r.telefone ? formatarTelefone(r.telefone) : null,
          estado: r.estado, tentativas: r.tentativas, selo: r.tentativas >= selo,
          proximoContato: iso(r.proximo_contato), origem: r.origem, entradaEm: iso(r.entrada_em), ...visaoDuplicado(u, r),
          automatica: automaticaDe(r as LeadLinha),
        };
      }),
    };
  });

  app.get('/api/leads/:id', async (req) => {
    const u = exigirUsuario(req);
    const { id } = await leadVisivel(deps, u, (req.params as { id: string }).id);
    const { rows } = await deps.pool.query(
      `select l.*, u.nome as unidade_nome, d.unidade_id as dup_unidade_id, du.nome as dup_unidade
         from leads l join unidades u on u.id = l.unidade_id
         left join leads d on d.id = l.duplicado_de left join unidades du on du.id = d.unidade_id
        where l.id = $1`, [id]);
    const l = rows[0];
    const hist = await deps.pool.query(
      `select h.id, h.quando, h.tipo, h.texto, h.usuario_id, us.nome as usuario_nome
         from lead_historico h left join usuarios us on us.id = h.usuario_id
        where h.lead_id = $1 order by h.quando, h.id`, [id]);
    return {
      id: l.id, unidadeId: l.unidade_id, unidadeNome: l.unidade_nome, nome: l.nome,
      telefone: l.telefone, telefoneFormatado: l.telefone ? formatarTelefone(l.telefone) : null,
      telefonePendente: !l.telefone, origem: l.origem, primeiraMensagem: l.primeira_mensagem,
      entradaEm: iso(l.entrada_em), ultimaMensagemEm: iso(l.ultima_mensagem_em), estado: l.estado,
      tentativas: l.tentativas, selo: l.tentativas >= (await limiteSelo(deps.pool)),
      proximoContato: iso(l.proximo_contato), retornoAgendado: l.estado === 'aguardando_retorno',
      travadoPor: l.travado_por, dataAvaliacao: iso(l.data_avaliacao), ...visaoDuplicado(u, l),
      historico: hist.rows.map((h) => ({
        id: h.id, quando: iso(h.quando), tipo: h.tipo, texto: h.texto, usuarioId: h.usuario_id, usuarioNome: h.usuario_nome,
      })),
    };
  });

  app.patch('/api/leads/:id', async (req) => {
    const u = exigirUsuario(req);
    const lead = await leadVisivel(deps, u, (req.params as { id: string }).id);
    const bruto = (req.body as { nome?: unknown } | null)?.nome;
    const nome = typeof bruto === 'string' ? bruto.trim() : '';
    if (!nome) throw new ErroHttp(400, 'Informe o nome');
    if (nome.length > MAX_NOME) throw new ErroHttp(400, 'Nome longo demais');
    const agora = deps.relogio();
    await emTransacao(deps.pool, async (c) => {
      const antes = await c.query('select nome from leads where id = $1 for update', [lead.id]);
      await c.query('update leads set nome = $1, atualizado_em = $2 where id = $3', [nome, agora, lead.id]);
      await registrarHistorico(c, lead.id, 'nome_editado', `Nome alterado de "${antes.rows[0]?.nome ?? ''}" para "${nome}"`, agora, u.id);
    });
    deps.tempoReal.publicar({ unidadeId: lead.unidade_id, papel: 'gestor' }, { tipo: 'fila', unidadeId: lead.unidade_id, leadId: lead.id });
    return { id: lead.id, nome };
  });

  app.post('/api/leads/:id/transferir', async (req) => {
    const u = exigirGestor(req);
    const lead = await leadVisivel(deps, u, (req.params as { id: string }).id);
    const destino = (req.body as { unidadeId?: unknown } | null)?.unidadeId;
    const destinoId = typeof destino === 'number' && Number.isInteger(destino) ? destino : null;
    const nomeDestino = destinoId === null ? null : await nomeUnidade(deps.pool, destinoId);
    if (destinoId === null || !nomeDestino) throw new ErroHttp(400, 'Unidade de destino inválida');
    if (destinoId === lead.unidade_id) return { id: lead.id, unidadeId: destinoId };
    const nomeOrigem = await nomeUnidade(deps.pool, lead.unidade_id);
    const agora = deps.relogio();
    // A trava é conferida no próprio update: um "Ligar" entre a leitura e a escrita não é atropelado.
    const movido = await emTransacao(deps.pool, async (c) => {
      const r = await c.query(
        // A chamada perdida que esperava retorno era da outra unidade: não vira ligação automática aqui.
        `update leads set unidade_id = $1, retorno_recebida_em = null, atualizado_em = $2
          where id = $3 and unidade_id = $4 and travado_por is null`,
        [destinoId, agora, lead.id, lead.unidade_id]);
      if (r.rowCount === 0) return false;
      await registrarHistorico(c, lead.id, 'transferido', `Transferido de ${nomeOrigem} para ${nomeDestino}`, agora, u.id);
      return true;
    });
    if (!movido) throw new ErroHttp(409, 'Lead em atendimento ou alterado; tente de novo depois do resultado');
    deps.tempoReal.publicar({ unidadeId: lead.unidade_id, papel: 'gestor' }, { tipo: 'fila', unidadeId: lead.unidade_id, leadId: lead.id });
    deps.tempoReal.publicar({ unidadeId: destinoId }, { tipo: 'fila', unidadeId: destinoId, leadId: lead.id });
    return { id: lead.id, unidadeId: destinoId };
  });

  /**
   * `POST /api/leads/:id/encerrar-sem-ligacao {motivo, observacao?}` (SDR da unidade ou gestor): encerra como
   * PERDIDO um lead que não tem como ser ligado — decisão explícita de quem atende, nunca automática.
   * `telefone_nao_identificado`: o lead não tem telefone; `duplicado`: o lead está marcado como duplicado de outro.
   */
  app.post('/api/leads/:id/encerrar-sem-ligacao', async (req) => {
    const u = exigirUsuario(req);
    const visivel = await leadVisivel(deps, u, (req.params as { id: string }).id);
    const b = (req.body ?? {}) as { motivo?: unknown; observacao?: unknown };
    if (b.motivo !== 'telefone_nao_identificado' && b.motivo !== 'duplicado') throw new ErroHttp(400, 'Motivo inválido');
    if (b.observacao !== undefined && b.observacao !== null && typeof b.observacao !== 'string') throw new ErroHttp(400, 'Observação inválida');
    const obs = typeof b.observacao === 'string' && b.observacao.trim() ? b.observacao.trim().slice(0, 1000) : null;
    const { rows } = await deps.pool.query('select id, nome from motivos where codigo = $1', [b.motivo]);
    const motivo = rows[0] as { id: number; nome: string } | undefined;
    if (!motivo) throw new ErroHttp(500, 'Motivo de encerramento não configurado');
    const agora = deps.relogio();
    await emTransacao(deps.pool, async (c) => {
      const l = await leadParaAtualizar(c, 'id', visivel.id);
      if (!l || l.unidade_id !== visivel.unidade_id) throw new ErroHttp(409, 'Lead alterado; tente de novo');
      if (l.travado_por !== null) throw new ErroHttp(409, 'Lead em ligação; salve o resultado antes');
      if (l.estado === 'marcou' || l.estado === 'perdido') throw new ErroHttp(409, 'Lead já encerrado');
      if (b.motivo === 'telefone_nao_identificado' && l.telefone) throw new ErroHttp(422, 'Este lead já tem telefone: ligue para ele');
      if (b.motivo === 'duplicado' && l.duplicado_de === null) {
        throw new ErroHttp(422, 'Este lead não está marcado como duplicado');
      }
      await c.query(
        `update leads set estado = 'perdido', proximo_contato = null, retorno_agendado = false, alerta_parado_em = null,
                          retorno_recebida_em = null, motivo_final_id = $2, sdr_final_id = $3, atualizado_em = $4
          where id = $1`, [l.id, motivo.id, u.id, agora]);
      await registrarHistorico(c, l.id, 'encerrado', `Encerrado sem ligação: ${motivo.nome}${obs ? `: ${obs}` : ''}`, agora, u.id);
      await enfileirarPlanilha(c, l.id, agora);
    });
    deps.tempoReal.publicar({ unidadeId: visivel.unidade_id, papel: 'gestor' }, { tipo: 'fila', unidadeId: visivel.unidade_id, leadId: visivel.id });
    return { id: visivel.id, estado: 'perdido' };
  });
}
