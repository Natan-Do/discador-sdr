-- A ligação é gravada (e a trava de pendente conferida pelo índice) ANTES de pedir ao motor; o
-- call_id chega depois. "Número sem WhatsApp" gera ligação já encerrada que nunca teve chamada.
-- Continua único (vários nulos são permitidos).
alter table ligacoes alter column call_id drop not null;
