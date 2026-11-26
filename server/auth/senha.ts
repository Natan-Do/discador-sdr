import { randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (senha: string, sal: Buffer, tamanho: number) => Promise<Buffer>;
const TAMANHO = 64;

/** Hash de senha no formato `scrypt$<salB64>$<hashB64>` (sal aleatório de 16 bytes). */
export async function hashSenha(senha: string): Promise<string> {
  const sal = randomBytes(16);
  const h = await scrypt(senha, sal, TAMANHO);
  return `scrypt$${sal.toString('base64')}$${h.toString('base64')}`;
}

/** Confere a senha contra o hash; formato inválido conta como senha errada. */
export async function conferirSenha(senha: string, hash: string): Promise<boolean> {
  const partes = hash.split('$');
  if (partes.length !== 3 || partes[0] !== 'scrypt') return false;
  const sal = Buffer.from(partes[1], 'base64');
  const esperado = Buffer.from(partes[2], 'base64');
  if (sal.length === 0 || esperado.length !== TAMANHO) return false;
  const h = await scrypt(senha, sal, TAMANHO);
  return timingSafeEqual(h, esperado);
}

/** Sem caracteres ambíguos (0/O/o, 1/l/I). */
export const ALFABETO_SENHA = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** Senha aleatória (letras e dígitos, sem ambíguos), com ao menos uma maiúscula, uma minúscula e um dígito. */
export function gerarSenha(tamanho = 16): string {
  for (;;) {
    let s = '';
    for (let i = 0; i < tamanho; i++) s += ALFABETO_SENHA[randomInt(ALFABETO_SENHA.length)];
    if (/[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)) return s;
  }
}
