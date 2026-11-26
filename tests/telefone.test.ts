import { describe, expect, it } from 'vitest';
import { chaveTelefone, formatarTelefone, normalizarTelefone } from '../server/dominio/telefone.js';

describe('normalizarTelefone', () => {
  it('aceita formatos comuns', () => {
    expect(normalizarTelefone('(11) 98765-4321')).toBe('5511987654321');
    expect(normalizarTelefone('+55 11 98765-4321')).toBe('5511987654321');
    expect(normalizarTelefone('11987654321')).toBe('5511987654321');
    expect(normalizarTelefone('5511987654321')).toBe('5511987654321');
    expect(normalizarTelefone('1133334444')).toBe('551133334444');
  });
  it('aceita JID do WhatsApp, com ou sem sufixo de dispositivo', () => {
    expect(normalizarTelefone('5511987654321@s.whatsapp.net')).toBe('5511987654321');
    expect(normalizarTelefone('5511987654321:13@s.whatsapp.net')).toBe('5511987654321');
  });
  it('rejeita inválidos', () => {
    expect(normalizarTelefone('123')).toBeNull();
    expect(normalizarTelefone('(00) 9999-9999')).toBeNull();
    expect(normalizarTelefone('')).toBeNull();
  });
});

describe('chaveTelefone', () => {
  it('iguala com e sem 9º dígito', () => {
    expect(chaveTelefone('5511987654321')).toBe('551187654321');
    expect(chaveTelefone('551187654321')).toBe('551187654321');
  });
});

describe('formatarTelefone', () => {
  it('formata celular e fixo', () => {
    expect(formatarTelefone('5511987654321')).toBe('(11) 98765-4321');
    expect(formatarTelefone('551133334444')).toBe('(11) 3333-4444');
  });
});
