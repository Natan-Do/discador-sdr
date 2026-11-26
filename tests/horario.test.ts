import { describe, expect, it } from 'vitest';
import { ajustarParaAbertura, dentroDoHorario, HORARIO_PADRAO, minutosUteisEntre } from '../server/dominio/horario.js';

// 2026-11-23 é segunda-feira.
const d = (dia: number, hm: string) => new Date(`2026-11-${String(dia).padStart(2, '0')}T${hm}:00-03:00`);
const SEG = 23, TER = 24, SEX = 27, SAB = 28, DOM = 29, SEG2 = 30;

describe('dentroDoHorario', () => {
  it('respeita dias e janelas', () => {
    expect(dentroDoHorario(d(SEG, '10:00'), HORARIO_PADRAO)).toBe(true);
    expect(dentroDoHorario(d(SEG, '20:30'), HORARIO_PADRAO)).toBe(false);
    expect(dentroDoHorario(d(SEG, '20:00'), HORARIO_PADRAO)).toBe(false);
    expect(dentroDoHorario(d(DOM, '10:00'), HORARIO_PADRAO)).toBe(false);
    expect(dentroDoHorario(d(SAB, '12:59'), HORARIO_PADRAO)).toBe(true);
    expect(dentroDoHorario(d(SAB, '13:00'), HORARIO_PADRAO)).toBe(false);
  });
});

describe('ajustarParaAbertura', () => {
  it('avança para a próxima abertura', () => {
    expect(ajustarParaAbertura(d(SEG, '21:00'), HORARIO_PADRAO)).toEqual(d(TER, '08:00'));
    expect(ajustarParaAbertura(d(SAB, '14:00'), HORARIO_PADRAO)).toEqual(d(SEG2, '08:00'));
    expect(ajustarParaAbertura(d(SEG, '10:00'), HORARIO_PADRAO)).toEqual(d(SEG, '10:00'));
    expect(ajustarParaAbertura(d(SEG, '06:00'), HORARIO_PADRAO)).toEqual(d(SEG, '08:00'));
  });
});

describe('minutosUteisEntre', () => {
  it('conta só minutos dentro do horário', () => {
    // Sem sábado: 60 (sex) + 60 (seg) = 120.
    const semSabado = { ...HORARIO_PADRAO, 6: undefined };
    expect(minutosUteisEntre(d(SEX, '19:00'), d(SEG2, '09:00'), semSabado)).toBe(120);
    // Com o horário padrão o sábado (08-13 = 300 min) também conta: 60 + 300 + 60.
    expect(minutosUteisEntre(d(SEX, '19:00'), d(SEG2, '09:00'), HORARIO_PADRAO)).toBe(420);
    expect(minutosUteisEntre(d(SEG, '10:00'), d(SEG, '10:30'), HORARIO_PADRAO)).toBe(30);
    expect(minutosUteisEntre(d(SEG, '10:30'), d(SEG, '10:00'), HORARIO_PADRAO)).toBe(0);
  });
});
