import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Pool } from '../server/db/pool.js';
import { bancoDeTeste } from './ajuda/banco.js';
import { PlanilhaFalsa, relogioFixo } from './ajuda/falsos.js';
import { CABECALHO, montarLinha, type LinhaLead } from '../server/planilha/linha.js';
import { assinarJwt, cifrar, criarPlanilhaGoogle, decifrar, planilhaDoBanco } from '../server/planilha/google.js';
import { enfileirarPlanilha, processarFilaPlanilha } from '../server/planilha/fila.js';

// ---------------------------------------------------------------------------------------------
// montarLinha

const base: LinhaLead = {
  id: 42, unidade: 'São Bernardo do Campo', telefone: '5511987654321', nome: 'Maria Souza', origem: 'formulario',
  entradaEm: new Date('2026-11-23T10:00:00Z'), estado: 'marcou', motivo: 'Interesse no tratamento', observacao: 'Quer sábado',
  tentativas: 2, ultimaLigacaoEm: new Date('2026-11-23T13:30:00Z'), tempoFaladoSeg: 3725, sdr: 'João',
  dataAvaliacao: new Date('2026-11-25T17:00:00Z'), atualizadoEm: new Date('2026-11-23T13:45:00Z'),
};

describe('montarLinha', () => {
  it('produz as 16 colunas, no formato combinado, para um lead marcado', () => {
    const l = montarLinha(base);
    expect(CABECALHO).toHaveLength(16);
    expect(l).toEqual([
      '42', 'São Bernardo do Campo', '5511987654321', '(11) 98765-4321', 'Maria Souza', 'Formulário', '23/11/2026 07:00',
      'Marcou', 'Interesse no tratamento', 'Quer sábado', '2', '23/11/2026 10:30', '1:02:05', 'João', '25/11/2026 14:00', '23/11/2026 10:45',
    ]);
  });

  it('traduz status e origem; nulos viram texto vazio', () => {
    const vazio = montarLinha({
      ...base, telefone: null, nome: null, estado: 'novo', origem: 'recebida', motivo: null, observacao: null,
      ultimaLigacaoEm: null, tempoFaladoSeg: 0, sdr: null, dataAvaliacao: null, tentativas: 0,
    });
    expect(vazio).toEqual(['42', 'São Bernardo do Campo', '', '', '', 'Ligação recebida', '23/11/2026 07:00',
      'Em contato', '', '', '0', '', '0:00:00', '', '', '23/11/2026 10:45']);
    const status = (estado: LinhaLead['estado']) => montarLinha({ ...base, estado })[7];
    expect([status('novo'), status('em_contato'), status('aguardando_retorno'), status('perdido')])
      .toEqual(['Em contato', 'Em contato', 'Aguardando retorno', 'Perdido']);
    const origem = (o: LinhaLead['origem']) => montarLinha({ ...base, origem: o })[5];
    expect([origem('anuncio'), origem('avulso')]).toEqual(['Anúncio', 'Avulso']);
  });

  it('usa o fuso de São Paulo e hora 00 (não 24) à meia-noite', () => {
    expect(montarLinha({ ...base, entradaEm: new Date('2026-12-01T03:05:00Z') })[6]).toBe('01/12/2026 00:05');
  });
});

// ---------------------------------------------------------------------------------------------
// cifra e JWT

describe('cifrar/decifrar', () => {
  it('ida e volta, com formato iv.tag.dados e IV novo a cada vez', () => {
    const a = cifrar('{"client_email":"x"}', 'segredo');
    const b = cifrar('{"client_email":"x"}', 'segredo');
    expect(a.split('.')).toHaveLength(3);
    expect(a).not.toBe(b);
    expect(decifrar(a, 'segredo')).toBe('{"client_email":"x"}');
  });
  it('falha com segredo errado ou conteúdo adulterado', () => {
    const c = cifrar('texto', 'segredo');
    expect(() => decifrar(c, 'outro')).toThrow();
    const [iv, tag, dados] = c.split('.');
    const adulterado = Buffer.from(dados!, 'base64');
    adulterado[0] = adulterado[0]! ^ 1;
    expect(() => decifrar([iv, tag, adulterado.toString('base64')].join('.'), 'segredo')).toThrow();
    expect(() => decifrar('lixo', 'segredo')).toThrow();
  });
});

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const credencial = { client_email: 'discador@projeto.iam.gserviceaccount.com', private_key: privateKey };
const decodificar = (p: string) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));

describe('JWT da conta de serviço', () => {
  it('leva iss, scope, aud, iat/exp e tem assinatura RS256 verificável', () => {
    const jwt = assinarJwt(credencial, 1_700_000_000);
    const [h, c, s] = jwt.split('.') as [string, string, string];
    expect(decodificar(h)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decodificar(c)).toEqual({
      iss: credencial.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token', iat: 1_700_000_000, exp: 1_700_003_600,
    });
    const ok = createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url'));
    expect(ok).toBe(true);
    const adulterado = createVerify('RSA-SHA256').update(`${h}.${c}x`).verify(publicKey, Buffer.from(s, 'base64url'));
    expect(adulterado).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Cliente Google contra um servidor HTTP local

interface Requisicao { metodo: string; caminho: string; consulta: URLSearchParams; headers: IncomingMessage['headers']; corpo: string }
type Resposta = { status?: number; json?: unknown };

describe('cliente do Google (HTTP real contra servidor local)', () => {
  let servidor: Server;
  let url: string;
  let reqs: Requisicao[];
  let responder: (r: Requisicao) => Resposta;
  let tokens: number;

  beforeAll(async () => {
    servidor = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pedaco: Buffer[] = [];
      req.on('data', (c: Buffer) => pedaco.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://local');
        const r: Requisicao = {
          metodo: req.method ?? '', caminho: decodeURIComponent(u.pathname), consulta: u.searchParams,
          headers: req.headers, corpo: Buffer.concat(pedaco).toString('utf8'),
        };
        reqs.push(r);
        let resp: Resposta;
        if (r.caminho === '/token') {
          tokens++;
          resp = { json: { access_token: `tok-${tokens}`, expires_in: 3600, token_type: 'Bearer' } };
        } else {
          resp = responder(r);
        }
        res.writeHead(resp.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(resp.json ?? {}));
      });
    });
    await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise((ok) => servidor.close(ok)); });

  const novo = (aba = 'Leads', relogio?: () => number) => {
    reqs = [];
    tokens = 0;
    responder = () => ({});
    return criarPlanilhaGoogle({ planilhaId: 'PLAN1', aba, credencial },
      { urlToken: `${url}/token`, urlSheets: url, ...(relogio ? { agora: relogio } : {}) });
  };
  const sheets = () => reqs.filter((r) => r.caminho !== '/token');

  it('troca o JWT por token (form-encoded) e usa Bearer; lerColunaA preenche células vazias', async () => {
    const p = novo();
    responder = () => ({ json: { values: [['ID lead'], ['5'], [], ['7']] } });
    expect(await p.lerColunaA()).toEqual(['ID lead', '5', '', '7']);
    const t = reqs[0]!;
    expect(t.metodo).toBe('POST');
    expect(t.headers['content-type']).toContain('application/x-www-form-urlencoded');
    const form = new URLSearchParams(t.corpo);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, c, s] = form.get('assertion')!.split('.') as [string, string, string];
    expect(decodificar(c).iss).toBe(credencial.client_email);
    expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
    const g = sheets()[0]!;
    expect(g.metodo).toBe('GET');
    expect(g.caminho).toBe("/v4/spreadsheets/PLAN1/values/'Leads'!A:A");
    expect(g.headers.authorization).toBe('Bearer tok-1');
  });

  it('coluna A sem nada devolve lista vazia', async () => {
    const p = novo();
    expect(await p.lerColunaA()).toEqual([]);
  });

  it('escreverLinha: PUT em A<n>:P<n> com valueInputOption=RAW', async () => {
    const p = novo();
    const valores = montarLinha(base);
    await p.escreverLinha(7, valores);
    const r = sheets()[0]!;
    expect(r.metodo).toBe('PUT');
    expect(r.caminho).toBe("/v4/spreadsheets/PLAN1/values/'Leads'!A7:P7");
    expect(r.consulta.get('valueInputOption')).toBe('RAW');
    expect(JSON.parse(r.corpo)).toEqual({ range: "'Leads'!A7:P7", majorDimension: 'ROWS', values: [valores] });
  });

  it('acrescentar: POST :append com RAW + INSERT_ROWS e devolve a linha do updatedRange', async () => {
    const p = novo('Minha Aba');
    responder = () => ({ json: { updates: { updatedRange: "'Minha Aba'!A42:P42", updatedRows: 1 } } });
    expect(await p.acrescentar(['1', 'x'])).toBe(42);
    const r = sheets()[0]!;
    expect(r.metodo).toBe('POST');
    expect(r.caminho).toBe("/v4/spreadsheets/PLAN1/values/'Minha Aba'!A:P:append");
    expect(r.consulta.get('valueInputOption')).toBe('RAW');
    expect(r.consulta.get('insertDataOption')).toBe('INSERT_ROWS');
    expect(JSON.parse(r.corpo).values).toEqual([['1', 'x']]);
  });

  it('acrescentar aceita updatedRange sem aspas e falha se vier sem intervalo', async () => {
    const p = novo();
    responder = () => ({ json: { updates: { updatedRange: 'Leads!A9:P9' } } });
    expect(await p.acrescentar(['1'])).toBe(9);
    responder = () => ({ json: {} });
    await expect(p.acrescentar(['1'])).rejects.toThrow(/intervalo/);
  });

  it('dobra aspas no nome da aba', async () => {
    const p = novo("Dra. Ana's");
    await p.lerColunaA();
    expect(sheets()[0]!.caminho).toBe("/v4/spreadsheets/PLAN1/values/'Dra. Ana''s'!A:A");
  });

  it('garantirCabecalho: escreve na aba vazia, não mexe em cabeçalho existente', async () => {
    const p = novo();
    expect(await p.garantirCabecalho()).toBe(true);
    const put = sheets().find((r) => r.metodo === 'PUT')!;
    expect(put.caminho).toBe("/v4/spreadsheets/PLAN1/values/'Leads'!A1:P1");
    expect(JSON.parse(put.corpo).values).toEqual([CABECALHO]);

    reqs.length = 0;
    responder = () => ({ json: { values: [['Meu cabeçalho', 'Outro']] } });
    expect(await p.garantirCabecalho()).toBe(false);
    expect(reqs.filter((r) => r.metodo === 'PUT')).toHaveLength(0);
  });

  it('reaproveita o token e renova 1 min antes de expirar', async () => {
    let agora = 1_700_000_000_000;
    const p = novo('Leads', () => agora);
    await p.lerColunaA();
    await p.lerColunaA();
    expect(tokens).toBe(1);
    agora += 3539 * 1000;
    await p.lerColunaA();
    expect(tokens).toBe(1);
    agora += 2 * 1000;
    await p.lerColunaA();
    expect(tokens).toBe(2);
    expect(sheets().at(-1)!.headers.authorization).toBe('Bearer tok-2');
  });

  it('chamadas simultâneas compartilham a mesma troca de token', async () => {
    const p = novo();
    await Promise.all([p.lerColunaA(), p.lerColunaA(), p.lerColunaA()]);
    expect(tokens).toBe(1);
  });

  it('erro do Google vira Error com a mensagem dele, sem vazar chave nem token', async () => {
    const p = novo();
    responder = () => ({ status: 403, json: { error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } } });
    const e = await p.lerColunaA().catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toContain('The caller does not have permission');
    expect((e as Error).message).not.toContain('PRIVATE KEY');
    expect((e as Error).message).not.toContain('tok-');
  });

  it('erro sem JSON usa o status HTTP', async () => {
    const p = novo();
    responder = () => ({ status: 502 });
    await expect(p.lerColunaA()).rejects.toThrow(/HTTP 502|502/);
  });

  it('erro na troca de token usa error_description e não a chave', async () => {
    reqs = [];
    const quebrado = createServer((_q, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }));
    });
    await new Promise<void>((ok) => quebrado.listen(0, '127.0.0.1', ok));
    try {
      const p = criarPlanilhaGoogle({ planilhaId: 'X', aba: 'Leads', credencial },
        { urlToken: `http://127.0.0.1:${(quebrado.address() as AddressInfo).port}/token`, urlSheets: url });
      const e = (await p.lerColunaA().catch((x: Error) => x)) as Error;
      expect(e.message).toContain('Invalid JWT Signature.');
      expect(e.message).not.toContain('PRIVATE KEY');
    } finally {
      await new Promise((ok) => quebrado.close(ok));
    }
  });

  it('um 401 renova o token e repete a chamada uma vez', async () => {
    const p = novo();
    let n = 0;
    responder = () => (++n === 1 ? { status: 401, json: { error: { message: 'expired' } } } : { json: { values: [['a']] } });
    expect(await p.lerColunaA()).toEqual(['a']);
    expect(tokens).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
// Fila de envio

describe('processarFilaPlanilha', () => {
  let pool: Pool;
  let fechar: () => Promise<void>;
  let unidadeId: number;
  let seq = 0;
  let usuarios: { joao: number; maria: number };
  let motivos: Record<string, number>;
  const T0 = '2026-11-23T15:00:00Z';

  beforeAll(async () => {
    ({ pool, fechar } = await bancoDeTeste());
    unidadeId = (await pool.query("select id from unidades where slug = 'sbc'")).rows[0].id;
    const u = async (login: string, nome: string) => (await pool.query(
      "insert into usuarios (nome, login, senha_hash, papel, unidade_id) values ($1,$2,'x','sdr',$3) returning id", [nome, login, unidadeId])).rows[0].id;
    usuarios = { joao: await u('joao', 'João'), maria: await u('maria', 'Maria SDR') };
    motivos = Object.fromEntries((await pool.query('select id, nome from motivos')).rows.map((r) => [r.nome, r.id]));
  });
  afterAll(async () => { await fechar(); });

  async function lead(extra: Record<string, unknown> = {}): Promise<number> {
    const t = `55119${String(50000000 + ++seq).padStart(8, '0')}`;
    const campos = { unidade_id: unidadeId, telefone: t, telefone_chave: t.slice(0, 4) + t.slice(-8), nome: `Lead ${seq}`,
      origem: 'formulario', entrada_em: '2026-11-23T10:00:00Z', atualizado_em: '2026-11-23T14:00:00Z', ...extra };
    const ks = Object.keys(campos);
    return (await pool.query(`insert into leads (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')}) returning id`,
      Object.values(campos))).rows[0].id;
  }
  async function ligacao(leadId: number, sdr: number, extra: Record<string, unknown> = {}): Promise<void> {
    const campos = { lead_id: leadId, unidade_id: unidadeId, sdr_id: sdr, direcao: 'saida', call_id: `c-${++seq}`,
      iniciada_em: '2026-11-23T13:00:00Z', ...extra };
    const ks = Object.keys(campos);
    await pool.query(`insert into ligacoes (${ks.join(',')}) values (${ks.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(campos));
  }
  const fila = async (id: number) => (await pool.query('select * from planilha_fila where lead_id = $1', [id])).rows[0];
  const leadDb = async (id: number) => (await pool.query('select * from leads where id = $1', [id])).rows[0];
  const rodar = (planilha: PlanilhaFalsa | null, quando = T0) =>
    processarFilaPlanilha({ pool, planilha: async () => planilha, relogio: relogioFixo(quando) });
  const agoraDb = new Date(T0);

  it('lead novo: acrescenta (com cabeçalho na aba vazia), grava planilha_linha e sai da fila', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    expect(await rodar(p)).toEqual({ enviados: 1, erros: 0 });
    expect(p.linhas[0]).toEqual(CABECALHO);
    expect(p.linhas[1]![0]).toBe(String(id));
    expect(p.de('acrescentar')).toHaveLength(1);
    expect((await leadDb(id)).planilha_linha).toBe(2);
    expect(await fila(id)).toBeUndefined();
  });

  it('segunda atualização escreve na mesma linha, sem acrescentar', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    await pool.query("update leads set nome = 'Nome novo' where id = $1", [id]);
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    expect(p.de('acrescentar')).toHaveLength(1);
    expect(p.de('escreverLinha')).toEqual([[2, expect.any(Array)]]);
    expect(p.linhas).toHaveLength(2);
    expect(p.linhas[1]![4]).toBe('Nome novo');
  });

  it('acha a linha pelo ID na coluna A, ignorando planilha_linha (linhas reordenadas)', async () => {
    const p = new PlanilhaFalsa();
    const outros = [await lead(), await lead(), await lead()];
    const id = await lead();
    for (const o of [...outros, id]) await enfileirarPlanilha(pool, o, agoraDb);
    await rodar(p);
    expect(p.linhas.map((l) => l[0])).toEqual(['ID lead', ...[...outros, id].map(String)]);
    // Reordena: o lead passa para a linha 7 (planilha_linha ainda diz 5).
    const alvo = p.linhas.splice(4, 1)[0]!;
    while (p.linhas.length < 6) p.linhas.push(['outra coisa']);
    p.linhas.push(alvo);
    expect(p.linhas[6]![0]).toBe(String(id));
    expect((await leadDb(id)).planilha_linha).toBe(5);
    p.chamadas = [];
    await pool.query("update leads set nome = 'Reordenado' where id = $1", [id]);
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    expect(p.de('escreverLinha')).toEqual([[7, expect.any(Array)]]);
    expect(p.linhas[6]![4]).toBe('Reordenado');
    expect((await leadDb(id)).planilha_linha).toBe(7);
  });

  it('linha apagada na planilha: acrescenta de novo e atualiza planilha_linha', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    p.linhas.length = 1; // só o cabeçalho
    p.chamadas = [];
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    expect(p.de('escreverLinha')).toHaveLength(0);
    expect(p.de('acrescentar')).toHaveLength(1);
    expect((await leadDb(id)).planilha_linha).toBe(2);
  });

  it('não confunde id parecido (1 vs 12) e ignora o cabeçalho', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead();
    p.linhas = [[...CABECALHO], [`1${id}`, 'x'], [`${id}0`, 'y']];
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    expect(p.linhas[1]).toEqual([`1${id}`, 'x']);
    expect(p.linhas[2]).toEqual([`${id}0`, 'y']);
    expect(p.de('escreverLinha')).toHaveLength(0);
    expect(p.linhas[3]![0]).toBe(String(id));
  });

  it('valores do lead marcado: motivo final, SDR final, tempo falado somado, última ligação', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead({
      estado: 'marcou', tentativas: 2, motivo_final_id: motivos['Interesse no tratamento'], sdr_final_id: usuarios.maria,
      data_avaliacao: '2026-11-25T17:00:00Z', origem: 'anuncio',
    });
    await ligacao(id, usuarios.joao, {
      iniciada_em: '2026-11-23T12:00:00Z', atendida_em: '2026-11-23T12:00:10Z', encerrada_em: '2026-11-23T12:01:10Z', // 60 s
      motivo_id: motivos['Retornar depois'], observacao: 'ligar depois', resultado_em: '2026-11-23T12:02:00Z',
    });
    await ligacao(id, usuarios.joao, {
      iniciada_em: '2026-11-23T13:00:00Z', atendida_em: '2026-11-23T13:00:05Z', encerrada_em: '2026-11-23T13:02:05Z', // 120 s
      motivo_id: motivos['Interesse no tratamento'], observacao: 'Fechou sábado', resultado_em: '2026-11-23T13:03:00Z',
    });
    await ligacao(id, usuarios.joao, { // não atendida: não entra no tempo
      iniciada_em: '2026-11-23T11:00:00Z', encerrada_em: '2026-11-23T11:00:30Z', resultado_em: '2026-11-23T11:01:00Z', motivo_id: motivos['Não atendeu'],
    });
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    const l = p.linhas[1]!;
    expect(l[5]).toBe('Anúncio');
    expect(l[7]).toBe('Marcou');
    expect(l[8]).toBe('Interesse no tratamento');
    expect(l[9]).toBe('Fechou sábado');
    expect(l[10]).toBe('2');
    expect(l[11]).toBe('23/11/2026 10:00'); // 13:00Z
    expect(l[12]).toBe('0:03:00');
    expect(l[13]).toBe('Maria SDR'); // sdr_final
    expect(l[14]).toBe('25/11/2026 14:00');
    expect(l[15]).toBe('23/11/2026 11:00'); // atualizado_em 14:00Z
    expect(l[1]).toBe('São Bernardo do Campo');
    expect(l[2]).toMatch(/^55119\d{8}$/);
    expect(l[3]).toMatch(/^\(11\) 9\d{4}-\d{4}$/);
  });

  it('lead em andamento: motivo e observação do último resultado salvo; SDR da última ligação', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead({ estado: 'aguardando_retorno' });
    await ligacao(id, usuarios.maria, {
      iniciada_em: '2026-11-23T12:00:00Z', encerrada_em: '2026-11-23T12:00:20Z',
      motivo_id: motivos['Não atendeu'], observacao: 'caixa', resultado_em: '2026-11-23T12:01:00Z',
    });
    await ligacao(id, usuarios.joao, {
      iniciada_em: '2026-11-23T14:00:00Z', atendida_em: '2026-11-23T14:00:10Z', encerrada_em: '2026-11-23T14:01:10Z',
      motivo_id: motivos['Retornar depois'], observacao: 'Amanhã às 14h', resultado_em: '2026-11-23T14:02:00Z',
    });
    // Ligação em curso (sem resultado): conta para "última ligação"/SDR, mas não para motivo/observação.
    await ligacao(id, usuarios.maria, { iniciada_em: '2026-11-23T14:30:00Z' });
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    const l = p.linhas[1]!;
    expect(l[7]).toBe('Aguardando retorno');
    expect(l[8]).toBe('Retornar depois');
    expect(l[9]).toBe('Amanhã às 14h');
    expect(l[11]).toBe('23/11/2026 11:30');
    expect(l[12]).toBe('0:01:00');
    expect(l[13]).toBe('Maria SDR');
  });

  it('lead sem ligações: campos de ligação em branco', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead({ origem: 'avulso', nome: null });
    await enfileirarPlanilha(pool, id, agoraDb);
    await rodar(p);
    const l = p.linhas[1]!;
    expect([l[4], l[5], l[7], l[8], l[9], l[11], l[12], l[13], l[14]]).toEqual(['', 'Avulso', 'Em contato', '', '', '', '0:00:00', '', '']);
  });

  it('erro na porta: tentativas+1 e proxima_em +2 min, depois +4 min; sucesso posterior limpa a fila', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    p.falharNaProxima('Quota exceeded');
    expect(await rodar(p, T0)).toEqual({ enviados: 0, erros: 1 });
    let f = await fila(id);
    expect(f.tentativas).toBe(1);
    expect(f.erro).toBe('Quota exceeded');
    expect(f.proxima_em.toISOString()).toBe('2026-11-23T15:02:00.000Z');

    // Ainda não venceu: nada é tentado.
    p.chamadas = [];
    expect(await rodar(p, '2026-11-23T15:01:59Z')).toEqual({ enviados: 0, erros: 0 });
    expect(p.chamadas).toHaveLength(0);

    p.falharNaProxima('Quota exceeded');
    expect(await rodar(p, '2026-11-23T15:02:00Z')).toEqual({ enviados: 0, erros: 1 });
    f = await fila(id);
    expect(f.tentativas).toBe(2);
    expect(f.proxima_em.toISOString()).toBe('2026-11-23T15:06:00.000Z');

    expect(await rodar(p, '2026-11-23T15:06:00Z')).toEqual({ enviados: 1, erros: 0 });
    expect(await fila(id)).toBeUndefined();
  });

  it('o intervalo cresce até no máximo 60 min', async () => {
    const p = new PlanilhaFalsa();
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    await pool.query('update planilha_fila set tentativas = 9 where lead_id = $1', [id]);
    p.falharNaProxima();
    await rodar(p, T0);
    const f = await fila(id);
    expect(f.tentativas).toBe(10);
    expect(f.proxima_em.toISOString()).toBe('2026-11-23T16:00:00.000Z');
  });

  it('um lead com erro não trava os outros do lote', async () => {
    const p = new PlanilhaFalsa();
    const a = await lead();
    const b = await lead();
    await enfileirarPlanilha(pool, a, new Date('2026-11-23T14:00:00Z'));
    await enfileirarPlanilha(pool, b, new Date('2026-11-23T14:30:00Z'));
    p.falharNaProxima(); // o primeiro (a) falha na leitura
    expect(await rodar(p)).toEqual({ enviados: 1, erros: 1 });
    expect((await fila(a)).tentativas).toBe(1);
    expect(await fila(b)).toBeUndefined();
  });

  describe('disjuntor: falha do próprio Google interrompe o lote', () => {
    class PlanilhaQuebrada extends PlanilhaFalsa {
      constructor(private erro: Error) { super(); }
      override async lerColunaA(): Promise<string[]> {
        this.chamadas.push({ metodo: 'lerColunaA', args: [] });
        throw this.erro;
      }
    }
    const http = (status: number, message = `HTTP ${status}`) => Object.assign(new Error(`Google Planilhas: ${message}`), { status });
    const casos: [string, Error][] = [
      ['HTTP 503', http(503)],
      ['HTTP 500', http(500)],
      ['401 depois da nova tentativa', http(401)],
      ['403', http(403)],
      ['falha de rede', Object.assign(new Error('Google Planilhas: falha de rede (ECONNRESET)'), { rede: true })],
      ['tempo esgotado', Object.assign(new Error('Google Planilhas: tempo esgotado (15 s)'), { rede: true })],
    ];
    for (const [nome, erro] of casos) {
      it(`${nome}: uma tentativa por passada, os demais itens ficam intactos`, async () => {
        await pool.query('delete from planilha_fila');
        const ids = [await lead(), await lead(), await lead()];
        for (const [i, id] of ids.entries()) await enfileirarPlanilha(pool, id, new Date(`2026-11-23T14:0${i}:00Z`));
        const p = new PlanilhaQuebrada(erro);
        expect(await rodar(p)).toEqual({ enviados: 0, erros: 1 });
        expect(p.de('lerColunaA')).toHaveLength(1);
        expect((await fila(ids[0]!)).tentativas).toBe(1);
        expect((await fila(ids[1]!)).tentativas).toBe(0);
        expect((await fila(ids[2]!)).tentativas).toBe(0);
      });
    }

    it('erro do item (HTTP 400/404 ou outro) não interrompe: o próximo é tentado', async () => {
      await pool.query('delete from planilha_fila');
      const a = await lead();
      const b = await lead();
      await enfileirarPlanilha(pool, a, new Date('2026-11-23T14:00:00Z'));
      await enfileirarPlanilha(pool, b, new Date('2026-11-23T14:30:00Z'));
      const p = new PlanilhaQuebrada(http(400, 'Unable to parse range'));
      expect(await rodar(p)).toEqual({ enviados: 0, erros: 2 });
      expect(p.de('lerColunaA')).toHaveLength(2);
    });
  });

  it('sem planilha configurada: não tenta, grava o erro sem somar tentativa, adia 5 min', async () => {
    await pool.query('delete from planilha_fila');
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    expect(await rodar(null)).toEqual({ enviados: 0, erros: 1 });
    const f = await fila(id);
    expect(f.erro).toBe('Planilha não configurada');
    expect(f.tentativas).toBe(0);
    expect(f.proxima_em.toISOString()).toBe('2026-11-23T15:05:00.000Z');
    // Configurada depois, o item volta a ser enviado.
    const p = new PlanilhaFalsa();
    expect(await rodar(p, '2026-11-23T15:05:00Z')).toEqual({ enviados: 1, erros: 0 });
    expect(await fila(id)).toBeUndefined();
  });

  it('fábrica que lança (credencial ilegível) é tratada como planilha indisponível', async () => {
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    const r = await processarFilaPlanilha({
      pool, relogio: relogioFixo(T0), planilha: async () => { throw new Error('Credencial da planilha ilegível'); },
    });
    expect(r).toEqual({ enviados: 0, erros: 1 });
    const f = await fila(id);
    expect(f.erro).toContain('Credencial da planilha ilegível');
    expect(f.tentativas).toBe(0);
    await pool.query('delete from planilha_fila where lead_id = $1', [id]);
  });

  it('processa no máximo 20 por chamada', async () => {
    await pool.query('delete from planilha_fila');
    const p = new PlanilhaFalsa();
    const ids: number[] = [];
    for (let i = 0; i < 23; i++) ids.push(await lead());
    for (const id of ids) await enfileirarPlanilha(pool, id, agoraDb);
    expect(await rodar(p)).toEqual({ enviados: 20, erros: 0 });
    expect((await pool.query('select count(*)::int as n from planilha_fila')).rows[0].n).toBe(3);
    expect(await rodar(p)).toEqual({ enviados: 3, erros: 0 });
  });

  it('dois processadores simultâneos nunca enviam o mesmo lead duas vezes', async () => {
    await pool.query('delete from planilha_fila');
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push(await lead());
    for (const id of ids) await enfileirarPlanilha(pool, id, agoraDb);
    const enviadosPorId = new Map<string, number>();
    class Lenta extends PlanilhaFalsa {
      override async escreverLinha(n: number, v: string[]) { await new Promise((r) => setTimeout(r, 30)); return super.escreverLinha(n, v); }
      override async acrescentar(v: string[]) {
        await new Promise((r) => setTimeout(r, 30));
        enviadosPorId.set(v[0]!, (enviadosPorId.get(v[0]!) ?? 0) + 1);
        return super.acrescentar(v);
      }
    }
    // Duas "instâncias" da planilha com a mesma memória não importam: o que vale é o conjunto de acrescentar.
    const a = new Lenta();
    const b = new Lenta();
    const [ra, rb] = await Promise.all([rodar(a), rodar(b)]);
    expect(ra.enviados + rb.enviados).toBe(6);
    expect([...enviadosPorId.values()]).toEqual([1, 1, 1, 1, 1, 1]);
    expect(ra.enviados).toBeGreaterThan(0);
    expect(rb.enviados).toBeGreaterThan(0);
  });

  /** Planilha cuja escrita fica presa até `liberar()`; `emVoo` resolve quando a escrita começou. */
  function presa() {
    let liberar!: () => void;
    let comecou!: () => void;
    const segura = new Promise<void>((ok) => { liberar = ok; });
    const emVoo = new Promise<void>((ok) => { comecou = ok; });
    class Presa extends PlanilhaFalsa {
      override async acrescentar(v: string[]) { comecou(); await segura; return super.acrescentar(v); }
      override async escreverLinha(n: number, v: string[]) { comecou(); await segura; return super.escreverLinha(n, v); }
    }
    return { planilha: new Presa(), liberar, emVoo };
  }
  const comPrazo = <T>(p: Promise<T>, ms = 2000) =>
    Promise.race([p, new Promise<'estourou'>((ok) => setTimeout(() => ok('estourou'), ms))]);

  it('enfileirar não espera um envio em andamento; o lease (lease_ate) não depende de proxima_em', async () => {
    await pool.query('delete from planilha_fila');
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    const { planilha, liberar, emVoo } = presa();
    const rodando = rodar(planilha);
    await emVoo;
    let f = await fila(id);
    expect(f.lease_ate.toISOString()).toBe('2026-11-23T15:03:00.000Z');
    expect(f.proxima_em.getTime()).toBe(agoraDb.getTime()); // a reserva não mexe em proxima_em
    // Outro processador no mesmo instante não vê o item (lease), nem fica esperando.
    expect(await comPrazo(rodar(new PlanilhaFalsa()))).toEqual({ enviados: 0, erros: 0 });
    // A transação que muda o lead chama enfileirar: tem que terminar com o envio ainda preso.
    const r = await comPrazo(enfileirarPlanilha(pool, id, agoraDb));
    expect(r).not.toBe('estourou');
    f = await fila(id);
    expect(f.lease_ate.toISOString()).toBe('2026-11-23T15:03:00.000Z'); // enfileirar não anula o lease
    liberar();
    // O envio preso termina, vê que a versão mudou e o mesmo ciclo reenvia o lead.
    expect(await rodando).toEqual({ enviados: 2, erros: 0 });
    expect(await fila(id)).toBeUndefined();
  });

  it('segundo processador depois de enfileirar, com o primeiro envio ainda preso: um único acrescentar', async () => {
    await pool.query('delete from planilha_fila');
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    const { planilha, liberar, emVoo } = presa();
    const rodando = rodar(planilha);
    await emVoo;
    await enfileirarPlanilha(pool, id, agoraDb); // item volta a estar vencido (proxima_em <= agora)
    const outra = new PlanilhaFalsa();
    outra.linhas = planilha.linhas; // mesma planilha: o 2º processador enxerga o que o 1º já gravou
    expect(await comPrazo(rodar(outra))).toEqual({ enviados: 0, erros: 0 });
    expect(outra.chamadas).toHaveLength(0);
    liberar();
    await rodando;
    expect(planilha.de('acrescentar')).toHaveLength(1);
    expect(planilha.linhas.filter((l) => l[0] === String(id))).toHaveLength(1);
  });

  it('um soltar tardio não desfaz o lease que outro processador assumiu depois do vencimento', async () => {
    await pool.query('delete from planilha_fila');
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    const a = presa();
    const rodandoA = rodar(a.planilha, T0); // lease de A: até 15:03
    await a.emVoo;
    const b = presa();
    const rodandoB = rodar(b.planilha, '2026-11-23T15:04:00Z'); // lease de A venceu; B assume até 15:07
    await b.emVoo;
    expect((await fila(id)).lease_ate.toISOString()).toBe('2026-11-23T15:07:00.000Z');
    await enfileirarPlanilha(pool, id, agoraDb); // versão 1: ao terminar, A e B vão só soltar o lease
    a.liberar();
    await rodandoA; // A termina e tenta soltar o lease 15:03, que já não é dele
    expect((await fila(id)).lease_ate.toISOString()).toBe('2026-11-23T15:07:00.000Z');
    b.liberar();
    await rodandoB;
    expect(await fila(id)).toBeUndefined();
  });

  it('lead alterado durante o envio não é dado por enviado: reenvia com os dados novos', async () => {
    await pool.query('delete from planilha_fila');
    const id = await lead({ nome: 'Antes' });
    await enfileirarPlanilha(pool, id, agoraDb);
    const { planilha, liberar, emVoo } = presa();
    const rodando = rodar(planilha);
    await emVoo;
    await pool.query("update leads set nome = 'Depois' where id = $1", [id]);
    await comPrazo(enfileirarPlanilha(pool, id, agoraDb));
    expect((await fila(id)).versao).toBe(1);
    liberar();
    await rodando;
    // 1º envio com o que foi lido antes (acrescentar), 2º com os dados novos na mesma linha.
    expect(planilha.chamadas.filter((c) => c.metodo === 'acrescentar' || c.metodo === 'escreverLinha').map((c) => c.metodo))
      .toEqual(['acrescentar', 'escreverLinha']);
    expect((planilha.de('acrescentar')[0]![0] as string[])[4]).toBe('Antes');
    expect(planilha.linhas[1]![4]).toBe('Depois');
    expect(planilha.linhas).toHaveLength(2);
    expect(await fila(id)).toBeUndefined();
  });

  it('alteração durante um envio que falha: não conta a tentativa e reenvia já', async () => {
    await pool.query('delete from planilha_fila');
    const id = await lead();
    await enfileirarPlanilha(pool, id, agoraDb);
    let liberar!: () => void;
    const segura = new Promise<void>((ok) => { liberar = ok; });
    let comecou!: () => void;
    const emVoo = new Promise<void>((ok) => { comecou = ok; });
    let leituras = 0;
    let visto: { tentativas: number; erro: string | null } | undefined;
    class Falha extends PlanilhaFalsa {
      override async lerColunaA(): Promise<string[]> {
        if (++leituras === 1) { comecou(); await segura; throw new Error('boom'); }
        visto = await fila(id); // estado da fila quando o reenvio começa
        return super.lerColunaA();
      }
    }
    const rodando = rodar(new Falha());
    await emVoo;
    await enfileirarPlanilha(pool, id, agoraDb);
    liberar();
    expect(await rodando).toEqual({ enviados: 1, erros: 1 });
    expect(visto).toMatchObject({ tentativas: 0, erro: null });
    expect(await fila(id)).toBeUndefined();
  });

  it('planilhaDoBanco: null sem configuração; devolve a porta com credencial cifrada', async () => {
    expect(await planilhaDoBanco(pool, 'seg')).toBeNull();
    const valor = { id: 'PLAN1', aba: 'Leads', credencial_cifrada: cifrar(JSON.stringify(credencial), 'seg') };
    await pool.query("update config set valor = $1 where chave = 'planilha'", [JSON.stringify(valor)]);
    const porta = await planilhaDoBanco(pool, 'seg');
    expect(typeof porta?.lerColunaA).toBe('function');
    await expect(planilhaDoBanco(pool, 'outro-segredo')).rejects.toThrow(/ilegível/);
    await pool.query("update config set valor = '{\"id\":null,\"aba\":null,\"credencial_cifrada\":null}' where chave = 'planilha'");
  });
});

describe('PlanilhaFalsa', () => {
  it('garantirCabecalho escreve só se a linha 1 estiver vazia', async () => {
    const p = new PlanilhaFalsa();
    expect(await p.garantirCabecalho()).toBe(true);
    expect(await p.garantirCabecalho()).toBe(false);
    const q = new PlanilhaFalsa();
    q.linhas = [['Custom']];
    expect(await q.garantirCabecalho()).toBe(false);
    expect(q.linhas[0]).toEqual(['Custom']);
  });
});
