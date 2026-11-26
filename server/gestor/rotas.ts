import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from '../db/pool.js';
import type { Relogio } from '../relogio.js';
import { ErroAstra, type AstraPorta, type EmissorAstra } from '../astra/porta.js';
import { ErroHttp, exigirGestor } from '../auth/guarda.js';
import { gerarSenha, hashSenha } from '../auth/senha.js';
import type { TempoReal } from '../tempoReal.js';
import { cifrar, decifrar, type PlanilhaPorta } from '../planilha/google.js';
import { enfileirarPlanilha } from '../planilha/fila.js';
import { formatarTelefone } from '../dominio/telefone.js';

export type DepsGestor = {
  pool: Pool;
  astra: AstraPorta;
  eventos: EmissorAstra;
  relogio: Relogio;
  tempoReal: TempoReal;
  planilha: () => Promise<PlanilhaPorta | null>;
  segredos: { cifra: string };
  /** Base do endereço do discador visto pelo motor (o webhook é `<base>/interno/mensagens/<slug>`). */
  webhookBase: string;
};

const STATUS_DO_MOTOR = new Set([409, 422, 429, 502, 503, 504]);
const EFEITOS = ['marcou', 'reagendar', 'pedir_retorno', 'perder', 'manter', 'reabrir'] as const;
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

const corpo = (b: unknown): Record<string, unknown> => (b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {});
const tem = (o: Record<string, unknown>, k: string) => o[k] !== undefined;

function idDe(v: unknown): number {
  if (typeof v !== 'string' || !/^\d{1,9}$/.test(v) || Number(v) < 1) throw new ErroHttp(404, 'Não encontrado');
  return Number(v);
}

function textoCurto(v: unknown, campo: string, max = 100): string {
  if (typeof v !== 'string' || v.trim().length === 0 || v.trim().length > max) throw new ErroHttp(400, `${campo} inválido`);
  return v.trim();
}

function inteiro(v: unknown, campo: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ErroHttp(400, `${campo} deve ser um número inteiro entre ${min} e ${max}`);
  return v;
}

function minutos(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
}

/** Horário: chaves "0".."6", cada uma `{abre, fecha}` em HH:MM com abre < fecha. Dia ausente = fechado. */
export function validarHorario(v: unknown): Record<string, { abre: string; fecha: string }> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ErroHttp(400, 'Horário inválido');
  const saida: Record<string, { abre: string; fecha: string }> = {};
  for (const [dia, h] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[0-6]$/.test(dia)) throw new ErroHttp(400, `Horário: dia "${dia}" inválido (use 0 a 6)`);
    const x = h as { abre?: unknown; fecha?: unknown } | null;
    if (!x || typeof x !== 'object' || typeof x.abre !== 'string' || typeof x.fecha !== 'string'
      || !HORA.test(x.abre) || !HORA.test(x.fecha)) throw new ErroHttp(400, `Horário do dia ${dia}: use HH:MM em abre e fecha`);
    if (minutos(x.abre) >= minutos(x.fecha)) throw new ErroHttp(400, `Horário do dia ${dia}: abre deve ser antes de fecha`);
    saida[dia] = { abre: x.abre, fecha: x.fecha };
  }
  return saida;
}

export function validarFrases(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 10) throw new ErroHttp(400, 'Frases: envie uma lista de até 10 itens');
  for (const f of v) {
    if (typeof f !== 'string' || f.trim().length === 0 || f.length > 300) {
      throw new ErroHttp(400, 'Cada frase deve ter texto, com no máximo 300 caracteres');
    }
  }
  return v as string[];
}

const visaoUnidade = (r: any) => ({
  id: r.id, nome: r.nome, slug: r.slug, frases: r.frases, horario: r.horario, ativo: r.ativo,
  sessaoWa: r.sessao_wa, conectado: r.wa_conectado === true,
});

const visaoUsuario = (r: any) => ({
  id: r.id, nome: r.nome, login: r.login, papel: r.papel, unidadeId: r.unidade_id, ativo: r.ativo,
});

/** `sistema`: motivo com `codigo` (encerrar lead sem ligação), usado pelo servidor; o efeito dele é fixo. */
const visaoMotivo = (r: any) => ({
  id: r.id, nome: r.nome, marcou: r.marcou, efeito: r.efeito, exigeAtendida: r.exige_atendida, ordem: r.ordem, ativo: r.ativo,
  sistema: r.codigo !== null && r.codigo !== undefined,
});

/** Nome de motivo comparável: sem espaços sobrando, sem diferença de maiúsculas. */
const chaveNome = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');

function normalizarLogin(v: unknown): string {
  const l = textoCurto(v, 'Login', 100).toLowerCase();
  if (/\s/.test(l)) throw new ErroHttp(400, 'Login não pode ter espaços');
  return l;
}

function duplicado(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

/** Mensagem do motor ao gestor; códigos fora da lista viram 502. */
async function comMotor<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ErroAstra) return reply.code(STATUS_DO_MOTOR.has(e.status) ? e.status : 502).send({ erro: e.message });
    throw e;
  }
}

function estadoWa(paired: boolean, state: string | undefined): { estado: string; conectado: boolean } {
  const conectado = paired === true && state === 'open';
  return { conectado, estado: conectado ? 'conectado' : (state || 'desconectado') };
}

export function registrarRotasGestor(app: FastifyInstance, deps: DepsGestor): void {
  const { pool } = deps;

  // ---- Eventos do motor → gestor (QR e estado dos números) ----
  async function unidadeDaSessao(sessionId: unknown): Promise<number | null> {
    if (typeof sessionId !== 'string') return null;
    const { rows } = await pool.query('select id from unidades where sessao_wa = $1', [sessionId]);
    return rows[0]?.id ?? null;
  }
  const aoQr = (d: { sessionId?: string; qr?: string }) => {
    void (async () => {
      const unidadeId = await unidadeDaSessao(d?.sessionId);
      if (unidadeId === null) return;
      deps.tempoReal.publicar({ papel: 'gestor' }, { tipo: 'wa', unidadeId, qr: d.qr, estado: 'aguardando_qr', conectado: false });
    })().catch((e) => app.log.error(e));
  };
  const aoEstado = (d: { sessionId?: string; paired?: boolean; state?: string; qr?: string }) => {
    void (async () => {
      const unidadeId = await unidadeDaSessao(d?.sessionId);
      if (unidadeId === null) return;
      const { conectado, estado } = estadoWa(d.paired === true, d.state);
      const evento: { tipo: string; [k: string]: unknown } = { tipo: 'wa', unidadeId, estado: !conectado && d.qr ? 'aguardando_qr' : estado, conectado };
      if (d.qr) {
        // O QR é só do gestor; os SDRs da unidade recebem o estado sem ele.
        evento.qr = d.qr;
        deps.tempoReal.publicar({ papel: 'gestor' }, evento);
        const { qr: _qr, ...semQr } = evento;
        deps.tempoReal.publicar({ unidadeId }, semQr as typeof evento);
      } else {
        deps.tempoReal.publicar({ papel: 'gestor', unidadeId }, evento);
      }
    })().catch((e) => app.log.error(e));
  };
  deps.eventos.on('session-qr', aoQr);
  deps.eventos.on('auth-state', aoEstado);
  app.addHook('onClose', async () => {
    deps.eventos.off('session-qr', aoQr);
    deps.eventos.off('auth-state', aoEstado);
  });

  // ---- Unidades ----
  app.get('/api/gestor/unidades', async (req) => {
    exigirGestor(req);
    const { rows } = await pool.query('select * from unidades order by nome, id');
    return rows.map(visaoUnidade);
  });

  async function unidadePorId(id: number) {
    const { rows } = await pool.query('select * from unidades where id = $1', [id]);
    if (!rows[0]) throw new ErroHttp(404, 'Unidade não encontrada');
    return rows[0];
  }

  app.get('/api/gestor/unidades/:id', async (req) => {
    exigirGestor(req);
    return visaoUnidade(await unidadePorId(idDe((req.params as { id: string }).id)));
  });

  app.put('/api/gestor/unidades/:id', async (req) => {
    exigirGestor(req);
    const id = idDe((req.params as { id: string }).id);
    const atual = await unidadePorId(id);
    const b = corpo(req.body);
    const nome = tem(b, 'nome') ? textoCurto(b.nome, 'Nome') : atual.nome;
    const frases = tem(b, 'frases') ? validarFrases(b.frases) : atual.frases;
    const horario = tem(b, 'horario') ? validarHorario(b.horario) : atual.horario;
    const { rows } = await pool.query(
      'update unidades set nome = $2, frases = $3, horario = $4 where id = $1 returning *', [id, nome, frases, JSON.stringify(horario)]);
    return visaoUnidade(rows[0]);
  });

  app.post('/api/gestor/unidades/:id/conectar', async (req, reply) => {
    exigirGestor(req);
    const u = await unidadePorId(idDe((req.params as { id: string }).id));
    return comMotor(reply, async () => {
      let sessao: string | null = u.sessao_wa;
      if (!sessao) {
        const nova = await deps.astra.criarSessao(`Discador ${u.nome}`);
        // Dois cliques ao mesmo tempo: só o primeiro grava; o outro usa a sessão gravada e descarta a sua no motor.
        const gravou = await pool.query(
          'update unidades set sessao_wa = $2 where id = $1 and sessao_wa is null returning sessao_wa', [u.id, nova]);
        if (gravou.rowCount) {
          sessao = nova;
        } else {
          sessao = (await pool.query('select sessao_wa from unidades where id = $1', [u.id])).rows[0]?.sessao_wa as string | null;
          await deps.astra.desconectar(nova).catch((err) => app.log.warn({ err, sessao: nova }, 'falha ao descartar sessão sobrando no motor'));
          if (!sessao) throw new ErroHttp(409, 'A unidade mudou enquanto conectava; tente de novo');
        }
      }
      await deps.astra.configurarWebhook(sessao, `${deps.webhookBase.replace(/\/+$/, '')}/interno/mensagens/${u.slug}`, u.webhook_segredo);
      await deps.astra.parear(sessao);
      return { ok: true, sessao };
    });
  });

  app.post('/api/gestor/unidades/:id/desconectar', async (req, reply) => {
    exigirGestor(req);
    const u = await unidadePorId(idDe((req.params as { id: string }).id));
    if (!u.sessao_wa) throw new ErroHttp(409, 'A unidade não tem número conectado');
    return comMotor(reply, async () => {
      await deps.astra.desconectar(u.sessao_wa);
      // Desconexão pedida pelo gestor não deve virar aviso de "número caiu" no agendador.
      await pool.query('update unidades set wa_conectado = false where id = $1', [u.id]);
      deps.tempoReal.publicar({ papel: 'gestor', unidadeId: u.id }, { tipo: 'wa', unidadeId: u.id, estado: 'desconectado', conectado: false });
      return { ok: true };
    });
  });

  app.get('/api/gestor/wa', async (req) => {
    exigirGestor(req);
    const { rows } = await pool.query('select id, nome, slug, sessao_wa from unidades where ativo order by nome, id');
    let sessoes: Awaited<ReturnType<AstraPorta['listarSessoes']>> | null = null;
    try {
      sessoes = await deps.astra.listarSessoes();
    } catch (e) {
      app.log.warn(e);
    }
    return rows.map((u) => {
      const base = { unidadeId: u.id as number, nome: u.nome as string, slug: u.slug as string, sessao: u.sessao_wa as string | null };
      if (!u.sessao_wa) return { ...base, estado: 'sem_sessao', conectado: false };
      if (!sessoes) return { ...base, estado: 'indisponivel', conectado: false };
      const s = sessoes.find((x) => x.id === u.sessao_wa);
      if (!s) return { ...base, estado: 'desconectado', conectado: false };
      return { ...base, ...estadoWa(s.paired, s.state) };
    });
  });

  // ---- Usuários ----
  app.get('/api/gestor/usuarios', async (req) => {
    exigirGestor(req);
    const { rows } = await pool.query('select id, nome, login, papel, unidade_id, ativo from usuarios order by nome, id');
    return rows.map(visaoUsuario);
  });

  async function validarPapelUnidade(papel: unknown, unidadeId: unknown): Promise<{ papel: 'gestor' | 'sdr'; unidadeId: number | null }> {
    if (papel !== 'gestor' && papel !== 'sdr') throw new ErroHttp(400, 'Papel deve ser gestor ou sdr');
    if (papel === 'gestor') return { papel, unidadeId: null };
    if (typeof unidadeId !== 'number' || !Number.isInteger(unidadeId)) throw new ErroHttp(400, 'SDR precisa de uma unidade');
    const { rows } = await pool.query('select 1 from unidades where id = $1', [unidadeId]);
    if (!rows[0]) throw new ErroHttp(400, 'SDR precisa de uma unidade');
    return { papel, unidadeId };
  }

  app.post('/api/gestor/usuarios', async (req, reply) => {
    exigirGestor(req);
    const b = corpo(req.body);
    const nome = textoCurto(b.nome, 'Nome');
    const login = normalizarLogin(b.login);
    const { papel, unidadeId } = await validarPapelUnidade(b.papel, b.unidadeId);
    const ativo = tem(b, 'ativo') ? b.ativo === true : true;
    const senha = gerarSenha();
    try {
      const { rows } = await pool.query(
        `insert into usuarios (nome, login, senha_hash, papel, unidade_id, ativo) values ($1,$2,$3,$4,$5,$6)
         returning id, nome, login, papel, unidade_id, ativo`, [nome, login, await hashSenha(senha), papel, unidadeId, ativo]);
      return reply.code(201).send({ ...visaoUsuario(rows[0]), senha });
    } catch (e) {
      if (duplicado(e)) throw new ErroHttp(409, 'Login já existe');
      throw e;
    }
  });

  app.put('/api/gestor/usuarios/:id', async (req) => {
    const eu = exigirGestor(req);
    const id = idDe((req.params as { id: string }).id);
    const { rows: ant } = await pool.query('select id, nome, login, papel, unidade_id, ativo from usuarios where id = $1', [id]);
    if (!ant[0]) throw new ErroHttp(404, 'Usuário não encontrado');
    const b = corpo(req.body);
    const nome = tem(b, 'nome') ? textoCurto(b.nome, 'Nome') : ant[0].nome;
    const login = tem(b, 'login') ? normalizarLogin(b.login) : ant[0].login;
    const { papel, unidadeId } = await validarPapelUnidade(
      tem(b, 'papel') ? b.papel : ant[0].papel, tem(b, 'unidadeId') ? b.unidadeId : ant[0].unidade_id);
    if (tem(b, 'ativo') && typeof b.ativo !== 'boolean') throw new ErroHttp(400, 'Ativo inválido');
    const ativo = tem(b, 'ativo') ? (b.ativo as boolean) : ant[0].ativo;
    if (id === eu.id && !ativo) throw new ErroHttp(409, 'Você não pode desativar a si mesmo');
    if (id === eu.id && papel !== 'gestor') throw new ErroHttp(409, 'Você não pode tirar o próprio papel de gestor');
    // Desativar ou tirar da unidade com resultado pendente deixaria o lead preso a quem não pode mais salvá-lo.
    const saiDaUnidade = (ant[0].ativo && !ativo) || unidadeId !== ant[0].unidade_id || papel !== ant[0].papel;
    const pendente = new ErroHttp(409, 'Este SDR tem um resultado de ligação pendente. Salve o resultado antes.');
    if (saiDaUnidade && (await pool.query('select 1 from ligacoes where sdr_id = $1 and resultado_em is null', [id])).rowCount) throw pendente;
    try {
      const { rows } = await pool.query(
        `update usuarios set nome = $2, login = $3, papel = $4, unidade_id = $5, ativo = $6
          where id = $1 and not ($7 and exists (select 1 from ligacoes where sdr_id = $1 and resultado_em is null))
         returning id, nome, login, papel, unidade_id, ativo`, [id, nome, login, papel, unidadeId, ativo, saiDaUnidade]);
      if (!rows[0]) throw pendente;
      if (!ativo) await pool.query('delete from sessoes where usuario_id = $1', [id]);
      // Fluxos de eventos abertos carregam a identidade antiga: fecham e o navegador reconecta (ou cai no login).
      if (ativo !== ant[0].ativo || papel !== ant[0].papel || unidadeId !== ant[0].unidade_id) deps.tempoReal.encerrarUsuario(id);
      return visaoUsuario(rows[0]);
    } catch (e) {
      if (duplicado(e)) throw new ErroHttp(409, 'Login já existe');
      throw e;
    }
  });

  app.post('/api/gestor/usuarios/:id/senha', async (req) => {
    exigirGestor(req);
    const id = idDe((req.params as { id: string }).id);
    const senha = gerarSenha();
    const { rowCount } = await pool.query('update usuarios set senha_hash = $2 where id = $1', [id, await hashSenha(senha)]);
    if (!rowCount) throw new ErroHttp(404, 'Usuário não encontrado');
    await pool.query('delete from sessoes where usuario_id = $1', [id]);
    deps.tempoReal.encerrarUsuario(id);
    return { senha };
  });

  // ---- Motivos (nunca apagados: só `ativo = false`) ----
  app.get('/api/gestor/motivos', async (req) => {
    exigirGestor(req);
    const { rows } = await pool.query('select * from motivos order by ordem, id');
    return rows.map(visaoMotivo);
  });

  function validarMotivo(b: Record<string, unknown>, base: Record<string, any> | null) {
    const nome = tem(b, 'nome') || !base ? textoCurto(b.nome, 'Nome') : base.nome;
    const efeito = tem(b, 'efeito') || !base ? b.efeito : base.efeito;
    if (!EFEITOS.includes(efeito as typeof EFEITOS[number])) throw new ErroHttp(400, 'Efeito inválido');
    const marcou = (efeito === 'marcou');
    if (tem(b, 'marcou') && b.marcou !== marcou) throw new ErroHttp(400, 'marcou deve ser verdadeiro se, e somente se, o efeito for "marcou"');
    const exige = tem(b, 'exigeAtendida') ? b.exigeAtendida : (base ? base.exige_atendida : false);
    if (typeof exige !== 'boolean') throw new ErroHttp(400, 'exigeAtendida inválido');
    const ordem = tem(b, 'ordem') ? inteiro(b.ordem, 'Ordem', 0, 10000) : (base ? base.ordem : 0);
    const ativo = tem(b, 'ativo') ? b.ativo : (base ? base.ativo : true);
    if (typeof ativo !== 'boolean') throw new ErroHttp(400, 'Ativo inválido');
    return { nome, efeito, marcou, exige, ordem, ativo };
  }

  /** Dois motivos com o mesmo nome confundem o SDR e o painel ("Por que não marcou"). */
  async function exigirNomeLivre(nome: string, id: number | null): Promise<void> {
    const { rows } = await pool.query('select id, nome from motivos');
    if (rows.some((r) => r.id !== id && chaveNome(r.nome) === chaveNome(nome))) throw new ErroHttp(409, 'Já existe um motivo com este nome');
  }

  app.post('/api/gestor/motivos', async (req, reply) => {
    exigirGestor(req);
    const m = validarMotivo(corpo(req.body), null);
    await exigirNomeLivre(m.nome, null);
    const { rows } = await pool.query(
      `insert into motivos (nome, marcou, efeito, exige_atendida, ordem, ativo) values ($1,$2,$3,$4,$5,$6) returning *`,
      [m.nome, m.marcou, m.efeito, m.exige, m.ordem, m.ativo]);
    return reply.code(201).send(visaoMotivo(rows[0]));
  });

  app.put('/api/gestor/motivos/:id', async (req) => {
    exigirGestor(req);
    const id = idDe((req.params as { id: string }).id);
    const { rows: ant } = await pool.query('select * from motivos where id = $1', [id]);
    if (!ant[0]) throw new ErroHttp(404, 'Motivo não encontrado');
    const b = corpo(req.body);
    // Os motivos do sistema são achados pelo `codigo` ao encerrar um lead: o efeito (perder) é parte da regra.
    if (ant[0].codigo !== null && ((tem(b, 'efeito') && b.efeito !== ant[0].efeito) || (tem(b, 'marcou') && b.marcou !== ant[0].marcou))) {
      throw new ErroHttp(400, 'Motivo do sistema: o efeito não pode ser alterado');
    }
    const m = validarMotivo(b, ant[0]);
    await exigirNomeLivre(m.nome, id);
    const { rows } = await pool.query(
      `update motivos set nome = $2, marcou = $3, efeito = $4, exige_atendida = $5, ordem = $6, ativo = $7 where id = $1 returning *`,
      [id, m.nome, m.marcou, m.efeito, m.exige, m.ordem, m.ativo]);
    return visaoMotivo(rows[0]);
  });

  // ---- Configurações numéricas ----
  const CONFIG = {
    // Novas tentativas de quem não atende: intervalo depois da 1ª, da 2ª e da 3ª ligação seguida sem resposta.
    nova_tentativa_1_min: [1, 10080],
    nova_tentativa_2_min: [1, 10080],
    nova_tentativa_3_min: [1, 10080],
    selo_tentativas: [1, 100],
    alerta_lead_parado_min: [1, 10080],
    // Minutos de pausa por dia de cada motivo (o do banheiro também é a duração da pausa liberada com código).
    pausa_almoco_min: [1, 240],
    pausa_banheiro_min: [1, 240],
  } as const;

  async function lerConfig() {
    const { rows } = await pool.query('select chave, valor from config where chave = any($1)', [Object.keys(CONFIG)]);
    const saida: Record<string, number | null> = {};
    for (const k of Object.keys(CONFIG)) saida[k] = rows.find((r) => r.chave === k)?.valor ?? null;
    return saida;
  }

  app.get('/api/gestor/config', async (req) => {
    exigirGestor(req);
    return lerConfig();
  });

  app.put('/api/gestor/config', async (req) => {
    exigirGestor(req);
    const b = corpo(req.body);
    const novos: [string, number][] = [];
    for (const [k, [min, max]] of Object.entries(CONFIG)) {
      if (tem(b, k)) novos.push([k, inteiro(b[k], k, min, max)]);
    }
    for (const [k, v] of novos) {
      await pool.query('insert into config (chave, valor) values ($1, $2::jsonb) on conflict (chave) do update set valor = excluded.valor', [k, JSON.stringify(v)]);
    }
    return lerConfig();
  });

  // ---- Planilha ----
  type ConfigPlanilha = { id?: string | null; aba?: string | null; credencial_cifrada?: string | null };
  const lerPlanilha = async (): Promise<ConfigPlanilha> =>
    (await pool.query("select valor from config where chave = 'planilha'")).rows[0]?.valor ?? {};

  app.get('/api/gestor/planilha', async (req) => {
    exigirGestor(req);
    const v = await lerPlanilha();
    let clientEmail: string | null = null;
    if (v.credencial_cifrada) {
      try {
        clientEmail = (JSON.parse(decifrar(v.credencial_cifrada, deps.segredos.cifra)) as { client_email?: string }).client_email ?? null;
      } catch { /* credencial ilegível: aparece sem e-mail */ }
    }
    return { configurada: Boolean(v.id && v.credencial_cifrada), clientEmail, planilhaId: v.id ?? null, aba: v.aba ?? null };
  });

  app.put('/api/gestor/planilha', async (req, reply) => {
    exigirGestor(req);
    const b = corpo(req.body);
    const planilhaId = textoCurto(b.planilhaId, 'ID da planilha', 200);
    const aba = tem(b, 'aba') ? textoCurto(b.aba, 'Aba', 100) : 'Leads';
    let cred: unknown;
    try {
      cred = typeof b.credencialJson === 'string' ? JSON.parse(b.credencialJson) : null;
    } catch {
      cred = null;
    }
    const c = cred as { client_email?: unknown; private_key?: unknown } | null;
    if (!c || typeof c !== 'object' || typeof c.client_email !== 'string' || !c.client_email
      || typeof c.private_key !== 'string' || !c.private_key) {
      return reply.code(422).send({ erro: 'Credencial inválida: cole o JSON da conta de serviço (com client_email e private_key)' });
    }
    const valor = { id: planilhaId, aba, credencial_cifrada: cifrar(b.credencialJson as string, deps.segredos.cifra) };
    await pool.query(
      `insert into config (chave, valor) values ('planilha', $1::jsonb) on conflict (chave) do update set valor = excluded.valor`,
      [JSON.stringify(valor)]);
    return { configurada: true, clientEmail: c.client_email, planilhaId, aba };
  });

  app.post('/api/gestor/planilha/testar', async (req, reply) => {
    exigirGestor(req);
    try {
      const planilha = await deps.planilha();
      if (!planilha) return reply.code(422).send({ erro: 'Planilha não configurada' });
      const cabecalhoCriado = await planilha.garantirCabecalho();
      const coluna = await planilha.lerColunaA();
      return { ok: true, cabecalhoCriado, linhas: coluna.slice(1).filter((c) => c.trim() !== '').length };
    } catch (e) {
      return reply.code(422).send({ erro: (e as Error).message });
    }
  });

  app.get('/api/gestor/planilha/fila', async (req) => {
    exigirGestor(req);
    const { rows } = await pool.query(
      `select f.lead_id, l.nome, l.telefone, f.desde, f.tentativas, f.proxima_em, f.erro
         from planilha_fila f join leads l on l.id = f.lead_id order by f.desde, f.lead_id`);
    return rows.map((r) => ({
      leadId: r.lead_id, nome: r.nome, telefone: r.telefone, telefoneFormatado: r.telefone ? formatarTelefone(r.telefone) : null,
      desde: r.desde.toISOString(),
      tentativas: r.tentativas, proximaEm: r.proxima_em.toISOString(), erro: r.erro,
    }));
  });

  app.post('/api/gestor/planilha/reenviar/:leadId', async (req) => {
    exigirGestor(req);
    const leadId = idDe((req.params as { leadId: string }).leadId);
    const { rows } = await pool.query('select 1 from leads where id = $1', [leadId]);
    if (!rows[0]) throw new ErroHttp(404, 'Lead não encontrado');
    await enfileirarPlanilha(pool, leadId, deps.relogio());
    return { ok: true };
  });
}
