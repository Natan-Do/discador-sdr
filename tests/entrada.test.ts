import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { chaveTelefone, normalizarTelefone } from '../server/dominio/telefone.js';
import { criarOuReaproveitarAvulso, processarMensagem, type DadosMensagem, type DepsLeads } from '../server/leads/entrada.js';
import { unidadePorSlug, type UnidadeEntrada } from '../server/leads/repo.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
let deps: DepsLeads;
let agora = new Date('2026-11-23T13:00:00Z');
let sbc: UnidadeEntrada;
let sa: UnidadeEntrada;
let sdrSbc: number;
const eventos: { alvo: unknown; evento: { tipo: string } }[] = [];

const FRASE = 'Olá! Vim pelo formulário do site e quero agendar uma avaliação';
let seq = 0;

function msg(chat: string, extra: Partial<DadosMensagem> = {}): DadosMensagem {
  return {
    id: `MSG-${++seq}`, chat, sender: chat, fromMe: false, isGroup: false, pushName: 'Maria Souza',
    timestamp: 0, type: 'text', text: FRASE, ...extra,
  };
}

async function leadsDe(chave: string) {
  return (await pool.query('select * from leads where telefone_chave = $1', [chave])).rows;
}

beforeAll(async () => {
  astra = new AstraFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, relogio: () => new Date(agora) }));
  await pool.query(`update unidades set frases = $1, sessao_wa = 'sess-' || slug`, [['Vim pelo formulário do site e quero agendar avaliação']]);
  sbc = (await unidadePorSlug(pool, 'sbc'))!;
  sa = (await unidadePorSlug(pool, 'santo-andre'))!;
  sdrSbc = await criarUsuario(pool, { login: 'sdr-sbc', senha: 'x', unidadeId: sbc.id });
  const publicar = app.tempoReal.publicar;
  deps = {
    pool, astra, relogio: () => new Date(agora),
    tempoReal: { ...app.tempoReal, publicar: (alvo, evento) => { eventos.push({ alvo, evento }); publicar(alvo, evento); } },
  };
});
afterAll(async () => { await fechar(); });

describe('chave do telefone', () => {
  it('celular com e sem o 9º dígito tem a mesma chave', () => {
    expect(chaveTelefone(normalizarTelefone('551187654321')!)).toBe(chaveTelefone(normalizarTelefone('5511987654321')!));
  });
});

describe('processarMensagem', () => {
  it('mensagem com a frase vira lead novo; mesmo id de novo é ignorado', async () => {
    const m = msg('5511911110001@s.whatsapp.net');
    expect(await processarMensagem(deps, sbc, m)).toBe('novo');
    expect(await processarMensagem(deps, sbc, m)).toBe('ignorada');
    const ls = await leadsDe('551111110001');
    expect(ls).toHaveLength(1);
    expect(ls[0]).toMatchObject({
      unidade_id: sbc.id, estado: 'novo', nome: 'Maria Souza', origem: 'formulario',
      telefone: '5511911110001', primeira_mensagem: FRASE,
    });
    const h = await pool.query('select tipo from lead_historico where lead_id = $1', [ls[0].id]);
    expect(h.rows.map((r) => r.tipo)).toEqual(['entrada']);
    expect(eventos.some((e) => e.evento.tipo === 'fila')).toBe(true);
  });

  it('mesma pessoa manda de novo → subiu, ultima_mensagem_em atualizada', async () => {
    agora = new Date('2026-11-23T13:00:00Z');
    expect(await processarMensagem(deps, sbc, msg('5511911110002@s.whatsapp.net'))).toBe('novo');
    agora = new Date('2026-11-23T15:00:00Z');
    expect(await processarMensagem(deps, sbc, msg('5511911110002@s.whatsapp.net'))).toBe('subiu');
    const ls = await leadsDe('551111110002');
    expect(ls).toHaveLength(1);
    expect(ls[0].ultima_mensagem_em.toISOString()).toBe('2026-11-23T15:00:00.000Z');
    expect(ls[0].entrada_em.toISOString()).toBe('2026-11-23T13:00:00.000Z');
  });

  it('sem a frase e sem referral → ignorada, nenhum lead', async () => {
    expect(await processarMensagem(deps, sbc, msg('5511911110003@s.whatsapp.net', { text: 'oi, tudo bem?' }))).toBe('ignorada');
    expect(await leadsDe('551111110003')).toHaveLength(0);
  });

  it('fromMe e grupo são ignorados', async () => {
    expect(await processarMensagem(deps, sbc, msg('5511911110010@s.whatsapp.net', { fromMe: true }))).toBe('ignorada');
    expect(await processarMensagem(deps, sbc, msg('5511911110010@s.whatsapp.net', { isGroup: true }))).toBe('ignorada');
    expect(await leadsDe('551111110010')).toHaveLength(0);
  });

  it('resposta a status (status@broadcast) com a frase e sender de telefone → ignorada', async () => {
    const r = await processarMensagem(deps, sbc, msg('status@broadcast', { sender: '5511911110013@s.whatsapp.net' }));
    expect(r).toBe('ignorada');
    expect(await leadsDe('551111110013')).toHaveLength(0);
    expect(await processarMensagem(deps, sbc, msg('120363000000000000@newsletter', { sender: '5511911110013@s.whatsapp.net' }))).toBe('ignorada');
    expect(await leadsDe('551111110013')).toHaveLength(0);
  });

  it('referral sem frase → lead de anúncio', async () => {
    const r = await processarMensagem(deps, sbc, msg('5511911110004@s.whatsapp.net', { text: 'Tenho interesse', referral: { sourceType: 'ad' } }));
    expect(r).toBe('novo');
    expect((await leadsDe('551111110004'))[0].origem).toBe('anuncio');
  });

  it('lead perdido volta → reaberto como novo, mesmo id', async () => {
    await processarMensagem(deps, sbc, msg('5511911110005@s.whatsapp.net'));
    const [l] = await leadsDe('551111110005');
    await pool.query(`update leads set estado = 'perdido', tentativas = 4, nao_atendidas = 4 where id = $1`, [l.id]);
    expect(await processarMensagem(deps, sbc, msg('5511911110005@s.whatsapp.net'))).toBe('reaberto');
    const ls = await leadsDe('551111110005');
    expect(ls).toHaveLength(1);
    expect(ls[0]).toMatchObject({ id: l.id, estado: 'novo', tentativas: 0, nao_atendidas: 0 });
  });

  it('lead que marcou volta → ja_marcou, estado mantido, histórico registra', async () => {
    await processarMensagem(deps, sbc, msg('5511911110006@s.whatsapp.net'));
    const [l] = await leadsDe('551111110006');
    await pool.query(`update leads set estado = 'marcou' where id = $1`, [l.id]);
    expect(await processarMensagem(deps, sbc, msg('5511911110006@s.whatsapp.net'))).toBe('ja_marcou');
    expect((await leadsDe('551111110006'))[0].estado).toBe('marcou');
    const h = await pool.query('select tipo from lead_historico where lead_id = $1 order by id', [l.id]);
    expect(h.rows.map((r) => r.tipo)).toEqual(['entrada', 'ja_marcou']);
  });

  it('lead de SBC manda pela Santo André → outra_unidade, dono mantido, 2 avisos', async () => {
    await processarMensagem(deps, sbc, msg('5511911110007@s.whatsapp.net'));
    const antes = (await pool.query('select count(*)::int n from avisos')).rows[0].n;
    expect(await processarMensagem(deps, sa, msg('5511911110007@s.whatsapp.net'))).toBe('outra_unidade');
    const ls = await leadsDe('551111110007');
    expect(ls).toHaveLength(1);
    expect(ls[0].unidade_id).toBe(sbc.id);
    const av = await pool.query('select unidade_id, papel, texto from avisos order by id offset $1', [antes]);
    expect(av.rows).toHaveLength(2);
    expect(av.rows.map((r) => r.papel).sort()).toEqual(['gestor', 'sdr']);
    expect(av.rows.find((r) => r.papel === 'sdr')!.unidade_id).toBe(sbc.id);
    expect(av.rows[0].texto).toBe('Maria Souza também procurou Santo André (lead de São Bernardo do Campo)');
    const h = await pool.query('select tipo from lead_historico where lead_id = $1 order by id', [ls[0].id]);
    expect(h.rows.map((r) => r.tipo)).toEqual(['entrada', 'outra_unidade']);
    const aviso = eventos.find((e) => e.evento.tipo === 'aviso');
    expect(aviso?.alvo).toMatchObject({ papel: 'gestor', unidadeId: sbc.id });
  });

  it('WhatsApp sem o 9 e avulso com o 9 → um lead só (Review Focus 1)', async () => {
    expect(await processarMensagem(deps, sbc, msg('551187654321@s.whatsapp.net'))).toBe('novo');
    const r = await criarOuReaproveitarAvulso(deps, sbc.id, '(11) 98765-4321', sdrSbc);
    expect(r.outraUnidade).toBe(false);
    const ls = await leadsDe('551187654321');
    expect(ls).toHaveLength(1);
    expect(r.leadId).toBe(ls[0].id);
    expect((await pool.query(`select count(*)::int n from leads where telefone like '%87654321'`)).rows[0].n).toBe(1);
  });

  it('avulso: cria lead novo; de outra unidade não cria', async () => {
    const r = await criarOuReaproveitarAvulso(deps, sa.id, '11 91111-0020', sdrSbc);
    expect(r.outraUnidade).toBe(false);
    const [l] = await leadsDe('551111110020');
    expect(l).toMatchObject({ id: r.leadId, origem: 'avulso', unidade_id: sa.id, telefone: '5511911110020' });
    const r2 = await criarOuReaproveitarAvulso(deps, sbc.id, '5511911110020', sdrSbc);
    expect(r2).toEqual({ leadId: r.leadId, outraUnidade: true });
    expect(await leadsDe('551111110020')).toHaveLength(1);
  });

  it('avulso com telefone inválido → erro 400', async () => {
    await expect(criarOuReaproveitarAvulso(deps, sbc.id, '123', sdrSbc)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('mesma mensagem duas vezes em segundos (ids diferentes, em paralelo) → 1 lead (Review Focus 4)', async () => {
    const rs = await Promise.all([
      processarMensagem(deps, sbc, msg('5511911110008@s.whatsapp.net')),
      processarMensagem(deps, sbc, msg('5511911110008@s.whatsapp.net')),
      processarMensagem(deps, sbc, msg('551111110008@s.whatsapp.net')),
    ]);
    expect(rs.filter((r) => r === 'novo')).toHaveLength(1);
    expect(rs.filter((r) => r === 'subiu')).toHaveLength(2);
    expect(await leadsDe('551111110008')).toHaveLength(1);
  });

  it('mesma entrega repetida em paralelo (mesmo id) → 1 lead', async () => {
    const m = msg('5511911110009@s.whatsapp.net');
    const rs = await Promise.all([processarMensagem(deps, sbc, m), processarMensagem(deps, sbc, m)]);
    expect(rs.sort()).toEqual(['ignorada', 'novo']);
    expect(await leadsDe('551111110009')).toHaveLength(1);
  });

  it('@lid não resolvido → lead com lid e telefone null; resolvido depois → telefone preenchido', async () => {
    astra.retornos.resolverTelefone = null;
    expect(await processarMensagem(deps, sbc, msg('99887766554433@lid'))).toBe('novo');
    expect(astra.de('resolverTelefone').at(-1)).toEqual(['sess-sbc', '99887766554433@lid']);
    let { rows } = await pool.query('select * from leads where lid = $1', ['99887766554433@lid']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ telefone: null, telefone_chave: null });

    astra.retornos.resolverTelefone = '5511911110011';
    expect(await processarMensagem(deps, sbc, msg('99887766554433@lid'))).toBe('subiu');
    ({ rows } = await pool.query('select * from leads where lid = $1', ['99887766554433@lid']));
    expect(rows[0]).toMatchObject({ id: rows[0].id, telefone: '5511911110011', telefone_chave: '551111110011' });
    astra.retornos.resolverTelefone = undefined;
  });

  it('@lid resolvido para telefone que já é de outro lead → usa o lead existente; os dois ficam ligados como duplicados (nunca perdido sozinho)', async () => {
    await processarMensagem(deps, sbc, msg('5511911110012@s.whatsapp.net'));
    astra.retornos.resolverTelefone = null;
    await processarMensagem(deps, sbc, msg('11223344556677@lid'));
    astra.retornos.resolverTelefone = '5511911110012';
    expect(await processarMensagem(deps, sbc, msg('11223344556677@lid'))).toBe('subiu');
    const [l] = await leadsDe('551111110012');
    const lidLead = (await pool.query('select * from leads where lid = $1', ['11223344556677@lid'])).rows[0];
    expect(lidLead).toMatchObject({ telefone_chave: null, duplicado_de: l.id, estado: 'novo' });
    const h = await pool.query('select tipo, texto from lead_historico where lead_id = $1 order by id', [l.id]);
    expect(h.rows.map((r) => r.tipo)).toEqual(['entrada', 'duplicado', 'nova_mensagem']);
    expect(h.rows[1].texto).toBe(`Mesmo contato do lead #${lidLead.id}`);
    const hLid = await pool.query('select tipo, texto from lead_historico where lead_id = $1 order by id', [lidLead.id]);
    expect(hLid.rows.map((r) => r.tipo)).toEqual(['entrada', 'duplicado']);
    expect(hLid.rows[1].texto).toBe(`Mesmo contato do lead #${l.id}`);
    // Uma terceira mensagem não repete o histórico de duplicado.
    expect(await processarMensagem(deps, sbc, msg('11223344556677@lid'))).toBe('subiu');
    expect((await pool.query(`select count(*)::int n from lead_historico where tipo = 'duplicado' and lead_id in ($1, $2)`, [l.id, lidLead.id])).rows[0].n).toBe(2);
    astra.retornos.resolverTelefone = undefined;
  });

  it('lead perdido com ligação pendente (travado) que volta a mandar mensagem: não reabre nem zera nada; só registra', async () => {
    await processarMensagem(deps, sbc, msg('5511911110041@s.whatsapp.net'));
    const [l] = await leadsDe('551111110041');
    await pool.query(`update leads set estado = 'perdido', tentativas = 4, travado_por = $2, motivo_final_id = 8 where id = $1`, [l.id, sdrSbc]);
    expect(await processarMensagem(deps, sbc, msg('5511911110041@s.whatsapp.net'))).toBe('em_ligacao');
    expect((await leadsDe('551111110041'))[0]).toMatchObject({ estado: 'perdido', tentativas: 4, travado_por: sdrSbc, motivo_final_id: 8 });
    const h = await pool.query('select tipo from lead_historico where lead_id = $1 order by id', [l.id]);
    expect(h.rows.map((r) => r.tipo)).toEqual(['entrada', 'nova_mensagem']);
  });

  it('@lid com falha do motor → lead entra com telefone pendente', async () => {
    astra.erros.resolverTelefone = new Error('motor fora');
    expect(await processarMensagem(deps, sbc, msg('55667788990011@lid'))).toBe('novo');
    delete astra.erros.resolverTelefone;
  });
});

describe('POST /interno/mensagens/:slug', () => {
  async function postar(slug: string, corpo: unknown, assinatura?: string, ip?: string) {
    const bruto = JSON.stringify(corpo);
    const { rows } = await pool.query('select webhook_segredo from unidades where slug = $1', [slug]);
    const sig = assinatura ?? 'sha256=' + createHmac('sha256', rows[0].webhook_segredo).update(bruto).digest('hex');
    return app.inject({
      method: 'POST', url: `/interno/mensagens/${slug}`, payload: bruto, remoteAddress: ip,
      headers: { 'content-type': 'application/json', 'x-webhook-signature': sig },
    });
  }

  it('assinatura válida → processa e cria o lead', async () => {
    const r = await postar('sbc', { session: 'sess-sbc', event: 'message', timestamp: 1, data: msg('5511911110030@s.whatsapp.net') });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ resultado: 'novo' });
    expect(await leadsDe('551111110030')).toHaveLength(1);
  });

  it('assinatura errada ou ausente → 401, nada criado', async () => {
    const corpo = { session: 'sess-sbc', event: 'message', timestamp: 1, data: msg('5511911110031@s.whatsapp.net') };
    expect((await postar('sbc', corpo, 'sha256=' + 'a'.repeat(64))).statusCode).toBe(401);
    expect((await postar('sbc', corpo, 'lixo')).statusCode).toBe(401);
    const semAssinatura = await app.inject({
      method: 'POST', url: '/interno/mensagens/sbc', payload: JSON.stringify(corpo), headers: { 'content-type': 'application/json' },
    });
    expect(semAssinatura.statusCode).toBe(401);
    expect(await leadsDe('551111110031')).toHaveLength(0);
  });

  it('assinatura de outra unidade → 401', async () => {
    const corpo = { session: 'sess-sbc', event: 'message', timestamp: 1, data: msg('5511911110032@s.whatsapp.net') };
    const bruto = JSON.stringify(corpo);
    const seg = (await pool.query(`select webhook_segredo from unidades where slug = 'santo-andre'`)).rows[0].webhook_segredo;
    const sig = 'sha256=' + createHmac('sha256', seg).update(bruto).digest('hex');
    expect((await postar('sbc', corpo, sig)).statusCode).toBe(401);
  });

  it('unidade desconhecida → 404; evento que não é message → ignorada', async () => {
    const r = await app.inject({
      method: 'POST', url: '/interno/mensagens/nao-existe', payload: '{}',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': 'sha256=00' },
    });
    expect(r.statusCode).toBe(404);
    const r2 = await postar('sbc', { session: 'sess-sbc', event: 'receipt', timestamp: 1, data: msg('5511911110033@s.whatsapp.net') });
    expect(r2.json()).toEqual({ resultado: 'ignorada' });
    expect(await leadsDe('551111110033')).toHaveLength(0);
  });

  it('IP de fora → 403', async () => {
    const r = await postar('sbc', { session: 'sess-sbc', event: 'message', timestamp: 1, data: msg('5511911110034@s.whatsapp.net') }, undefined, '8.8.8.8');
    expect(r.statusCode).toBe(403);
  });
});
