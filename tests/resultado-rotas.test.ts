import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let agora = new Date('2026-11-23T15:00:00Z'); // segunda, 12:00 em São Paulo
let sbc: number;
let gestor: { id: number; cookie: string };
const motivo: Record<string, number> = {};
const publicados: { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: any } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
let seqTel = 0;
let seqLogin = 0;
const tel = () => `55119${String(30000000 + ++seqTel).padStart(8, '0')}`;

async function lead(extra: Record<string, unknown> = {}): Promise<number> {
  const t = tel();
  const campos = { unidade_id: sbc, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome: `Pessoa ${t.slice(-4)}`,
    origem: 'formulario', entrada_em: '2026-11-23T10:00:00Z', ...extra };
  const ks = Object.keys(campos);
  const { rows } = await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos));
  return rows[0].id;
}

async function sdr(): Promise<{ id: number; cookie: string }> {
  const id = await criarUsuario(pool, { login: `sdr-r-${++seqLogin}`, senha: 'x', unidadeId: sbc });
  return { id, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}

const ligar = (cookie: string, corpo: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/ligacoes', headers: { ...JSON_CT, cookie }, payload: corpo });
const resultado = (cookie: string, id: number, corpo: Record<string, unknown>, method: 'POST' | 'PUT' = 'POST') =>
  app.inject({ method, url: `/api/ligacoes/${id}/resultado`, headers: { ...JSON_CT, cookie }, payload: corpo });
const motivos = (cookie: string, qs: string) => app.inject({ method: 'GET', url: `/api/motivos?${qs}`, headers: { cookie } });

const ligacao = async (id: number) => (await pool.query('select * from ligacoes where id = $1', [id])).rows[0];
const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];

/** Liga para o lead; `atendida` grava o atendimento; `encerrar` grava o fim (como os eventos do motor fariam). */
async function ligacaoPronta(cookie: string, leadId: number, o: { atendida?: boolean; encerrar?: boolean } = {}): Promise<number> {
  const r = await ligar(cookie, { leadId });
  expect(r.statusCode).toBe(200);
  const id: number = r.json().ligacaoId;
  if (o.atendida) await pool.query('update ligacoes set atendida_em = $2 where id = $1', [id, agora]);
  if (o.encerrar ?? true) await pool.query(`update ligacoes set encerrada_em = $2, fim_motivo = 'hangup' where id = $1`, [id, agora]);
  return id;
}

beforeAll(async () => {
  astra = new AstraFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos: new EmissorFalso(), relogio: () => new Date(agora) }));
  sbc = (await pool.query(`select id from unidades where slug = 'sbc'`)).rows[0].id;
  await pool.query(`update unidades set sessao_wa = 'sess-sbc' where id = $1`, [sbc]);
  for (const m of (await pool.query('select id, nome from motivos')).rows) motivo[m.nome] = m.id;
  const gid = await criarUsuario(pool, { login: 'chefe-r', senha: 'x', papel: 'gestor' });
  gestor = { id: gid, cookie: `ligar_sessao=${await criarSessao(pool, gid, agora)}` };
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo, evento });
    original(alvo, evento);
  };
});
afterAll(async () => { await fechar(); });

describe('POST /api/ligacoes/:id/resultado', () => {
  it('não atendida + "Sem interesse" → 422; + "Não atendeu" → 200, em_contato em +30 min (1ª sem resposta), fila da planilha, trava liberada', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l);
    const r1 = await resultado(s.cookie, id, { motivoId: motivo['Sem interesse'] });
    expect(r1.statusCode).toBe(422);
    expect(r1.json().erro).toContain('não foi atendida');
    expect((await ligacao(id)).resultado_em).toBeNull();

    const antes = publicados.length;
    const r2 = await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'], observacao: '  caiu na caixa  ' });
    expect(r2.statusCode).toBe(200);
    const lg = await ligacao(id);
    expect(lg).toMatchObject({ motivo_id: motivo['Não atendeu'], marcou: false, observacao: 'caiu na caixa', retorno_em: null });
    expect(lg.resultado_em.toISOString()).toBe(agora.toISOString());
    const ld = await leadDb(l);
    expect(ld).toMatchObject({ estado: 'em_contato', travado_por: null, retorno_agendado: false, motivo_final_id: null });
    expect(ld.proximo_contato.toISOString()).toBe('2026-11-23T15:30:00.000Z');
    expect(ld.nao_atendidas).toBe(1);
    expect((await pool.query('select * from planilha_fila where lead_id = $1', [l])).rows).toHaveLength(1);
    const novos = publicados.slice(antes);
    expect(novos).toEqual(expect.arrayContaining([
      expect.objectContaining({ alvo: expect.objectContaining({ unidadeId: sbc, papel: 'gestor' }), evento: expect.objectContaining({ tipo: 'fila' }) }),
      { alvo: { usuarioId: s.id }, evento: { tipo: 'ligacao', ligacao: null } },
    ]));
    const hist = (await pool.query(`select texto from lead_historico where lead_id = $1 and tipo = 'resultado'`, [l])).rows;
    expect(hist.map((h) => h.texto)).toEqual([expect.stringContaining('Não atendeu')]);
  });

  it('"Não atendeu" perto do fechamento → próxima abertura', async () => {
    agora = new Date('2026-11-23T22:45:00Z'); // 19:45 em São Paulo: +30 min passa das 20:00
    try {
      const s = await sdr();
      const l = await lead();
      const id = await ligacaoPronta(s.cookie, l);
      expect((await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
      expect((await leadDb(l)).proximo_contato.toISOString()).toBe('2026-11-24T11:00:00.000Z');
    } finally {
      agora = new Date('2026-11-23T15:00:00Z');
    }
  });

  it('atendida + "Interesse no tratamento" → marcou (nome, data da avaliação, motivo/SDR final); depois liga para outro lead', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true });
    const r = await resultado(s.cookie, id, {
      motivoId: motivo['Interesse no tratamento'], nome: '  Maria Souza ', dataAvaliacao: '2026-11-26T14:00:00-03:00' });
    expect(r.statusCode).toBe(200);
    expect(await ligacao(id)).toMatchObject({ marcou: true, motivo_id: motivo['Interesse no tratamento'] });
    const ld = await leadDb(l);
    expect(ld).toMatchObject({ estado: 'marcou', nome: 'Maria Souza', travado_por: null, proximo_contato: null,
      motivo_final_id: motivo['Interesse no tratamento'], sdr_final_id: s.id });
    expect(ld.data_avaliacao.toISOString()).toBe('2026-11-26T17:00:00.000Z');
    expect((await ligar(s.cookie, { leadId: await lead() })).statusCode).toBe(200);
  });

  it('"Retornar depois" sem data → 422; no passado → 422; com data futura → aguardando_retorno', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true });
    const r1 = await resultado(s.cookie, id, { motivoId: motivo['Retornar depois'] });
    expect(r1.statusCode).toBe(422);
    expect(r1.json().erro).toContain('data de retorno');
    const r2 = await resultado(s.cookie, id, { motivoId: motivo['Retornar depois'], retornoEm: '2026-11-23T14:00:00Z' });
    expect(r2.statusCode).toBe(422);
    expect(r2.json().erro).toBe('A data de retorno precisa ser no futuro');
    expect((await resultado(s.cookie, id, { motivoId: motivo['Retornar depois'], retornoEm: 'amanhã' })).statusCode).toBe(422);
    const r3 = await resultado(s.cookie, id, { motivoId: motivo['Retornar depois'], retornoEm: '2026-11-25T18:00:00Z' });
    expect(r3.statusCode).toBe(200);
    const ld = await leadDb(l);
    expect(ld).toMatchObject({ estado: 'aguardando_retorno', retorno_agendado: true, travado_por: null });
    expect(ld.proximo_contato.toISOString()).toBe('2026-11-25T18:00:00.000Z');
    expect((await ligacao(id)).retorno_em.toISOString()).toBe('2026-11-25T18:00:00.000Z');
  });

  it('ligação ainda não encerrada → desliga no motor, encerra e salva', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true, encerrar: false });
    const callId = (await ligacao(id)).call_id;
    const r = await resultado(s.cookie, id, { motivoId: motivo['Sem interesse'] });
    expect(r.statusCode).toBe(200);
    expect(astra.de('desligar').at(-1)).toEqual(['sess-sbc', callId, `ligar-sdr-${s.id}`]);
    const lg = await ligacao(id);
    expect(lg.encerrada_em).not.toBeNull();
    expect(lg.resultado_em).not.toBeNull();
    expect(await leadDb(l)).toMatchObject({ estado: 'perdido', motivo_final_id: motivo['Sem interesse'], sdr_final_id: s.id, travado_por: null });
  });

  it('salvar duas vezes → 409 na segunda', async () => {
    const s = await sdr();
    const id = await ligacaoPronta(s.cookie, await lead());
    expect((await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
    const r = await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] });
    expect(r.statusCode).toBe(409);
  });

  it('duas abas salvando ao mesmo tempo → uma 200, uma 409', async () => {
    const s = await sdr();
    const id = await ligacaoPronta(s.cookie, await lead());
    const rs = await Promise.all([
      resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] }), resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] })]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  it('ligação de outro SDR → 404; motivo inexistente ou inativo → 422', async () => {
    const s = await sdr();
    const outro = await sdr();
    const id = await ligacaoPronta(s.cookie, await lead());
    expect((await resultado(outro.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(404);
    expect((await resultado(s.cookie, id, { motivoId: 999999 })).statusCode).toBe(422);
    expect((await resultado(s.cookie, id, {})).statusCode).toBe(422);
    const inativo = (await pool.query(
      `insert into motivos (nome, efeito, ativo) values ('Velho', 'reagendar', false) returning id`)).rows[0].id;
    expect((await resultado(s.cookie, id, { motivoId: inativo })).statusCode).toBe(422);
  });

  it('pendente "sem WhatsApp" (sem call_id) se resolve e libera o SDR', async () => {
    const s = await sdr();
    const l = await lead();
    astra.retornos.checarNumero = { existe: false, telefone: null };
    let ligacaoId: number;
    try {
      const r = await app.inject({ method: 'POST', url: '/api/ligacoes/sem-whatsapp', headers: { ...JSON_CT, cookie: s.cookie }, payload: { leadId: l } });
      expect(r.statusCode).toBe(200);
      ligacaoId = r.json().ligacaoId;
    } finally {
      delete astra.retornos.checarNumero;
    }
    const antes = astra.de('desligar').length;
    expect((await resultado(s.cookie, ligacaoId, { motivoId: motivo['Número sem WhatsApp'] })).statusCode).toBe(200);
    expect(astra.de('desligar').length).toBe(antes);
    expect(await leadDb(l)).toMatchObject({ estado: 'perdido', travado_por: null });
    expect((await ligar(s.cookie, { leadId: await lead() })).statusCode).toBe(200);
  });

  it('pendente com call_id nulo e ainda aberta → encerra sem chamar o motor e salva', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { encerrar: false });
    await pool.query('update ligacoes set call_id = null where id = $1', [id]);
    const antes = astra.de('desligar').length;
    expect((await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
    expect(astra.de('desligar').length).toBe(antes);
    expect((await ligacao(id)).encerrada_em).not.toBeNull();
    expect((await leadDb(l)).travado_por).toBeNull();
  });

  it('nenhum caminho leva a perdido sem motivo de perda: 5 × "Não atendeu" → em_contato, tentativas 5', async () => {
    const s = await sdr();
    const l = await lead();
    for (let i = 0; i < 5; i++) {
      const id = await ligacaoPronta(s.cookie, l);
      expect((await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
    }
    expect(await leadDb(l)).toMatchObject({ estado: 'em_contato', tentativas: 5, travado_por: null });
  });
});

describe('lead que já marcou', () => {
  async function ligacaoMarcou(s: { cookie: string }, o: { atendida?: boolean } = { atendida: true }) {
    const l = await lead({ estado: 'marcou', motivo_final_id: motivo['Indicação'], data_avaliacao: '2026-11-27T13:00:00Z' });
    const r = await ligar(s.cookie, { telefone: (await leadDb(l)).telefone }); // avulso
    expect(r.statusCode).toBe(200);
    const id: number = r.json().ligacaoId;
    await pool.query('update ligacoes set atendida_em = $2, encerrada_em = $3 where id = $1', [id, o.atendida ? agora : null, agora]);
    return { l, id };
  }

  it('motivos normais de perda/retorno/reagendar atendidos → 422; MARCOU continua', async () => {
    const s = await sdr();
    const { l, id } = await ligacaoMarcou(s);
    for (const nome of ['Sem interesse', 'Retornar depois', 'Interesse no tratamento']) {
      const r = await resultado(s.cookie, id, { motivoId: motivo[nome], retornoEm: '2026-11-25T18:00:00Z' });
      expect(r.statusCode).toBe(422);
      expect(r.json().erro).toBe('Lead já marcou avaliação: escolha Avaliação mantida ou Avaliação cancelada/remarcar');
    }
    expect((await leadDb(l)).estado).toBe('marcou');
  });

  it('"Avaliação mantida" → continua marcou; trava liberada', async () => {
    const s = await sdr();
    const { l, id } = await ligacaoMarcou(s);
    expect((await resultado(s.cookie, id, { motivoId: motivo['Avaliação mantida'] })).statusCode).toBe(200);
    expect(await leadDb(l)).toMatchObject({ estado: 'marcou', travado_por: null, motivo_final_id: motivo['Indicação'] });
  });

  it('"Avaliação cancelada/remarcar" → em_contato, volta à fila agora, final e data limpos; planilha na fila', async () => {
    const s = await sdr();
    const { l, id } = await ligacaoMarcou(s);
    expect((await resultado(s.cookie, id, { motivoId: motivo['Avaliação cancelada/remarcar'] })).statusCode).toBe(200);
    const ld = await leadDb(l);
    expect(ld).toMatchObject({ estado: 'em_contato', travado_por: null, motivo_final_id: null, sdr_final_id: null, data_avaliacao: null });
    expect(ld.proximo_contato.toISOString()).toBe(agora.toISOString());
    expect((await pool.query('select 1 from planilha_fila where lead_id = $1', [l])).rows).toHaveLength(1);
  });

  it('não atendida + "Não atendeu" / "Número errado" → registrada, lead continua marcou', async () => {
    const s = await sdr();
    const { l, id } = await ligacaoMarcou(s, { atendida: false });
    expect((await resultado(s.cookie, id, { motivoId: motivo['Número errado'] })).statusCode).toBe(200);
    expect(await leadDb(l)).toMatchObject({ estado: 'marcou', travado_por: null, proximo_contato: null, motivo_final_id: motivo['Indicação'] });
    expect((await ligacao(id)).motivo_id).toBe(motivo['Número errado']);
  });
});

describe('GET /api/motivos', () => {
  const nomes = (r: { json(): { nome: string }[] }) => r.json().map((m) => m.nome);

  it('atendida=false só traz motivos que não exigem atendimento; sem manter/reabrir', async () => {
    const s = await sdr();
    const r = await motivos(s.cookie, 'atendida=false');
    expect(r.statusCode).toBe(200);
    expect(nomes(r)).toEqual(['Não atendeu', 'Caixa postal/ocupado', 'Número errado', 'Número sem WhatsApp']);
    expect(r.json()[0]).toMatchObject({ id: motivo['Não atendeu'], marcou: false, efeito: 'reagendar', exigeAtendida: false });
  });

  it('atendida=true traz todos os ativos, menos manter/reabrir', async () => {
    const s = await sdr();
    const n = nomes(await motivos(s.cookie, 'atendida=true'));
    expect(n).toContain('Interesse no tratamento');
    expect(n).toContain('Sem interesse');
    expect(n).not.toContain('Avaliação mantida');
    expect(n).not.toContain('Velho');
  });

  it('ligação de lead que marcou: manter/reabrir e os de não atendimento', async () => {
    const s = await sdr();
    const l = await lead({ estado: 'marcou' });
    const r0 = await ligar(s.cookie, { telefone: (await leadDb(l)).telefone });
    const id = r0.json().ligacaoId;
    const n = nomes(await motivos(s.cookie, `atendida=true&ligacaoId=${id}`));
    expect(n).toEqual(['Não atendeu', 'Caixa postal/ocupado', 'Número errado', 'Número sem WhatsApp',
      'Avaliação mantida', 'Avaliação cancelada/remarcar']);
    // atendida vem da ligação quando não informada
    expect(nomes(await motivos(s.cookie, `ligacaoId=${id}`))).toEqual(['Não atendeu', 'Caixa postal/ocupado', 'Número errado', 'Número sem WhatsApp']);
    const outro = await sdr();
    expect((await motivos(outro.cookie, `ligacaoId=${id}`)).statusCode).toBe(404);
  });
});

describe('PUT /api/ligacoes/:id/resultado (correção do gestor)', () => {
  it('SDR → 403; gestor corrige: corrigido_por/em, lead recalculado (última ligação)', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true });
    expect((await resultado(s.cookie, id, { motivoId: motivo['Sem interesse'] })).statusCode).toBe(200);
    expect((await resultado(s.cookie, id, { motivoId: motivo['Indicação'] }, 'PUT')).statusCode).toBe(403);
    agora = new Date('2026-11-23T16:00:00Z');
    try {
      const r = await resultado(gestor.cookie, id, { motivoId: motivo['Indicação'], observacao: 'era indicação' }, 'PUT');
      expect(r.statusCode).toBe(200);
      const lg = await ligacao(id);
      expect(lg).toMatchObject({ corrigido_por: gestor.id, motivo_id: motivo['Indicação'], marcou: true, observacao: 'era indicação' });
      expect(lg.corrigido_em.toISOString()).toBe('2026-11-23T16:00:00.000Z');
      expect(lg.resultado_em.toISOString()).toBe('2026-11-23T15:00:00.000Z');
      expect(await leadDb(l)).toMatchObject({ estado: 'marcou', motivo_final_id: motivo['Indicação'], sdr_final_id: s.id });
    } finally {
      agora = new Date('2026-11-23T15:00:00Z');
    }
  });

  it('correção de ligação antiga não mexe no lead; sem resultado → 409; não atendida exige motivo compatível', async () => {
    const s = await sdr();
    const l = await lead();
    const id1 = await ligacaoPronta(s.cookie, l, { atendida: true });
    expect((await resultado(s.cookie, id1, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
    const id2 = await ligacaoPronta(s.cookie, l);
    expect((await resultado(gestor.cookie, id2, { motivoId: motivo['Não atendeu'] }, 'PUT')).statusCode).toBe(409);
    expect((await resultado(s.cookie, id2, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
    const antes = await leadDb(l);
    expect((await resultado(gestor.cookie, id1, { motivoId: motivo['Sem interesse'] }, 'PUT')).statusCode).toBe(200);
    expect((await ligacao(id1)).motivo_id).toBe(motivo['Sem interesse']);
    expect((await leadDb(l)).estado).toBe(antes.estado);
    const r = await resultado(gestor.cookie, id2, { motivoId: motivo['Sem interesse'] }, 'PUT');
    expect(r.statusCode).toBe(422);
    expect(r.json().erro).toContain('não foi atendida');
  });

  it('lead marcou: trocar um motivo de não atendimento por outro não o tira de marcou', async () => {
    const s = await sdr();
    const l = await lead({ estado: 'marcou', motivo_final_id: motivo['Indicação'], sdr_final_id: s.id, data_avaliacao: '2026-11-27T13:00:00Z' });
    const id: number = (await ligar(s.cookie, { telefone: (await leadDb(l)).telefone })).json().ligacaoId;
    await pool.query('update ligacoes set encerrada_em = $2 where id = $1', [id, agora]);
    expect((await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
    for (const nome of ['Caixa postal/ocupado', 'Número errado']) {
      expect((await resultado(gestor.cookie, id, { motivoId: motivo[nome] }, 'PUT')).statusCode).toBe(200);
      expect((await ligacao(id)).motivo_id).toBe(motivo[nome]);
      const ld = await leadDb(l);
      expect(ld).toMatchObject({ estado: 'marcou', motivo_final_id: motivo['Indicação'], sdr_final_id: s.id });
      expect(ld.data_avaliacao.toISOString()).toBe('2026-11-27T13:00:00.000Z');
    }
  });

  it('"Avaliação mantida" em lead que não marcou → 422; lead intacto', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true });
    expect((await resultado(s.cookie, id, { motivoId: motivo['Sem interesse'] })).statusCode).toBe(200);
    const r = await resultado(gestor.cookie, id, { motivoId: motivo['Avaliação mantida'] }, 'PUT');
    expect(r.statusCode).toBe(422);
    expect(r.json().erro).toBe('Avaliação mantida só vale para lead que já marcou avaliação');
    expect(await leadDb(l)).toMatchObject({ estado: 'perdido', motivo_final_id: motivo['Sem interesse'] });
    expect((await ligacao(id)).motivo_id).toBe(motivo['Sem interesse']);
  });

  it('correção sem o campo observação mantém a observação salva; observação vazia apaga', async () => {
    const s = await sdr();
    const id = await ligacaoPronta(s.cookie, await lead(), { atendida: true });
    expect((await resultado(s.cookie, id, { motivoId: motivo['Sem interesse'], observacao: 'disse que vai pensar' })).statusCode).toBe(200);
    expect((await resultado(gestor.cookie, id, { motivoId: motivo['Achou caro'] }, 'PUT')).statusCode).toBe(200);
    expect(await ligacao(id)).toMatchObject({ motivo_id: motivo['Achou caro'], observacao: 'disse que vai pensar' });
    expect((await resultado(gestor.cookie, id, { motivoId: motivo['Achou caro'], observacao: '  ' }, 'PUT')).statusCode).toBe(200);
    expect((await ligacao(id)).observacao).toBeNull();
  });

  it('a lista de ligações traz o que o formulário de correção preenche (motivo, observação, retorno, fim)', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true });
    expect((await resultado(s.cookie, id, { motivoId: motivo['Retornar depois'], retornoEm: '2026-11-25T18:00:00Z', observacao: 'ligar à tarde' })).statusCode).toBe(200);
    const lista = await app.inject({ method: 'GET', url: `/api/ligacoes?sdr=${s.id}`, headers: { cookie: gestor.cookie } });
    expect(lista.json().itens).toEqual([expect.objectContaining({
      id, motivoId: motivo['Retornar depois'], observacao: 'ligar à tarde', retornoEm: '2026-11-25T18:00:00.000Z',
      encerradaEm: agora.toISOString(), fimMotivo: 'hangup', emAndamento: false, pendente: false,
    })]);
  });

  it('motivos da correção (gestor): lead que marcou traz manter/cancelar e também os de perda; lead aberto não traz manter/cancelar', async () => {
    const nomes = (r: { json(): { nome: string }[] }) => r.json().map((m) => m.nome);
    const s = await sdr();
    const l = await lead({ estado: 'marcou', motivo_final_id: motivo['Indicação'] });
    const id: number = (await ligar(s.cookie, { telefone: (await leadDb(l)).telefone })).json().ligacaoId;
    await pool.query('update ligacoes set atendida_em = $2, encerrada_em = $2 where id = $1', [id, agora]);
    expect((await resultado(s.cookie, id, { motivoId: motivo['Avaliação mantida'] })).statusCode).toBe(200);
    const n = nomes(await motivos(gestor.cookie, `ligacaoId=${id}&correcao=true`));
    expect(n).toEqual(expect.arrayContaining(['Avaliação mantida', 'Avaliação cancelada/remarcar', 'Sem interesse', 'Interesse no tratamento']));

    const l2 = await lead();
    const id2 = await ligacaoPronta(s.cookie, l2, { atendida: true });
    expect((await resultado(s.cookie, id2, { motivoId: motivo['Sem interesse'] })).statusCode).toBe(200);
    const n2 = nomes(await motivos(gestor.cookie, `ligacaoId=${id2}&correcao=true`));
    expect(n2).toContain('Interesse no tratamento');
    expect(n2).not.toContain('Avaliação mantida');
    expect(n2).not.toContain('Avaliação cancelada/remarcar');
    // O SDR não tem correção: o parâmetro é ignorado.
    expect(nomes(await motivos(s.cookie, `ligacaoId=${id}&correcao=true`))).not.toContain('Sem interesse');
  });

  it('marcou corrigido para perda de verdade → perdido, data da avaliação limpa', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true });
    expect((await resultado(s.cookie, id, {
      motivoId: motivo['Interesse no tratamento'], dataAvaliacao: '2026-11-26T14:00:00-03:00' })).statusCode).toBe(200);
    expect((await leadDb(l)).data_avaliacao).not.toBeNull();
    expect((await resultado(gestor.cookie, id, { motivoId: motivo['Sem interesse'] }, 'PUT')).statusCode).toBe(200);
    expect(await leadDb(l)).toMatchObject({ estado: 'perdido', data_avaliacao: null, motivo_final_id: motivo['Sem interesse'], sdr_final_id: s.id });
  });
});

describe('resultado salvo pelo gestor no lugar do SDR (ex.: SDR desativado)', () => {
  it('gestor salva o resultado pendente de outro SDR: mesma validação, destrava o lead, histórico diz quem salvou, a tela do SDR limpa', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l);
    expect((await leadDb(l)).travado_por).toBe(s.id);
    // A lista de ligações mostra ao gestor que esta está pendente.
    const lista = await app.inject({ method: 'GET', url: `/api/ligacoes?sdr=${s.id}`, headers: { cookie: gestor.cookie } });
    expect(lista.json().itens).toEqual([expect.objectContaining({ id, pendente: true, motivo: null })]);
    // Mesma validação: não atendida não aceita motivo que exige atendimento.
    expect((await resultado(gestor.cookie, id, { motivoId: motivo['Sem interesse'] })).statusCode).toBe(422);
    const antes = publicados.length;
    const r = await resultado(gestor.cookie, id, { motivoId: motivo['Não atendeu'], observacao: 'SDR saiu da empresa' });
    expect(r.statusCode).toBe(200);
    expect((await ligacao(id)).resultado_em).not.toBeNull();
    expect((await ligacao(id)).sdr_id).toBe(s.id);
    expect(await leadDb(l)).toMatchObject({ travado_por: null, estado: 'em_contato' });
    const h = (await pool.query(`select texto, usuario_id from lead_historico where lead_id = $1 and tipo = 'resultado'`, [l])).rows;
    expect(h).toEqual([{ texto: expect.stringMatching(/salvo pelo gestor chefe-r/), usuario_id: gestor.id }]);
    expect(publicados.slice(antes)).toContainEqual({ alvo: { usuarioId: s.id }, evento: { tipo: 'ligacao', ligacao: null } });
    // Segunda vez: já salvo.
    expect((await resultado(gestor.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(409);
    // O SDR, depois disso, consegue ligar de novo.
    expect((await ligar(s.cookie, { leadId: await lead() })).statusCode).toBe(200);
  });

  it('ligação ainda aberta: o gestor não salva (409) nem desliga a conversa do SDR; depois de encerrada, salva', async () => {
    const s = await sdr();
    const l = await lead();
    const id = await ligacaoPronta(s.cookie, l, { atendida: true, encerrar: false });
    const antes = astra.de('desligar').length;
    const r = await resultado(gestor.cookie, id, { motivoId: motivo['Não atendeu'] });
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Ligação em andamento: o resultado só pode ser salvo depois que ela terminar');
    expect(astra.de('desligar').length).toBe(antes);
    expect(await ligacao(id)).toMatchObject({ encerrada_em: null, resultado_em: null });
    expect((await leadDb(l)).travado_por).toBe(s.id);
    // A lista mostra ao gestor que a ligação está em andamento.
    const lista = await app.inject({ method: 'GET', url: `/api/ligacoes?sdr=${s.id}`, headers: { cookie: gestor.cookie } });
    expect(lista.json().itens).toEqual([expect.objectContaining({ id, pendente: true, emAndamento: true, encerradaEm: null })]);
    // Encerrada (pelo motor ou pela reconciliação), o gestor salva.
    await pool.query(`update ligacoes set encerrada_em = $2, fim_motivo = 'hangup' where id = $1`, [id, agora]);
    expect((await resultado(gestor.cookie, id, { motivoId: motivo['Sem interesse'] })).statusCode).toBe(200);
  });

  it('SDR continua sem poder salvar a ligação de outro SDR', async () => {
    const s = await sdr(), outro = await sdr();
    const id = await ligacaoPronta(s.cookie, await lead());
    expect((await resultado(outro.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(404);
  });

  it('motivos de encerramento sem ligação não valem como resultado de ligação', async () => {
    const s = await sdr();
    const id = await ligacaoPronta(s.cookie, await lead());
    const dup = (await pool.query(`select id from motivos where codigo = 'duplicado'`)).rows[0].id;
    expect((await resultado(s.cookie, id, { motivoId: dup })).statusCode).toBe(422);
    expect((await resultado(s.cookie, id, { motivoId: motivo['Não atendeu'] })).statusCode).toBe(200);
  });
});
