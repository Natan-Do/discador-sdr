import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let astra: AstraFalso;
const agora = new Date('2026-11-23T15:00:00Z');
let sbc: number;
let sa: number;
let gestor: string;
let sdrSbc: { id: number; cookie: string };
let sdrSa: { id: number; cookie: string };
const publicados: { alvo: { usuarioId?: number; unidadeId?: number; papel?: string }; evento: { tipo: string; [k: string]: any } }[] = [];
let seq = 0;
const JSON_CT = { 'content-type': 'application/json' };

async function lead(extra: Record<string, unknown> = {}): Promise<number> {
  const n = ++seq;
  const t = `55119${String(70000000 + n).padStart(8, '0')}`;
  const campos = { unidade_id: sbc, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome: `Encerrar ${n}`,
    origem: 'formulario', entrada_em: '2026-11-23T14:00:00Z', ...extra };
  const ks = Object.keys(campos);
  return (await pool.query(
    `insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`, Object.values(campos))).rows[0].id;
}
const semTelefone = (extra: Record<string, unknown> = {}) => lead({ telefone: null, telefone_chave: null, lid: `${900000 + ++seq}@lid`, ...extra });

const encerrar = (cookie: string, id: number, corpo: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/api/leads/${id}/encerrar-sem-ligacao`, headers: { ...JSON_CT, cookie }, payload: corpo });
const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];
const motivoDe = async (codigo: string) => (await pool.query('select id, nome, efeito, exige_atendida, ativo from motivos where codigo = $1', [codigo])).rows[0];

beforeAll(async () => {
  astra = new AstraFalso();
  ({ app, pool, fechar } = await appDeTeste({ astra, eventos: new EmissorFalso(), relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  await pool.query(`update unidades set sessao_wa = 'sess-' || slug`);
  const g = await criarUsuario(pool, { login: 'chefe-enc', senha: 'x', papel: 'gestor' });
  gestor = `ligar_sessao=${await criarSessao(pool, g, agora)}`;
  const s1 = await criarUsuario(pool, { login: 'sdr-enc-sbc', senha: 'x', unidadeId: sbc });
  sdrSbc = { id: s1, cookie: `ligar_sessao=${await criarSessao(pool, s1, agora)}` };
  const s2 = await criarUsuario(pool, { login: 'sdr-enc-sa', senha: 'x', unidadeId: sa });
  sdrSa = { id: s2, cookie: `ligar_sessao=${await criarSessao(pool, s2, agora)}` };
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => { publicados.push({ alvo, evento }); original(alvo, evento); };
});
afterAll(async () => { await fechar(); });

describe('migração 006', () => {
  it('semeia os motivos de encerramento sem ligação (perder, sem exigir atendimento, ativos)', async () => {
    expect(await motivoDe('telefone_nao_identificado')).toMatchObject({ nome: 'Telefone não identificado', efeito: 'perder', exige_atendida: false, ativo: true });
    expect(await motivoDe('duplicado')).toMatchObject({ nome: 'Lead duplicado', efeito: 'perder', exige_atendida: false, ativo: true });
  });
});

describe('POST /api/leads/:id/encerrar-sem-ligacao', () => {
  it('SDR da unidade encerra lead sem telefone: perdido, motivo final, SDR final, histórico, planilha e fila', async () => {
    const l = await semTelefone({ alerta_parado_em: agora });
    const antes = publicados.length;
    const r = await encerrar(sdrSbc.cookie, l, { motivo: 'telefone_nao_identificado', observacao: '  contato sumiu  ' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ id: l, estado: 'perdido' });
    const m = await motivoDe('telefone_nao_identificado');
    expect(await leadDb(l)).toMatchObject({
      estado: 'perdido', motivo_final_id: m.id, sdr_final_id: sdrSbc.id, proximo_contato: null, retorno_agendado: false, alerta_parado_em: null,
    });
    const h = (await pool.query(`select tipo, texto, usuario_id from lead_historico where lead_id = $1`, [l])).rows;
    expect(h).toEqual([{ tipo: 'encerrado', texto: 'Encerrado sem ligação: Telefone não identificado: contato sumiu', usuario_id: sdrSbc.id }]);
    expect((await pool.query('select 1 from planilha_fila where lead_id = $1', [l])).rowCount).toBe(1);
    expect(publicados.slice(antes)).toContainEqual({ alvo: { unidadeId: sbc, papel: 'gestor' }, evento: { tipo: 'fila', unidadeId: sbc, leadId: l } });
    // Já encerrado: não encerra de novo.
    expect((await encerrar(sdrSbc.cookie, l, { motivo: 'telefone_nao_identificado' })).statusCode).toBe(409);
  });

  it('"duplicado" vale para lead marcado como duplicado; gestor também pode', async () => {
    const dono = await lead();
    const l = await semTelefone({ duplicado_de: dono });
    const r = await encerrar(gestor, l, { motivo: 'duplicado' });
    expect(r.statusCode).toBe(200);
    expect(await leadDb(l)).toMatchObject({ estado: 'perdido', motivo_final_id: (await motivoDe('duplicado')).id });
    expect((await leadDb(dono)).estado).toBe('novo');
  });

  it('recusas: telefone conhecido, duplicado sem vínculo, motivo inválido, lead travado, outra unidade, marcou', async () => {
    const comTel = await lead();
    let r = await encerrar(sdrSbc.cookie, comTel, { motivo: 'telefone_nao_identificado' });
    expect(r.statusCode).toBe(422);
    expect(r.json().erro).toBe('Este lead já tem telefone: ligue para ele');
    r = await encerrar(sdrSbc.cookie, comTel, { motivo: 'duplicado' });
    expect(r.statusCode).toBe(422);
    expect(r.json().erro).toBe('Este lead não está marcado como duplicado');
    expect((await encerrar(sdrSbc.cookie, await semTelefone(), { motivo: 'sem_interesse' })).statusCode).toBe(400);
    expect((await encerrar(sdrSbc.cookie, await semTelefone(), {})).statusCode).toBe(400);
    r = await encerrar(sdrSbc.cookie, await semTelefone({ travado_por: sdrSbc.id }), { motivo: 'telefone_nao_identificado' });
    expect(r.statusCode).toBe(409);
    expect(r.json().erro).toBe('Lead em ligação; salve o resultado antes');
    expect((await encerrar(sdrSa.cookie, await semTelefone(), { motivo: 'telefone_nao_identificado' })).statusCode).toBe(404);
    expect((await encerrar(sdrSbc.cookie, await semTelefone({ estado: 'marcou' }), { motivo: 'telefone_nao_identificado' })).statusCode).toBe(409);
  });
});

describe('lead só com LID cujo telefone já é de outro lead (ao ligar)', () => {
  it('ligar: 409 com o lead dono, os dois ficam ligados no histórico; a fila e o detalhe mostram o duplicado', async () => {
    const dono = await lead();
    const telDono = (await leadDb(dono)).telefone;
    const l = await semTelefone();
    astra.retornos.resolverTelefone = telDono;
    try {
      const r = await app.inject({ method: 'POST', url: '/api/ligacoes', headers: { ...JSON_CT, cookie: sdrSbc.cookie }, payload: { leadId: l } });
      expect(r.statusCode).toBe(409);
      expect(r.json().erro).toBe(`Este número já é do lead #${dono}`);
    } finally {
      delete astra.retornos.resolverTelefone;
    }
    expect(await leadDb(l)).toMatchObject({ duplicado_de: dono, estado: 'novo', travado_por: null, telefone: null });
    const textos = async (id: number) => (await pool.query(`select texto from lead_historico where lead_id = $1 and tipo = 'duplicado'`, [id])).rows.map((x) => x.texto);
    expect(await textos(l)).toEqual([`Mesmo contato do lead #${dono}`]);
    expect(await textos(dono)).toEqual([`Mesmo contato do lead #${l}`]);

    const fila = (await app.inject({ method: 'GET', url: '/api/fila', headers: { cookie: sdrSbc.cookie } })).json().itens;
    expect(fila.find((i: { id: number }) => i.id === l)).toMatchObject({ duplicadoDe: dono, duplicado: true, duplicadoUnidade: null, telefoneFormatado: null });
    expect(fila.find((i: { id: number }) => i.id === dono)).toMatchObject({ duplicadoDe: null, duplicado: false });
    const det = (await app.inject({ method: 'GET', url: `/api/leads/${l}`, headers: { cookie: sdrSbc.cookie } })).json();
    expect(det).toMatchObject({ duplicadoDe: dono, duplicado: true, duplicadoUnidade: null, telefonePendente: true });
    // E o SDR encerra pela nova rota.
    expect((await encerrar(sdrSbc.cookie, l, { motivo: 'duplicado' })).statusCode).toBe(200);
  });

  it('dono em outra unidade: nenhuma mensagem, histórico ou campo mostra ao SDR o número do lead da outra unidade', async () => {
    const nomeSa = (await pool.query('select nome from unidades where id = $1', [sa])).rows[0].nome as string;
    const nomeSbc = (await pool.query('select nome from unidades where id = $1', [sbc])).rows[0].nome as string;
    const dono = await lead({ unidade_id: sa });
    const l = await semTelefone();
    astra.retornos.resolverTelefone = (await leadDb(dono)).telefone;
    try {
      const r = await app.inject({ method: 'POST', url: '/api/ligacoes', headers: { ...JSON_CT, cookie: sdrSbc.cookie }, payload: { leadId: l } });
      expect(r.statusCode).toBe(409);
      expect(r.json().erro).toBe(`Este número já é lead da unidade ${nomeSa}`);
    } finally {
      delete astra.retornos.resolverTelefone;
    }
    expect((await leadDb(l)).duplicado_de).toBe(dono);
    const textos = async (id: number) => (await pool.query(`select texto from lead_historico where lead_id = $1 and tipo = 'duplicado'`, [id])).rows.map((x) => x.texto);
    expect(await textos(l)).toEqual([`Mesmo contato de um lead da unidade ${nomeSa}`]);
    expect(await textos(dono)).toEqual([`Mesmo contato de um lead da unidade ${nomeSbc}`]);

    const item = (await app.inject({ method: 'GET', url: '/api/fila', headers: { cookie: sdrSbc.cookie } })).json().itens.find((i: { id: number }) => i.id === l);
    expect(item).toMatchObject({ duplicadoDe: null, duplicado: true, duplicadoUnidade: nomeSa });
    const det = await app.inject({ method: 'GET', url: `/api/leads/${l}`, headers: { cookie: sdrSbc.cookie } });
    expect(det.json()).toMatchObject({ duplicadoDe: null, duplicado: true, duplicadoUnidade: nomeSa });
    expect(det.body).not.toContain(`#${dono}`);
    // O gestor vê todas as unidades: para ele o número aparece.
    const detG = (await app.inject({ method: 'GET', url: `/api/leads/${l}`, headers: { cookie: gestor } })).json();
    expect(detG).toMatchObject({ duplicadoDe: dono, duplicado: true, duplicadoUnidade: nomeSa });
    // O SDR ainda encerra como duplicado.
    expect((await encerrar(sdrSbc.cookie, l, { motivo: 'duplicado' })).statusCode).toBe(200);
  });
});
