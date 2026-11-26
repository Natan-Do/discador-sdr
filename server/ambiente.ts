import { WEBHOOK_BASE_PADRAO } from './app.js';

export type ConfigServidor = {
  databaseUrl: string;
  astraUrl: string;
  astraKey: string;
  segredoCifra: string;
  host: string;
  porta: number;
  webDir: string | undefined;
  webhookBase: string;
};

export type ResultadoAmbiente = { ok: true; config: ConfigServidor } | { ok: false; erros: string[] };

const OBRIGATORIAS = ['DATABASE_URL', 'ASTRA_URL', 'ASTRA_KEY', 'SEGREDO_CIFRA'] as const;

function urlHttp(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Lê e confere as variáveis de ambiente do servidor. Os erros citam só o nome da variável — nunca o
 * valor (a URL do banco, a chave do motor e o segredo da cifra são segredos).
 */
export function validarAmbiente(env: Record<string, string | undefined>): ResultadoAmbiente {
  const erros: string[] = [];
  const valor = (k: string) => {
    const v = env[k]?.trim();
    return v ? v : undefined;
  };
  for (const k of OBRIGATORIAS) {
    if (!valor(k)) erros.push(`${k} não definida`);
  }
  const astraUrl = valor('ASTRA_URL');
  if (astraUrl && !urlHttp(astraUrl)) erros.push('ASTRA_URL inválida (use http:// ou https://)');
  const portaTexto = valor('PORTA') ?? '3020';
  const porta = Number(portaTexto);
  if (!/^\d{1,5}$/.test(portaTexto) || porta < 1 || porta > 65535) erros.push('PORTA inválida (use um número de 1 a 65535)');
  const webhookBase = valor('WEBHOOK_BASE') ?? WEBHOOK_BASE_PADRAO;
  if (!urlHttp(webhookBase)) erros.push('WEBHOOK_BASE inválida (use http:// ou https://)');
  if (erros.length) return { ok: false, erros };
  return {
    ok: true,
    config: {
      databaseUrl: valor('DATABASE_URL')!,
      astraUrl: astraUrl!,
      astraKey: valor('ASTRA_KEY')!,
      segredoCifra: valor('SEGREDO_CIFRA')!,
      host: valor('HOST') ?? '172.18.0.1',
      porta,
      webDir: valor('WEB_DIR'),
      webhookBase,
    },
  };
}
