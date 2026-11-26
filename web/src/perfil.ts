/**
 * Partes puras do perfil e da fila (testadas em tests/web-perfil.test.ts, sem DOM): resumo do horário,
 * etiqueta da ligação automática na fila, recorte da foto e textos das pausas. Não importa nada.
 */

/** Lado (px) da foto enviada: a tela recorta o quadrado do centro e reduz para isto. */
export const LADO_FOTO = 384;
/** Limite do servidor para a foto (bytes). */
export const MAX_BYTES_FOTO = 256 * 1024;

const FUSO = 'America/Sao_Paulo';
const NOMES = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
/** Ordem da semana no resumo: segunda primeiro, domingo no fim. */
const ORDEM = [1, 2, 3, 4, 5, 6, 0];

type Faixa = { abre: string; fecha: string };

/** "08:00" → "08"; "08:30" → "08:30". */
const hora = (h: string) => (h.endsWith(':00') ? h.slice(0, 2) : h);

/** "Seg a sex 08–20 · sáb 08–13" (dias seguidos com o mesmo horário juntos). */
export function resumoHorario(h: Record<string, Faixa | null | undefined> | null | undefined): string {
  const faixa = (d: number): Faixa | null => {
    const f = h?.[String(d)];
    return f && typeof f.abre === 'string' && typeof f.fecha === 'string' ? f : null;
  };
  const grupos: { dias: number[]; texto: string }[] = [];
  let anterior = -1;
  for (const d of ORDEM) {
    const f = faixa(d);
    if (!f) { anterior = -1; continue; }
    const texto = `${hora(f.abre)}–${hora(f.fecha)}`;
    const ultimo = grupos[grupos.length - 1];
    const pos = ORDEM.indexOf(d);
    if (ultimo && ultimo.texto === texto && anterior === pos - 1) ultimo.dias.push(d);
    else grupos.push({ dias: [d], texto });
    anterior = pos;
  }
  if (!grupos.length) return 'Sem horário definido';
  const partes = grupos.map((g) => {
    const p = NOMES[g.dias[0]];
    const u = NOMES[g.dias[g.dias.length - 1]];
    const dias = g.dias.length === 1 ? p : g.dias.length === 2 ? `${p} e ${u}` : `${p} a ${u}`;
    return `${dias} ${g.texto}`;
  });
  const s = partes.join(' · ');
  return s[0].toUpperCase() + s.slice(1);
}

/** `automatica` de cada item de `GET /api/fila`. `ordem`: posição entre os já liberados (1 = a próxima). */
export type AutomaticaItem = { tipo: string; liberadoEm: string; ordem: number | null };

const fmtHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
const fmtDiaHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtDia = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Etiqueta da fila: quando a ligação automática chega a este lead. */
export function textoAutomatica(a: AutomaticaItem | null, agora: number): { texto: string; cor: 'azul' | 'cinza' | 'vermelho' } {
  if (!a) return { texto: 'Só manual', cor: 'vermelho' };
  if (a.ordem === 1) return { texto: 'Próxima automática', cor: 'azul' };
  if (a.ordem !== null) return { texto: `${a.ordem}ª na automática`, cor: 'azul' };
  const t = Date.parse(a.liberadoEm);
  const falta = t - agora;
  if (falta <= 0) return { texto: 'Automática: na vez', cor: 'azul' };
  if (falta < 60 * 60_000) return { texto: `Automática em ${Math.max(1, Math.ceil(falta / 60_000))} min`, cor: 'cinza' };
  const d = new Date(t);
  if (fmtDia.format(d) === fmtDia.format(new Date(agora))) return { texto: `Automática às ${fmtHora.format(d)}`, cor: 'cinza' };
  return { texto: `Automática ${fmtDiaHora.format(d).replace(',', '')}`, cor: 'cinza' };
}

/** Quadrado do centro de uma imagem (para a foto redonda). */
export function recorteQuadrado(largura: number, altura: number): { x: number; y: number; lado: number } {
  const lado = Math.min(largura, altura);
  return { x: Math.floor((largura - lado) / 2), y: Math.floor((altura - lado) / 2), lado };
}

/** Barra do saldo de pausa: quanto resta do limite (minutos inteiros, para baixo). */
export function barraPausa(restanteSeg: number, limiteMin: number): { pct: number; texto: string } {
  const total = Math.max(1, limiteMin * 60);
  const pct = Math.round(Math.min(1, Math.max(0, restanteSeg / total)) * 100);
  const min = Math.floor(Math.max(0, restanteSeg) / 60);
  return { pct, texto: min >= limiteMin ? `${limiteMin} min` : `restam ${min} de ${limiteMin} min` };
}

/** "26 min", "2 h 41", "3 h". */
export function tempoCurto(segundos: number): string {
  const min = Math.floor(Math.max(0, segundos) / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${String(m).padStart(2, '0')}` : `${h} h`;
}
