import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, PlanilhaFalsa, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { criarEstado, iniciarAgendador, tique, type DepsAgendador } from '../server/agendador.js';
import { ate } from './ajuda/esperar.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let eventos: EmissorFalso;
let agora = new Date('2026-11-23T15:00:00Z'); // segunda 12:00 em São Paulo
let sbc: number;
let sa: number;
let motivoNaoAtendeu: number;
let deps: DepsAgendador;
const publicados: { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: any } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
let seq = 0;

const relogio = () => new Date(agora);
const em = (iso: string) => { agora = new Date(iso); };

async function lead(unidadeId: number, extra: Record<string, unknown> = {}): Promise<number> {
  const t = `55119${String(60000000 + ++seq).padStart(8, '0')}`;
  const campos = { unidade_id: unidadeId, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome: `Lead agendador ${seq}`,
    origem: 'formulario', entrada_em: '2026-11-23T14:00:00Z', ...extra };
  const ks = Object.keys(campos);
  return (await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos))).rows[0].id;
}

async function sdr(unidadeId: number): Promise<{ id: number; cookie: string }> {
  const id = await criarUsuario(pool, { login: `sdr-agd-${++seq}`, senha: 'x', unidadeId });
  return { id, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}

/** Ligação aberta de um SDR, com o lead travado como no fluxo real. */
async function abrirLigacao(s: { id: number }, unidadeId: number, extra: Record<string, unknown> = {}): Promise<{ id: number; leadId: number }> {
  const leadId = await lead(unidadeId, { estado: 'em_contato', tentativas: 1, travado_por: s.id });
  const campos = { lead_id: leadId, unidade_id: unidadeId, sdr_id: s.id, direcao: 'saida', call_id: `agd-${++seq}`,
    iniciada_em: new Date(agora.getTime() - 10 * 60_000), ...extra };
  const ks = Object.keys(campos);
  const id = (await pool.query(
    `insert into ligacoes (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos))).rows[0].id;
  return { id, leadId };
}

const ligacao = async (id: number) => (await pool.query('select * from ligacoes where id = $1', [id])).rows[0];
const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];
const avisosDe = async (trecho: string) =>
  (await pool.query('select * from avisos where texto like $1 order by id', [`%${trecho}%`])).rows;
const chamadas = (lista: string[]) => eventos.emit('call-list', { calls: lista.map((callId) => ({ sessionId: 'sess-sbc', callId, owner: 'x', status: 'connected' })) });

beforeAll(async () => {
  astra = new AstraFalso();
  eventos = new EmissorFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos, relogio }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  motivoNaoAtendeu = (await pool.query(`select id from motivos where nome = 'Não atendeu'`)).rows[0].id;
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
  deps = {
    pool, astra, eventos, planilha: async () => null, relogio, segredos: { cifra: 'x' },
    tempoReal: app.tempoReal, estado: criarEstado(eventos, undefined, relogio),
  };
});
afterAll(async () => { deps.estado?.parar(); await fechar(); });
afterEach(() => { vi.useRealTimers(); });

describe('reconciliação de ligações', () => {
  it('aberta há 4 h: encerrada como perdida, SDR avisado, e ele ainda consegue salvar o resultado (sem atendimento)', async () => {
    em('2026-11-23T15:00:00Z');
    const s = await sdr(sbc);
    const { id, leadId } = await abrirLigacao(s, sbc, { iniciada_em: new Date(agora.getTime() - 4 * 3_600_000) });
    publicados.length = 0;
    await tique(deps);
    const g = await ligacao(id);
    expect(g.encerrada_em.toISOString()).toBe(agora.toISOString());
    expect(g.fim_motivo).toBe('perdida');
    expect(g.resultado_em).toBeNull();
    expect((await leadDb(leadId)).travado_por).toBe(s.id); // só o resultado destrava
    expect(publicados.some((p) => p.alvo.usuarioId === s.id && p.evento.tipo === 'ligacao')).toBe(true);

    const r = await app.inject({ method: 'POST', url: `/api/ligacoes/${id}/resultado`, headers: { ...JSON_CT, cookie: s.cookie },
      payload: { motivoId: motivoNaoAtendeu } });
    expect(r.statusCode).toBe(200);
    expect((await ligacao(id)).resultado_em).not.toBeNull();
    expect((await leadDb(leadId)).travado_por).toBeNull();
  });

  it('não mexe em ligação recente, já encerrada ou com resultado', async () => {
    em('2026-11-23T15:00:00Z');
    const s = await sdr(sbc);
    const recente = await abrirLigacao(s, sbc, { iniciada_em: new Date(agora.getTime() - 2.5 * 3_600_000) });
    const s2 = await sdr(sbc);
    const fechada = await abrirLigacao(s2, sbc, { iniciada_em: new Date(agora.getTime() - 5 * 3_600_000), encerrada_em: new Date(agora.getTime() - 4 * 3_600_000), fim_motivo: 'x' });
    await tique(deps);
    expect((await ligacao(recente.id)).encerrada_em).toBeNull();
    expect((await ligacao(fechada.id)).fim_motivo).toBe('x');
  });

  it('call_id fora da última call-list há mais de 2 min: perdida; dentro da lista ou há menos de 2 min: intacta', async () => {
    em('2026-11-23T15:00:00Z');
    const a = await sdr(sbc), b = await sdr(sbc), c = await sdr(sbc);
    const sumida = await abrirLigacao(a, sbc, { iniciada_em: new Date(agora.getTime() - 5 * 60_000) });
    const viva = await abrirLigacao(b, sbc, { iniciada_em: new Date(agora.getTime() - 5 * 60_000) });
    const nova = await abrirLigacao(c, sbc, { iniciada_em: new Date(agora.getTime() - 60_000) });
    chamadas([(await ligacao(viva.id)).call_id]);
    await tique(deps);
    expect((await ligacao(sumida.id)).fim_motivo).toBe('perdida');
    expect((await ligacao(viva.id)).encerrada_em).toBeNull();
    expect((await ligacao(nova.id)).encerrada_em).toBeNull();
  });

  it('call-list velha: só fecha ligação que já existia quando a lista foi montada (iniciada antes de recebidaEm - 30 s)', async () => {
    em('2026-11-23T15:00:00Z');
    const a = await sdr(sbc), b = await sdr(sbc);
    const antiga = await abrirLigacao(a, sbc, { iniciada_em: new Date(agora.getTime() - 5 * 60_000) });
    const estado = criarEstado(eventos, undefined, relogio);
    try {
      chamadas([]); // lista recebida às 15:00 (o motor pode deixar de mandar as seguintes)
      em('2026-11-23T15:06:00Z');
      const nova = await abrirLigacao(b, sbc, { iniciada_em: new Date('2026-11-23T15:01:00Z') }); // nasceu depois da lista
      await tique({ ...deps, estado });
      expect((await ligacao(antiga.id)).fim_motivo).toBe('perdida');
      expect((await ligacao(nova.id)).encerrada_em).toBeNull();
      // Também a que começou nos 30 s antes da lista (o motor pode ainda não tê-la listado).
      em('2026-11-23T15:10:00Z');
      const c = await sdr(sbc);
      const quase = await abrirLigacao(c, sbc, { iniciada_em: new Date('2026-11-23T15:05:40Z') });
      em('2026-11-23T15:06:00Z');
      chamadas([]);
      em('2026-11-23T15:10:00Z');
      await tique({ ...deps, estado });
      expect((await ligacao(quase.id)).encerrada_em).toBeNull();
    } finally {
      estado.parar();
    }
  });

  it('sem call-list recebida, a regra da lista não vale (só as 3 h)', async () => {
    em('2026-11-23T15:00:00Z');
    const s = await sdr(sbc);
    const g = await abrirLigacao(s, sbc, { iniciada_em: new Date(agora.getTime() - 10 * 60_000) });
    await tique({ ...deps, estado: criarEstado() });
    expect((await ligacao(g.id)).encerrada_em).toBeNull();
  });

  it('call_id nulo (queda entre o commit e o motor) há mais de 2 min: perdida', async () => {
    em('2026-11-23T15:00:00Z');
    const s = await sdr(sbc);
    const g = await abrirLigacao(s, sbc, { call_id: null, iniciada_em: new Date(agora.getTime() - 3 * 60_000) });
    const s2 = await sdr(sbc);
    const recente = await abrirLigacao(s2, sbc, { call_id: null, iniciada_em: new Date(agora.getTime() - 30_000) });
    await tique({ ...deps, estado: criarEstado() });
    expect((await ligacao(g.id)).fim_motivo).toBe('perdida');
    expect((await ligacao(recente.id)).encerrada_em).toBeNull();
  });

  it('conectado/desconectado limpam a call-list; só uma call-list NOVA reconcilia (e vale a regra da lista)', async () => {
    em('2026-11-23T15:00:00Z');
    const s = await sdr(sbc);
    const g = await abrirLigacao(s, sbc, { iniciada_em: new Date(agora.getTime() - 5 * 60_000) });
    const ag = iniciarAgendador({ ...deps, estado: undefined });
    try {
      chamadas(['outra-chamada']); // lista antiga: g não está nela, mas a reconciliação já rodou nesse evento
      await ate(async () => (await ligacao(g.id)).fim_motivo === 'perdida');
    } finally {
      ag.parar();
    }
    // Agora: lista guardada, reconexão, tique sem lista nova → nada fecha.
    const g2 = await abrirLigacao(await sdr(sbc), sbc, { iniciada_em: new Date(agora.getTime() - 5 * 60_000) });
    const estado = criarEstado(eventos, undefined, relogio);
    try {
      eventos.emit('call-list', { calls: [] }); // estado vê lista vazia (g2 ausente) ...
      eventos.emit('conectado', {}); // ... mas a reconexão a descarta
      await tique({ ...deps, estado });
      expect((await ligacao(g2.id)).encerrada_em).toBeNull();
      eventos.emit('call-list', { calls: [] });
      await tique({ ...deps, estado });
      expect((await ligacao(g2.id)).fim_motivo).toBe('perdida');
    } finally {
      estado.parar();
    }
    const g3 = await abrirLigacao(await sdr(sbc), sbc, { iniciada_em: new Date(agora.getTime() - 5 * 60_000) });
    const estado2 = criarEstado(eventos, undefined, relogio);
    try {
      eventos.emit('call-list', { calls: [] });
      eventos.emit('desconectado', {});
      await tique({ ...deps, estado: estado2 });
      expect((await ligacao(g3.id)).encerrada_em).toBeNull();
    } finally {
      estado2.parar();
    }
  });
});

describe('aviso de lead parado', () => {
  it('sexta... sábado 12:30 → segunda 08:20 = 50 min úteis (sem aviso); 08:40 = 70 (aviso, uma vez só)', async () => {
    const id = await lead(sbc, { nome: 'Parada Sabado', entrada_em: '2026-11-21T15:30:00Z' }); // sáb 12:30 (-03)
    em('2026-11-23T11:20:00Z'); // seg 08:20
    await tique(deps);
    expect(await avisosDe('Parada Sabado')).toHaveLength(0);
    expect((await leadDb(id)).alerta_parado_em).toBeNull();

    em('2026-11-23T11:40:00Z'); // seg 08:40
    publicados.length = 0;
    await tique(deps);
    const av = await avisosDe('Parada Sabado');
    expect(av.map((a) => [a.papel, a.unidade_id])).toEqual([['gestor', null], ['sdr', sbc]]);
    expect(av[0].texto).toContain('60');
    expect((await leadDb(id)).alerta_parado_em.toISOString()).toBe(agora.toISOString());
    expect(publicados.some((p) => p.evento.tipo === 'aviso' && p.alvo.unidadeId === sbc && p.alvo.papel === 'gestor')).toBe(true);

    em('2026-11-23T12:00:00Z');
    await tique(deps);
    expect(await avisosDe('Parada Sabado')).toHaveLength(2);
  });

  it('lead reaberto (perdido → novo pelo formulário) volta a alertar depois de mais 1 h útil de espera', async () => {
    const { processarMensagem } = await import('../server/leads/entrada.js');
    const { unidadePorSlug } = await import('../server/leads/repo.js');
    const FRASE = 'Vim pelo formulário do site e quero agendar avaliação';
    await pool.query(`update unidades set frases = $1 where id = $2`, [[FRASE], sbc]);
    const un = (await unidadePorSlug(pool, 'sbc'))!;
    em('2026-11-23T11:00:00Z'); // seg 08:00
    const chat = '5511933330001@s.whatsapp.net';
    const dadosMsg = { id: 'agd-msg-1', chat, sender: chat, fromMe: false, isGroup: false, pushName: 'Reaberta Agd', timestamp: 0, type: 'text', text: FRASE };
    const depsLeads = { pool, astra, relogio, tempoReal: app.tempoReal } as never;
    await processarMensagem(depsLeads, un, dadosMsg);
    const l = (await pool.query(`select id from leads where nome = 'Reaberta Agd'`)).rows[0].id;
    em('2026-11-23T12:30:00Z'); // 09:30: 90 min úteis
    await tique(deps);
    expect(await avisosDe('Reaberta Agd')).toHaveLength(2);
    expect((await leadDb(l)).alerta_parado_em).not.toBeNull();

    await pool.query(`update leads set estado = 'perdido' where id = $1`, [l]);
    em('2026-11-23T12:40:00Z');
    await processarMensagem(depsLeads, un, { ...dadosMsg, id: 'agd-msg-2' });
    expect((await leadDb(l))).toMatchObject({ estado: 'novo', alerta_parado_em: null });
    await tique(deps); // recém-reaberto: ainda sem 60 min
    expect(await avisosDe('Reaberta Agd')).toHaveLength(2);
    em('2026-11-23T13:50:00Z'); // 70 min úteis depois da reabertura
    await tique(deps);
    expect(await avisosDe('Reaberta Agd')).toHaveLength(4);
  });

  it('iniciar a ligação limpa alerta_parado_em', async () => {
    em('2026-11-23T15:00:00Z');
    const s = await sdr(sbc);
    await pool.query(`update unidades set sessao_wa = 'sess-sbc' where id = $1`, [sbc]);
    const l = await lead(sbc, { alerta_parado_em: new Date(agora.getTime() - 3_600_000) });
    const r = await app.inject({ method: 'POST', url: '/api/ligacoes', headers: { ...JSON_CT, cookie: s.cookie }, payload: { leadId: l } });
    expect(r.statusCode).toBe(200);
    expect((await leadDb(l)).alerta_parado_em).toBeNull();
  });

  it('lead que saiu de novo não é avisado e tem o controle limpo', async () => {
    em('2026-11-23T11:40:00Z');
    const id = await lead(sbc, { nome: 'Parada Chamada', entrada_em: '2026-11-21T15:30:00Z', estado: 'em_contato' });
    await tique(deps);
    expect(await avisosDe('Parada Chamada')).toHaveLength(0);
    await pool.query(`update leads set alerta_parado_em = $2 where id = $1`, [id, agora]);
    await tique(deps);
    expect((await leadDb(id)).alerta_parado_em).toBeNull();
  });

  it('respeita o limite configurado em config', async () => {
    await pool.query(`update config set valor = '10' where chave = 'alerta_lead_parado_min'`);
    try {
      em('2026-11-23T11:20:00Z');
      await lead(sa, { nome: 'Parada Limite', entrada_em: '2026-11-23T11:00:00Z' }); // 20 min úteis
      await tique(deps);
      expect(await avisosDe('Parada Limite')).toHaveLength(2);
    } finally {
      await pool.query(`update config set valor = '60' where chave = 'alerta_lead_parado_min'`);
    }
  });
});

describe('número de WhatsApp da unidade', () => {
  const sessao = (state: string, paired = true) => [{ id: 'sess-agd', state, paired, jid: '5511@s.whatsapp.net' }];
  const aviso = () => avisosDe('Santo André desconectou');
  const wa = () => publicados.filter((p) => p.evento.tipo === 'wa' && p.evento.unidadeId === sa);
  const armar = async (conectado: boolean | null) => {
    await pool.query(`update unidades set sessao_wa = 'sess-agd', wa_conectado = $2 where id = $1`, [sa, conectado]);
    await pool.query(`delete from avisos where texto like '%Santo André desconectou%'`);
    publicados.length = 0;
  };
  afterEach(() => { delete astra.retornos.listarSessoes; });

  it('open → connecting → open entre tiques: nenhum aviso (reconexão normal)', async () => {
    const estado = criarEstado();
    const d = { ...deps, estado };
    await armar(true);
    astra.retornos.listarSessoes = sessao('connecting');
    await tique(d);
    astra.retornos.listarSessoes = sessao('open');
    await tique(d);
    expect(await aviso()).toHaveLength(0);
    expect((await pool.query('select wa_conectado from unidades where id = $1', [sa])).rows[0].wa_conectado).toBe(true);
  });

  it('open → logged_out por 2 tiques: exatamente 1 aviso e evento wa; sem repetir; volta publica wa na hora', async () => {
    const estado = criarEstado();
    const d = { ...deps, estado };
    await armar(true);
    astra.retornos.listarSessoes = sessao('logged_out');
    await tique(d);
    expect(await aviso()).toHaveLength(0); // ainda não confirmado
    await tique(d);
    const av = await aviso();
    expect(av).toHaveLength(1);
    expect(av[0]).toMatchObject({ papel: 'gestor', unidade_id: null });
    expect(wa().filter((p) => p.evento.conectado === false)).toHaveLength(1);
    await tique(d);
    await tique(d);
    expect(await aviso()).toHaveLength(1);
    astra.retornos.listarSessoes = sessao('open');
    publicados.length = 0;
    await tique(d);
    expect(await aviso()).toHaveLength(1);
    expect(wa().filter((p) => p.evento.conectado === true)).toHaveLength(1);
  });

  it('qr (paired false) conta como não conectado', async () => {
    const estado = criarEstado();
    const d = { ...deps, estado };
    await armar(true);
    astra.retornos.listarSessoes = sessao('qr', false);
    await tique(d);
    await tique(d);
    expect(await aviso()).toHaveLength(1);
  });

  it('guarda o número do WhatsApp da sessão aberta (sem o dispositivo); fora do ar mantém o último', async () => {
    const estado = criarEstado();
    const d = { ...deps, estado };
    await armar(true);
    await pool.query('update unidades set wa_numero = null where id = $1', [sa]);
    astra.retornos.listarSessoes = [{ id: 'sess-agd', state: 'open', paired: true, jid: '5511940001234:12@s.whatsapp.net' }];
    await tique(d);
    const numero = async () => (await pool.query('select wa_numero from unidades where id = $1', [sa])).rows[0].wa_numero;
    expect(await numero()).toBe('5511940001234');
    astra.retornos.listarSessoes = [{ id: 'sess-agd', state: 'open', paired: true, jid: '5511940005678@s.whatsapp.net' }];
    await tique(d);
    expect(await numero()).toBe('5511940005678');
    astra.retornos.listarSessoes = sessao('logged_out');
    await tique(d);
    await tique(d);
    expect(await numero()).toBe('5511940005678');
    // jid que não é telefone (LID) não vira número
    astra.retornos.listarSessoes = [{ id: 'sess-agd', state: 'open', paired: true, jid: '123456789012345@lid' }];
    await tique(d);
    expect(await numero()).toBe('5511940005678');
  });

  it('paired true mas state diferente de open não é conectado; sessão ausente da lista também cai (2 tiques)', async () => {
    const estado = criarEstado();
    const d = { ...deps, estado };
    await armar(true);
    astra.retornos.listarSessoes = [];
    await tique(d);
    await tique(d);
    expect(await aviso()).toHaveLength(1);
  });
});

describe('tique', () => {
  it('retorno agendado que venceu publica `fila` à unidade, uma vez', async () => {
    em('2026-11-23T15:00:00Z');
    const l = await lead(sbc, { estado: 'aguardando_retorno', proximo_contato: new Date(agora.getTime() + 30_000), retorno_agendado: true });
    await tique(deps); // fixa a janela
    em('2026-11-23T15:01:00Z');
    publicados.length = 0;
    await tique(deps);
    expect(publicados.filter((p) => p.evento.tipo === 'fila' && p.evento.leadId === l)).toHaveLength(1);
    em('2026-11-23T15:02:00Z');
    publicados.length = 0;
    await tique(deps);
    expect(publicados.filter((p) => p.evento.tipo === 'fila' && p.evento.leadId === l)).toHaveLength(0);
  });

  it('processa a fila da planilha', async () => {
    const p = new PlanilhaFalsa();
    const l = await lead(sbc, { nome: 'Para planilha' });
    await pool.query('insert into planilha_fila (lead_id, desde, tentativas, proxima_em) values ($1, $2, 0, $2)', [l, agora]);
    await tique({ ...deps, planilha: async () => p });
    expect(p.de('acrescentar')).toHaveLength(1);
    expect((await pool.query('select 1 from planilha_fila where lead_id = $1', [l])).rowCount).toBe(0);
  });

  it('faxina diária: apaga mensagens vistas com mais de 30 dias e sessões vencidas (no máximo uma vez por dia)', async () => {
    em('2026-11-23T15:00:00Z');
    const dia = 86_400_000;
    const msg = (id: string, dias: number) => pool.query('insert into mensagens_vistas (msg_id, recebida_em) values ($1, $2)', [id, new Date(agora.getTime() - dias * dia)]);
    const s = await sdr(sbc);
    const sessao = (hash: string, expira: Date) =>
      pool.query('insert into sessoes (token_hash, usuario_id, criada_em, expira_em) values ($1,$2,$3,$4)', [hash, s.id, new Date(agora.getTime() - 40 * dia), expira]);
    await msg('faxina-velha', 31);
    await msg('faxina-nova', 29);
    await sessao('faxina-vencida', new Date(agora.getTime() - 1000));
    await sessao('faxina-valida', new Date(agora.getTime() + dia));
    const estado = criarEstado();
    await tique({ ...deps, estado });
    const existe = async (tabela: string, col: string, v: string) => (await pool.query(`select 1 from ${tabela} where ${col} = $1`, [v])).rowCount;
    expect(await existe('mensagens_vistas', 'msg_id', 'faxina-velha')).toBe(0);
    expect(await existe('mensagens_vistas', 'msg_id', 'faxina-nova')).toBe(1);
    expect(await existe('sessoes', 'token_hash', 'faxina-vencida')).toBe(0);
    expect(await existe('sessoes', 'token_hash', 'faxina-valida')).toBe(1);
    // Uma hora depois não roda de novo; um dia depois, sim.
    await msg('faxina-velha-2', 40);
    em('2026-11-23T16:00:00Z');
    await tique({ ...deps, estado });
    expect(await existe('mensagens_vistas', 'msg_id', 'faxina-velha-2')).toBe(1);
    em('2026-11-24T15:00:00Z');
    await tique({ ...deps, estado });
    expect(await existe('mensagens_vistas', 'msg_id', 'faxina-velha-2')).toBe(0);
    em('2026-11-23T15:00:00Z');
  });

  it('nunca lança: falha numa etapa não impede as outras', async () => {
    em('2026-11-23T15:00:00Z');
    const s = await sdr(sbc);
    const g = await abrirLigacao(s, sbc, { iniciada_em: new Date(agora.getTime() - 4 * 3_600_000) });
    astra.erros.listarSessoes = new Error('motor fora');
    const log = vi.fn();
    try {
      await expect(tique({ ...deps, log: { error: log } })).resolves.toBeUndefined();
    } finally {
      delete astra.erros.listarSessoes;
    }
    expect(log).toHaveBeenCalledTimes(1);
    expect((await ligacao(g.id)).fim_motivo).toBe('perdida');
  });

  it('não roda por cima de si mesmo', async () => {
    let solta!: () => void;
    const trava = new Promise<void>((r) => { solta = r; });
    astra.retornos.listarSessoes = (async () => { await trava; return []; }) as never;
    const antes = astra.de('listarSessoes').length;
    const a = tique(deps);
    await new Promise((r) => setTimeout(r, 300));
    const b = tique(deps); // a primeira ainda está presa em listarSessoes
    await b;
    solta();
    await a;
    delete astra.retornos.listarSessoes;
    expect(astra.de('listarSessoes').length - antes).toBe(1);
    await tique(deps); // liberou: roda de novo
    expect(astra.de('listarSessoes').length - antes).toBe(2);
  });
});

describe('iniciarAgendador', () => {
  it('roda tique a cada 60 s e para de vez com parar()', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const ag = iniciarAgendador(deps);
    const antes = astra.de('listarSessoes').length;
    vi.advanceTimersByTime(60_000);
    const fim = Date.now() + 3000;
    while (Date.now() < fim && astra.de('listarSessoes').length === antes) await new Promise((r) => setTimeout(r, 20));
    expect(astra.de('listarSessoes').length).toBe(antes + 1);
    ag.parar();
    await new Promise((r) => setTimeout(r, 100));
    vi.advanceTimersByTime(180_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(astra.de('listarSessoes').length).toBe(antes + 1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
