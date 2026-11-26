-- Controle dos avisos do agendador (sobrevive a reinícios).
-- `alerta_parado_em`: quando o lead novo parado foi avisado (uma vez); limpo quando ele sai de `novo`.
alter table leads add column alerta_parado_em timestamptz null;
-- `wa_conectado`: último estado conhecido do número da unidade (aviso só na queda true -> false).
alter table unidades add column wa_conectado boolean null;
