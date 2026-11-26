create table unidades (
  id serial primary key,
  nome text not null,
  slug text not null unique,
  sessao_wa text,
  frases text[] not null default '{}',
  horario jsonb not null,
  webhook_segredo text not null,
  ativo boolean not null default true
);

create table usuarios (
  id serial primary key,
  nome text not null,
  login text not null unique,
  senha_hash text not null,
  papel text not null check (papel in ('gestor','sdr')),
  unidade_id integer references unidades(id),
  ativo boolean not null default true,
  criado_em timestamptz not null default now(),
  check (papel = 'gestor' or unidade_id is not null)
);

create table sessoes (
  token_hash text primary key,
  usuario_id integer not null references usuarios(id) on delete cascade,
  criada_em timestamptz not null default now(),
  expira_em timestamptz not null
);

create table motivos (
  id serial primary key,
  nome text not null,
  marcou boolean not null default false,
  efeito text not null check (efeito in ('marcou','reagendar','pedir_retorno','perder','manter','reabrir')),
  exige_atendida boolean not null default false,
  ordem integer not null default 0,
  ativo boolean not null default true
);

create table leads (
  id serial primary key,
  unidade_id integer not null references unidades(id),
  telefone text,
  telefone_chave text unique,
  lid text unique,
  nome text,
  origem text not null check (origem in ('formulario','anuncio','avulso','recebida')),
  primeira_mensagem text,
  entrada_em timestamptz not null default now(),
  ultima_mensagem_em timestamptz,
  estado text not null default 'novo' check (estado in ('novo','em_contato','aguardando_retorno','marcou','perdido')),
  tentativas integer not null default 0,
  proximo_contato timestamptz,
  retorno_agendado boolean not null default false,
  travado_por integer references usuarios(id),
  motivo_final_id integer references motivos(id),
  sdr_final_id integer references usuarios(id),
  data_avaliacao timestamptz,
  planilha_linha integer,
  atualizado_em timestamptz not null default now(),
  check (telefone_chave is not null or lid is not null)
);
create index leads_unidade_estado on leads (unidade_id, estado);

create table lead_historico (
  id serial primary key,
  lead_id integer not null references leads(id) on delete cascade,
  quando timestamptz not null default now(),
  tipo text not null,
  texto text,
  usuario_id integer references usuarios(id)
);
create index lead_historico_lead on lead_historico (lead_id, quando);

create table ligacoes (
  id serial primary key,
  lead_id integer not null references leads(id),
  unidade_id integer not null references unidades(id),
  sdr_id integer not null references usuarios(id),
  direcao text not null check (direcao in ('saida','entrada')),
  call_id text not null unique,
  iniciada_em timestamptz not null default now(),
  atendida_em timestamptz,
  encerrada_em timestamptz,
  fim_motivo text,
  motivo_id integer references motivos(id),
  marcou boolean,
  observacao text,
  retorno_em timestamptz,
  resultado_em timestamptz,
  corrigido_por integer references usuarios(id),
  corrigido_em timestamptz
);
-- Regra de segurança: no máximo um resultado pendente por SDR.
create unique index ligacoes_um_pendente_por_sdr on ligacoes (sdr_id) where resultado_em is null;
create index ligacoes_lead on ligacoes (lead_id);

create table mensagens_vistas (
  msg_id text primary key,
  recebida_em timestamptz not null default now()
);

create table config (
  chave text primary key,
  valor jsonb not null
);

create table planilha_fila (
  lead_id integer primary key references leads(id) on delete cascade,
  desde timestamptz not null default now(),
  tentativas integer not null default 0,
  proxima_em timestamptz not null default now(),
  erro text
);

create table avisos (
  id serial primary key,
  unidade_id integer references unidades(id),
  usuario_id integer references usuarios(id),
  papel text check (papel in ('gestor','sdr')),
  texto text not null,
  criado_em timestamptz not null default now(),
  lido_em timestamptz
);

-- Dados iniciais
insert into unidades (nome, slug, horario, webhook_segredo)
select n, s,
  '{"1":{"abre":"08:00","fecha":"20:00"},"2":{"abre":"08:00","fecha":"20:00"},"3":{"abre":"08:00","fecha":"20:00"},"4":{"abre":"08:00","fecha":"20:00"},"5":{"abre":"08:00","fecha":"20:00"},"6":{"abre":"08:00","fecha":"13:00"}}'::jsonb,
  gen_random_uuid()::text
from (values
  ('São Bernardo do Campo','sbc'),
  ('Santo André','santo-andre'),
  ('São Caetano do Sul','sao-caetano'),
  ('Alphaville','alphaville')
) as v(n, s);

insert into motivos (nome, marcou, efeito, exige_atendida, ordem) values
  ('Interesse no tratamento', true, 'marcou', true, 1),
  ('Indicação', true, 'marcou', true, 2),
  ('Promoção/campanha', true, 'marcou', true, 3),
  ('Retorno de lead antigo', true, 'marcou', true, 4),
  ('Não atendeu', false, 'reagendar', false, 5),
  ('Caixa postal/ocupado', false, 'reagendar', false, 6),
  ('Retornar depois', false, 'pedir_retorno', true, 7),
  ('Sem interesse', false, 'perder', true, 8),
  ('Achou caro', false, 'perder', true, 9),
  ('Sem horário disponível', false, 'perder', true, 10),
  ('Mora longe', false, 'perder', true, 11),
  ('Já é paciente', false, 'perder', true, 12),
  ('Outro', false, 'perder', true, 13),
  ('Número errado', false, 'perder', false, 14),
  ('Número sem WhatsApp', false, 'perder', false, 15),
  ('Avaliação mantida', false, 'manter', true, 16),
  ('Avaliação cancelada/remarcar', false, 'reabrir', true, 17);

insert into config (chave, valor) values
  ('reagendar_min', '120'),
  ('selo_tentativas', '3'),
  ('alerta_lead_parado_min', '60'),
  ('planilha', '{"id":null,"aba":null,"credencial_cifrada":null}');
