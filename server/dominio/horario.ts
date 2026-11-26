/** Horário de funcionamento da unidade, sempre em America/Sao_Paulo (sem biblioteca de datas). */

export type Horario = Partial<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, { abre: string; fecha: string }>>;

/** 0 = domingo. `fecha` é exclusivo. */
export const HORARIO_PADRAO: Horario = {
  0: undefined,
  1: { abre: '08:00', fecha: '20:00' },
  2: { abre: '08:00', fecha: '20:00' },
  3: { abre: '08:00', fecha: '20:00' },
  4: { abre: '08:00', fecha: '20:00' },
  5: { abre: '08:00', fecha: '20:00' },
  6: { abre: '08:00', fecha: '13:00' },
};

const FUSO = 'America/Sao_Paulo';
const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: FUSO,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

interface Partes { ano: number; mes: number; dia: number; hora: number; minuto: number; segundo: number }

function partes(d: Date): Partes {
  const o: Record<string, number> = {};
  for (const p of fmt.formatToParts(d)) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return { ano: o.year!, mes: o.month!, dia: o.day!, hora: o.hour!, minuto: o.minute!, segundo: o.second! };
}

/** Instante correspondente a ano/mês/dia + minutos do dia no relógio de parede de São Paulo. */
function instante(ano: number, mes: number, dia: number, minutos: number): Date {
  const chute = Date.UTC(ano, mes - 1, dia, 0, minutos);
  const p = partes(new Date(chute));
  const parede = Date.UTC(p.ano, p.mes - 1, p.dia, p.hora, p.minuto, p.segundo);
  return new Date(chute - (parede - chute));
}

function emMinutos(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Janela [abre, fecha) do dia de calendário (ano/mês/dia + k dias), ou null se fechado. */
function janelaDoDia(base: Partes, k: number, h: Horario): { abre: Date; fecha: Date } | null {
  const cal = new Date(Date.UTC(base.ano, base.mes - 1, base.dia + k));
  const j = h[cal.getUTCDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6];
  if (!j) return null;
  const a = cal.getUTCFullYear(), m = cal.getUTCMonth() + 1, dia = cal.getUTCDate();
  return { abre: instante(a, m, dia, emMinutos(j.abre)), fecha: instante(a, m, dia, emMinutos(j.fecha)) };
}

export function dentroDoHorario(d: Date, h: Horario): boolean {
  return janelaDe(d, h) !== null;
}

/** Janela [abre, fecha) do horário que contém `d`, ou null se `d` está fora do horário. */
export function janelaDe(d: Date, h: Horario): { abre: Date; fecha: Date } | null {
  const j = janelaDoDia(partes(d), 0, h);
  return j && d >= j.abre && d < j.fecha ? j : null;
}

/** Se `d` está fora do horário, devolve a próxima abertura; senão, o próprio `d`. */
export function ajustarParaAbertura(d: Date, h: Horario): Date {
  if (dentroDoHorario(d, h)) return d;
  const base = partes(d);
  for (let k = 0; k <= 8; k++) {
    const j = janelaDoDia(base, k, h);
    if (j && j.abre > d) return j.abre;
  }
  return d;
}

/** Minutos de funcionamento entre a e b (0 se b <= a). */
export function minutosUteisEntre(a: Date, b: Date, h: Horario): number {
  if (b <= a) return 0;
  const base = partes(a);
  const dias = Math.ceil((b.getTime() - a.getTime()) / 86_400_000) + 2;
  let ms = 0;
  for (let k = 0; k <= dias; k++) {
    const j = janelaDoDia(base, k, h);
    if (!j) continue;
    const ini = Math.max(j.abre.getTime(), a.getTime());
    const fim = Math.min(j.fecha.getTime(), b.getTime());
    if (fim > ini) ms += fim - ini;
  }
  return Math.round(ms / 60_000);
}
