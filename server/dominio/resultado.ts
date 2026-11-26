/** Decisão do resultado obrigatório de uma ligação. */
import { ajustarParaAbertura, type Horario } from './horario.js';
import type { EstadoLead } from './fila.js';

export type { EstadoLead };
export type EfeitoMotivo = 'marcou' | 'reagendar' | 'pedir_retorno' | 'perder' | 'manter' | 'reabrir';

export type Motivo = {
  id: number;
  nome: string;
  marcou: boolean;
  efeito: EfeitoMotivo;
  exigeAtendida: boolean;
  ativo: boolean;
};

type Entrada = {
  estadoAtual: EstadoLead;
  atendida: boolean;
  motivo: Motivo;
  retornoEm?: Date;
  agora: Date;
  horario: Horario;
  /**
   * Nova tentativa de quem não atende: `intervalosMin` entre tentativas seguidas (o último vale também depois do
   * fim da sequência), `anteriores` ligações seguidas sem resposta antes desta e `base` o início desta ligação.
   */
  novaTentativa: { intervalosMin: number[]; anteriores: number; base: Date };
};

/** `naoAtendidas`: a sequência de ligações sem resposta depois deste resultado (os outros efeitos zeram). */
type Saida = { ok: true; estado: EstadoLead; proximoContato: Date | null; naoAtendidas: number } | { ok: false; erro: string };

export function decidirResultado(e: Entrada): Saida {
  const { motivo, estadoAtual, agora } = e;
  if (motivo.exigeAtendida && !e.atendida) {
    return { ok: false, erro: 'Esse resultado exige que a ligação tenha sido atendida, mas ela não foi atendida.' };
  }
  const marcou = estadoAtual === 'marcou';
  if (motivo.efeito === 'manter' || motivo.efeito === 'reabrir') {
    if (!marcou) return { ok: false, erro: 'Esse resultado só vale para quem já marcou.' };
    return motivo.efeito === 'manter'
      ? { ok: true, estado: 'marcou', proximoContato: null, naoAtendidas: 0 }
      : { ok: true, estado: 'em_contato', proximoContato: agora, naoAtendidas: 0 };
  }
  if (marcou && motivo.efeito === 'perder') {
    return { ok: false, erro: 'Quem já marcou não pode ser marcado como perdido.' };
  }
  switch (motivo.efeito) {
    case 'marcou':
      return { ok: true, estado: 'marcou', proximoContato: null, naoAtendidas: 0 };
    case 'reagendar': {
      // Intervalo contado a partir desta tentativa (não da primeira): uma tentativa atrasada não aperta a seguinte.
      const { intervalosMin, anteriores, base } = e.novaTentativa;
      const n = anteriores + 1;
      const intervalo = intervalosMin[Math.min(n, intervalosMin.length) - 1];
      return {
        ok: true,
        estado: 'em_contato',
        proximoContato: ajustarParaAbertura(new Date(base.getTime() + intervalo * 60_000), e.horario),
        naoAtendidas: n,
      };
    }
    case 'pedir_retorno':
      if (!e.retornoEm) return { ok: false, erro: 'Informe a data de retorno.' };
      return { ok: true, estado: 'aguardando_retorno', proximoContato: e.retornoEm, naoAtendidas: 0 };
    case 'perder':
      return { ok: true, estado: 'perdido', proximoContato: null, naoAtendidas: 0 };
  }
}
