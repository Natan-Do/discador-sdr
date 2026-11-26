import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appDeTeste, criarUsuario } from './ajuda/falsos.js';
import type { Pool } from '../server/db/pool.js';
import { criarSessao } from '../server/auth/sessao.js';
import { dimensoesImagem, tipoPorAssinatura } from '../server/perfil/foto.js';

// Quarta 25/11/2026, 12:00 em São Paulo.
const agora = new Date('2026-11-25T15:00:00Z');
const JSON_CT = { 'content-type': 'application/json' };

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let sbc: number;
let sa: number;
const ids: Record<string, number> = {};
const cookies: Record<string, string> = {};

// ----- imagens mínimas (só o cabeçalho conta para a validação) -----

/** PNG 1x1 de verdade. */
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function png(largura: number, altura: number): Buffer {
  const b = Buffer.from(PNG_1X1);
  b.writeUInt32BE(largura, 16);
  b.writeUInt32BE(altura, 20);
  return b;
}

/** JPEG: SOI, APP0 (JFIF), SOF0 com a altura e a largura, EOI. */
function jpeg(largura: number, altura: number, sof = 0xc0): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sofSeg = Buffer.from([0xff, sof, 0x00, 0x11, 0x08, altura >> 8, altura & 0xff, largura >> 8, largura & 0xff, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sofSeg, Buffer.from([0xff, 0xd9])]);
}

function riff(chunk: string, dados: Buffer): Buffer {
  const cab = Buffer.alloc(8);
  cab.write(chunk, 0, 'ascii');
  cab.writeUInt32LE(dados.length, 4);
  const corpo = Buffer.concat([Buffer.from('WEBP', 'ascii'), cab, dados]);
  const r = Buffer.alloc(8);
  r.write('RIFF', 0, 'ascii');
  r.writeUInt32LE(corpo.length, 4);
  return Buffer.concat([r, corpo]);
}

/** WebP estendido (VP8X): largura-1 e altura-1 em 24 bits. */
function webpX(largura: number, altura: number): Buffer {
  const d = Buffer.alloc(10);
  d.writeUIntLE(largura - 1, 4, 3);
  d.writeUIntLE(altura - 1, 7, 3);
  return riff('VP8X', d);
}

/** WebP sem perda (VP8L): assinatura 0x2f e 14 bits de largura-1 e altura-1. */
function webpL(largura: number, altura: number): Buffer {
  const d = Buffer.alloc(10);
  d[0] = 0x2f;
  const bits = ((largura - 1) & 0x3fff) | (((altura - 1) & 0x3fff) << 14);
  d.writeUInt32LE(bits >>> 0, 1);
  return riff('VP8L', d);
}

/** WebP com perda (VP8): marca do quadro 9d 01 2a e 14 bits de largura e altura. */
function webpLossy(largura: number, altura: number): Buffer {
  const d = Buffer.alloc(10);
  d[3] = 0x9d; d[4] = 0x01; d[5] = 0x2a;
  d.writeUInt16LE(largura & 0x3fff, 6);
  d.writeUInt16LE(altura & 0x3fff, 8);
  return riff('VP8 ', d);
}

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>');
const GIF = Buffer.from('R0lGODlhAQABAAAAACw=', 'base64');

const put = (quem: string, imagem: unknown) =>
  app.inject({ method: 'PUT', url: '/api/eu/foto', headers: { ...JSON_CT, cookie: cookies[quem] }, payload: { imagem } });
const enviar = (quem: string, b: Buffer) => put(quem, b.toString('base64'));
const foto = (quem: string | null, id: number) =>
  app.inject({ method: 'GET', url: `/api/usuarios/${id}/foto`, headers: quem ? { cookie: cookies[quem] } : {} });
const get = (quem: string, url: string) => app.inject({ method: 'GET', url, headers: { cookie: cookies[quem] } });

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio: () => new Date(agora) }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  ids.ana = await criarUsuario(pool, { login: 'ana-perfil', nome: 'Ana Perfil', senha: 'x', unidadeId: sbc });
  ids.bia = await criarUsuario(pool, { login: 'bia-perfil', nome: 'Bia Perfil', senha: 'x', unidadeId: sbc });
  ids.caio = await criarUsuario(pool, { login: 'caio-perfil', nome: 'Caio Perfil', senha: 'x', unidadeId: sa });
  ids.chefe = await criarUsuario(pool, { login: 'chefe-perfil', nome: 'Chefe', senha: 'x', papel: 'gestor' });
  for (const k of Object.keys(ids)) cookies[k] = `ligar_sessao=${await criarSessao(pool, ids[k], agora)}`;
});
afterAll(async () => { await fechar(); });

describe('assinatura e dimensões da imagem', () => {
  it('reconhece PNG, JPEG e WebP pelos primeiros bytes; recusa SVG, GIF e lixo', () => {
    expect(tipoPorAssinatura(PNG_1X1)).toBe('image/png');
    expect(tipoPorAssinatura(jpeg(10, 10))).toBe('image/jpeg');
    expect(tipoPorAssinatura(webpX(10, 10))).toBe('image/webp');
    expect(tipoPorAssinatura(SVG)).toBeNull();
    expect(tipoPorAssinatura(GIF)).toBeNull();
    expect(tipoPorAssinatura(Buffer.from('RIFF0000WAVEfmt '))).toBeNull();
    expect(tipoPorAssinatura(Buffer.alloc(0))).toBeNull();
  });

  it('lê largura e altura de cada formato', () => {
    expect(dimensoesImagem(png(300, 200), 'image/png')).toEqual({ largura: 300, altura: 200 });
    expect(dimensoesImagem(jpeg(640, 480), 'image/jpeg')).toEqual({ largura: 640, altura: 480 });
    expect(dimensoesImagem(jpeg(512, 384, 0xc2), 'image/jpeg')).toEqual({ largura: 512, altura: 384 });
    expect(dimensoesImagem(webpX(400, 300), 'image/webp')).toEqual({ largura: 400, altura: 300 });
    expect(dimensoesImagem(webpL(256, 128), 'image/webp')).toEqual({ largura: 256, altura: 128 });
    expect(dimensoesImagem(webpLossy(320, 240), 'image/webp')).toEqual({ largura: 320, altura: 240 });
  });

  it('cabeçalho cortado → null', () => {
    expect(dimensoesImagem(PNG_1X1.subarray(0, 20), 'image/png')).toBeNull();
    expect(dimensoesImagem(jpeg(10, 10).subarray(0, 24), 'image/jpeg')).toBeNull();
    expect(dimensoesImagem(webpX(10, 10).subarray(0, 24), 'image/webp')).toBeNull();
  });
});

describe('foto do perfil', () => {
  it('sem foto: /api/eu traz fotoEm null e a foto dá 404', async () => {
    expect((await get('ana', '/api/eu')).json().fotoEm).toBeNull();
    expect((await foto('ana', ids.ana)).statusCode).toBe(404);
  });

  it('envia PNG: guarda no banco e serve só com cabeçalhos seguros', async () => {
    const r = await enviar('ana', PNG_1X1);
    expect(r.statusCode).toBe(200);
    expect(r.json().fotoEm).toBe(agora.toISOString());
    expect((await get('ana', '/api/eu')).json().fotoEm).toBe(agora.toISOString());
    const linha = (await pool.query('select tipo, dados from usuario_fotos where usuario_id = $1', [ids.ana])).rows[0];
    expect(linha.tipo).toBe('image/png');
    expect(Buffer.compare(linha.dados, PNG_1X1)).toBe(0);

    const f = await foto('ana', ids.ana);
    expect(f.statusCode).toBe(200);
    expect(f.headers['content-type']).toBe('image/png');
    expect(f.headers['x-content-type-options']).toBe('nosniff');
    expect(f.headers['cache-control']).toBe('private, no-store');
    expect(f.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(f.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(f.headers['content-disposition']).toBe('inline; filename="foto.png"');
    expect(Buffer.compare(f.rawPayload, PNG_1X1)).toBe(0);
  });

  it('JPEG e WebP aceitos; o tipo vem dos bytes, nunca do que o navegador diz', async () => {
    expect((await enviar('bia', jpeg(400, 400))).statusCode).toBe(200);
    expect((await foto('bia', ids.bia)).headers['content-type']).toBe('image/jpeg');
    expect((await enviar('bia', webpX(400, 400))).statusCode).toBe(200);
    expect((await foto('bia', ids.bia)).headers['content-type']).toBe('image/webp');
    expect((await enviar('bia', webpL(64, 64))).statusCode).toBe(200);
    expect((await enviar('bia', webpLossy(64, 64))).statusCode).toBe(200);
  });

  it('SVG, GIF e bytes quaisquer → 415, sem gravar', async () => {
    const antes = (await pool.query('select atualizada_em from usuario_fotos where usuario_id = $1', [ids.bia])).rows[0];
    for (const b of [SVG, GIF, Buffer.from('não é imagem nenhuma, só texto')]) {
      const r = await enviar('bia', b);
      expect(r.statusCode).toBe(415);
      expect(r.json().erro).toMatch(/PNG, JPEG ou WebP/);
    }
    // data URL de SVG também não passa (o corpo é só base64)
    expect((await put('bia', `data:image/svg+xml;base64,${SVG.toString('base64')}`)).statusCode).toBe(400);
    const depois = (await pool.query('select atualizada_em, tipo from usuario_fotos where usuario_id = $1', [ids.bia])).rows[0];
    expect(depois.atualizada_em).toEqual(antes.atualizada_em);
    expect(depois.tipo).toBe('image/webp');
  });

  it('formato inválido ou vazio → 400; grande demais → 413; dimensões absurdas ou cortadas → 422', async () => {
    expect((await put('caio', '')).statusCode).toBe(400);
    expect((await put('caio', 123)).statusCode).toBe(400);
    expect((await put('caio', 'isto não é base64!')).statusCode).toBe(400);
    const grande = Buffer.concat([PNG_1X1, Buffer.alloc(300 * 1024)]);
    const r = await enviar('caio', grande);
    expect(r.statusCode).toBe(413);
    expect(r.json().erro).toMatch(/grande demais/);
    expect((await enviar('caio', png(5000, 5000))).statusCode).toBe(422);
    expect((await enviar('caio', png(0, 10))).statusCode).toBe(422);
    expect((await enviar('caio', jpeg(4000, 10))).statusCode).toBe(422);
    expect((await enviar('caio', PNG_1X1.subarray(0, 20))).statusCode).toBe(422);
    expect((await pool.query('select 1 from usuario_fotos where usuario_id = $1', [ids.caio])).rowCount).toBe(0);
  });

  it('pedido que não é JSON é recusado pela guarda (sem upload multipart)', async () => {
    const r = await app.inject({
      method: 'PUT', url: '/api/eu/foto', headers: { 'content-type': 'image/png', cookie: cookies.caio }, payload: PNG_1X1,
    });
    expect(r.statusCode).toBe(403);
  });

  it('quem vê: a própria; gestor vê todas; SDR não vê a de outro SDR (404, mesmo da unidade); sem sessão 401', async () => {
    expect((await foto('bia', ids.ana)).statusCode).toBe(404);
    expect((await foto('caio', ids.ana)).statusCode).toBe(404);
    expect((await foto('chefe', ids.ana)).statusCode).toBe(200);
    expect((await foto('chefe', ids.bia)).statusCode).toBe(200);
    expect((await foto(null, ids.ana)).statusCode).toBe(401);
    expect((await foto('chefe', 999999)).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/usuarios/abc/foto', headers: { cookie: cookies.chefe } })).statusCode).toBe(404);
  });

  it('gestor também tem foto', async () => {
    expect((await enviar('chefe', PNG_1X1)).statusCode).toBe(200);
    expect((await foto('chefe', ids.chefe)).statusCode).toBe(200);
    expect((await foto('ana', ids.chefe)).statusCode).toBe(404);
  });

  it('remover: apaga do banco, a foto some e fotoEm volta a null', async () => {
    const r = await app.inject({ method: 'DELETE', url: '/api/eu/foto', headers: { ...JSON_CT, cookie: cookies.ana }, payload: {} });
    expect(r.statusCode).toBe(200);
    expect((await pool.query('select 1 from usuario_fotos where usuario_id = $1', [ids.ana])).rowCount).toBe(0);
    expect((await foto('ana', ids.ana)).statusCode).toBe(404);
    expect((await foto('chefe', ids.ana)).statusCode).toBe(404);
    expect((await get('ana', '/api/eu')).json().fotoEm).toBeNull();
    // remover sem foto não é erro
    expect((await app.inject({ method: 'DELETE', url: '/api/eu/foto', headers: { ...JSON_CT, cookie: cookies.ana }, payload: {} })).statusCode).toBe(200);
  });
});

describe('GET /api/eu/perfil', () => {
  let lead: number;
  beforeAll(async () => {
    await pool.query(`update unidades set wa_conectado = true, wa_numero = '5511940001234' where id = $1`, [sbc]);
    lead = (await pool.query(
      `insert into leads (unidade_id, telefone, telefone_chave, nome, origem, estado)
       values ($1, '5511955550001', '551155550001', 'Lead perfil', 'formulario', 'em_contato') returning id`, [sbc])).rows[0].id;
    const lig = (sdr: number, inicio: string, extra: { atendidaS?: number; falaS?: number; marcou?: boolean } = {}) => {
      const ini = new Date(inicio);
      const atendida = extra.atendidaS === undefined ? null : new Date(ini.getTime() + extra.atendidaS * 1000);
      const fim = new Date((atendida ?? ini).getTime() + (extra.falaS ?? 5) * 1000);
      return pool.query(
        `insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, call_id, iniciada_em, atendida_em, encerrada_em, resultado_em, marcou)
         values ($1, $2, $3, 'saida', $4, $5, $6, $7, $7, $8)`,
        [lead, sbc, sdr, `perfil-${Math.random()}`, ini, atendida, fim, extra.marcou ?? null]);
    };
    // Ana: hoje 3 (2 atendidas, 60 s + 120 s de conversa, 1 marcou); 3 dias atrás 2 (1 atendida, 30 s);
    // 6 dias atrás (ainda nos 7 dias) 1; 7 dias atrás (fora) 1; ontem às 23:30 de SP (fora de hoje) 1.
    await lig(ids.ana, '2026-11-25T12:00:00Z', { atendidaS: 10, falaS: 60, marcou: true });
    await lig(ids.ana, '2026-11-25T13:00:00Z', { atendidaS: 10, falaS: 120 });
    await lig(ids.ana, '2026-11-25T14:00:00Z');
    await lig(ids.ana, '2026-11-22T14:00:00Z', { atendidaS: 5, falaS: 30 });
    await lig(ids.ana, '2026-11-22T15:00:00Z');
    await lig(ids.ana, '2026-11-19T12:00:00Z');
    await lig(ids.ana, '2026-11-18T12:00:00Z');
    await lig(ids.ana, '2026-11-25T02:30:00Z'); // 24/11 23:30 em SP
    // Bia (mesma unidade) e o gestor: nada disso aparece no perfil da Ana.
    await lig(ids.bia, '2026-11-25T12:30:00Z', { atendidaS: 10, falaS: 600, marcou: true });
    await lig(ids.chefe, '2026-11-25T12:40:00Z', { atendidaS: 10, falaS: 90 });
    // Pausas da Ana: ontem (fora), hoje uma encerrada de banheiro (7 min) e o almoço aberto há 10 min (limite 60).
    await pool.query(
      `insert into pausas (usuario_id, motivo, inicio, fim, limite_em, encerrada_por) values
         ($1, 'banheiro', '2026-11-24T15:00:00Z', '2026-11-24T15:05:00Z', '2026-11-24T15:25:00Z', 'voltar'),
         ($1, 'banheiro', '2026-11-25T13:42:00Z', '2026-11-25T13:49:00Z', '2026-11-25T14:07:00Z', 'voltar'),
         ($1, 'almoco', '2026-11-25T14:50:00Z', null, '2026-11-25T15:50:00Z', null)`, [ids.ana]);
    await pool.query(
      `insert into pausas (usuario_id, motivo, inicio, fim, limite_em, encerrada_por) values
         ($1, 'banheiro', '2026-11-25T14:00:00Z', '2026-11-25T14:20:00Z', '2026-11-25T14:25:00Z', 'voltar')`, [ids.bia]);
  });

  it('SDR: unidade com WhatsApp, número e horário; ligações de hoje e dos 7 dias; pausas de hoje com saldo', async () => {
    const r = await get('ana', '/api/eu/perfil');
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-store');
    const p = r.json();
    expect(p).toMatchObject({ id: ids.ana, nome: 'Ana Perfil', login: 'ana-perfil', papel: 'sdr', fotoEm: null });
    expect(p.unidade).toMatchObject({ id: sbc, nome: expect.any(String), waConectado: true, waNumero: '(11) 94000-1234' });
    expect(p.unidade.horario['1']).toEqual({ abre: '08:00', fecha: '20:00' });
    expect(p.ligacoes.hoje).toEqual({ ligacoes: 3, atendidas: 2, segundosFalados: 180, marcadas: 1 });
    expect(p.ligacoes.semana).toEqual({ ligacoes: 7, atendidas: 3, segundosFalados: 210, marcadas: 1 });
    expect(p.pausas.saldo).toEqual({ almoco: 50 * 60, banheiro: 18 * 60, almocoMin: 60, banheiroMin: 25 });
    expect(p.pausas.hoje).toEqual([
      { id: expect.any(Number), motivoTexto: 'Banheiro', inicio: '2026-11-25T13:42:00.000Z', fim: '2026-11-25T13:49:00.000Z', segundos: 420, aberta: false, liberada: false },
      { id: expect.any(Number), motivoTexto: 'Almoço', inicio: '2026-11-25T14:50:00.000Z', fim: null, segundos: 600, aberta: true, liberada: false },
    ]);
  });

  it('nada de outro SDR: os números e as pausas são só os do próprio usuário', async () => {
    const p = (await get('bia', '/api/eu/perfil')).json();
    expect(p.ligacoes.hoje).toEqual({ ligacoes: 1, atendidas: 1, segundosFalados: 600, marcadas: 1 });
    expect(p.pausas.hoje).toHaveLength(1);
    expect(JSON.stringify(p)).not.toContain('Ana');
  });

  it('número do WhatsApp ausente → null; SDR de outra unidade vê a dela', async () => {
    const p = (await get('caio', '/api/eu/perfil')).json();
    expect(p.unidade).toMatchObject({ id: sa, waConectado: false, waNumero: null });
    expect(p.ligacoes.hoje.ligacoes).toBe(0);
  });

  it('gestor: sem unidade e sem pausas; ligações dele mesmo', async () => {
    const p = (await get('chefe', '/api/eu/perfil')).json();
    expect(p).toMatchObject({ papel: 'gestor', unidade: null, pausas: null });
    expect(p.ligacoes.hoje).toEqual({ ligacoes: 1, atendidas: 1, segundosFalados: 90, marcadas: 0 });
  });

  it('sem sessão → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/eu/perfil' })).statusCode).toBe(401);
  });
});
