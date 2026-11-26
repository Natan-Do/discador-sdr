-- Versão do item da fila: cada `enfileirarPlanilha` soma 1. O processador só apaga/atualiza o item se
-- a versão ainda for a que ele leu antes de enviar (ver server/planilha/fila.ts).
alter table planilha_fila add column versao integer not null default 0;
-- Reserva de quem está enviando o item (lease). Separada de `proxima_em` para que `enfileirar` (que mexe
-- em proxima_em) nunca anule uma reserva em andamento.
alter table planilha_fila add column lease_ate timestamptz;
