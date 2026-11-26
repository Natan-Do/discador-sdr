import { describe, expect, it } from 'vitest';
import { MAX_NAO_ATENDIDAS, liberacao, ordenarLiberados, proximaAutomatica, type ItemAutomatica } from '../server/dominio/automatica.js';
import { HORARIO_PADRAO } from '../server/dominio/horario.js';

// Quarta 25/11/2026. Horários em UTC; São Paulo = UTC-3.
const z = (hm: string, dia = '25') => new Date(`2026-11-${dia}T${hm}:00Z`);
const agora = z('15:00'); // 12:00 em São Paulo
const item = (p: Partial<ItemAutomatica> = {}): ItemAutomatica => ({
  id: 1, estado: 'novo', entradaEm: z('12:00'), ultimaMensagemEm: z('12:00'), proximoContato: null,
  travadoPor: null, retornoAgendado: false, tentativas: 0, naoAtendidas: 0, temTelefone: true, duplicado: false,
  retornoRecebidaEm: null, autoAdiadoAte: null, autoDesligado: false, ...p,
});
const novo = (p: Partial<ItemAutomatica> = {}) => item(p);
const retorno = (p: Partial<ItemAutomatica> = {}) =>
  item({ estado: 'aguardando_retorno', retornoAgendado: true, proximoContato: z('14:00'), tentativas: 1, ...p });
const tentativa = (p: Partial<ItemAutomatica> = {}) =>
  item({ estado: 'em_contato', proximoContato: z('14:30'), tentativas: 2, naoAtendidas: 1, ...p });

const lib = (i: ItemAutomatica) => liberacao(i, MAX_NAO_ATENDIDAS, HORARIO_PADRAO);
const proxima = (itens: ItemAutomatica[], quando = agora) => proximaAutomatica(itens, quando, MAX_NAO_ATENDIDAS, HORARIO_PADRAO);
const liberados = (itens: ItemAutomatica[], quando = agora) => ordenarLiberados(itens, quando, MAX_NAO_ATENDIDAS, HORARIO_PADRAO);

describe('liberacao', () => {
  it('lead novo é liberado 5 minutos depois da mensagem', () => {
    expect(lib(novo({ ultimaMensagemEm: z('14:57') }))).toEqual({ tipo: 'novo', liberadoEm: z('15:02') });
  });

  it('lead avulso (nunca mandou mensagem) não é discado sozinho', () => {
    expect(lib(novo({ ultimaMensagemEm: null }))).toBeNull();
  });

  it('liberação fora do horário vai para a próxima abertura', () => {
    // Sábado 12:58 em São Paulo + 5 min passa das 13:00 -> segunda 08:00.
    expect(lib(novo({ ultimaMensagemEm: z('15:58', '28') }))).toEqual({ tipo: 'novo', liberadoEm: z('11:00', '30') });
  });

  it('nova tentativa sai no próximo contato enquanto está abaixo do limite', () => {
    expect(lib(tentativa())).toEqual({ tipo: 'tentativa', liberadoEm: z('14:30') });
  });

  it('nova tentativa para depois da 4ª ligação seguida sem resposta (o total de ligações não importa)', () => {
    expect(MAX_NAO_ATENDIDAS).toBe(4);
    expect(lib(tentativa({ naoAtendidas: 3, tentativas: 7 }))).toEqual({ tipo: 'tentativa', liberadoEm: z('14:30') });
    expect(lib(tentativa({ naoAtendidas: 4, tentativas: 4 }))).toBeNull();
  });

  it('retorno agendado ignora o limite de tentativas', () => {
    expect(lib(retorno({ tentativas: 5 }))).toEqual({ tipo: 'retorno', liberadoEm: z('14:00') });
  });

  it('sem próximo contato não há retorno nem nova tentativa', () => {
    expect(lib(retorno({ proximoContato: null }))).toBeNull();
    expect(lib(tentativa({ proximoContato: null }))).toBeNull();
  });

  it('chamada perdida ignora o limite de tentativas e o desligamento', () => {
    expect(lib(tentativa({ tentativas: 5, naoAtendidas: 4, autoDesligado: true, retornoRecebidaEm: z('14:59') })))
      .toEqual({ tipo: 'recebida', liberadoEm: z('14:59') });
  });

  it('lead desligado da discagem automática não é liberado', () => {
    expect(lib(retorno({ autoDesligado: true }))).toBeNull();
  });

  it('adiamento por falha empurra a liberação', () => {
    expect(lib(retorno({ autoAdiadoAte: z('15:05') }))).toEqual({ tipo: 'retorno', liberadoEm: z('15:05') });
  });

  it('adiamento por falha também vale para a chamada perdida', () => {
    expect(lib(retorno({ retornoRecebidaEm: z('14:59'), autoAdiadoAte: z('15:05') })))
      .toEqual({ tipo: 'recebida', liberadoEm: z('15:05') });
  });

  it('adiamento já vencido não antecipa a liberação', () => {
    expect(lib(retorno({ autoAdiadoAte: z('13:00') }))).toEqual({ tipo: 'retorno', liberadoEm: z('14:00') });
  });

  it.each<[string, Partial<ItemAutomatica>]>([
    ['travado por um usuário', { travadoPor: 1 }],
    ['travado por outro usuário', { travadoPor: 2 }],
    ['sem telefone', { temTelefone: false }],
    ['duplicado', { duplicado: true }],
    ['que marcou', { estado: 'marcou' }],
    ['perdido', { estado: 'perdido' }],
  ])('lead %s nunca é liberado, nem com chamada perdida', (_caso, p) => {
    expect(lib(retorno(p))).toBeNull();
    expect(lib(retorno({ ...p, retornoRecebidaEm: z('14:59') }))).toBeNull();
  });
});

describe('proximaAutomatica e ordenarLiberados', () => {
  it('antes da hora devolve o lead com a liberação futura e não o conta como liberado', () => {
    const itens = [novo({ id: 7, ultimaMensagemEm: z('14:57') })];
    expect(proxima(itens)).toEqual({ id: 7, tipo: 'novo', liberadoEm: z('15:02') });
    expect(liberados(itens)).toEqual([]);
  });

  it('na hora exata o lead está liberado', () => {
    const itens = [novo({ id: 7, ultimaMensagemEm: z('14:57') })];
    expect(proxima(itens, z('15:02'))).toEqual({ id: 7, tipo: 'novo', liberadoEm: z('15:02') });
    expect(liberados(itens, z('15:02'))).toEqual([7]);
  });

  const fila = [
    tentativa({ id: 5, proximoContato: z('14:00') }),
    novo({ id: 3, ultimaMensagemEm: z('10:00') }),
    retorno({ id: 2, proximoContato: z('13:00') }),
    novo({ id: 4, ultimaMensagemEm: z('10:05') }),
    retorno({ id: 6, proximoContato: z('14:45'), retornoRecebidaEm: z('14:59') }),
  ];

  it('ordena chamada perdida, retorno, novos (mais recente primeiro) e tentativa', () => {
    expect(liberados(fila)).toEqual([6, 2, 4, 3, 5]);
    expect(proxima(fila)).toEqual({ id: 6, tipo: 'recebida', liberadoEm: z('14:59') });
  });

  it('entre chamadas perdidas vai primeiro a liberada há mais tempo', () => {
    const itens = [
      novo({ id: 1, retornoRecebidaEm: z('14:50') }),
      novo({ id: 2, retornoRecebidaEm: z('14:40') }),
    ];
    expect(liberados(itens)).toEqual([2, 1]);
  });

  it('liberado passa à frente de quem tem prioridade maior mas ainda não venceu', () => {
    const itens = [
      novo({ id: 1, retornoRecebidaEm: z('15:01') }),
      tentativa({ id: 2 }),
    ];
    expect(proxima(itens)).toEqual({ id: 2, tipo: 'tentativa', liberadoEm: z('14:30') });
  });

  it('sem liberado devolve o de liberação mais próxima', () => {
    const itens = [
      retorno({ id: 1, proximoContato: z('17:00') }),
      novo({ id: 2, ultimaMensagemEm: z('14:58') }),
      tentativa({ id: 3, proximoContato: z('16:00') }),
    ];
    expect(proxima(itens)).toEqual({ id: 2, tipo: 'novo', liberadoEm: z('15:03') });
  });

  it('sem ninguém elegível devolve null', () => {
    expect(proxima([])).toBeNull();
    expect(proxima([novo({ ultimaMensagemEm: null }), tentativa({ id: 2, naoAtendidas: 4 })])).toBeNull();
  });
});

describe('desempate (tipo, data base e id), sem depender da ordem de entrada', () => {
  const nasDuasOrdens = (itens: ItemAutomatica[], quando = agora) => {
    const a = liberados(itens, quando);
    expect(liberados([...itens].reverse(), quando)).toEqual(a);
    return a;
  };

  it('retornos e tentativas no mesmo horário: menor id primeiro', () => {
    expect(nasDuasOrdens([retorno({ id: 9 }), retorno({ id: 4 }), tentativa({ id: 8 }), tentativa({ id: 3 })])).toEqual([4, 9, 3, 8]);
  });

  it('novos com a mesma mensagem: menor id primeiro', () => {
    expect(nasDuasOrdens([novo({ id: 7, ultimaMensagemEm: z('10:00') }), novo({ id: 2, ultimaMensagemEm: z('10:00') })]))
      .toEqual([2, 7]);
  });

  it('chamadas perdidas liberadas no mesmo instante: a mais antiga e depois o menor id', () => {
    // Adiamento igual nos três: a liberação empata; desempata a chamada (base) e depois o id.
    const p = { autoAdiadoAte: z('14:55') };
    expect(nasDuasOrdens([
      novo({ id: 5, retornoRecebidaEm: z('14:50'), ...p }),
      novo({ id: 8, retornoRecebidaEm: z('14:40'), ...p }),
      novo({ id: 3, retornoRecebidaEm: z('14:50'), ...p }),
    ])).toEqual([8, 3, 5]);
  });

  it('liberação futura empatada: tipo, depois data base, depois id', () => {
    const p = { autoAdiadoAte: z('16:00') };
    const itens = [
      tentativa({ id: 1, ...p }),
      novo({ id: 2, ultimaMensagemEm: z('14:50'), ...p }),
      retorno({ id: 6, proximoContato: z('14:10'), ...p }),
      retorno({ id: 5, proximoContato: z('14:20'), ...p }),
      retorno({ id: 4, proximoContato: z('14:10'), ...p }),
    ];
    expect(proxima(itens)).toEqual({ id: 4, tipo: 'retorno', liberadoEm: z('16:00') });
    expect(proxima([...itens].reverse())).toEqual({ id: 4, tipo: 'retorno', liberadoEm: z('16:00') });
    expect(proxima(itens.filter((i) => i.estado !== 'aguardando_retorno'))).toEqual({ id: 2, tipo: 'novo', liberadoEm: z('16:00') });
  });

  it('o retorno agendado vem do estado, não da flag do chamador', () => {
    const itens = [
      tentativa({ id: 1, proximoContato: z('13:00'), retornoAgendado: true }),
      novo({ id: 2, ultimaMensagemEm: z('10:00') }),
      retorno({ id: 3, proximoContato: z('14:00'), retornoAgendado: false }),
    ];
    expect(nasDuasOrdens(itens)).toEqual([3, 2, 1]);
    expect(proxima(itens)).toEqual({ id: 3, tipo: 'retorno', liberadoEm: z('14:00') });
  });
});

describe('horário de funcionamento', () => {
  it('retorno agendado para domingo sai na segunda às 08:00', () => {
    // Domingo 29/11 10:00 em São Paulo.
    expect(lib(retorno({ proximoContato: z('13:00', '29') }))).toEqual({ tipo: 'retorno', liberadoEm: z('11:00', '30') });
  });

  it('retorno agendado depois do fechamento sai na abertura do dia seguinte', () => {
    // Quarta 20:30 em São Paulo -> quinta 08:00.
    expect(lib(retorno({ proximoContato: z('23:30') }))).toEqual({ tipo: 'retorno', liberadoEm: z('11:00', '26') });
  });

  it('base exatamente no fechamento (exclusivo) vai para a próxima abertura', () => {
    expect(lib(retorno({ proximoContato: z('23:00') }))).toEqual({ tipo: 'retorno', liberadoEm: z('11:00', '26') });
    // Mensagem às 19:55: 5 min depois é 20:00 em ponto.
    expect(lib(novo({ ultimaMensagemEm: z('22:55') }))).toEqual({ tipo: 'novo', liberadoEm: z('11:00', '26') });
    // Sábado fecha às 13:00.
    expect(lib(tentativa({ proximoContato: z('16:00', '28') }))).toEqual({ tipo: 'tentativa', liberadoEm: z('11:00', '30') });
    // Um minuto antes ainda está dentro.
    expect(lib(retorno({ proximoContato: z('22:59') }))).toEqual({ tipo: 'retorno', liberadoEm: z('22:59') });
  });

  it('adiamento por falha que passa do fechamento vai para a próxima abertura', () => {
    // Retorno às 19:50, falha adia para 20:05 -> quinta 08:00.
    expect(lib(retorno({ proximoContato: z('22:50'), autoAdiadoAte: z('23:05') })))
      .toEqual({ tipo: 'retorno', liberadoEm: z('11:00', '26') });
  });

  it('chamadas perdidas de madrugada saem na abertura, à frente do retorno da mesma hora, a mais antiga primeiro', () => {
    const itens = [
      retorno({ id: 1, proximoContato: z('01:00', '26') }), // quarta 22:00 -> quinta 08:00
      novo({ id: 2, retornoRecebidaEm: z('05:30', '26') }), // quinta 02:30
      novo({ id: 9, retornoRecebidaEm: z('05:00', '26') }), // quinta 02:00
      novo({ id: 4, retornoRecebidaEm: z('05:00', '26') }),
    ];
    for (const i of itens.slice(1)) expect(lib(i)).toEqual({ tipo: 'recebida', liberadoEm: z('11:00', '26') });
    // De madrugada: ninguém liberado; o próximo é a chamada mais antiga (desempate pelo id).
    expect(proxima(itens, z('06:00', '26'))).toEqual({ id: 4, tipo: 'recebida', liberadoEm: z('11:00', '26') });
    expect(liberados(itens, z('06:00', '26'))).toEqual([]);
    // Na abertura.
    expect(liberados(itens, z('11:00', '26'))).toEqual([4, 9, 2, 1]);
    expect(liberados([...itens].reverse(), z('11:00', '26'))).toEqual([4, 9, 2, 1]);
  });
});
