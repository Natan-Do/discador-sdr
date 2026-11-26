-- Limite de pausa por dia e liberação de mais uma pausa pelo gestor (código de 6 dígitos).

-- Código gerado pelo gestor para um SDR: só o hash é guardado; uso único, com prazo e tentativas contadas.
create table pausa_liberacoes (
  id serial primary key,
  usuario_id integer not null references usuarios(id),
  gestor_id integer not null references usuarios(id),
  codigo_hash text not null,
  criado_em timestamptz not null,
  expira_em timestamptz not null,
  tentativas integer not null default 0,
  usado_em timestamptz,
  cancelado_em timestamptz
);
create index pausa_liberacoes_ativas on pausa_liberacoes (usuario_id) where usado_em is null and cancelado_em is null;

-- `limite_em`: quando a pausa termina sozinha (nulo nas pausas antigas, sem limite).
-- `encerrada_por`: voltar (botão), limite (tempo esgotado) ou saida (sair do sistema, navegador fechado).
-- `liberacao_id`: pausa extra liberada pelo gestor (não gasta o saldo do dia).
alter table pausas
  add column limite_em timestamptz,
  add column encerrada_por text check (encerrada_por in ('voltar','limite','saida')),
  add column liberacao_id integer unique references pausa_liberacoes(id);

-- Só os motivos novos podem ser escolhidos (a regra é da rota); os antigos seguem legíveis.
insert into config (chave, valor) values ('pausa_almoco_min', '60'), ('pausa_banheiro_min', '25')
on conflict (chave) do nothing;
