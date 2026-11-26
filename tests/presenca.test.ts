import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { AstraFalso, EmissorFalso, appDeTeste, criarUsuario } from './ajuda/falsos.js';
import { ate } from './ajuda/esperar.js';
import type { Pool } from '../server/db/pool.js';
import { criarApp } from '../server/app.js';
import { criarSessao } from '../server/auth/sessao.js';
import { criarEstado, tique, type DepsAgendador } from '../server/agendador.js';
import { AUSENTE_MS } from '../server/presenca/servico.js';

let app: FastifyInstance;
let pool: Pool;
let fechar: () => Promise<void>;
let porta: number;
const PADRAO = '2026-11-25T17:30:00Z'; // quarta 14:30 em São Paulo
let agora = new Date(PADRAO);
const relogio = () => new Date(agora);
const em = (iso: string) => { agora = new Date(iso); };
const mais = (ms: number) => { agora = new Date(agora.getTime() + ms); };
let sbc: number;
let sa: number;
let gestor: Pessoa;
let seq = 0;
const publicados: { alvo: Record<string, unknown>; evento: { tipo: string; [k: string]: unknown } }[] = [];

const JSON_CT = { 'content-type': 'application/json' };
type Pessoa = { id: number; cookie: string; nome: string };

async function pessoa(nome: string, papel: 'sdr' | 'gestor', unidadeId: number | null): Promise<Pessoa> {
  const id = await criarUsuario(pool, { login: `pre-${++seq}`, senha: 'x', nome, papel, unidadeId });
  return { id, nome, cookie: `ligar_sessao=${await criarSessao(pool, id, agora)}` };
}
const sdr = (nome: string, unidadeId = sbc) => pessoa(nome, 'sdr', unidadeId);

const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });
const post = (url: string, cookie: string, payload: object = {}) =>
  app.inject({ method: 'POST', url, headers: { ...JSON_CT, cookie }, payload });
const comecar = (s: Pessoa, aba = 'aba-1') => post('/api/atendimento/comecar', s.cookie, { aba });
const pulso = (s: Pessoa, aba = 'aba-1') => post('/api/presenca/pulso', s.cookie, { aba });

type Aba = { dados: string; fechar(): Promise<void> };

/** Abre o fluxo SSE de uma aba (guarda o que chega) e só devolve quando o servidor o registrou. */
async function abrirAba(s: Pessoa, aba = 'aba-1'): Promise<Aba> {
  const antes = app.tempoReal.conexoes();
  const r: Aba = { dados: '', fechar: async () => undefined };
  const req = await new Promise<http.ClientRequest>((ok, falha) => {
    const q = http.get({ host: '127.0.0.1', port: porta, path: `/api/eventos?aba=${aba}`, headers: { cookie: s.cookie } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (d: string) => { r.dados += d; });
      ok(q);
    });
    q.on('error', falha);
  });
  await ate(() => app.tempoReal.conexoes() === antes + 1);
  r.fechar = async () => {
    const n = app.tempoReal.conexoes();
    req.destroy();
    await ate(() => app.tempoReal.conexoes() === n - 1);
  };
  return r;
}

const verificar = async () => { await app.presenca.verificar(); await app.presenca.ocioso(); };
const verificarEm = async (iso: string) => { em(iso); await verificar(); };

const ausenciasDe = async (id: number) => (await pool.query(
  'select id, motivo, inicio, alerta_em, fim, fim_por, situacao, unidade_id from ausencias where usuario_id = $1 order by id', [id])).rows;
const avisosGestor = async () => (await pool.query(
  `select texto, unidade_id, papel from avisos where papel = 'gestor' order by id`)).rows;
const eventosAusencia = () => publicados.filter((p) => p.evento.tipo === 'ausencia');

/** SDR em atendimento com uma aba aberta que já respondeu ao pulso. */
async function atendendo(nome: string, unidadeId = sbc): Promise<{ s: Pessoa; aba: Aba }> {
  const s = await sdr(nome, unidadeId);
  const aba = await abrirAba(s);
  await comecar(s);
  await pulso(s);
  return { s, aba };
}

beforeAll(async () => {
  ({ app, pool, fechar } = await appDeTeste({ relogio }, { pulsoMs: 40 }));
  const u = (await pool.query('select id, slug from unidades')).rows;
  sbc = u.find((x) => x.slug === 'sbc').id;
  sa = u.find((x) => x.slug === 'santo-andre').id;
  gestor = await pessoa('Gestora', 'gestor', null);
  const original = app.tempoReal.publicar;
  app.tempoReal.publicar = (alvo, evento) => {
    publicados.push({ alvo: alvo as Record<string, unknown>, evento });
    original(alvo, evento);
  };
  await app.listen({ port: 0, host: '127.0.0.1' });
  porta = (app.server.address() as AddressInfo).port;
});
afterAll(async () => { await fechar(); });
beforeEach(async () => {
  em(PADRAO);
  publicados.length = 0;
  // Ninguém em atendimento nem ausente de um teste para o outro.
  for (const id of app.atendimento.iniciados()) app.atendimento.encerrar(id);
  await pool.query('delete from ausencias');
  await app.presenca.carregar();
  await pool.query('delete from pausas');
  await pool.query('delete from ligacoes');
  await pool.query('delete from avisos');
});

describe('alerta: SDR fechou o discador sem sair', () => {
  it('30 s sem nenhuma aba: alerta ao gestor com nome, unidade, horário e situação', async () => {
    const { s, aba } = await atendendo('Ana');
    await aba.fechar(); // 14:30:00
    mais(AUSENTE_MS - 1000);
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);

    mais(1000);
    await verificar();
    const [a] = await ausenciasDe(s.id);
    expect(a).toMatchObject({
      motivo: 'fechou', inicio: new Date(PADRAO), alerta_em: new Date('2026-11-25T17:30:30Z'), fim: null,
      situacao: 'Em atendimento, sem ligação', unidade_id: sbc,
    });
    const ev = eventosAusencia();
    expect(ev).toHaveLength(1);
    expect(ev[0].alvo).toEqual({ papel: 'gestor', soUnidade: sbc });
    expect(ev[0].evento).toMatchObject({
      acao: 'abriu',
      alerta: {
        id: a.id, usuarioId: s.id, nome: 'Ana', unidadeId: sbc, unidade: 'São Bernardo do Campo',
        inicio: '2026-11-25T17:30:00.000Z', situacao: 'Em atendimento, sem ligação', fim: null, fimPor: null, cientes: [],
      },
    });
    const avisos = await avisosGestor();
    expect(avisos).toHaveLength(1);
    expect(avisos[0]).toMatchObject({ unidade_id: sbc, papel: 'gestor' });
    expect(avisos[0].texto).toContain('Ana (São Bernardo do Campo)');
    expect(avisos[0].texto).toContain('14:30');
    expect(publicados.some((p) => p.evento.tipo === 'aviso' && p.alvo.soUnidade === sbc)).toBe(true);
    // Um alerta só, mesmo verificando de novo.
    mais(60_000);
    await verificar();
    expect(await ausenciasDe(s.id)).toHaveLength(1);
  });

  it('recarregar a página (fecha e abre outra aba antes de 30 s) não alerta', async () => {
    const { s, aba } = await atendendo('Bia');
    await aba.fechar();
    mais(3000);
    const nova = await abrirAba(s, 'aba-2');
    mais(AUSENTE_MS * 2);
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);
    await nova.fechar();
  });

  it('várias abas ou aparelhos: fechar uma não alerta', async () => {
    const { s, aba } = await atendendo('Caio');
    const celular = await abrirAba(s, 'celular');
    await pulso(s, 'celular');
    await aba.fechar();
    mais(AUSENTE_MS + 5000);
    await pulso(s, 'celular');
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);
    await celular.fechar();
  });

  it('queda breve de rede: pulsos atrasados menos de 30 s não alertam', async () => {
    const { s, aba } = await atendendo('Duda');
    mais(AUSENTE_MS - 5000);
    await verificar();
    await pulso(s);
    mais(AUSENTE_MS - 5000);
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);
    await aba.fechar();
  });

  it('computador desligado ou sem internet (conexão aberta, sem pulso): alerta 30 s depois do último pulso', async () => {
    const { s, aba } = await atendendo('Eva');
    mais(AUSENTE_MS);
    await verificar();
    const [a] = await ausenciasDe(s.id);
    expect(a).toMatchObject({ motivo: 'fechou', inicio: new Date(PADRAO) });
    await aba.fechar();
  });

  it('aba que nunca respondeu ao pulso (tela antiga) vale enquanto a conexão estiver aberta', async () => {
    const s = await sdr('Fabi');
    const aba = await abrirAba(s);
    await comecar(s);
    mais(10 * 60_000);
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);
    await aba.fechar();
  });

  it('o servidor manda o pulso só às abas do SDR', async () => {
    const s = await sdr('Gil');
    const aba = await abrirAba(s);
    const g = await abrirAba(gestor, 'aba-g');
    await ate(() => aba.dados.includes('"tipo":"pulso"'));
    await new Promise((r) => setTimeout(r, 120));
    expect(g.dados).not.toContain('pulso');
    await aba.fechar();
    await g.fechar();
  });

  it('o pulso exige sessão; o gestor não precisa (204 sem efeito)', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/presenca/pulso', headers: JSON_CT, payload: {} })).statusCode).toBe(401);
    expect((await pulso(gestor)).statusCode).toBe(204);
  });

  it('só quem estava em atendimento: sem atendimento (nunca começou, ou só recarregou depois de reiniciar) não alerta', async () => {
    const s = await sdr('Hugo');
    const aba = await abrirAba(s);
    await aba.fechar();
    mais(AUSENTE_MS * 3);
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);
  });

  it('SDR desativado não alerta', async () => {
    const { s, aba } = await atendendo('Iara');
    await pool.query('update usuarios set ativo = false where id = $1', [s.id]);
    await aba.fechar();
    mais(AUSENTE_MS * 2);
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);
    await pool.query('update usuarios set ativo = true where id = $1', [s.id]);
  });

  it('situação: em ligação, e ligação encerrada sem resultado', async () => {
    const t = '5511987650001';
    const lead = (await pool.query(
      `insert into leads (unidade_id, nome, telefone, telefone_chave, origem) values ($1,'Lucas',$2,$3,'avulso') returning id`,
      [sbc, t, t.slice(0, 4) + t.slice(-8)])).rows[0].id;
    const a1 = await atendendo('Júlia');
    await pool.query(`insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em) values ($1,$2,$3,'saida',$4)`,
      [lead, sbc, a1.s.id, agora]);
    await a1.aba.fechar();
    mais(AUSENTE_MS);
    await verificar();
    expect((await ausenciasDe(a1.s.id))[0].situacao).toBe('Em ligação com Lucas, sem resultado');

    em(PADRAO);
    const a2 = await atendendo('Kátia');
    await pool.query(`insert into ligacoes (lead_id, unidade_id, sdr_id, direcao, iniciada_em, encerrada_em) values ($1,$2,$3,'saida',$4,$4)`,
      [lead, sbc, a2.s.id, agora]);
    await a2.aba.fechar();
    mais(AUSENTE_MS);
    await verificar();
    expect((await ausenciasDe(a2.s.id))[0].situacao).toBe('Ligação com Lucas encerrada, sem resultado');
  });
});

describe('volta do SDR', () => {
  it('abrir uma aba fecha a ausência sozinha e registra quanto tempo ficou fora', async () => {
    const { s, aba } = await atendendo('Lia');
    await aba.fechar();
    mais(AUSENTE_MS);
    await verificar();
    em('2026-11-25T17:42:30Z');
    publicados.length = 0;
    const volta = await abrirAba(s, 'aba-2');
    await app.presenca.ocioso();
    const [a] = await ausenciasDe(s.id);
    expect(a).toMatchObject({ fim: new Date('2026-11-25T17:42:30Z'), fim_por: 'voltou' });
    const ev = eventosAusencia();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toEqual({
      alvo: { papel: 'gestor', soUnidade: sbc },
      evento: { tipo: 'ausencia', acao: 'voltou', id: a.id, usuarioId: s.id, fim: '2026-11-25T17:42:30.000Z', segundos: 750 },
    });
    const textos = (await avisosGestor()).map((x) => x.texto);
    expect(textos[1]).toContain('Lia (São Bernardo do Campo) voltou');
    expect(textos[1]).toContain('12 min');
    // Voltou: some da lista de alertas.
    expect((await get('/api/presenca/alertas', gestor.cookie)).json()).toEqual([]);
    await volta.fechar();
  });

  it('o pulso de uma aba que estava sem sinal também conta como volta', async () => {
    const { s, aba } = await atendendo('Mara');
    mais(AUSENTE_MS);
    await verificar();
    mais(20_000);
    await pulso(s);
    await app.presenca.ocioso();
    expect((await ausenciasDe(s.id))[0]).toMatchObject({ fim_por: 'voltou', fim: new Date('2026-11-25T17:30:50Z') });
    await aba.fechar();
  });
});

describe('horário e pausa', () => {
  it('fora do horário da unidade não conta', async () => {
    em('2026-11-25T23:10:00Z'); // 20:10
    const { s, aba } = await atendendo('Nina');
    await aba.fechar();
    mais(10 * 60_000);
    await verificar();
    expect(await ausenciasDe(s.id)).toEqual([]);
  });

  it('a contagem começa na abertura: ausente desde antes de abrir alerta 30 s depois da abertura', async () => {
    em('2026-11-25T10:59:00Z'); // 07:59
    const { s, aba } = await atendendo('Olga');
    await aba.fechar();
    await verificar();
    await verificarEm('2026-11-25T11:00:20Z');
    expect(await ausenciasDe(s.id)).toEqual([]);
    await verificarEm('2026-11-25T11:00:30Z');
    expect((await ausenciasDe(s.id))[0]).toMatchObject({ inicio: new Date('2026-11-25T11:00:00Z') });
  });

  it('em pausa não alerta; terminada a pausa e ainda ausente, alerta 30 s depois do fim', async () => {
    const { s, aba } = await atendendo('Paula');
    const r = await post('/api/pausa', s.cookie, { motivo: 'banheiro' }); // até 14:55
    expect(r.statusCode).toBe(200);
    await aba.fechar();
    await verificarEm('2026-11-25T17:40:00Z');
    // O agendador não encerra a pausa nem o atendimento de quem está fora durante a pausa.
    const deps: DepsAgendador = {
      pool, astra: new AstraFalso(), eventos: new EmissorFalso(), planilha: async () => null, relogio,
      segredos: { cifra: 'x' }, tempoReal: app.tempoReal, atendimento: app.atendimento, estado: criarEstado(),
      presenca: app.presenca,
    };
    for (const iso of ['2026-11-25T17:41:00Z', '2026-11-25T17:42:00Z', '2026-11-25T17:43:00Z']) { em(iso); await tique(deps); }
    expect((await pool.query('select fim from pausas where usuario_id = $1', [s.id])).rows[0].fim).toBeNull();
    expect(app.atendimento.iniciadoEm(s.id)).not.toBeNull();
    await verificarEm('2026-11-25T17:55:29Z');
    expect(await ausenciasDe(s.id)).toEqual([]);
    await verificarEm('2026-11-25T17:55:30Z');
    expect((await ausenciasDe(s.id))[0]).toMatchObject({
      motivo: 'fechou', inicio: new Date('2026-11-25T17:55:00Z'), situacao: 'A pausa de banheiro terminou às 14:55',
    });
  });

  it('voltar da pausa e fechar a aba: alerta 30 s depois de fechar (o fim previsto da pausa não vale mais)', async () => {
    const { s, aba } = await atendendo('Paola');
    expect((await post('/api/pausa', s.cookie, { motivo: 'banheiro' })).statusCode).toBe(200); // até 14:55
    await verificarEm('2026-11-25T17:30:05Z'); // a conferência vê a pausa aberta
    em('2026-11-25T17:31:00Z');
    expect((await post('/api/pausa/voltar', s.cookie)).statusCode).toBe(200);
    await aba.fechar(); // 14:31, menos de 10 s depois de voltar (sem pulso no meio)
    await verificarEm('2026-11-25T17:31:29Z');
    expect(await ausenciasDe(s.id)).toEqual([]);
    await verificarEm('2026-11-25T17:31:30Z');
    expect(await ausenciasDe(s.id)).toEqual([expect.objectContaining({
      motivo: 'fechou', inicio: new Date('2026-11-25T17:31:00Z'), situacao: 'Em atendimento, sem ligação',
    })]);
  });

  it('voltar da pausa e fechar a aba: o agendador alerta antes de encerrar o atendimento', async () => {
    const { s, aba } = await atendendo('Pietra');
    await post('/api/pausa', s.cookie, { motivo: 'almoco' }); // até 15:30
    await verificarEm('2026-11-25T17:30:05Z');
    em('2026-11-25T17:31:00Z');
    await post('/api/pausa/voltar', s.cookie);
    await aba.fechar();
    const deps: DepsAgendador = {
      pool, astra: new AstraFalso(), eventos: new EmissorFalso(), planilha: async () => null, relogio,
      segredos: { cifra: 'x' }, tempoReal: app.tempoReal, atendimento: app.atendimento, estado: criarEstado(),
      presenca: app.presenca,
    };
    for (const iso of ['2026-11-25T17:31:10Z', '2026-11-25T17:32:10Z']) { em(iso); await tique(deps); }
    expect(app.atendimento.iniciadoEm(s.id)).toBeNull();
    expect(await ausenciasDe(s.id)).toEqual([expect.objectContaining({ motivo: 'fechou', inicio: new Date('2026-11-25T17:31:00Z') })]);
  });

  it('pausa encerrada antes do limite sem sinal da tela: a contagem não espera o limite', async () => {
    const { s, aba } = await atendendo('Priscila');
    await post('/api/pausa', s.cookie, { motivo: 'banheiro' });
    em('2026-11-25T17:31:00Z');
    await pulso(s); // último sinal da tela
    await verificarEm('2026-11-25T17:31:05Z'); // a conferência vê a pausa ainda aberta
    await aba.fechar(); // conta até o último pulso (14:31:00)
    // Encerrada por outro caminho (sem passar pela rota de voltar, que dá sinal).
    await pool.query(`update pausas set fim = $2, encerrada_por = 'voltar' where usuario_id = $1 and fim is null`, [s.id, agora]);
    await verificarEm('2026-11-25T17:31:30Z');
    expect(await ausenciasDe(s.id)).toEqual([expect.objectContaining({
      motivo: 'fechou', inicio: new Date('2026-11-25T17:31:00Z'), situacao: 'Em atendimento, sem ligação',
    })]);
  });

  it('o agendador alerta antes de encerrar o atendimento de quem sumiu', async () => {
    const { s, aba } = await atendendo('Quênia');
    await aba.fechar();
    const deps: DepsAgendador = {
      pool, astra: new AstraFalso(), eventos: new EmissorFalso(), planilha: async () => null, relogio,
      segredos: { cifra: 'x' }, tempoReal: app.tempoReal, atendimento: app.atendimento, estado: criarEstado(),
      presenca: app.presenca,
    };
    em('2026-11-25T17:30:10Z');
    await tique(deps);
    em('2026-11-25T17:31:10Z');
    await tique(deps);
    expect(app.atendimento.iniciadoEm(s.id)).toBeNull();
    expect(await ausenciasDe(s.id)).toHaveLength(1);
  });

  it('no fim do expediente a ausência aberta fecha no horário de fechamento; o alerta continua até o Ciente', async () => {
    em('2026-11-25T22:50:00Z'); // 19:50
    const { s, aba } = await atendendo('Rita');
    await aba.fechar();
    await verificarEm('2026-11-25T22:50:30Z');
    publicados.length = 0;
    await verificarEm('2026-11-25T23:00:04Z');
    const [a] = await ausenciasDe(s.id);
    expect(a).toMatchObject({ fim: new Date('2026-11-25T23:00:00Z'), fim_por: 'expediente' });
    expect(eventosAusencia().map((e) => e.evento)).toEqual([
      { tipo: 'ausencia', acao: 'expediente', id: a.id, usuarioId: s.id, fim: '2026-11-25T23:00:00.000Z', segundos: 600 },
    ]);
    expect((await avisosGestor()).at(-1)!.texto).toContain('não voltou');
    const lista = (await get('/api/presenca/alertas', gestor.cookie)).json();
    expect(lista).toEqual([expect.objectContaining({ id: a.id, fimPor: 'expediente', fim: '2026-11-25T23:00:00.000Z' })]);
    // Volta no dia seguinte não mexe na ausência já fechada.
    em('2026-11-26T11:05:00Z');
    const volta = await abrirAba(s, 'aba-3');
    await app.presenca.ocioso();
    expect((await ausenciasDe(s.id))[0].fim_por).toBe('expediente');
    await volta.fechar();
  });

  it('serviço parado na hora do fechamento: ao voltar, fecha no fechamento (não na hora da volta)', async () => {
    em('2026-11-25T22:55:00Z');
    const { s, aba } = await atendendo('Sara');
    await aba.fechar();
    await verificarEm('2026-11-25T22:55:30Z');
    await verificarEm('2026-11-26T11:30:00Z'); // dia seguinte, já dentro do horário
    expect((await ausenciasDe(s.id))[0]).toMatchObject({ fim: new Date('2026-11-25T23:00:00Z'), fim_por: 'expediente' });
  });
});

describe('Sair', () => {
  it('gera aviso simples com o horário e ausência "saiu", sem alerta; voltar fecha', async () => {
    const { s } = await atendendo('Tina');
    const r = await post('/api/sair', s.cookie);
    expect(r.statusCode).toBe(200);
    const [a] = await ausenciasDe(s.id);
    expect(a).toMatchObject({ motivo: 'saiu', inicio: new Date(PADRAO), alerta_em: null, fim: null });
    const [aviso] = await avisosGestor();
    expect(aviso.texto).toContain('Tina (São Bernardo do Campo) saiu do discador às 14:30');
    expect(eventosAusencia().filter((e) => e.evento.acao === 'abriu')).toEqual([]);
    mais(5 * 60_000);
    await verificar();
    expect(await ausenciasDe(s.id)).toHaveLength(1);
    expect((await get('/api/presenca/alertas', gestor.cookie)).json()).toEqual([]);

    // Entra de novo: a ausência fecha (só o histórico; sem aviso de volta).
    s.cookie = `ligar_sessao=${await criarSessao(pool, s.id, agora)}`;
    const nova = await abrirAba(s, 'aba-9');
    await app.presenca.ocioso();
    expect((await ausenciasDe(s.id))[0]).toMatchObject({ fim_por: 'voltou', fim: new Date('2026-11-25T17:35:00Z') });
    expect(await avisosGestor()).toHaveLength(1);
    await nova.fechar();
  });

  it('Sair fora do horário, ou sem atendimento, não registra', async () => {
    em('2026-11-25T23:30:00Z');
    const { s } = await atendendo('Ursula');
    await post('/api/sair', s.cookie);
    em(PADRAO);
    const outro = await sdr('Vera');
    await post('/api/sair', outro.cookie);
    expect(await ausenciasDe(s.id)).toEqual([]);
    expect(await ausenciasDe(outro.id)).toEqual([]);
    expect(await avisosGestor()).toEqual([]);
  });

  it('falha ao registrar a saída não impede sair: 200 e o cookie é limpo', async () => {
    const { s } = await atendendo('Xênia');
    const original = app.presenca.saiu;
    app.presenca.saiu = async () => { throw new Error('banco fora do ar'); };
    try {
      const r = await post('/api/sair', s.cookie);
      expect(r.statusCode).toBe(200);
      expect(String(r.headers['set-cookie'])).toMatch(/ligar_sessao=;/);
      expect(app.atendimento.iniciadoEm(s.id)).toBeNull();
    } finally {
      app.presenca.saiu = original;
    }
  });

  it('Sair com o discador ainda aberto em outro aparelho não é saída', async () => {
    const { s } = await atendendo('Wanda');
    const outro = { ...s, cookie: `ligar_sessao=${await criarSessao(pool, s.id, agora)}` };
    const celular = await abrirAba(outro, 'celular');
    await post('/api/sair', s.cookie);
    expect(await ausenciasDe(s.id)).toEqual([]);
    await celular.fechar();
  });
});

describe('serviço reiniciado', () => {
  it('não gera alerta para ninguém; a ausência já aberta fecha quando o SDR volta', async () => {
    const { s: ana, aba: abaAna } = await atendendo('Xênia');
    const { s: bia, aba: abaBia } = await atendendo('Yara');
    await abaAna.fechar();
    mais(AUSENTE_MS);
    await pulso(bia); // Yara segue com a aba viva
    await verificar(); // Xênia ficou fora antes de reiniciar
    expect(await ausenciasDe(ana.id)).toHaveLength(1);

    const outro = await criarApp({
      pool, astra: new AstraFalso(), eventos: new EmissorFalso(), planilha: async () => null, relogio,
      segredos: { cifra: randomBytes(32).toString('hex') }, web: join(tmpdir(), `ligar-sem-front-${randomBytes(4).toString('hex')}`),
    });
    let fechado = false;
    try {
      await outro.listen({ port: 0, host: '127.0.0.1' });
      // O app antigo "caiu": a aba de Yara perdeu a conexão. No app novo ninguém está em atendimento.
      await abaBia.fechar();
      mais(10 * 60_000);
      await outro.presenca.verificar();
      await outro.presenca.ocioso();
      expect(await ausenciasDe(bia.id)).toEqual([]);
      expect(await ausenciasDe(ana.id)).toHaveLength(1);

      // Xênia volta (no app novo): a ausência aberta antes de reiniciar fecha.
      const p = (outro.server.address() as AddressInfo).port;
      const req = await new Promise<http.ClientRequest>((ok, falha) => {
        const q = http.get({ host: '127.0.0.1', port: p, path: '/api/eventos?aba=z', headers: { cookie: ana.cookie } }, (res) => { res.resume(); ok(q); });
        q.on('error', falha);
      });
      await ate(() => outro.tempoReal.conexoes() === 1);
      await outro.presenca.ocioso();
      expect((await ausenciasDe(ana.id))[0].fim_por).toBe('voltou');

      // Desligar o servidor fecha as abas sem avisar ausência de ninguém.
      const vistos: string[] = [];
      outro.tempoReal.observar((m) => vistos.push(m.tipo));
      await outro.close();
      fechado = true;
      req.destroy();
      expect(vistos).toEqual([]);
    } finally {
      if (!fechado) await outro.close();
    }
  });

  it('observar: avisa abrir e fechar de uma aba', async () => {
    const vistos: string[] = [];
    const parar = app.tempoReal.observar((m) => vistos.push(m.tipo));
    const { aba } = await atendendo('Zuleide');
    await aba.fechar();
    parar();
    expect(vistos).toEqual(['abriu', 'fechou']);
  });
});

describe('gestores: Ciente, unidade e SDRs', () => {
  it('cada gestor fecha o alerta na própria tela; o outro vê quem já está ciente', async () => {
    const g2 = await pessoa('Gerente Dois', 'gestor', null);
    const { s, aba } = await atendendo('Alice');
    await aba.fechar();
    mais(AUSENTE_MS);
    await verificar();
    const [a] = await ausenciasDe(s.id);
    const lista = (await get('/api/presenca/alertas', gestor.cookie)).json();
    expect(lista).toEqual([{
      id: a.id, usuarioId: s.id, nome: 'Alice', unidadeId: sbc, unidade: 'São Bernardo do Campo', inicio: '2026-11-25T17:30:00.000Z',
      alertaEm: '2026-11-25T17:30:30.000Z', situacao: 'Em atendimento, sem ligação', fim: null, fimPor: null, cientes: [],
    }]);
    publicados.length = 0;
    const r = await post(`/api/presenca/alertas/${a.id}/ciente`, gestor.cookie);
    expect(r.statusCode).toBe(200);
    expect((await get('/api/presenca/alertas', gestor.cookie)).json()).toEqual([]);
    expect((await get('/api/presenca/alertas', g2.cookie)).json()).toEqual([expect.objectContaining({ id: a.id, cientes: ['Gestora'] })]);
    expect(eventosAusencia()).toEqual([{
      alvo: { papel: 'gestor', soUnidade: sbc },
      evento: { tipo: 'ausencia', acao: 'ciente', id: a.id, gestorId: gestor.id, gestorNome: 'Gestora' },
    }]);
    // Ciente de novo não duplica.
    expect((await post(`/api/presenca/alertas/${a.id}/ciente`, gestor.cookie)).statusCode).toBe(200);
    expect((await pool.query('select count(*)::int as n from ausencia_cientes where ausencia_id = $1', [a.id])).rows[0].n).toBe(1);
    expect((await post('/api/presenca/alertas/999999/ciente', gestor.cookie)).statusCode).toBe(404);
  });

  it('gestor ligado a uma unidade só vê a dele; SDR nunca vê', async () => {
    const gSa = await pessoa('Gestor SA', 'gestor', sa);
    const { s, aba } = await atendendo('Bruna');
    await aba.fechar();
    mais(AUSENTE_MS);
    await verificar();
    const [a] = await ausenciasDe(s.id);
    expect((await get('/api/presenca/alertas', gSa.cookie)).json()).toEqual([]);
    expect((await post(`/api/presenca/alertas/${a.id}/ciente`, gSa.cookie)).statusCode).toBe(404);
    expect((await get('/api/avisos', gSa.cookie)).json()).toEqual([]);
    expect((await get('/api/avisos', gestor.cookie)).json()).toHaveLength(1);

    const colega = await sdr('Colega');
    expect((await get('/api/presenca/alertas', colega.cookie)).statusCode).toBe(403);
    expect((await post(`/api/presenca/alertas/${a.id}/ciente`, colega.cookie)).statusCode).toBe(403);
    expect((await get('/api/avisos', colega.cookie)).json()).toEqual([]);
    expect((await get('/api/painel/ausencias', colega.cookie)).statusCode).toBe(403);
  });

  it('eventos: gestor da outra unidade e SDRs não recebem', async () => {
    const gSa = await pessoa('Gestor SA 2', 'gestor', sa);
    const ouvinteSdr = await sdr('Ouvinte');
    const abas = { geral: await abrirAba(gestor, 'g1'), sa: await abrirAba(gSa, 'g2'), sdr: await abrirAba(ouvinteSdr, 's1') };
    app.tempoReal.publicar({ papel: 'gestor', soUnidade: sbc }, { tipo: 'ausencia', acao: 'teste' });
    await ate(() => abas.geral.dados.includes('"acao":"teste"'));
    await new Promise((r) => setTimeout(r, 100));
    expect(abas.sa.dados).not.toContain('"acao":"teste"');
    expect(abas.sdr.dados).not.toContain('"acao":"teste"');
    for (const x of Object.values(abas)) await x.fechar();
  });
});

describe('painel: histórico de ausências', () => {
  it('por SDR: início, fim, duração e motivo; filtros de unidade e SDR', async () => {
    const { s, aba } = await atendendo('Carla');
    await aba.fechar();
    mais(AUSENTE_MS);
    await verificar();
    em('2026-11-25T17:40:00Z');
    const volta = await abrirAba(s, 'aba-2');
    await app.presenca.ocioso();
    await volta.fechar();
    const { s: d } = await atendendo('Dora', sa);
    await post('/api/sair', d.cookie);

    const r = await get('/api/painel/ausencias?de=2026-11-25&ate=2026-11-25', gestor.cookie);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([
      {
        id: expect.any(Number), sdrId: s.id, sdrNome: 'Carla', unidade: 'São Bernardo do Campo', motivo: 'fechou',
        inicio: '2026-11-25T17:30:00.000Z', fim: '2026-11-25T17:40:00.000Z', fimPor: 'voltou', segundos: 600,
        situacao: 'Em atendimento, sem ligação',
      },
      {
        id: expect.any(Number), sdrId: d.id, sdrNome: 'Dora', unidade: 'Santo André', motivo: 'saiu',
        inicio: '2026-11-25T17:40:00.000Z', fim: null, fimPor: null, segundos: 0, situacao: 'Saiu pelo botão Sair',
      },
    ]);
    expect((await get(`/api/painel/ausencias?de=2026-11-25&ate=2026-11-25&unidade=${sa}`, gestor.cookie)).json()).toHaveLength(1);
    expect((await get(`/api/painel/ausencias?de=2026-11-25&ate=2026-11-25&sdr=${s.id}`, gestor.cookie)).json()).toHaveLength(1);
    expect((await get('/api/painel/ausencias?de=2026-11-24&ate=2026-11-24', gestor.cookie)).json()).toEqual([]);
  });

  it('situação dos SDRs mostra quem está fora do discador', async () => {
    const { s, aba } = await atendendo('Elza');
    await aba.fechar();
    mais(AUSENTE_MS);
    await verificar();
    const lista = (await get(`/api/painel/sdrs?unidade=${sbc}`, gestor.cookie)).json();
    expect(lista.find((x: { id: number }) => x.id === s.id).ausente).toEqual({ motivo: 'fechou', desde: '2026-11-25T17:30:00.000Z' });
  });
});
