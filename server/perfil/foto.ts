/**
 * Foto do perfil: o tipo vem da assinatura dos bytes (nunca do nome nem do que o navegador declara) e só PNG,
 * JPEG e WebP passam (SVG nunca: é documento com script). As dimensões são lidas do cabeçalho, sem decodificar.
 */
import { ErroHttp } from '../auth/guarda.js';

export type TipoFoto = 'image/png' | 'image/jpeg' | 'image/webp';

/** Bytes da foto já decodificados (a tela reduz para 384 px antes de enviar). */
export const MAX_BYTES_FOTO = 256 * 1024;
/** Maior lado aceito. */
export const MAX_LADO_FOTO = 1024;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function tipoPorAssinatura(b: Buffer): TipoFoto | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG)) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

type Dimensoes = { largura: number; altura: number };

function png(b: Buffer): Dimensoes | null {
  // Assinatura (8), tamanho do bloco (4), "IHDR" (4), largura (4), altura (4).
  if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { largura: b.readUInt32BE(16), altura: b.readUInt32BE(20) };
}

/** Marcadores SOF (início de quadro) com as dimensões; C4 (Huffman), C8 e CC (aritmética) não são quadro. */
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpeg(b: Buffer): Dimensoes | null {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marca = b[i + 1];
    if (marca === 0xff) { i += 1; continue; } // preenchimento
    if (marca === 0xd8 || (marca >= 0xd0 && marca <= 0xd7) || marca === 0x01) { i += 2; continue; }
    if (marca === 0xd9 || marca === 0xda) return null; // fim ou dados antes de achar o quadro
    const tamanho = b.readUInt16BE(i + 2);
    if (tamanho < 2) return null;
    if (SOF.has(marca)) {
      if (i + 9 > b.length) return null;
      return { altura: b.readUInt16BE(i + 5), largura: b.readUInt16BE(i + 7) };
    }
    i += 2 + tamanho;
  }
  return null;
}

function webp(b: Buffer): Dimensoes | null {
  if (b.length < 30) return null;
  const bloco = b.toString('latin1', 12, 16);
  if (bloco === 'VP8X') return { largura: b.readUIntLE(24, 3) + 1, altura: b.readUIntLE(27, 3) + 1 };
  if (bloco === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { largura: (bits & 0x3fff) + 1, altura: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (bloco === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { largura: b.readUInt16LE(26) & 0x3fff, altura: b.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** Largura e altura do cabeçalho; null se o cabeçalho está cortado ou não é do formato. */
export function dimensoesImagem(b: Buffer, tipo: TipoFoto): Dimensoes | null {
  if (tipo === 'image/png') return png(b);
  if (tipo === 'image/jpeg') return jpeg(b);
  return webp(b);
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Corpo `{ imagem: "<base64>" }` → foto validada. 400 sem base64 válido (data URL também não: o tipo vem dos
 * bytes); 413 acima do limite; 415 fora de PNG/JPEG/WebP; 422 com dimensões cortadas, zeradas ou grandes demais.
 */
export function lerFoto(imagem: unknown): { tipo: TipoFoto; dados: Buffer } {
  if (typeof imagem !== 'string' || imagem.length === 0) throw new ErroHttp(400, 'Envie a foto');
  // Conferido antes de decodificar: base64 ocupa 4/3 dos bytes.
  if (imagem.length > Math.ceil(MAX_BYTES_FOTO / 3) * 4) throw new ErroHttp(413, 'Foto grande demais (máximo de 256 KB)');
  if (imagem.length % 4 !== 0 || !BASE64.test(imagem)) throw new ErroHttp(400, 'Foto em formato inválido');
  const dados = Buffer.from(imagem, 'base64');
  if (dados.length > MAX_BYTES_FOTO) throw new ErroHttp(413, 'Foto grande demais (máximo de 256 KB)');
  const tipo = tipoPorAssinatura(dados);
  if (!tipo) throw new ErroHttp(415, 'Use uma foto PNG, JPEG ou WebP');
  const d = dimensoesImagem(dados, tipo);
  if (!d || d.largura < 1 || d.altura < 1 || d.largura > MAX_LADO_FOTO || d.altura > MAX_LADO_FOTO) {
    throw new ErroHttp(422, 'Foto com tamanho inválido (até 1024 × 1024 pixels)');
  }
  return { tipo, dados };
}
