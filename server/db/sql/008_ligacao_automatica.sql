-- Discagem automática.
-- `auto_falhas`: falhas técnicas seguidas da ligação automática (zera quando uma ligação inicia).
-- `auto_adiado_ate`: depois da 1ª falha, a liberação espera até aqui.
-- `auto_desligado`: 2ª falha tira o lead da discagem automática (a manual continua).
-- `retorno_recebida_em`: chamada recebida e não atendida que espera retorno automático.
alter table leads
  add column auto_falhas integer not null default 0,
  add column auto_adiado_ate timestamptz,
  add column auto_desligado boolean not null default false,
  add column retorno_recebida_em timestamptz;

alter table ligacoes add column automatica boolean not null default false;
