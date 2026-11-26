import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const RAIZ = resolve(import.meta.dirname, '..');
const bin = (pacote: string, arquivo: string) => resolve(RAIZ, 'node_modules', pacote, 'bin', arquivo);

describe('front (web)', () => {
  it('typecheck do front passa', () => {
    execFileSync(process.execPath, [bin('typescript', 'tsc'), '-p', 'web/tsconfig.json'], { cwd: RAIZ, stdio: 'pipe' });
  }, 120_000);

  it('o build gera dist/web/index.html apontando para /assets/', () => {
    execFileSync(process.execPath, [bin('vite', 'vite.js'), 'build', '--config', 'web/vite.config.ts', '--logLevel', 'warn'], {
      cwd: RAIZ, stdio: 'pipe', env: { ...process.env, NODE_ENV: 'production' },
    });
    const indice = resolve(RAIZ, 'dist/web/index.html');
    expect(existsSync(indice)).toBe(true);
    const html = readFileSync(indice, 'utf8');
    expect(html).toMatch(/<script[^>]+src="\/assets\/[^"]+\.js"/);
    expect(html).toContain('lang="pt-BR"');
  }, 120_000);
});
