import { criarPool } from './db/pool.js';
import { migrar } from './db/migracoes.js';
import { gerarSenha, hashSenha } from './auth/senha.js';

const USO = 'Uso: node dist/server/cli.js criar-gestor <login> <nome>';

async function criarGestor(login: string, nome: string): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL não definida.');
    return 1;
  }
  const pool = criarPool(url);
  try {
    await migrar(pool);
    const loginNorm = login.trim().toLowerCase();
    const ja = await pool.query('select 1 from usuarios where lower(login) = $1', [loginNorm]);
    if (ja.rowCount) {
      console.error(`O login "${loginNorm}" já existe. Nada foi alterado.`);
      return 1;
    }
    const senha = gerarSenha(16);
    await pool.query(
      "insert into usuarios (nome, login, senha_hash, papel) values ($1, $2, $3, 'gestor')",
      [nome.trim(), loginNorm, await hashSenha(senha)]);
    console.log(`Gestor "${loginNorm}" criado.`);
    console.log(`Senha (anote agora, não será mostrada de novo): ${senha}`);
    return 0;
  } finally {
    await pool.end();
  }
}

async function main(argv: string[]): Promise<number> {
  const [comando, login, ...resto] = argv;
  const nome = resto.join(' ');
  if (comando === 'criar-gestor' && login && nome.trim()) return criarGestor(login, nome);
  console.error(USO);
  return 2;
}

main(process.argv.slice(2)).then(
  (codigo) => { process.exitCode = codigo; },
  (e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; },
);
