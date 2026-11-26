-- Motivos com papel fixo no sistema (encerrar lead sem ligação). `codigo` é estável; o nome o gestor pode editar.
alter table motivos add column codigo text unique;
insert into motivos (nome, marcou, efeito, exige_atendida, ordem, ativo, codigo) values
  ('Telefone não identificado', false, 'perder', false, 18, true, 'telefone_nao_identificado'),
  ('Lead duplicado', false, 'perder', false, 19, true, 'duplicado');

-- Lead que só tinha LID e cujo telefone já é de outro lead: o SDR encerra este como "Lead duplicado".
alter table leads add column duplicado_de integer references leads(id);

-- Leitura de avisos por usuário (avisos de papel/unidade são compartilhados entre vários usuários).
create table avisos_lidos (
  aviso_id integer not null references avisos(id) on delete cascade,
  usuario_id integer not null references usuarios(id) on delete cascade,
  lido_em timestamptz not null default now(),
  primary key (aviso_id, usuario_id)
);

-- Faxina do agendador.
create index mensagens_vistas_recebida on mensagens_vistas (recebida_em);
create index sessoes_expira on sessoes (expira_em);
