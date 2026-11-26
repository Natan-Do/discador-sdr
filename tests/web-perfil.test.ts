import { describe, expect, it } from 'vitest';
import {
  LADO_FOTO, MAX_BYTES_FOTO, barraPausa, recorteQuadrado, resumoHorario, textoAutomatica, tempoCurto,
} from '../web/src/perfil.js';

describe('resumoHorario', () => {
  it('junta os dias seguidos com o mesmo horário (segunda primeiro, domingo no fim)', () => {
    const h = {
      1: { abre: '08:00', fecha: '20:00' }, 2: { abre: '08:00', fecha: '20:00' }, 3: { abre: '08:00', fecha: '20:00' },
      4: { abre: '08:00', fecha: '20:00' }, 5: { abre: '08:00', fecha: '20:00' }, 6: { abre: '08:00', fecha: '13:00' },
    };
    expect(resumoHorario(h)).toBe('Seg a sex 08–20 · sáb 08–13');
  });

  it('minutos aparecem quando não são redondos; dois dias seguidos com "e"; domingo', () => {
    expect(resumoHorario({ 1: { abre: '08:30', fecha: '18:00' }, 2: { abre: '08:30', fecha: '18:00' }, 0: { abre: '09:00', fecha: '12:15' } }))
      .toBe('Seg e ter 08:30–18 · dom 09–12:15');
    expect(resumoHorario({ 1: { abre: '08:00', fecha: '20:00' }, 3: { abre: '08:00', fecha: '20:00' } })).toBe('Seg 08–20 · qua 08–20');
  });

  it('chaves como texto (o JSON do banco) e horário vazio', () => {
    expect(resumoHorario({ '6': { abre: '08:00', fecha: '13:00' } })).toBe('Sáb 08–13');
    expect(resumoHorario({})).toBe('Sem horário definido');
    expect(resumoHorario(null)).toBe('Sem horário definido');
  });
});

describe('textoAutomatica (fila)', () => {
  const agora = Date.parse('2026-11-25T15:00:00Z'); // 12:00 em SP
  it('fora da automática, próxima, posição e quando fica liberada', () => {
    expect(textoAutomatica(null, agora)).toEqual({ texto: 'Só manual', cor: 'vermelho' });
    expect(textoAutomatica({ tipo: 'novo', liberadoEm: '2026-11-25T14:00:00Z', ordem: 1 }, agora)).toEqual({ texto: 'Próxima automática', cor: 'azul' });
    expect(textoAutomatica({ tipo: 'novo', liberadoEm: '2026-11-25T14:00:00Z', ordem: 3 }, agora)).toEqual({ texto: '3ª na automática', cor: 'azul' });
    expect(textoAutomatica({ tipo: 'novo', liberadoEm: '2026-11-25T15:01:10Z', ordem: null }, agora).texto).toBe('Automática em 2 min');
    expect(textoAutomatica({ tipo: 'novo', liberadoEm: '2026-11-25T15:00:20Z', ordem: null }, agora).texto).toBe('Automática em 1 min');
    expect(textoAutomatica({ tipo: 'tentativa', liberadoEm: '2026-11-25T19:10:00Z', ordem: null }, agora).texto).toBe('Automática às 16:10');
    expect(textoAutomatica({ tipo: 'retorno', liberadoEm: '2026-11-26T11:00:00Z', ordem: null }, agora).texto).toBe('Automática 26/11 08:00');
    // Liberado mas sem posição (ex.: bloqueado no instante da consulta): já está na vez.
    expect(textoAutomatica({ tipo: 'novo', liberadoEm: '2026-11-25T14:00:00Z', ordem: null }, agora).texto).toBe('Automática: na vez');
  });
});

describe('foto: recorte e limites', () => {
  it('recorta o quadrado do centro', () => {
    expect(recorteQuadrado(800, 600)).toEqual({ x: 100, y: 0, lado: 600 });
    expect(recorteQuadrado(300, 500)).toEqual({ x: 0, y: 100, lado: 300 });
    expect(recorteQuadrado(256, 256)).toEqual({ x: 0, y: 0, lado: 256 });
  });
  it('limites batem com o servidor (lado ≤ 1024, bytes ≤ 256 KB)', () => {
    expect(LADO_FOTO).toBeLessThanOrEqual(1024);
    expect(MAX_BYTES_FOTO).toBe(256 * 1024);
  });
});

describe('pausas e tempos do perfil', () => {
  it('barra do saldo: restante sobre o limite, de 0 a 100', () => {
    expect(barraPausa(18 * 60, 25)).toEqual({ pct: 72, texto: 'restam 18 de 25 min' });
    expect(barraPausa(0, 60)).toEqual({ pct: 0, texto: 'restam 0 de 60 min' });
    expect(barraPausa(60 * 60, 60)).toEqual({ pct: 100, texto: '60 min' });
    expect(barraPausa(59.5 * 60, 60).texto).toBe('restam 59 de 60 min');
  });
  it('tempo falado curto', () => {
    expect(tempoCurto(0)).toBe('0 min');
    expect(tempoCurto(26 * 60 + 40)).toBe('26 min');
    expect(tempoCurto(2 * 3600 + 41 * 60)).toBe('2 h 41');
    expect(tempoCurto(3 * 3600)).toBe('3 h');
  });
});
