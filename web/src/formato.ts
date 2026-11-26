/** Datas e números exibidos, sempre no fuso de São Paulo. */
export const FUSO = 'America/Sao_Paulo';

const fmtHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
const fmtDiaHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtDia = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' });

const diaSP = (d: Date) => fmtDia.format(d);

/** "14:00" se for hoje; "25/11 14:00" se não. */
export function horaOuDia(iso: string, agora = new Date()): string {
  const d = new Date(iso);
  return diaSP(d) === diaSP(agora) ? fmtHora.format(d) : fmtDiaHora.format(d).replace(',', '');
}

/** "agora", "há 3 min", "há 2 h", "há 4 dias". */
export function haQuanto(iso: string | null, agora = Date.now()): string {
  if (!iso) return '';
  const min = Math.floor((agora - new Date(iso).getTime()) / 60_000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `há ${h} h`;
  const dias = Math.floor(h / 24);
  return dias === 1 ? 'há 1 dia' : `há ${dias} dias`;
}

/** Cronômetro "03:41" (ou "1:03:41"). */
export function cronometro(segundos: number): string {
  const s = Math.max(0, Math.floor(segundos));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Tempo falado do dia: "2h14", "37 min", "0 min". */
export function tempoFalado(segundos: number): string {
  const min = Math.floor(segundos / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
}

/** "3 min 41 s". */
export function duracao(segundos: number): string {
  const s = Math.max(0, Math.round(segundos));
  const m = Math.floor(s / 60);
  return m ? `${m} min ${s % 60} s` : `${s} s`;
}

export function iniciais(nome: string | null): string {
  const partes = (nome ?? '').trim().split(/\s+/).filter(Boolean);
  if (!partes.length) return '?';
  const p = partes[0][0] + (partes.length > 1 ? partes[partes.length - 1][0] : '');
  return p.toUpperCase();
}

const ORIGENS: Record<string, string> = { formulario: 'Formulário', anuncio: 'Anúncio', avulso: 'Avulso', recebida: 'Ligação recebida' };
export const origemTexto = (o: string) => ORIGENS[o] ?? o;

/** Diferença (ms) entre o relógio de São Paulo e o UTC no instante `t`. */
function deslocamentoSP(t: number): number {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: FUSO, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(t));
  const v = (tipo: string) => Number(partes.find((p) => p.type === tipo)?.value);
  return Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute'), v('second')) - Math.floor(t / 1000) * 1000;
}

/** Valor de `<input type="datetime-local">` ("2026-11-25T15:00"), lido como hora de São Paulo → ISO UTC. */
export function instanteDeSaoPaulo(local: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) return null;
  const comoUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let t = comoUtc - deslocamentoSP(comoUtc);
  t = comoUtc - deslocamentoSP(t); // segunda passada acerta perto de mudança de horário
  return new Date(t).toISOString();
}

/** Agora em São Paulo no formato do `datetime-local` (para o atributo `min`). */
export function agoraLocalSP(agora = Date.now()): string {
  return new Date(agora + deslocamentoSP(agora)).toISOString().slice(0, 16);
}

/** Instante ISO → valor de `datetime-local` na hora de São Paulo (inverso de `instanteDeSaoPaulo`). */
export function localDeSaoPaulo(iso: string): string {
  return agoraLocalSP(Date.parse(iso));
}

/** Hoje em São Paulo, "AAAA-MM-DD". */
export function hojeSP(agora = new Date()): string {
  return diaSP(agora);
}

/** Soma `n` dias (pode ser negativo) a um dia "AAAA-MM-DD". */
export function somarDias(dia: string, n: number): string {
  const [a, m, d] = dia.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10);
}

/** "2026-11-23" → "23/11". */
export const diaCurto = (dia: string) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;

/** "2026-11-23" → "23/11/2026". */
export const diaCompleto = (dia: string) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}/${dia.slice(0, 4)}`;

const fmtInteiro = new Intl.NumberFormat('pt-BR');
export const inteiro = (n: number) => fmtInteiro.format(n);

/** Fração → "22%" (0 casas). */
export const percentual = (f: number) => `${Math.round(f * 100)}%`;

/** Segundos → "31h20" / "37 min" (tempo falado); igual a `tempoFalado`, aceita fração. */
export const horasMin = (segundos: number) => tempoFalado(Math.round(segundos));

/** Segundos → "6:30" (média por ligação). */
export function minSeg(segundos: number): string {
  const s = Math.max(0, Math.round(segundos));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Data e hora de um instante: "23/11 14:32". */
export function dataHora(iso: string): string {
  return fmtDiaHora.format(new Date(iso)).replace(',', '');
}
