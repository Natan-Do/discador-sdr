/**
 * Toque de ligação recebida gerado com WebAudio (sem arquivo de som): dois bipes a cada 2 s.
 * O navegador só libera áudio depois de um gesto do usuário; `liberarSom` é chamado no primeiro clique.
 */
let ctx: AudioContext | null = null;

function contexto(): AudioContext | null {
  if (ctx) return ctx;
  const C = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!C) return null;
  try {
    ctx = new C();
  } catch {
    return null;
  }
  return ctx;
}

export function liberarSom(): void {
  const c = contexto();
  if (c && c.state === 'suspended') c.resume().catch(() => undefined);
}

function bipe(c: AudioContext, inicio: number, dur: number, hz = 480, onda: OscillatorType = 'sine'): void {
  const osc = c.createOscillator();
  const ganho = c.createGain();
  osc.type = onda;
  osc.frequency.value = hz;
  ganho.gain.setValueAtTime(0, inicio);
  ganho.gain.linearRampToValueAtTime(0.25, inicio + 0.02);
  ganho.gain.setValueAtTime(0.25, inicio + dur - 0.05);
  ganho.gain.linearRampToValueAtTime(0, inicio + dur);
  osc.connect(ganho).connect(c.destination);
  osc.start(inicio);
  osc.stop(inicio + dur + 0.01);
}

/** Começa a tocar; devolve a função que para. */
export function tocar(): () => void {
  const c = contexto();
  if (!c) return () => undefined;
  if (c.state === 'suspended') c.resume().catch(() => undefined);
  const ciclo = () => {
    const t = c.currentTime + 0.05;
    bipe(c, t, 0.4);
    bipe(c, t + 0.6, 0.4);
  };
  ciclo();
  const id = setInterval(ciclo, 2000);
  return () => clearInterval(id);
}

/** Um bipe curto por segundo da contagem automática: agudo e seco, diferente do toque de recebida. */
export function bipeContagem(): void {
  const c = contexto();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => undefined);
  bipe(c, c.currentTime + 0.02, 0.12, 880, 'triangle');
}

/** Faltam 2 minutos de pausa: dois bipes médios. */
export function avisoPausa(): void {
  const c = contexto();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => undefined);
  const t = c.currentTime + 0.02;
  bipe(c, t, 0.25, 660);
  bipe(c, t + 0.4, 0.25, 660);
}

/** SDR fora do discador (gestor): duas vezes três notas descendo, mais graves e insistentes que as da pausa. */
export function alertaAusencia(): void {
  const c = contexto();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => undefined);
  const t = c.currentTime + 0.02;
  for (const r of [0, 1.2]) [880, 698, 523].forEach((hz, i) => bipe(c, t + r + i * 0.22, 0.2, hz, 'triangle'));
}

/** A pausa terminou: três notas subindo. */
export function fimPausa(): void {
  const c = contexto();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => undefined);
  const t = c.currentTime + 0.02;
  [523, 659, 784].forEach((hz, i) => bipe(c, t + i * 0.3, 0.25, hz));
}
