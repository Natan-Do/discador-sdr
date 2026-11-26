-- Pausas dos SDRs (motivo obrigatório); `fim` nulo = pausa aberta.
create table pausas (
  id serial primary key,
  usuario_id integer not null references usuarios(id),
  motivo text not null check (motivo in ('almoco','banheiro','reuniao','presencial')),
  inicio timestamptz not null,
  fim timestamptz
);

-- Uma pausa aberta por usuário (é o que barra duas abas pausando juntas).
create unique index pausas_uma_aberta on pausas (usuario_id) where fim is null;
create index pausas_usuario_inicio on pausas (usuario_id, inicio);
