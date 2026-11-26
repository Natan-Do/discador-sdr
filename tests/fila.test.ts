import { describe, expect, it } from 'vitest';
import { ordenarFila, type ItemFila } from '../server/dominio/fila.js';

const t = (hm: string) => new Date(`2026-11-23T${hm}:00-03:00`);
const item = (p: Partial<ItemFila> & { id: number }): ItemFila => ({
  estado: 'novo', entradaEm: t('09:00'), ultimaMensagemEm: t('09:00'), proximoContato: null,
  travadoPor: null, retornoAgendado: false, ...p,
});

const itens: ItemFila[] = [
  item({ id: 1, estado: 'aguardando_retorno', retornoAgendado: true, proximoContato: t('13:00') }),
  item({ id: 2, estado: 'aguardando_retorno', retornoAgendado: true, proximoContato: t('16:00') }),
  item({ id: 3, ultimaMensagemEm: t('10:00') }),
  item({ id: 4, ultimaMensagemEm: t('10:05') }),
  item({ id: 5, estado: 'em_contato', proximoContato: t('12:00') }),
  item({ id: 6, ultimaMensagemEm: t('11:00'), travadoPor: 2 }),
  item({ id: 7, estado: 'marcou' }),
  item({ id: 8, estado: 'perdido' }),
];

describe('ordenarFila', () => {
  it('ordena retornos, novos e tentativas; exclui travados por outro, futuros e finais', () => {
    expect(ordenarFila(itens, t('14:00'), 1).map((i) => i.id)).toEqual([1, 4, 3, 5]);
  });
  it('mostra o item travado para quem o travou', () => {
    expect(ordenarFila(itens, t('14:00'), 2).map((i) => i.id)).toEqual([1, 6, 4, 3, 5]);
  });
});
