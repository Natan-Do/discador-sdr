-- Presença do SDR: ausências (fechou o discador sem sair, ou saiu pelo botão) e quem do gestor já está ciente.

-- `inicio`: quando a última aba deu sinal (ou a pausa acabou, ou o Sair); `alerta_em`: quando virou alerta
-- (só `fechou`); `fim`: voltou (`voltou`) ou acabou o expediente da unidade (`expediente`).
create table ausencias (
  id serial primary key,
  usuario_id integer not null references usuarios(id),
  unidade_id integer not null references unidades(id),
  motivo text not null check (motivo in ('fechou','saiu')),
  inicio timestamptz not null,
  alerta_em timestamptz,
  situacao text not null,
  fim timestamptz,
  fim_por text check (fim_por in ('voltou','expediente')),
  check ((fim is null) = (fim_por is null)),
  check (fim is null or fim >= inicio)
);

-- Uma ausência aberta por SDR.
create unique index ausencias_uma_aberta on ausencias (usuario_id) where fim is null;
create index ausencias_inicio on ausencias (inicio);

-- "Ciente" de cada gestor (cada um fecha o alerta na própria tela).
create table ausencia_cientes (
  ausencia_id integer not null references ausencias(id) on delete cascade,
  usuario_id integer not null references usuarios(id),
  em timestamptz not null,
  primary key (ausencia_id, usuario_id)
);
