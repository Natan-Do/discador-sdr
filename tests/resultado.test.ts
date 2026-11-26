import { describe, expect, it } from 'vitest';
import { decidirResultado, type EfeitoMotivo, type EstadoLead, type Motivo } from '../server/dominio/resultado.js';
import { HORARIO_PADRAO } from '../server/dominio/horario.js';

const t = (dia: number, hm: string) => new Date(`2026-11-${dia}T${hm}:00-03:00`);
const motivo = (efeito: EfeitoMotivo, extra: Partial<Motivo> = {}): Motivo => ({
  id: 1, nome: 'x', marcou: false, efeito, exigeAtendida: false, ativo: true, ...extra,
});
const INTERVALOS = [30, 90, 120];
const tentativa = (anteriores: number, base: Date) => ({ intervalosMin: INTERVALOS, anteriores, base });
const base = {
  estadoAtual: 'em_contato' as EstadoLead, atendida: true, agora: t(23, '10:00'), horario: HORARIO_PADRAO,
  novaTentativa: tentativa(0, t(23, '10:00')),
};

describe('decidirResultado', () => {
  it('exige ligação atendida', () => {
    const r = decidirResultado({ ...base, atendida: false, motivo: motivo('marcou', { exigeAtendida: true }) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.erro).toContain('não foi atendida');
  });
  it('marcou', () => {
    expect(decidirResultado({ ...base, motivo: motivo('marcou') }))
      .toEqual({ ok: true, estado: 'marcou', proximoContato: null, naoAtendidas: 0 });
  });
  it('pedir_retorno exige data', () => {
    const r = decidirResultado({ ...base, motivo: motivo('pedir_retorno') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.erro).toContain('data de retorno');
    const retornoEm = t(25, '15:00');
    expect(decidirResultado({ ...base, novaTentativa: tentativa(2, base.agora), motivo: motivo('pedir_retorno'), retornoEm }))
      .toEqual({ ok: true, estado: 'aguardando_retorno', proximoContato: retornoEm, naoAtendidas: 0 });
  });
  it('perder', () => {
    expect(decidirResultado({ ...base, novaTentativa: tentativa(3, base.agora), motivo: motivo('perder') }))
      .toEqual({ ok: true, estado: 'perdido', proximoContato: null, naoAtendidas: 0 });
  });
  it('lead que já marcou', () => {
    const m = { ...base, estadoAtual: 'marcou' as EstadoLead };
    expect(decidirResultado({ ...m, motivo: motivo('manter') })).toEqual({ ok: true, estado: 'marcou', proximoContato: null, naoAtendidas: 0 });
    expect(decidirResultado({ ...m, motivo: motivo('reabrir') })).toEqual({ ok: true, estado: 'em_contato', proximoContato: base.agora, naoAtendidas: 0 });
    expect(decidirResultado({ ...m, motivo: motivo('perder') }).ok).toBe(false);
  });
  it('manter/reabrir só valem para lead que marcou', () => {
    expect(decidirResultado({ ...base, motivo: motivo('manter') }).ok).toBe(false);
    expect(decidirResultado({ ...base, motivo: motivo('reabrir') }).ok).toBe(false);
  });
});

describe('nova tentativa escalonada (não atendeu)', () => {
  const nao = (anteriores: number, baseEm: Date, agora = baseEm) =>
    decidirResultado({ ...base, agora, novaTentativa: tentativa(anteriores, baseEm), motivo: motivo('reagendar') });

  it('a partir da 1ª ligação sem resposta em T: T+30 min, T+2 h, T+4 h', () => {
    expect(nao(0, t(23, '10:00'))).toEqual({ ok: true, estado: 'em_contato', proximoContato: t(23, '10:30'), naoAtendidas: 1 });
    expect(nao(1, t(23, '10:30'))).toEqual({ ok: true, estado: 'em_contato', proximoContato: t(23, '12:00'), naoAtendidas: 2 });
    expect(nao(2, t(23, '12:00'))).toEqual({ ok: true, estado: 'em_contato', proximoContato: t(23, '14:00'), naoAtendidas: 3 });
  });

  it('o intervalo conta da tentativa anterior: tentativa atrasada não aperta a seguinte', () => {
    // A 2ª saiu 50 min atrasada (11:20 em vez de 10:30): a 3ª fica 1 h 30 depois dela.
    expect(nao(1, t(23, '11:20'))).toMatchObject({ proximoContato: t(23, '12:50'), naoAtendidas: 2 });
  });

  it('horário fora do expediente vai para a próxima abertura', () => {
    expect(nao(0, t(23, '19:45'))).toMatchObject({ proximoContato: t(24, '08:00'), naoAtendidas: 1 });
    // E a seguinte conta a partir de quando a tentativa saiu de fato (na abertura).
    expect(nao(1, t(24, '08:00'))).toMatchObject({ proximoContato: t(24, '09:30'), naoAtendidas: 2 });
  });

  it('a 4ª sem resposta (a última) deixa o lead em contato, na fila manual, sem perder', () => {
    const r = nao(3, t(23, '14:00'));
    expect(r).toEqual({ ok: true, estado: 'em_contato', proximoContato: t(23, '16:00'), naoAtendidas: 4 });
    // Seguem contando se o SDR ligar à mão de novo.
    expect(nao(4, t(23, '16:00'))).toMatchObject({ estado: 'em_contato', naoAtendidas: 5 });
  });

  it('os intervalos vêm da configuração', () => {
    const r = decidirResultado({
      ...base, motivo: motivo('reagendar'), novaTentativa: { intervalosMin: [10, 20, 40], anteriores: 1, base: t(23, '10:00') },
    });
    expect(r).toMatchObject({ proximoContato: t(23, '10:20'), naoAtendidas: 2 });
  });
});
