-- Perfil: foto do usuário (guardada no banco, servida só a quem pode ver) e o número do WhatsApp da unidade.

-- Uma foto por usuário; `tipo` vem da assinatura dos bytes (PNG, JPEG ou WebP; nunca SVG).
create table usuario_fotos (
  usuario_id integer primary key references usuarios(id) on delete cascade,
  tipo text not null check (tipo in ('image/png','image/jpeg','image/webp')),
  dados bytea not null,
  atualizada_em timestamptz not null
);

-- Último número visto na sessão aberta do motor (dígitos com DDI); mantido quando o número cai.
alter table unidades add column wa_numero text;
