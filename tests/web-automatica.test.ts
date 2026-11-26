import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  criarAbaAtendimento, criarAutomatica, criarAvisosPausa, desfechoDoErro, duracaoPausa, faltaMinSeg,modoBloqueio, opcoesPausa, telaLivre,
  type Desfecho, type EstadoAtendimento, type EstadoAutomatica, type SituacaoAutomatica,
} from '../web/src/automatica.js';

const SERVIDOR = Date.parse('2026-11-25T15:00:00.000Z');

/** Resposta de `GET /api/automatica`: `emMs` = quanto falta (pelo relógio do servidor) para o lead liberar. */
function situacao(p: { leadId?: number; emMs?: number; bloqueio?: SituacaoAutomatica['bloqueio']; vazio?: boolean } = {}): SituacaoAutomatica {
  return {
    agora: new Date(SERVIDOR).toISOString(),
    bloqueio: p.bloqueio ?? null,
    proxima: p.vazio ? null : {
      leadId: p.leadId ?? 1, nome: `Lead ${p.leadId ?? 1}`, telefoneFormatado: '(11) 90000-0000', tipo: 'novo',
      liberadoEm: new Date(SERVIDOR + (p.emMs ?? 0)).toISOString(),
    },
  };
}

function montar() {
  const t = {
    resposta: situacao(),
    desfecho: 'iniciada' as Desfecho,
    estado: { situacao: null, contagem: null, proxima: null } as EstadoAutomatica,
    consultas: 0,
    bipes: 0,
    disparos: [] as { leadId: number; nome: string }[],
    consultar: null as null | (() => Promise<SituacaoAutomatica>),
    disparar: null as null | (() => Promise<Desfecho>),
  };
  const auto = criarAutomatica({
    consultar: () => {
      t.consultas++;
      return t.consultar ? t.consultar() : Promise.resolve(t.resposta);
    },
    disparar: (leadId, nome) => {
      t.disparos.push({ leadId, nome });
      return t.disparar ? t.disparar() : Promise.resolve(t.desfecho);
    },
    bipe: () => void t.bipes++,
    aoMudar: (e) => (t.estado = e),
  });
  return { t, auto };
}

const passar = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Liga a automática (iniciada e livre) e deixa a primeira consulta responder. */
async function comecar(auto: ReturnType<typeof montar>['auto']) {
  auto.configurar({ ativo: true, livre: true });
  await passar(300);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('contagem da ligação automática', () => {
  it('conta 10 → 0 com um bipe por segundo e dispara uma vez, com o nome do lead', async () => {
    const { t, auto } = montar();
    t.disparar = () => new Promise(() => undefined);
    await comecar(auto);
    expect(t.estado.contagem).toBe(10);
    expect(t.estado.proxima?.leadId).toBe(1);
    expect(t.bipes).toBe(1);
    await passar(1000);
    expect(t.estado.contagem).toBe(9);
    await passar(8000);
    expect(t.estado.contagem).toBe(1);
    expect(t.disparos).toEqual([]);
    await passar(1000);
    expect(t.estado.contagem).toBe(0);
    expect(t.bipes).toBe(10);
    expect(t.disparos).toEqual([{ leadId: 1, nome: 'Lead 1' }]);
    await passar(60_000);
    expect(t.disparos).toHaveLength(1);
  });

  it('não consulta nem conta antes de ativar; não conta se não está livre ou se há bloqueio', async () => {
    const { t, auto } = montar();
    await passar(60_000);
    expect(t.consultas).toBe(0);
    auto.configurar({ ativo: true, livre: false });
    await passar(300);
    expect(t.consultas).toBe(1);
    expect(t.estado.contagem).toBeNull();
    t.resposta = situacao({ bloqueio: 'whatsapp' });
    auto.configurar({ ativo: true, livre: true });
    await passar(300);
    expect(t.estado.contagem).toBeNull();
    expect(t.estado.situacao?.bloqueio).toBe('whatsapp');
  });

  it('usa o relógio do servidor: com o computador 2 min adiantado, só conta quando faltar zero no servidor', async () => {
    vi.setSystemTime(SERVIDOR + 120_000);
    const { t, auto } = montar();
    t.resposta = situacao({ emMs: 20_000 });
    await comecar(auto);
    expect(t.estado.contagem).toBeNull();
    const antes = t.consultas;
    await passar(19_000);
    expect(t.consultas).toBe(antes);
    expect(t.estado.contagem).toBeNull();
    t.resposta = situacao({ emMs: 0 });
    await passar(1500);
    expect(t.consultas).toBe(antes + 1);
    expect(t.estado.contagem).toBeGreaterThanOrEqual(9);
  });

  it('consulta de novo a cada 30 s', async () => {
    const { t, auto } = montar();
    t.resposta = situacao({ vazio: true });
    await comecar(auto);
    expect(t.consultas).toBe(1);
    await passar(60_000);
    expect(t.consultas).toBe(3);
  });

  it('a mesma resposta no meio da contagem não reinicia', async () => {
    const { t, auto } = montar();
    await comecar(auto);
    await passar(4000);
    auto.evento('fila');
    await passar(300);
    expect(t.estado.contagem).toBe(6);
  });

  it('bloqueio na resposta nova cancela; quando some, recomeça do 10', async () => {
    const { t, auto } = montar();
    await comecar(auto);
    await passar(4000);
    t.resposta = situacao({ bloqueio: 'pausado' });
    auto.evento('atendimento');
    await passar(300);
    expect(t.estado.contagem).toBeNull();
    t.resposta = situacao();
    auto.evento('atendimento');
    await passar(300);
    expect(t.estado.contagem).toBe(10);
    expect(t.disparos).toEqual([]);
  });

  it('outro lead na resposta nova: recomeça do 10 para ele', async () => {
    const { t, auto } = montar();
    await comecar(auto);
    await passar(4000);
    t.resposta = situacao({ leadId: 2 });
    auto.evento('fila');
    await passar(300);
    expect(t.estado.contagem).toBe(10);
    expect(t.estado.proxima?.leadId).toBe(2);
  });

  it('ligação recebida cancela na hora e descarta a resposta pedida antes dela', async () => {
    const { t, auto } = montar();
    await comecar(auto);
    let responder!: (s: SituacaoAutomatica) => void;
    t.consultar = () => new Promise((ok) => (responder = ok));
    auto.evento('fila');
    await passar(300);
    const velha = responder;
    auto.evento('recebida');
    expect(t.estado.contagem).toBeNull();
    velha(situacao());
    await passar(0);
    expect(t.estado.contagem).toBeNull();
    t.consultar = null;
    t.resposta = situacao({ bloqueio: 'tocando' });
    await passar(20_000);
    expect(t.estado.contagem).toBeNull();
    expect(t.disparos).toEqual([]);
  });

  it('queda do tempo real cancela e só volta a contar depois de reconectar', async () => {
    const { t, auto } = montar();
    await comecar(auto);
    auto.evento('caiu');
    expect(t.estado.contagem).toBeNull();
    await passar(65_000);
    expect(t.estado.contagem).toBeNull();
    auto.evento('aberto');
    await passar(300);
    expect(t.estado.contagem).toBe(10);
  });

  it('deixar de estar livre cancela; voltar a estar livre só conta com resposta nova', async () => {
    const { t, auto } = montar();
    await comecar(auto);
    auto.configurar({ ativo: true, livre: false });
    expect(t.estado.contagem).toBeNull();
    await passar(20_000);
    expect(t.disparos).toEqual([]);
    t.resposta = situacao({ leadId: 7 });
    auto.configurar({ ativo: true, livre: true });
    expect(t.estado.contagem).toBeNull();
    await passar(300);
    expect(t.estado.proxima?.leadId).toBe(7);
    expect(t.estado.contagem).toBe(10);
  });

  it('desativar limpa a situação e para as consultas', async () => {
    const { t, auto } = montar();
    await comecar(auto);
    auto.configurar({ ativo: false, livre: false });
    expect(t.estado).toEqual({ situacao: null, contagem: null, proxima: null });
    const antes = t.consultas;
    await passar(120_000);
    expect(t.consultas).toBe(antes);
    expect(t.disparos).toEqual([]);
  });

  it('erro na consulta não conta e a próxima consulta periódica retoma', async () => {
    const { t, auto } = montar();
    t.consultar = () => Promise.reject(new Error('sem rede'));
    await comecar(auto);
    expect(t.estado.contagem).toBeNull();
    t.consultar = null;
    await passar(30_500);
    expect(t.estado.contagem).not.toBeNull();
  });

  it('enquanto o pedido de ligação está em voo não começa outra contagem; recebida fecha o aviso', async () => {
    const { t, auto } = montar();
    let resolver!: (d: Desfecho) => void;
    t.disparar = () => new Promise((ok) => (resolver = ok));
    await comecar(auto);
    await passar(10_000);
    auto.configurar({ ativo: true, livre: false }); // a tela fica ocupada com o pedido
    expect(t.estado.contagem).toBe(0);
    auto.evento('recebida');
    expect(t.estado.contagem).toBeNull();
    auto.configurar({ ativo: true, livre: true });
    await passar(40_000);
    expect(t.disparos).toHaveLength(1);
    expect(t.estado.contagem).toBeNull();
    resolver('iniciada');
    await passar(300);
    expect(t.estado.contagem).toBe(10);
  });
});

describe('depois de um início que não deu certo', () => {
  it('falha: espera 60 s antes de pedir a situação e contar de novo, mesmo com eventos e outro lead', async () => {
    const { t, auto } = montar();
    t.desfecho = 'falhou';
    await comecar(auto);
    await passar(10_000);
    expect(t.disparos).toHaveLength(1);
    expect(t.estado.contagem).toBeNull();
    t.resposta = situacao({ leadId: 2 });
    const antes = t.consultas;
    auto.evento('fila');
    auto.evento('aberto');
    auto.configurar({ ativo: true, livre: false });
    auto.configurar({ ativo: true, livre: true });
    await passar(59_000);
    expect(t.consultas).toBe(antes);
    expect(t.estado.contagem).toBeNull();
    await passar(1500);
    expect(t.consultas).toBe(antes + 1);
    expect(t.estado.proxima?.leadId).toBe(2);
    expect(t.estado.contagem).toBe(10);
  });

  it('pedido que lança conta como falha', async () => {
    const { t, auto } = montar();
    t.disparar = () => Promise.reject(new Error('x'));
    await comecar(auto);
    await passar(10_000 + 59_000);
    expect(t.disparos).toHaveLength(1);
    expect(t.estado.contagem).toBeNull();
  });

  it('recusa e o servidor segue propondo o mesmo lead: só conta de novo para ele depois de 60 s', async () => {
    const { t, auto } = montar();
    t.desfecho = 'recusada';
    await comecar(auto);
    await passar(10_000 + 300);
    expect(t.consultas).toBe(2); // pergunta de novo na hora
    expect(t.estado.contagem).toBeNull();
    auto.evento('fila');
    await passar(58_000);
    expect(t.estado.contagem).toBeNull();
    expect(t.disparos).toHaveLength(1);
    await passar(3000);
    expect(t.estado.contagem).not.toBeNull();
  });

  it('recusa e a fila mudou: conta para o novo próximo na hora; o recusado segue retido', async () => {
    const { t, auto } = montar();
    t.disparar = () => {
      t.resposta = situacao({ leadId: 2 });
      return Promise.resolve('recusada' as const);
    };
    await comecar(auto);
    await passar(10_000 + 300);
    expect(t.estado.proxima?.leadId).toBe(2);
    expect(t.estado.contagem).toBe(10);
  });

  it('recusa por bloqueio que o servidor confirma: quando some, conta sem esperar', async () => {
    const { t, auto } = montar();
    t.disparar = () => {
      t.resposta = situacao({ bloqueio: 'tocando' });
      return Promise.resolve('recusada' as const);
    };
    await comecar(auto);
    await passar(10_000 + 300);
    expect(t.estado.contagem).toBeNull();
    t.disparar = null;
    t.resposta = situacao();
    auto.evento('recebida-encerrada');
    await passar(300);
    expect(t.estado.contagem).toBe(10);
  });

  it('classifica a resposta do POST', () => {
    expect(desfechoDoErro(422, { semWhatsapp: true, ligacaoId: 5 })).toBe('sem_whatsapp');
    expect(desfechoDoErro(409, { automatica: 'nao_liberado' })).toBe('recusada');
    expect(desfechoDoErro(409, { automatica: 'pausado' })).toBe('recusada');
    expect(desfechoDoErro(409, { pendente: 3 })).toBe('recusada');
    // 409/429 do motor, 5xx, sem conexão, sessão sumida: falha (mostra o erro e espera).
    for (const [s, c] of [[409, {}], [429, {}], [502, {}], [500, {}], [0, {}], [404, {}], [422, { semWhatsapp: true }]] as const) {
      expect(desfechoDoErro(s, c)).toBe('falhou');
    }
  });
});

describe('começar atendimento nesta aba', () => {
  const PAUSA = {
    id: 1, motivo: 'almoco', motivoTexto: 'Almoço', inicio: '2026-11-25T15:00:00.000Z', limiteEm: null, segundosRestantes: null, liberada: false,
  };

  function aba() {
    const t = {
      servidor: { iniciado: false, pausa: null, saldo: null } as EstadoAtendimento,
      estado: { iniciado: false, pausa: null, saldo: null } as EstadoAtendimento,
      comecos: 0,
      microfone: () => Promise.resolve(),
      buscar: null as null | (() => Promise<EstadoAtendimento>),
    };
    const a = criarAbaAtendimento({
      buscar: () => (t.buscar ? t.buscar() : Promise.resolve(t.servidor)),
      pedirMicrofone: () => t.microfone(),
      comecar: () => {
        t.comecos++;
        t.servidor = { ...t.servidor, iniciado: true };
        return Promise.resolve(t.servidor);
      },
      aoMudar: (e) => (t.estado = e),
    });
    return { t, a };
  }

  it('iniciado no servidor não vale para a aba que não clicou (recarregar exige novo clique)', async () => {
    const { t, a } = aba();
    t.servidor = { iniciado: true, pausa: PAUSA, saldo: null };
    await a.atualizar();
    expect(t.estado).toEqual({ iniciado: false, pausa: PAUSA, saldo: null, microfoneNegado: false });
    a.receber({ iniciado: true, pausa: null, saldo: null });
    expect(t.estado).toEqual({ iniciado: false, pausa: null, saldo: null, microfoneNegado: false });
  });

  it('o clique pede o microfone e só então começa', async () => {
    const { t, a } = aba();
    await a.comecar();
    expect(t.estado.iniciado).toBe(true);
    expect(t.comecos).toBe(1);
  });

  it('microfone negado: não chama o servidor e continua sem atendimento', async () => {
    const { t, a } = aba();
    t.microfone = () => Promise.reject(new Error('Libere o microfone no navegador'));
    await expect(a.comecar()).rejects.toThrow('Libere o microfone no navegador');
    expect(t.comecos).toBe(0);
    expect(t.estado.iniciado).toBe(false);
  });

  it('reconectou e o servidor não tem o atendimento: volta ao botão', async () => {
    const { t, a } = aba();
    await a.comecar();
    t.servidor = { iniciado: false, pausa: null, saldo: null };
    await a.atualizar();
    expect(t.estado.iniciado).toBe(false);
    // E não volta sozinho se outra aba começar.
    a.receber({ iniciado: true, pausa: null, saldo: null });
    expect(t.estado.iniciado).toBe(false);
  });

  it('consulta pedida antes do clique e respondida depois não desfaz o começo', async () => {
    const { t, a } = aba();
    let responder!: (e: EstadoAtendimento) => void;
    t.buscar = () => new Promise((ok) => (responder = ok));
    const velha = a.atualizar();
    await a.comecar();
    responder({ iniciado: false, pausa: null, saldo: null });
    await velha;
    expect(t.estado.iniciado).toBe(true);
  });

  it('perder (bloqueio sem_atendimento, microfone retirado) volta ao botão e mantém a pausa', async () => {
    const { t, a } = aba();
    await a.comecar();
    a.receber({ iniciado: true, pausa: PAUSA, saldo: null });
    a.perder();
    expect(t.estado).toEqual({ iniciado: false, pausa: PAUSA, saldo: null, microfoneNegado: false });
  });
});


describe('atendimento começa no login; sem gesto, tela de bloqueio', () => {
  function aba(microfone: () => Promise<void> = () => Promise.resolve()) {
    const t = { estado: null as null | (EstadoAtendimento & { microfoneNegado: boolean }), comecos: 0, microfone };
    const a = criarAbaAtendimento({
      buscar: () => Promise.resolve({ iniciado: false, pausa: null, saldo: null }),
      pedirMicrofone: () => t.microfone(),
      comecar: () => {
        t.comecos++;
        return Promise.resolve({ iniciado: true, pausa: null, saldo: null });
      },
      aoMudar: (e) => (t.estado = e),
    });
    return { t, a };
  }

  it('microfone negado: fica sem atendimento e a tela sabe que foi o microfone; liberado, começa', async () => {
    const { t, a } = aba(() => Promise.reject(new Error('negado')));
    await expect(a.comecar()).rejects.toThrow();
    expect(t.estado).toMatchObject({ iniciado: false, microfoneNegado: true });
    expect(modoBloqueio(t.estado!, false)).toBe('microfone');
    t.microfone = () => Promise.resolve();
    await a.comecar();
    expect(t.estado).toMatchObject({ iniciado: true, microfoneNegado: false });
    expect(modoBloqueio(t.estado!, false)).toBe('nenhum');
  });

  it('microfone retirado depois: volta ao bloqueio explicando o microfone', async () => {
    const { t, a } = aba();
    await a.comecar();
    a.perder('microfone');
    expect(t.estado).toMatchObject({ iniciado: false, microfoneNegado: true });
    expect(modoBloqueio(t.estado!, false)).toBe('microfone');
  });

  it('modo da tela de bloqueio', () => {
    const e = (iniciado: boolean, microfoneNegado = false) => ({ iniciado, microfoneNegado });
    expect(modoBloqueio(e(true), false)).toBe('nenhum');
    expect(modoBloqueio(e(false), false)).toBe('continuar'); // recarregou, reconectou, serviço reiniciou
    expect(modoBloqueio(e(false), true)).toBe('iniciando'); // pedido em curso (o do login ou o do botão)
    expect(modoBloqueio(e(false, true), false)).toBe('microfone');
    expect(modoBloqueio(e(false, true), true)).toBe('iniciando');
  });
});
describe('telaLivre', () => {
  const livre = {
    iniciado: true, pausado: false, atendimentoOcupado: false, sabeLigacao: true, temLigacao: false, recebidas: 0,
    ocupado: false, semWhatsappAberto: false,
  };

  it('só com o atendimento iniciado e nada em curso', () => {
    expect(telaLivre(livre)).toBe(true);
    const impedimentos: Partial<typeof livre>[] = [
      { iniciado: false }, { pausado: true }, { atendimentoOcupado: true }, { sabeLigacao: false }, { temLigacao: true },
      { recebidas: 1 }, { ocupado: true },
    ];
    for (const p of impedimentos) expect(telaLivre({ ...livre, ...p }), JSON.stringify(p)).toBe(false);
  });

  it('o passo manual "sem WhatsApp? registrar" aberto segura a contagem', () => {
    expect(telaLivre({ ...livre, semWhatsappAberto: true })).toBe(false);
  });
});

describe('limite de pausa na tela', () => {
  function avisos() {
    const t = { avisos: 0, fins: 0 };
    const a = criarAvisosPausa({ aviso: () => t.avisos++, fim: () => t.fins++ });
    return { t, a };
  }

  it('avisa uma vez quando faltam 2 minutos e uma vez quando a pausa termina', () => {
    const { t, a } = avisos();
    a.atualizar({ id: 1, restanteMs: 25 * 60_000 });
    a.atualizar({ id: 1, restanteMs: 120_001 });
    expect(t).toEqual({ avisos: 0, fins: 0 });
    a.atualizar({ id: 1, restanteMs: 120_000 });
    a.atualizar({ id: 1, restanteMs: 60_000 });
    expect(t).toEqual({ avisos: 1, fins: 0 });
    a.atualizar({ id: 1, restanteMs: 0 });
    a.atualizar({ id: 1, restanteMs: -500 });
    expect(t).toEqual({ avisos: 1, fins: 1 });
    a.atualizar(null); // o servidor encerrou: o som do fim já tocou
    expect(t).toEqual({ avisos: 1, fins: 1 });
  });

  it('o servidor encerra um pouco antes da contagem da tela: o som do fim toca mesmo assim', () => {
    const { t, a } = avisos();
    a.atualizar({ id: 2, restanteMs: 3000 });
    a.atualizar(null);
    expect(t).toEqual({ avisos: 1, fins: 1 });
  });

  it('Voltar antes do fim não toca o som do fim; pausa sem limite não avisa', () => {
    const { t, a } = avisos();
    a.atualizar({ id: 3, restanteMs: 10 * 60_000 });
    a.atualizar(null);
    a.atualizar({ id: 4, restanteMs: null });
    a.atualizar(null);
    expect(t).toEqual({ avisos: 0, fins: 0 });
  });

  it('pausa nova avisa de novo', () => {
    const { t, a } = avisos();
    a.atualizar({ id: 5, restanteMs: 100_000 });
    a.atualizar({ id: 5, restanteMs: 0 });
    a.atualizar({ id: 6, restanteMs: 90_000 });
    a.atualizar({ id: 6, restanteMs: 0 });
    expect(t).toEqual({ avisos: 2, fins: 2 });
  });

  it('opções de pausa pelo saldo: motivo esgotado sai da lista e o código do gestor aparece', () => {
    const saldo = { almoco: 3600, banheiro: 1500, almocoMin: 60, banheiroMin: 25 };
    expect(opcoesPausa(saldo)).toEqual({ motivos: ['almoco', 'banheiro'], semPausa: false, codigo: false });
    expect(opcoesPausa({ ...saldo, banheiro: 0 })).toEqual({ motivos: ['almoco'], semPausa: false, codigo: true });
    expect(opcoesPausa({ ...saldo, almoco: 0 })).toEqual({ motivos: ['banheiro'], semPausa: false, codigo: true });
    expect(opcoesPausa({ ...saldo, almoco: 0, banheiro: 0 })).toEqual({ motivos: [], semPausa: true, codigo: true });
    expect(opcoesPausa(null)).toEqual({ motivos: [], semPausa: false, codigo: false });
  });

  it('a contagem passou do fim e o servidor não avisou (evento perdido): pede o estado 2 s depois e a cada 10 s', () => {
    let conferidas = 0;
    const a = criarAvisosPausa({ aviso: () => undefined, fim: () => undefined, conferir: () => { conferidas++; } });
    a.atualizar({ id: 7, restanteMs: 1000 });
    a.atualizar({ id: 7, restanteMs: 0 });
    a.atualizar({ id: 7, restanteMs: -1999 });
    expect(conferidas).toBe(0);
    a.atualizar({ id: 7, restanteMs: -2000 });
    a.atualizar({ id: 7, restanteMs: -5000 });
    expect(conferidas).toBe(1);
    a.atualizar({ id: 7, restanteMs: -12_000 });
    a.atualizar({ id: 7, restanteMs: -13_000 });
    expect(conferidas).toBe(2);
    a.atualizar(null); // chegou: sem pausa
    a.atualizar({ id: 8, restanteMs: null }); // pausa sem limite nunca confere
    a.atualizar({ id: 8, restanteMs: null });
    expect(conferidas).toBe(2);
  });

  it('menos de 1 minuto de saldo não aparece como opção (a pausa acabaria numa ligação automática)', () => {
    const saldo = { almoco: 3600, banheiro: 59, almocoMin: 60, banheiroMin: 25 };
    expect(opcoesPausa(saldo)).toEqual({ motivos: ['almoco'], semPausa: false, codigo: true });
    expect(opcoesPausa({ ...saldo, banheiro: 60 })).toEqual({ motivos: ['almoco', 'banheiro'], semPausa: false, codigo: false });
  });

  it('quanto a pausa vai durar, para o botão', () => {
    expect(duracaoPausa(1500)).toBe('25 min');
    expect(duracaoPausa(1199)).toBe('19 min');
    expect(duracaoPausa(545)).toBe('9 min 05 s');
    expect(duracaoPausa(60)).toBe('1 min');
    expect(duracaoPausa(3600)).toBe('1 h');
    expect(duracaoPausa(3720)).toBe('1 h 02 min');
  });

  it('tempo em minutos e segundos', () => {
    expect(faltaMinSeg(0)).toBe('0:00');
    expect(faltaMinSeg(59.2)).toBe('1:00');
    expect(faltaMinSeg(125)).toBe('2:05');
    expect(faltaMinSeg(3600)).toBe('60:00');
    expect(faltaMinSeg(-3)).toBe('0:00');
  });
});
