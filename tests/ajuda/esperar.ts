/** Espera (sondando a cada 20 ms) até `cond` valer; falha depois de `ms`. Aceita condição assíncrona. */
export async function ate(cond: () => boolean | Promise<boolean>, ms = 2000): Promise<void> {
  const fim = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() >= fim) throw new Error('condição não satisfeita a tempo');
    await new Promise((r) => setTimeout(r, 20));
  }
}
