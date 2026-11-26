import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { criarPool } from '../server/db/pool.js';
import { emTransacao } from '../server/leads/entrada.js';
import { registrarFalhasFatais } from '../server/index.js';
import { exigirBancoDeTeste } from './ajuda/banco.js';

describe('pool do banco', () => {
  it("erro de um cliente ocioso (ex.: Postgres reiniciou) só é registrado: 'error' no pool não derruba o processo", async () => {
    const pool = criarPool(process.env.DATABASE_URL_TESTE!);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() => pool.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await pool.end();
    }
  });
});

describe('cliente em transação', () => {
  it("'error' no cliente emprestado (conexão caiu no meio) só é registrado: não derruba o processo", async () => {
    const pool = criarPool(process.env.DATABASE_URL_TESTE!);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await emTransacao(pool, async (c) => {
        expect(() => c.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
      });
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await pool.end();
    }
  });
});

describe('falhas fatais do processo', () => {
  it('exceção ou promessa rejeitada sem tratamento: registra e sai com código 1', () => {
    for (const evento of ['uncaughtException', 'unhandledRejection']) {
      const proc = new EventEmitter();
      const registros: unknown[][] = [];
      const saidas: number[] = [];
      registrarFalhasFatais(proc, (...a: unknown[]) => registros.push(a), (codigo) => saidas.push(codigo));
      proc.emit(evento, new Error('quebrou'));
      expect(registros).toHaveLength(1);
      expect(String(registros[0].at(-1))).toContain('quebrou');
      expect(saidas).toEqual([1]);
    }
  });
});

describe('banco dos testes', () => {
  it('recusa URL cujo banco não termina em _teste', () => {
    expect(() => exigirBancoDeTeste('postgres://u:s@127.0.0.1:5432/ligar')).toThrow(/_teste/);
    expect(() => exigirBancoDeTeste('postgres://u:s@127.0.0.1:5432/ligar_teste_x')).toThrow(/_teste/);
    expect(() => exigirBancoDeTeste('lixo')).toThrow(/_teste/);
    expect(() => exigirBancoDeTeste('postgres://u:s@127.0.0.1:5432/ligar_teste')).not.toThrow();
  });
});
