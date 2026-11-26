import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, PlanilhaFalsa, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { ErroAstra } from '../server/astra/porta.js';
import { decifrar } from '../server/planilha/google.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let eventos: EmissorFalso;
let planilha: PlanilhaFalsa;
let segredoCifra: string;
const agora = new Date('2026-11-23T15:00:00Z');
let sbc: number;
let sa: number;
let gestor: { id: number; cookie: string };
let sdr: { id: number; cookie: string };
const publicados: { alvo: unknown; evento: { tipo: string; [k: string]: any } }[] = [];
const JSON_CT = { 'content-type': 'application/json' };

const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, cookie = gestor.cookie) =>
  app.inject({ method, url, headers: method === 'GET' ? { cookie } : { ...JSON_CT, cookie }, payload: method === 'GET' ? undefined : (payload ?? {}) as any });

async function ate(cond: () => boolean, ms = 2000): Promise<void> {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condição não satisfeita a tempo');
}

const credencial = JSON.stringify({ client_email: 'robo@proj.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nSEGREDOSECRETO\n-----END PRIVATE KEY-----\n' });

beforeAll(async () => {
  astra = new AstraFalso();
  eventos = new EmissorFalso();
  planilha = new PlanilhaFalsa();
  const { randomBytes } = await import('node:crypto');
  segredoCifra = randomBytes(32).toString('hex');
  ({ app, pool, fechar } = await appDeTeste({
    astra, eventos, relogio: () => new Date(agora), planilha: async () => planilha, segredos: { cifra: segredoCifra },
  }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  await pool.query(`update unidades set sessao_wa = 'sess-sbc' where id = $1`, [sbc]);
  const g = await criarUsuario(pool, { login: 'chefe', senha: 'x', papel: 'gestor' });
  gestor = { id: g, cookie: `ligar_sessao=${await criarSessao(pool, g, agora)}` };
  const s = await criarUsuario(pool, { login: 'sdr1', senha: 'x', unidadeId: sbc });
  sdr = { id: s, cookie: `ligar_sessao=${await criarSessao(pool, s, agora)}` };
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
});
afterAll(async () => { await fechar(); });

describe('permissões', () => {
  it('SDR em /api/gestor/* → 403, sem sessão → 401', async () => {
    const rotas: ['GET' | 'POST' | 'PUT', string][] = [
      ['GET', '/api/gestor/unidades'], ['GET', `/api/gestor/unidades/${sbc}`], ['PUT', `/api/gestor/unidades/${sbc}`],
      ['POST', `/api/gestor/unidades/${sbc}/conectar`], ['POST', `/api/gestor/unidades/${sbc}/desconectar`], ['GET', '/api/gestor/wa'],
      ['GET', '/api/gestor/usuarios'], ['POST', '/api/gestor/usuarios'], ['PUT', `/api/gestor/usuarios/${sdr.id}`],
      ['POST', `/api/gestor/usuarios/${sdr.id}/senha`], ['GET', '/api/gestor/motivos'], ['POST', '/api/gestor/motivos'],
      ['PUT', '/api/gestor/motivos/1'], ['GET', '/api/gestor/config'], ['PUT', '/api/gestor/config'],
      ['GET', '/api/gestor/planilha'], ['PUT', '/api/gestor/planilha'], ['POST', '/api/gestor/planilha/testar'],
      ['GET', '/api/gestor/planilha/fila'], ['POST', '/api/gestor/planilha/reenviar/1'],
    ];
    for (const [m, url] of rotas) {
      expect((await req(m, url, {}, sdr.cookie)).statusCode, `${m} ${url}`).toBe(403);
    }
    expect((await app.inject({ method: 'GET', url: '/api/gestor/unidades' })).statusCode).toBe(401);
  });
});

describe('unidades', () => {
  it('lista sem expor o segredo do webhook', async () => {
    const r = await req('GET', '/api/gestor/unidades');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toHaveLength(4);
    expect(r.body).not.toContain('webhook_segredo');
    expect(r.json().find((x: any) => x.id === sbc)).toMatchObject({ slug: 'sbc', sessaoWa: 'sess-sbc' });
  });

  it('PUT grava nome, frases e horário', async () => {
    const horario = { 1: { abre: '09:00', fecha: '18:30' }, 6: { abre: '08:00', fecha: '12:00' } };
    const r = await req('PUT', `/api/gestor/unidades/${sa}`, { nome: 'Santo André Centro', frases: ['Oi, quero agendar', 'Vim pelo anúncio'], horario });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ nome: 'Santo André Centro', frases: ['Oi, quero agendar', 'Vim pelo anúncio'], horario });
    const db = (await pool.query('select nome, frases, horario from unidades where id = $1', [sa])).rows[0];
    expect(db.horario).toEqual(horario);
    expect(db.frases).toHaveLength(2);
  });

  it('PUT rejeita horário e frases inválidos', async () => {
    const ruim = [
      { horario: { 7: { abre: '08:00', fecha: '09:00' } } },
      { horario: { 1: { abre: '8:00', fecha: '20:00' } } },
      { horario: { 1: { abre: '20:00', fecha: '08:00' } } },
      { horario: { 1: { abre: '08:00', fecha: '08:00' } } },
      { horario: { 1: { abre: '08:00', fecha: '24:00' } } },
      { horario: 'x' },
      { frases: Array.from({ length: 11 }, (_, i) => `f${i}`) },
      { frases: ['ok', ''] },
      { frases: ['ok', '   '] },
      { frases: ['x'.repeat(301)] },
      { frases: 'texto' },
      { nome: '' },
    ];
    for (const corpo of ruim) {
      expect((await req('PUT', `/api/gestor/unidades/${sa}`, corpo)).statusCode, JSON.stringify(corpo).slice(0, 60)).toBe(400);
    }
    expect((await req('PUT', `/api/gestor/unidades/${sa}`, { frases: ['x'.repeat(300)] })).statusCode).toBe(200);
    expect((await req('PUT', '/api/gestor/unidades/9999', { nome: 'x' })).statusCode).toBe(404);
  });
});

describe('WhatsApp das unidades', () => {
  it('conectar sem sessão: cria no motor, grava, configura webhook com URL e segredo e chama parear', async () => {
    const segredo = (await pool.query('select webhook_segredo from unidades where id = $1', [sa])).rows[0].webhook_segredo;
    const r = await req('POST', `/api/gestor/unidades/${sa}/conectar`);
    expect(r.statusCode).toBe(200);
    const criadas = astra.de('criarSessao');
    expect(criadas.at(-1)).toEqual(['Discador Santo André Centro']);
    const sessao = (await pool.query('select sessao_wa from unidades where id = $1', [sa])).rows[0].sessao_wa;
    expect(sessao).toMatch(/^sessao-/);
    expect(astra.de('configurarWebhook').at(-1)).toEqual([sessao, 'http://172.18.0.1:3020/interno/mensagens/santo-andre', segredo]);
    expect(astra.de('parear').at(-1)).toEqual([sessao]);
    // ordem: criar → webhook → parear
    const ordem = astra.chamadas.map((c) => c.metodo).filter((m) => ['criarSessao', 'configurarWebhook', 'parear'].includes(m)).slice(-3);
    expect(ordem).toEqual(['criarSessao', 'configurarWebhook', 'parear']);
  });

  it('conectar com sessão existente não cria outra', async () => {
    const antes = astra.de('criarSessao').length;
    expect((await req('POST', `/api/gestor/unidades/${sbc}/conectar`)).statusCode).toBe(200);
    expect(astra.de('criarSessao').length).toBe(antes);
    expect(astra.de('parear').at(-1)).toEqual(['sess-sbc']);
    expect(astra.de('configurarWebhook').at(-1)).toEqual(['sess-sbc', 'http://172.18.0.1:3020/interno/mensagens/sbc', expect.any(String)]);
  });

  it('erro do motor vira a mensagem dele (503 repassado, 500 vira 502)', async () => {
    astra.erros.parear = new ErroAstra(503, 'Motor indisponível');
    const r = await req('POST', `/api/gestor/unidades/${sbc}/conectar`);
    expect(r.statusCode).toBe(503);
    expect(r.json().erro).toBe('Motor indisponível');
    astra.erros.parear = new ErroAstra(500, 'quebrou');
    expect((await req('POST', `/api/gestor/unidades/${sbc}/conectar`)).statusCode).toBe(502);
    delete astra.erros.parear;
  });

  it('eventos session-qr e auth-state são publicados ao gestor como tipo wa', async () => {
    publicados.length = 0;
    eventos.emit('session-qr', { sessionId: 'sess-sbc', qr: '2@QRBRUTO' });
    await ate(() => publicados.length === 1);
    expect(publicados[0]).toEqual({ alvo: { papel: 'gestor' }, evento: { tipo: 'wa', unidadeId: sbc, qr: '2@QRBRUTO', estado: 'aguardando_qr', conectado: false } });
    eventos.emit('auth-state', { sessionId: 'sess-sbc', paired: true, state: 'open' });
    await ate(() => publicados.length === 2);
    expect(publicados[1].evento).toEqual({ tipo: 'wa', unidadeId: sbc, estado: 'conectado', conectado: true });
    eventos.emit('session-qr', { sessionId: 'sessao-desconhecida', qr: 'x' });
    await new Promise((r) => setTimeout(r, 100));
    expect(publicados).toHaveLength(2);
  });

  it('estado do número também vai aos SDRs da unidade, sem o QR', async () => {
    publicados.length = 0;
    eventos.emit('auth-state', { sessionId: 'sess-sbc', paired: false, state: 'qr', qr: '2@SEGREDO' });
    await ate(() => publicados.length === 2);
    expect(publicados[0].alvo).toEqual({ papel: 'gestor' });
    expect(publicados[0].evento.qr).toBe('2@SEGREDO');
    expect(publicados[1].alvo).toEqual({ unidadeId: sbc });
    expect(JSON.stringify(publicados[1].evento)).not.toContain('SEGREDO');
    expect(publicados[1].evento).toMatchObject({ tipo: 'wa', unidadeId: sbc, conectado: false });
    publicados.length = 0;
    eventos.emit('auth-state', { sessionId: 'sess-sbc', paired: true, state: 'open' });
    await ate(() => publicados.length === 1);
    expect(publicados[0].alvo).toEqual({ papel: 'gestor', unidadeId: sbc });
  });

  it('desconectar chama o motor; sem sessão → 409', async () => {
    const r = await req('POST', `/api/gestor/unidades/${sbc}/desconectar`);
    expect(r.statusCode).toBe(200);
    expect(astra.de('desconectar').at(-1)).toEqual(['sess-sbc']);
    const sem = (await pool.query("select id from unidades where slug = 'alphaville'")).rows[0].id;
    expect((await req('POST', `/api/gestor/unidades/${sem}/desconectar`)).statusCode).toBe(409);
  });

  it('GET /wa mostra o estado das 4 unidades', async () => {
    astra.retornos.listarSessoes = [{ id: 'sess-sbc', state: 'open', paired: true, jid: 'x' }];
    const r = await req('GET', '/api/gestor/wa');
    expect(r.statusCode).toBe(200);
    const lista = r.json();
    expect(lista).toHaveLength(4);
    expect(lista.find((x: any) => x.unidadeId === sbc)).toMatchObject({ estado: 'conectado', conectado: true, sessao: 'sess-sbc' });
    expect(lista.find((x: any) => x.slug === 'alphaville')).toMatchObject({ estado: 'sem_sessao', conectado: false });
    delete astra.retornos.listarSessoes;
  });

  it('dois cliques em Conectar ao mesmo tempo: uma sessão só fica gravada; a sobra é descartada no motor', async () => {
    const alpha = (await pool.query("select id from unidades where slug = 'alphaville'")).rows[0].id;
    let n = 0;
    astra.retornos.criarSessao = (async () => { await new Promise((r) => setTimeout(r, 50)); return `sessao-dupla-${++n}`; }) as never;
    try {
      const [r1, r2] = await Promise.all([req('POST', `/api/gestor/unidades/${alpha}/conectar`), req('POST', `/api/gestor/unidades/${alpha}/conectar`)]);
      expect([r1.statusCode, r2.statusCode]).toEqual([200, 200]);
      const gravada = (await pool.query('select sessao_wa from unidades where id = $1', [alpha])).rows[0].sessao_wa;
      expect(r1.json().sessao).toBe(gravada);
      expect(r2.json().sessao).toBe(gravada);
      const sobra = gravada === 'sessao-dupla-1' ? 'sessao-dupla-2' : 'sessao-dupla-1';
      expect(astra.de('desconectar')).toContainEqual([sobra]);
      expect(astra.de('desconectar')).not.toContainEqual([gravada]);
      expect(astra.de('parear').slice(-2)).toEqual([[gravada], [gravada]]);
    } finally {
      delete astra.retornos.criarSessao;
    }
  });

  it('o endereço do webhook vem da configuração (WEBHOOK_BASE)', async () => {
    const outro = new AstraFalso();
    const t = await appDeTeste({ astra: outro, webhookBase: 'http://10.9.8.7:4000/' });
    try {
      const g = await criarUsuario(t.pool, { login: 'chefe-wh', senha: 'x', papel: 'gestor' });
      const cookie = `ligar_sessao=${await criarSessao(t.pool, g, new Date())}`;
      const u = (await t.pool.query("select id from unidades where slug = 'sbc'")).rows[0].id;
      const r = await t.app.inject({ method: 'POST', url: `/api/gestor/unidades/${u}/conectar`, headers: { ...JSON_CT, cookie }, payload: {} });
      expect(r.statusCode).toBe(200);
      expect(outro.de('configurarWebhook').at(-1)?.[1]).toBe('http://10.9.8.7:4000/interno/mensagens/sbc');
    } finally {
      await t.fechar();
    }
  });
});

describe('usuários', () => {
  it('cria com login aparado e minúsculo, gera senha mostrada uma vez; duplicado (qualquer caixa) → 409', async () => {
    const r = await req('POST', '/api/gestor/usuarios', { nome: 'Maria', login: '  Maria.Silva ', papel: 'sdr', unidadeId: sbc });
    expect(r.statusCode).toBe(201);
    const u = r.json();
    expect(u).toMatchObject({ nome: 'Maria', login: 'maria.silva', papel: 'sdr', unidadeId: sbc, ativo: true });
    expect(typeof u.senha).toBe('string');
    expect(u.senha.length).toBeGreaterThanOrEqual(12);
    expect((await pool.query('select senha_hash from usuarios where id = $1', [u.id])).rows[0].senha_hash).not.toContain(u.senha);
    const entrar = await app.inject({ method: 'POST', url: '/api/entrar', headers: JSON_CT, payload: { login: 'MARIA.silva', senha: u.senha } });
    expect(entrar.statusCode).toBe(200);
    const dup = await req('POST', '/api/gestor/usuarios', { nome: 'Outra', login: 'MARIA.SILVA', papel: 'sdr', unidadeId: sbc });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().erro).toBe('Login já existe');
  });

  it('SDR sem unidade → 400; papel inválido → 400; unidade inexistente → 400; gestor ignora unidade', async () => {
    expect((await req('POST', '/api/gestor/usuarios', { nome: 'X', login: 'x1', papel: 'sdr' })).statusCode).toBe(400);
    expect((await req('POST', '/api/gestor/usuarios', { nome: 'X', login: 'x1', papel: 'sdr', unidadeId: 9999 })).statusCode).toBe(400);
    expect((await req('POST', '/api/gestor/usuarios', { nome: 'X', login: 'x1', papel: 'chefe' })).statusCode).toBe(400);
    const g = await req('POST', '/api/gestor/usuarios', { nome: 'G2', login: 'g2', papel: 'gestor', unidadeId: sbc });
    expect(g.statusCode).toBe(201);
    expect(g.json().unidadeId).toBeNull();
  });

  it('lista sem hash de senha', async () => {
    const r = await req('GET', '/api/gestor/usuarios');
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('senha_hash');
    expect(r.body).not.toContain('scrypt$');
    expect(r.json().length).toBeGreaterThanOrEqual(3);
  });

  it('PUT altera dados; login duplicado → 409', async () => {
    const id = await criarUsuario(pool, { login: 'joao', senha: 'x', nome: 'João', unidadeId: sbc });
    const r = await req('PUT', `/api/gestor/usuarios/${id}`, { nome: 'João Pedro', unidadeId: sa });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ nome: 'João Pedro', login: 'joao', unidadeId: sa });
    expect((await req('PUT', `/api/gestor/usuarios/${id}`, { login: 'CHEFE' })).statusCode).toBe(409);
    expect((await req('PUT', `/api/gestor/usuarios/${id}`, { unidadeId: null })).statusCode).toBe(400);
    expect((await req('PUT', '/api/gestor/usuarios/99999', { nome: 'x' })).statusCode).toBe(404);
  });

  it('desativar encerra as sessões; o gestor não desativa a si mesmo (409)', async () => {
    const id = await criarUsuario(pool, { login: 'saindo', senha: 'x', unidadeId: sbc });
    const cookie = `ligar_sessao=${await criarSessao(pool, id, agora)}`;
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie } })).statusCode).toBe(200);
    expect((await req('PUT', `/api/gestor/usuarios/${id}`, { ativo: false })).statusCode).toBe(200);
    expect((await pool.query('select count(*)::int as n from sessoes where usuario_id = $1', [id])).rows[0].n).toBe(0);
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie } })).statusCode).toBe(401);
    const eu = await req('PUT', `/api/gestor/usuarios/${gestor.id}`, { ativo: false });
    expect(eu.statusCode).toBe(409);
    expect((await pool.query('select ativo from usuarios where id = $1', [gestor.id])).rows[0].ativo).toBe(true);
  });

  it('SDR com resultado de ligação pendente não pode ser desativado nem trocar de unidade (409); nome sim', async () => {
    const id = await criarUsuario(pool, { login: 'pendente', senha: 'x', unidadeId: sbc });
    const t = '5511987650999';
    const l = (await pool.query(
      `insert into leads (unidade_id, telefone, telefone_chave, origem, travado_por) values ($1,$2,$3,'avulso',$4) returning id`,
      [sbc, t, '55118765' + '0999', id])).rows[0].id;
    const g = (await pool.query(
      `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, call_id, iniciada_em, encerrada_em) values ($1,$2,$3,'saida','pend-1',$4,$4) returning id`,
      [l, sbc, id, agora])).rows[0].id;
    const msg = 'Este SDR tem um resultado de ligação pendente. Salve o resultado antes.';
    for (const corpo of [{ ativo: false }, { unidadeId: sa }, { papel: 'gestor' }]) {
      const r = await req('PUT', `/api/gestor/usuarios/${id}`, corpo);
      expect(r.statusCode, JSON.stringify(corpo)).toBe(409);
      expect(r.json().erro).toBe(msg);
    }
    expect((await pool.query('select ativo, unidade_id from usuarios where id = $1', [id])).rows[0]).toEqual({ ativo: true, unidade_id: sbc });
    expect((await req('PUT', `/api/gestor/usuarios/${id}`, { nome: 'Pendente Silva', unidadeId: sbc, ativo: true })).statusCode).toBe(200);
    await pool.query('update ligacoes set resultado_em = $2 where id = $1', [g, agora]);
    expect((await req('PUT', `/api/gestor/usuarios/${id}`, { ativo: false })).statusCode).toBe(200);
  });

  it('nova senha: devolvida uma vez, entra com ela e as sessões antigas caem', async () => {
    const id = await criarUsuario(pool, { login: 'esqueceu', senha: 'antiga-senha', unidadeId: sbc });
    const cookie = `ligar_sessao=${await criarSessao(pool, id, agora)}`;
    const r = await req('POST', `/api/gestor/usuarios/${id}/senha`);
    expect(r.statusCode).toBe(200);
    const { senha } = r.json();
    expect(senha.length).toBeGreaterThanOrEqual(12);
    expect((await app.inject({ method: 'GET', url: '/api/eu', headers: { cookie } })).statusCode).toBe(401);
    const novo = await app.inject({ method: 'POST', url: '/api/entrar', headers: JSON_CT, payload: { login: 'esqueceu', senha } });
    expect(novo.statusCode).toBe(200);
    const velho = await app.inject({ method: 'POST', url: '/api/entrar', headers: JSON_CT, payload: { login: 'esqueceu', senha: 'antiga-senha' } });
    expect(velho.statusCode).toBe(401);
    expect((await req('POST', '/api/gestor/usuarios/99999/senha')).statusCode).toBe(404);
  });
});

describe('motivos', () => {
  it('cria, edita e desativa; não há exclusão', async () => {
    const c = await req('POST', '/api/gestor/motivos', { nome: 'Pediu desconto', efeito: 'perder', exigeAtendida: true, ordem: 50 });
    expect(c.statusCode).toBe(201);
    const m = c.json();
    expect(m).toMatchObject({ nome: 'Pediu desconto', efeito: 'perder', marcou: false, exigeAtendida: true, ordem: 50, ativo: true });
    const e = await req('PUT', `/api/gestor/motivos/${m.id}`, { nome: 'Pediu desconto maior', ativo: false });
    expect(e.json()).toMatchObject({ nome: 'Pediu desconto maior', ativo: false, efeito: 'perder' });
    expect((await req('DELETE', `/api/gestor/motivos/${m.id}`)).statusCode).toBe(404);
    expect((await pool.query('select 1 from motivos where id = $1', [m.id])).rowCount).toBe(1);
    const lista = (await req('GET', '/api/gestor/motivos')).json();
    expect(lista.find((x: any) => x.id === m.id)).toMatchObject({ ativo: false });
    expect(lista.length).toBeGreaterThanOrEqual(18);
  });

  it('efeito inválido e marcou incoerente → 400; efeito marcou força marcou = true', async () => {
    expect((await req('POST', '/api/gestor/motivos', { nome: 'X', efeito: 'outro' })).statusCode).toBe(400);
    expect((await req('POST', '/api/gestor/motivos', { nome: 'X', efeito: 'perder', marcou: true })).statusCode).toBe(400);
    expect((await req('POST', '/api/gestor/motivos', { nome: 'X', efeito: 'marcou', marcou: false })).statusCode).toBe(400);
    expect((await req('POST', '/api/gestor/motivos', { nome: '', efeito: 'perder' })).statusCode).toBe(400);
    const ok = await req('POST', '/api/gestor/motivos', { nome: 'Novo marcou', efeito: 'marcou', exigeAtendida: true });
    expect(ok.json().marcou).toBe(true);
    const id = ok.json().id;
    const troca = await req('PUT', `/api/gestor/motivos/${id}`, { efeito: 'perder' });
    expect(troca.json()).toMatchObject({ efeito: 'perder', marcou: false });
    expect((await req('PUT', `/api/gestor/motivos/${id}`, { efeito: 'marcou', marcou: false })).statusCode).toBe(400);
    expect((await req('PUT', '/api/gestor/motivos/99999', { nome: 'x' })).statusCode).toBe(404);
  });

  it('motivos do sistema (encerrar sem ligação): efeito e marcou não mudam; nome, ordem e ativo sim', async () => {
    const lista = (await req('GET', '/api/gestor/motivos')).json();
    const dup = lista.find((x: any) => x.nome === 'Lead duplicado');
    expect(dup).toMatchObject({ sistema: true, efeito: 'perder' });
    expect(lista.find((x: any) => x.nome === 'Não atendeu')).toMatchObject({ sistema: false });
    for (const corpo of [{ efeito: 'reagendar' }, { efeito: 'marcou', marcou: true }, { marcou: true }]) {
      const r = await req('PUT', `/api/gestor/motivos/${dup.id}`, corpo);
      expect(r.statusCode, JSON.stringify(corpo)).toBe(400);
      expect(r.json().erro).toBe('Motivo do sistema: o efeito não pode ser alterado');
    }
    expect((await pool.query('select efeito, marcou from motivos where id = $1', [dup.id])).rows[0]).toEqual({ efeito: 'perder', marcou: false });
    const ok = await req('PUT', `/api/gestor/motivos/${dup.id}`, { nome: 'Lead repetido', ordem: 25, efeito: 'perder', marcou: false });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ nome: 'Lead repetido', ordem: 25, efeito: 'perder', sistema: true });
  });

  it('nome repetido (sem diferenciar maiúsculas e espaços) → 409, ao criar e ao renomear', async () => {
    const r = await req('POST', '/api/gestor/motivos', { nome: '  não ATENDEU ', efeito: 'reagendar' });
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Já existe um motivo com este nome');
    const novo = (await req('POST', '/api/gestor/motivos', { nome: 'Motivo único', efeito: 'perder' })).json();
    expect((await req('PUT', `/api/gestor/motivos/${novo.id}`, { nome: 'Sem Interesse' })).statusCode).toBe(409);
    // Salvar com o próprio nome não é repetição.
    expect((await req('PUT', `/api/gestor/motivos/${novo.id}`, { nome: 'Motivo único', ordem: 77 })).statusCode).toBe(200);
  });
});

describe('configurações', () => {
  it('lê os padrões e grava os valores', async () => {
    expect((await req('GET', '/api/gestor/config')).json()).toEqual({
      nova_tentativa_1_min: 30, nova_tentativa_2_min: 90, nova_tentativa_3_min: 120, selo_tentativas: 3, alerta_lead_parado_min: 60, pausa_almoco_min: 60, pausa_banheiro_min: 25,
    });
    const r = await req('PUT', '/api/gestor/config', { nova_tentativa_1_min: 15, nova_tentativa_2_min: 60, nova_tentativa_3_min: 90, selo_tentativas: 4, alerta_lead_parado_min: 45, pausa_almoco_min: 50, pausa_banheiro_min: 20 });
    expect(r.json()).toEqual({ nova_tentativa_1_min: 15, nova_tentativa_2_min: 60, nova_tentativa_3_min: 90, selo_tentativas: 4, alerta_lead_parado_min: 45, pausa_almoco_min: 50, pausa_banheiro_min: 20 });
    expect((await req('GET', '/api/gestor/config')).json()).toEqual({
      nova_tentativa_1_min: 15, nova_tentativa_2_min: 60, nova_tentativa_3_min: 90, selo_tentativas: 4, alerta_lead_parado_min: 45, pausa_almoco_min: 50, pausa_banheiro_min: 20,
    });
  });

  it('valores inválidos → 400 e nada muda', async () => {
    for (const corpo of [
      { nova_tentativa_1_min: 0 }, { selo_tentativas: 1.5 }, { alerta_lead_parado_min: '60' }, { nova_tentativa_3_min: -5 },
      { pausa_almoco_min: 0 }, { pausa_banheiro_min: 241 },
    ]) {
      expect((await req('PUT', '/api/gestor/config', corpo)).statusCode).toBe(400);
    }
    expect((await req('GET', '/api/gestor/config')).json().nova_tentativa_1_min).toBe(15);
  });
});

describe('planilha', () => {
  it('antes de configurar: configurada false', async () => {
    expect((await req('GET', '/api/gestor/planilha')).json()).toEqual({ configurada: false, clientEmail: null, planilhaId: null, aba: null });
  });

  it('credencial inválida → 422 (JSON ruim, sem client_email, sem private_key)', async () => {
    for (const credencialJson of ['não é json', '{}', JSON.stringify({ client_email: 'a@b' }), JSON.stringify({ private_key: 'k' }), '"texto"', null]) {
      const r = await req('PUT', '/api/gestor/planilha', { planilhaId: 'abc', aba: 'Leads', credencialJson });
      expect(r.statusCode, String(credencialJson)).toBe(422);
    }
    expect((await req('PUT', '/api/gestor/planilha', { planilhaId: '', credencialJson: credencial })).statusCode).toBe(400);
  });

  it('guarda cifrada e o GET nunca devolve a credencial', async () => {
    const r = await req('PUT', '/api/gestor/planilha', { planilhaId: 'id-da-planilha', aba: 'Leads', credencialJson: credencial });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('SEGREDOSECRETO');
    const g = await req('GET', '/api/gestor/planilha');
    expect(g.json()).toEqual({ configurada: true, clientEmail: 'robo@proj.iam.gserviceaccount.com', planilhaId: 'id-da-planilha', aba: 'Leads' });
    expect(g.body).not.toContain('SEGREDOSECRETO');
    expect(g.body).not.toContain('private_key');
    const bruto = (await pool.query("select valor from config where chave = 'planilha'")).rows[0].valor;
    expect(JSON.stringify(bruto)).not.toContain('SEGREDOSECRETO');
    expect(decifrar(bruto.credencial_cifrada, segredoCifra)).toBe(credencial);
    expect(bruto).toMatchObject({ id: 'id-da-planilha', aba: 'Leads' });
  });

  it('testar: cria o cabeçalho e conta as linhas; erro do Google → 422 com a mensagem', async () => {
    const r = await req('POST', '/api/gestor/planilha/testar');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, cabecalhoCriado: true, linhas: 0 });
    planilha.linhas.push(['10'], ['11']);
    expect((await req('POST', '/api/gestor/planilha/testar')).json()).toEqual({ ok: true, cabecalhoCriado: false, linhas: 2 });
    planilha.falharNaProxima('Google: The caller does not have permission');
    const e = await req('POST', '/api/gestor/planilha/testar');
    expect(e.statusCode).toBe(422);
    expect(e.json().erro).toBe('Google: The caller does not have permission');
  });

  it('fila lista pendentes com erro e reenviar enfileira o lead', async () => {
    const t = '5511988887777';
    const lead = (await pool.query(
      `insert into leads (unidade_id, telefone, telefone_chave, nome, origem) values ($1,$2,'551188887777','Fulana','avulso') returning id`, [sbc, t])).rows[0].id;
    expect((await req('GET', '/api/gestor/planilha/fila')).json()).toEqual([]);
    await pool.query(`insert into planilha_fila (lead_id, tentativas, erro, proxima_em) values ($1, 3, 'Google: quota', '2026-11-23T16:00:00Z')`, [lead]);
    const f = (await req('GET', '/api/gestor/planilha/fila')).json();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ leadId: lead, nome: 'Fulana', tentativas: 3, erro: 'Google: quota', proximaEm: '2026-11-23T16:00:00.000Z',
      telefoneFormatado: '(11) 98888-7777' });
    const re = await req('POST', `/api/gestor/planilha/reenviar/${lead}`);
    expect(re.statusCode).toBe(200);
    const linha = (await pool.query('select erro, proxima_em, versao from planilha_fila where lead_id = $1', [lead])).rows[0];
    expect(linha.erro).toBeNull();
    expect(linha.proxima_em.toISOString()).toBe(agora.toISOString());
    expect(linha.versao).toBe(1);
    expect((await req('POST', '/api/gestor/planilha/reenviar/999999')).statusCode).toBe(404);
  });
});
