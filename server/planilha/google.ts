import { createCipheriv, createDecipheriv, createHash, createSign, randomBytes } from 'node:crypto';
import type { Pool } from '../db/pool.js';
import { CABECALHO } from './linha.js';

/** Porta para a planilha do Google (uma aba). Linhas são 1-based; a linha 1 é o cabeçalho. */
export interface PlanilhaPorta {
  /** Coluna A inteira; o índice i corresponde à linha i+1 (célula vazia vira ''). */
  lerColunaA(): Promise<string[]>;
  /** Sobrescreve as colunas A..P da linha n. */
  escreverLinha(n: number, valores: string[]): Promise<void>;
  /** Acrescenta uma linha ao fim e devolve o número dela. */
  acrescentar(valores: string[]): Promise<number>;
  /** Escreve o cabeçalho se a linha 1 estiver vazia (um cabeçalho já existente nunca é sobrescrito). */
  garantirCabecalho(): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------
// Cifra da credencial (AES-256-GCM): `base64(iv).base64(tag).base64(texto cifrado)`.

const chave = (segredo: string) => createHash('sha256').update(segredo).digest();

export function cifrar(texto: string, segredo: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', chave(segredo), iv);
  const cifrado = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), cifrado].map((b) => b.toString('base64')).join('.');
}

export function decifrar(cifrado: string, segredo: string): string {
  const partes = cifrado.split('.');
  if (partes.length !== 3) throw new Error('Credencial cifrada inválida');
  const [iv, tag, dados] = partes.map((p) => Buffer.from(p, 'base64')) as [Buffer, Buffer, Buffer];
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Credencial cifrada inválida');
  const d = createDecipheriv('aes-256-gcm', chave(segredo), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(dados), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------------------------------------
// Autenticação (conta de serviço, JWT RS256) e API do Sheets v4.

export interface CredencialGoogle { client_email: string; private_key: string }

export const ESCOPO_PLANILHAS = 'https://www.googleapis.com/auth/spreadsheets';
const URL_TOKEN_PADRAO = 'https://oauth2.googleapis.com/token';
const URL_SHEETS_PADRAO = 'https://sheets.googleapis.com';
const TIMEOUT_MS = 15_000;
const ULTIMA_COLUNA = String.fromCharCode(64 + CABECALHO.length); // 16 colunas -> P

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

/**
 * JWT RS256 para trocar por access token. `agora` em segundos desde a época. A audiência é sempre o
 * endpoint oficial do Google, mesmo quando os testes apontam o POST para um servidor local.
 */
export function assinarJwt(cred: CredencialGoogle, agora: number): string {
  const cabecalho = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64url(JSON.stringify({
    iss: cred.client_email, scope: ESCOPO_PLANILHAS, aud: URL_TOKEN_PADRAO, iat: agora, exp: agora + 3600,
  }));
  const assinatura = createSign('RSA-SHA256').update(`${cabecalho}.${corpo}`).sign(cred.private_key);
  return `${cabecalho}.${corpo}.${b64url(assinatura)}`;
}

export interface OpcoesGoogle {
  /** Endpoint do token (testes apontam para um servidor local). */
  urlToken?: string;
  /** Base da API do Sheets, sem barra final. */
  urlSheets?: string;
  /** Relógio em ms. */
  agora?: () => number;
}

async function chamar(url: string, init: RequestInit, rotulo: string): Promise<any> {
  let resp: Response;
  try {
    resp = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const nome = (e as Error).name;
    if (nome === 'TimeoutError' || nome === 'AbortError') throw Object.assign(new Error(`${rotulo}: tempo esgotado (${TIMEOUT_MS / 1000} s)`), { rede: true });
    throw Object.assign(new Error(`${rotulo}: falha de rede (${(e as Error).message})`), { rede: true });
  }
  const texto = await resp.text();
  let json: any = null;
  try { json = texto ? JSON.parse(texto) : null; } catch { /* corpo não-JSON */ }
  if (!resp.ok) {
    const e = json?.error;
    const msg = (typeof e === 'object' && e !== null ? e.message : (json?.error_description ?? e)) as string | undefined;
    throw Object.assign(new Error(`${rotulo}: ${msg ? msg : `HTTP ${resp.status}`}`), { status: resp.status });
  }
  return json;
}

/** A1 com o nome da aba entre aspas simples (aspas internas dobradas). */
const a1 = (aba: string, intervalo: string) => `'${aba.replace(/'/g, "''")}'!${intervalo}`;
/** Intervalo como segmento de caminho; os ':' ficam literais, como nos exemplos da API. */
const rota = (intervalo: string) => encodeURIComponent(intervalo).replace(/%3A/gi, ":");

export function criarPlanilhaGoogle(
  cfg: { planilhaId: string; aba: string; credencial: CredencialGoogle },
  opcoes: OpcoesGoogle = {},
): PlanilhaPorta {
  const urlToken = opcoes.urlToken ?? URL_TOKEN_PADRAO;
  const urlSheets = (opcoes.urlSheets ?? URL_SHEETS_PADRAO).replace(/\/$/, '');
  const agora = opcoes.agora ?? Date.now;
  let token: { valor: string; expiraEm: number } | null = null;
  let emCurso: Promise<string> | null = null;

  async function obterToken(): Promise<string> {
    if (token && agora() < token.expiraEm) return token.valor;
    emCurso ??= (async () => {
      const jwt = assinarJwt(cfg.credencial, Math.floor(agora() / 1000));
      const corpo = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt });
      const r = await chamar(urlToken, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: corpo.toString(),
      }, 'Google (autenticação)');
      if (!r?.access_token) throw new Error('Google (autenticação): resposta sem token');
      token = { valor: r.access_token as string, expiraEm: agora() + ((r.expires_in ?? 3600) - 60) * 1000 };
      return token.valor;
    })().finally(() => { emCurso = null; });
    return emCurso;
  }

  async function sheets(metodo: string, caminho: string, consulta: Record<string, string>, corpo?: unknown): Promise<any> {
    const qs = new URLSearchParams(consulta).toString();
    const url = `${urlSheets}/v4/spreadsheets/${encodeURIComponent(cfg.planilhaId)}/values/${caminho}${qs ? `?${qs}` : ''}`;
    for (let tentativa = 0; ; tentativa++) {
      const init: RequestInit = {
        method: metodo,
        headers: { authorization: `Bearer ${await obterToken()}`, ...(corpo ? { 'content-type': 'application/json' } : {}) },
        ...(corpo ? { body: JSON.stringify(corpo) } : {}),
      };
      try {
        return await chamar(url, init, 'Google Planilhas');
      } catch (e) {
        // Token revogado antes da hora: renova e tenta uma vez mais.
        if ((e as { status?: number }).status === 401 && tentativa === 0) { token = null; continue; }
        throw e;
      }
    }
  }

  const escrever = (n: number, valores: string[]) => {
    const intervalo = a1(cfg.aba, `A${n}:${ULTIMA_COLUNA}${n}`);
    return sheets('PUT', rota(intervalo), { valueInputOption: 'RAW' },
      { range: intervalo, majorDimension: 'ROWS', values: [valores] });
  };

  return {
    async lerColunaA() {
      const r = await sheets('GET', rota(a1(cfg.aba, 'A:A')), { majorDimension: 'ROWS' });
      return ((r?.values ?? []) as unknown[][]).map((linha) => (linha[0] === undefined ? '' : String(linha[0])));
    },
    async escreverLinha(n, valores) {
      await escrever(n, valores);
    },
    async acrescentar(valores) {
      const intervalo = a1(cfg.aba, `A:${ULTIMA_COLUNA}`);
      const r = await sheets('POST', `${rota(intervalo)}:append`,
        { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
        { majorDimension: 'ROWS', values: [valores] });
      const escrito = String(r?.updates?.updatedRange ?? '');
      const m = /!\$?[A-Z]+\$?(\d+)(?::\$?[A-Z]+\$?\d+)?$/.exec(escrito);
      if (!m) throw new Error('Google Planilhas: resposta do append sem o intervalo atualizado');
      return Number(m[1]);
    },
    async garantirCabecalho() {
      const r = await sheets('GET', rota(a1(cfg.aba, `A1:${ULTIMA_COLUNA}1`)), {});
      const linha1 = ((r?.values?.[0] ?? []) as unknown[]).map(String);
      if (linha1.some((c) => c.trim() !== '')) return false;
      await escrever(1, CABECALHO);
      return true;
    },
  };
}

/**
 * Fábrica de `Deps.planilha`: lê `config.planilha` ({ id, aba, credencial_cifrada }) e devolve a porta,
 * ou null se faltar algo. Credencial ilegível (segredo trocado, JSON inválido) lança erro.
 */
export async function planilhaDoBanco(pool: Pool, segredo: string, opcoes: OpcoesGoogle = {}): Promise<PlanilhaPorta | null> {
  const { rows } = await pool.query("select valor from config where chave = 'planilha'");
  const v = rows[0]?.valor as { id?: string | null; aba?: string | null; credencial_cifrada?: string | null } | undefined;
  if (!v?.id || !v.credencial_cifrada) return null;
  let credencial: CredencialGoogle;
  try {
    credencial = JSON.parse(decifrar(v.credencial_cifrada, segredo)) as CredencialGoogle;
  } catch {
    throw new Error('Credencial da planilha ilegível; cole o JSON de novo no painel');
  }
  if (!credencial.client_email || !credencial.private_key) throw new Error('Credencial da planilha sem client_email/private_key');
  return criarPlanilhaGoogle({ planilhaId: v.id, aba: v.aba || 'Leads', credencial }, opcoes);
}

/**
 * `Deps.planilha` para produção: guarda a porta (e com ela o token OAuth, válido por 1 h) enquanto a linha
 * `config.planilha` não muda. A chave do cache é o hash do valor gravado: o gestor salvando uma nova
 * configuração (sempre com nova cifra) troca a porta sozinho; `invalidar()` força a troca.
 */
export function planilhaEmCache(pool: Pool, segredo: string, opcoes: OpcoesGoogle = {}): {
  obter(): Promise<PlanilhaPorta | null>; invalidar(): void;
} {
  let guardada: { chave: string; porta: PlanilhaPorta | null } | null = null;
  return {
    async obter() {
      const { rows } = await pool.query("select valor from config where chave = 'planilha'");
      const chave = createHash('sha256').update(JSON.stringify(rows[0]?.valor ?? null)).digest('hex');
      if (guardada && guardada.chave === chave) return guardada.porta;
      const porta = await planilhaDoBanco(pool, segredo, opcoes);
      guardada = { chave, porta };
      return porta;
    },
    invalidar() {
      guardada = null;
    },
  };
}
