/** Detecção da frase pré-preenchida do formulário. */

/** Minúsculas, sem acento, só letras/dígitos separados por espaço simples. */
export function normalizarTexto(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const MIN_LETRAS = 4;
const LIMIAR = 0.8;

/** Bate quando >= 80% das palavras (4+ letras) de alguma frase aparecem no texto. */
export function bateComFrase(texto: string, frases: string[]): boolean {
  const palavrasTexto = new Set(normalizarTexto(texto).split(' ').filter(Boolean));
  for (const frase of frases) {
    const chave = [...new Set(normalizarTexto(frase).split(' ').filter((p) => p.length >= MIN_LETRAS))];
    if (chave.length === 0) continue;
    const achadas = chave.filter((p) => palavrasTexto.has(p)).length;
    if (achadas / chave.length >= LIMIAR) return true;
  }
  return false;
}
