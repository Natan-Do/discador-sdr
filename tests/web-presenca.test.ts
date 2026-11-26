import { describe, expect, it } from 'vitest';
import {
  aplicarEventoAusencia, confirmarAoFechar, deveNotificar, duracaoFora, notificacaoAusencia, textoFora, type AlertaAusencia,
} from '../web/src/presenca.js';

const alerta = (id: number, extra: Partial<AlertaAusencia> = {}): AlertaAusencia => ({
  id, usuarioId: 10 + id, nome: `SDR ${id}`, unidadeId: 1, unidade: 'São Bernardo do Campo',
  inicio: '2026-11-25T17:02:00.000Z', alertaEm: '2026-11-25T17:02:30.000Z', situacao: 'Em atendimento, sem ligação',
  fim: null, fimPor: null, cientes: [], ...extra,
});

describe('aplicarEventoAusencia', () => {
  it('abriu: entra na lista (um item por SDR) e é novo; repetido não duplica nem toca de novo', () => {
    const r = aplicarEventoAusencia([alerta(1)], { acao: 'abriu', alerta: alerta(2) }, 99);
    expect(r.lista.map((a) => a.id)).toEqual([1, 2]);
    expect(r.novo?.id).toBe(2);
    const r2 = aplicarEventoAusencia(r.lista, { acao: 'abriu', alerta: alerta(2) }, 99);
    expect(r2.lista).toBe(r.lista);
    expect(r2.novo).toBeNull();
  });

  it('voltou: some sozinho e diz quanto tempo ficou fora', () => {
    const r = aplicarEventoAusencia([alerta(1), alerta(2)], { acao: 'voltou', id: 1, usuarioId: 11, fim: '2026-11-25T17:14:00.000Z', segundos: 720 }, 99);
    expect(r.lista.map((a) => a.id)).toEqual([2]);
    expect(r.voltou).toEqual({ nome: 'SDR 1', segundos: 720 });
  });

  it('expediente: fica na lista até o Ciente, marcado como não voltou', () => {
    const r = aplicarEventoAusencia([alerta(1)], { acao: 'expediente', id: 1, usuarioId: 11, fim: '2026-11-25T23:00:00.000Z', segundos: 21480 }, 99);
    expect(r.lista).toEqual([alerta(1, { fim: '2026-11-25T23:00:00.000Z', fimPor: 'expediente' })]);
  });

  it('ciente deste gestor tira da lista; de outro só anota o nome (sem repetir)', () => {
    const meu = aplicarEventoAusencia([alerta(1), alerta(2)], { acao: 'ciente', id: 1, gestorId: 99, gestorNome: 'Eu' }, 99);
    expect(meu.lista.map((a) => a.id)).toEqual([2]);
    const outro = aplicarEventoAusencia([alerta(1)], { acao: 'ciente', id: 1, gestorId: 5, gestorNome: 'Maria' }, 99);
    expect(outro.lista[0].cientes).toEqual(['Maria']);
    expect(aplicarEventoAusencia(outro.lista, { acao: 'ciente', id: 1, gestorId: 5, gestorNome: 'Maria' }, 99).lista[0].cientes).toEqual(['Maria']);
  });
});

describe('textos', () => {
  it('duração: segundos, minutos e horas', () => {
    expect(duracaoFora(40)).toBe('40 s');
    expect(duracaoFora(750)).toBe('12 min');
    expect(duracaoFora(3900)).toBe('1 h 05 min');
  });

  it('fora desde (horário de São Paulo) e há quanto; sem volta até o fim do expediente', () => {
    expect(textoFora(alerta(1), Date.parse('2026-11-25T17:05:10Z'))).toBe('Fora desde 14:02 (há 3 min)');
    expect(textoFora(alerta(1, { fim: '2026-11-25T23:00:00.000Z', fimPor: 'expediente' }), Date.now()))
      .toBe('Não voltou até o fim do expediente (fora desde 14:02, 5 h 58 min)');
  });

  it('notificação do sistema com nome, unidade, horário e situação', () => {
    expect(notificacaoAusencia(alerta(1, { situacao: 'Em ligação com Lucas, sem resultado' }))).toEqual({
      titulo: 'SDR 1 está fora do discador',
      corpo: 'São Bernardo do Campo · fechou sem sair às 14:02. Em ligação com Lucas, sem resultado.',
    });
  });
});

describe('regras da tela', () => {
  it('notificação do sistema só com a aba escondida e permissão dada', () => {
    expect(deveNotificar(true, 'granted')).toBe(true);
    expect(deveNotificar(false, 'granted')).toBe(false);
    expect(deveNotificar(true, 'default')).toBe(false);
    expect(deveNotificar(true, null)).toBe(false);
  });

  it('confirmação ao fechar: SDR em atendimento nesta aba ou ligação em andamento', () => {
    expect(confirmarAoFechar({ sdr: true, atendimentoAqui: true, ligacaoAtiva: false })).toBe(true);
    expect(confirmarAoFechar({ sdr: true, atendimentoAqui: false, ligacaoAtiva: false })).toBe(false);
    expect(confirmarAoFechar({ sdr: false, atendimentoAqui: false, ligacaoAtiva: true })).toBe(true);
    expect(confirmarAoFechar({ sdr: false, atendimentoAqui: false, ligacaoAtiva: false })).toBe(false);
  });
});
