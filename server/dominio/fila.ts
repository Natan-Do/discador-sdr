/** Ordem da fila de ligações do SDR. */

export type EstadoLead = 'novo' | 'em_contato' | 'aguardando_retorno' | 'marcou' | 'perdido';

export type ItemFila = {
  id: number;
  estado: EstadoLead;
  entradaEm: Date;
  ultimaMensagemEm: Date;
  proximoContato: Date | null;
  travadoPor: number | null;
  retornoAgendado: boolean;
};

const ms = (d: Date | null) => (d ? d.getTime() : 0);

/**
 * Exclui marcou/perdido, travados por outro usuário e itens com proximoContato no futuro.
 * Ordem: (1) retornos agendados vencidos, (2) novos (mais recentes primeiro), (3) tentativas automáticas vencidas.
 */
export function ordenarFila(itens: ItemFila[], agora: Date, usuarioId: number): ItemFila[] {
  const visiveis = itens.filter(
    (i) =>
      i.estado !== 'marcou' &&
      i.estado !== 'perdido' &&
      (i.travadoPor === null || i.travadoPor === usuarioId) &&
      (i.proximoContato === null || i.proximoContato <= agora),
  );
  const retornos = visiveis.filter((i) => i.retornoAgendado && i.proximoContato !== null);
  const novos = visiveis.filter((i) => !(i.retornoAgendado && i.proximoContato !== null) && i.estado === 'novo');
  const tentativas = visiveis.filter((i) => !retornos.includes(i) && !novos.includes(i));
  return [
    ...retornos.sort((a, b) => ms(a.proximoContato) - ms(b.proximoContato)),
    ...novos.sort((a, b) => ms(b.ultimaMensagemEm) - ms(a.ultimaMensagemEm)),
    ...tentativas.sort((a, b) => ms(a.proximoContato) - ms(b.proximoContato)),
  ];
}
