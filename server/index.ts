import { pathToFileURL } from 'node:url';
import { criarApp } from './app.js';
import { validarAmbiente } from './ambiente.js';
import { criarPool } from './db/pool.js';
import { migrar } from './db/migracoes.js';
import { criarClienteAstra } from './astra/cliente.js';
import { assinarEventos } from './astra/eventos.js';
import { planilhaEmCache } from './planilha/google.js';

export { validarAmbiente } from './ambiente.js';

/**
 * Exceção ou promessa rejeitada sem tratamento deixa o processo em estado desconhecido: registra e sai com 1
 * (o systemd sobe de novo). Continuar rodando esconderia o defeito e poderia deixar ligações sem dono.
 */
export function registrarFalhasFatais(
  proc: NodeJS.EventEmitter, log: (...a: unknown[]) => void, sair: (codigo: number) => void,
): void {
  proc.on('unhandledRejection', (motivo) => {
    log('Promessa rejeitada sem tratamento; saindo:', motivo);
    sair(1);
  });
  proc.on('uncaughtException', (err) => {
    log('Exceção não tratada; saindo:', err);
    sair(1);
  });
}

/** Tempo máximo para fechar tudo num SIGTERM antes de sair à força. */
const PRAZO_DESLIGAR_MS = 10_000;

/**
 * Entrada de produção (`node dist/server/index.js`): confere o ambiente, migra o banco, liga o motor de
 * ligações e a planilha, sobe o app com o agendador e escuta em HOST:PORTA (padrão 172.18.0.1:3020).
 */
async function principal(): Promise<void> {
  const r = validarAmbiente(process.env);
  if (!r.ok) {
    console.error(`Configuração incompleta:\n- ${r.erros.join('\n- ')}`);
    process.exit(1);
  }
  const c = r.config;

  registrarFalhasFatais(process, console.error, (codigo) => process.exit(codigo));

  const pool = criarPool(c.databaseUrl); // registra pool.on('error')
  await migrar(pool);
  const astra = criarClienteAstra({ url: c.astraUrl, chave: c.astraKey });
  const eventos = assinarEventos(c.astraUrl, c.astraKey);
  const planilha = planilhaEmCache(pool, c.segredoCifra);

  const app = await criarApp({
    pool, astra, eventos, planilha: () => planilha.obter(), relogio: () => new Date(),
    segredos: { cifra: c.segredoCifra }, web: c.webDir, webhookBase: c.webhookBase,
  }, { logger: true, agendador: true });

  let desligando = false;
  const desligar = (sinal: string) => {
    if (desligando) return;
    desligando = true;
    app.log.info(`${sinal}: encerrando`);
    setTimeout(() => process.exit(1), PRAZO_DESLIGAR_MS).unref();
    void (async () => {
      try { eventos.fechar(); } catch (err) { app.log.error({ err }, 'falha ao fechar os eventos do motor'); }
      try { await app.close(); } catch (err) { app.log.error({ err }, 'falha ao fechar o app'); }
      try { await pool.end(); } catch (err) { app.log.error({ err }, 'falha ao fechar o banco'); }
      process.exit(0);
    })();
  };
  process.on('SIGTERM', () => desligar('SIGTERM'));
  process.on('SIGINT', () => desligar('SIGINT'));

  try {
    await app.listen({ host: c.host, port: c.porta });
  } catch (err) {
    app.log.error({ err }, `não foi possível escutar em ${c.host}:${c.porta}`);
    process.exit(1);
  }
}

// Só roda quando executado diretamente (os testes importam `validarAmbiente` daqui).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  principal().catch((err) => {
    console.error('Falha ao iniciar:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
