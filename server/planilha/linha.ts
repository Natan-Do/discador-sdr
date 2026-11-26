import { formatarTelefone } from '../dominio/telefone.js';
import type { EstadoLead } from '../dominio/fila.js';

export const CABECALHO = [
  'ID lead', 'Unidade', 'Telefone', 'Telefone formatado', 'Nome', 'Origem', 'Entrada', 'Status', 'Motivo',
  'Observação', 'Tentativas', 'Última ligação', 'Tempo falado total', 'SDR', 'Data da avaliação', 'Atualizado em',
];

/** Tudo que a linha da planilha precisa de um lead, já resolvido (nomes em vez de ids). */
export interface LinhaLead {
  id: number;
  unidade: string;
  telefone: string | null;
  nome: string | null;
  origem: 'formulario' | 'anuncio' | 'avulso' | 'recebida';
  entradaEm: Date;
  estado: EstadoLead;
  motivo: string | null;
  observacao: string | null;
  tentativas: number;
  ultimaLigacaoEm: Date | null;
  tempoFaladoSeg: number;
  sdr: string | null;
  dataAvaliacao: Date | null;
  atualizadoEm: Date;
}

const ORIGEM: Record<LinhaLead['origem'], string> = {
  formulario: 'Formulário',
  anuncio: 'Anúncio',
  avulso: 'Avulso',
  recebida: 'Ligação recebida',
};

const STATUS: Record<EstadoLead, string> = {
  novo: 'Em contato',
  em_contato: 'Em contato',
  aguardando_retorno: 'Aguardando retorno',
  marcou: 'Marcou',
  perdido: 'Perdido',
};

const FORMATO_DATA = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** dd/mm/aaaa hh:mm em São Paulo. */
export function formatarDataHora(d: Date): string {
  const p: Record<string, string> = {};
  for (const parte of FORMATO_DATA.formatToParts(d)) p[parte.type] = parte.value;
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

/** h:mm:ss (horas sem zero à esquerda). */
export function formatarDuracao(segundos: number): string {
  const t = Math.max(0, Math.round(segundos));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** As 16 colunas de `CABECALHO`, todas como texto (a escrita é RAW). Nulo vira texto vazio. */
export function montarLinha(l: LinhaLead): string[] {
  const digitos = (l.telefone ?? '').replace(/\D/g, '');
  const data = (d: Date | null) => (d ? formatarDataHora(d) : '');
  return [
    String(l.id),
    l.unidade,
    digitos,
    digitos ? formatarTelefone(digitos) : '',
    l.nome ?? '',
    ORIGEM[l.origem] ?? l.origem,
    data(l.entradaEm),
    STATUS[l.estado] ?? l.estado,
    l.motivo ?? '',
    l.observacao ?? '',
    String(l.tentativas),
    data(l.ultimaLigacaoEm),
    formatarDuracao(l.tempoFaladoSeg),
    l.sdr ?? '',
    data(l.dataAvaliacao),
    data(l.atualizadoEm),
  ];
}
