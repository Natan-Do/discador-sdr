-- Novas tentativas escalonadas para quem não atende (30 min, 1 h 30 e 2 h entre tentativas seguidas).
-- `nao_atendidas`: ligações seguidas sem resposta ("Não atendeu", "Caixa postal/ocupado"); conversa, retorno
-- agendado e chamada perdida do lead zeram. Com 4, o lead sai da discagem automática (fica na fila manual).
alter table leads add column nao_atendidas integer not null default 0;
-- Contagem do lead antes do resultado desta ligação (a correção do gestor recalcula a partir dela).
alter table ligacoes add column nao_atendidas_antes integer;

-- Leads abertos de antes: a sequência atual, contada do histórico (o próximo contato de cada um não muda).
update leads l set nao_atendidas = s.n
  from (
    select g.lead_id, count(*)::int as n
      from ligacoes g join motivos m on m.id = g.motivo_id
     where g.resultado_em is not null and m.efeito = 'reagendar'
       and g.id > coalesce((
         select max(g2.id) from ligacoes g2 join motivos m2 on m2.id = g2.motivo_id
          where g2.lead_id = g.lead_id and g2.resultado_em is not null and m2.efeito <> 'reagendar'), 0)
     group by g.lead_id) s
 where s.lead_id = l.id and l.estado not in ('marcou', 'perdido');

insert into config (chave, valor) values
  ('nova_tentativa_1_min', '30'), ('nova_tentativa_2_min', '90'), ('nova_tentativa_3_min', '120')
on conflict (chave) do nothing;
delete from config where chave = 'reagendar_min';
