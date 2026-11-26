import { describe, expect, it } from 'vitest';
import { bateComFrase, normalizarTexto } from '../server/dominio/frase.js';

const frases = ['Olá, vim pelo formulário e quero agendar uma avaliação'];

describe('bateComFrase', () => {
  it('bate com variações', () => {
    expect(bateComFrase('Olá, vim pelo formulário e quero agendar uma avaliação', frases)).toBe(true);
    expect(bateComFrase('ola vim pelo formulario e quero agendar uma avaliacao!!', frases)).toBe(true);
    expect(bateComFrase('Oi, vim pelo formulário, quero agendar avaliação', frases)).toBe(true);
  });
  it('não bate com outros textos', () => {
    expect(bateComFrase('Bom dia, confirmando minha sessão de amanhã', frases)).toBe(false);
    expect(bateComFrase('avaliação', frases)).toBe(false);
  });
  it('normalizarTexto tira acento, caixa e pontuação', () => {
    expect(normalizarTexto('  Olá, Avaliação!! ')).toBe('ola avaliacao');
  });
});
