/** Telefones brasileiros: normalização, chave de deduplicação e formatação. */

/** Devolve só dígitos com DDI 55, ou null se não for número BR válido. */
export function normalizarTelefone(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  // JID do WhatsApp: descarta tudo a partir de ':' (dispositivo) ou '@' (domínio).
  const parte = raw.split(/[:@]/)[0] ?? '';
  let d = parte.replace(/\D/g, '');
  if (d.length === 12 || d.length === 13) {
    if (!d.startsWith('55')) return null;
    d = d.slice(2);
  }
  if (d.length !== 10 && d.length !== 11) return null;
  const ddd = Number(d.slice(0, 2));
  if (ddd < 11 || ddd > 99) return null;
  if (d.length === 11 && d[2] !== '9') return null;
  return '55' + d;
}

/** 55 + DDD + últimos 8 dígitos (iguala celular com e sem o 9º dígito). */
export function chaveTelefone(tel: string): string {
  return tel.slice(0, 4) + tel.slice(-8);
}

/** (11) 98765-4321 ou (11) 3333-4444. */
export function formatarTelefone(tel: string): string {
  const d = tel.startsWith('55') && tel.length >= 12 ? tel.slice(2) : tel;
  const ddd = d.slice(0, 2);
  const num = d.slice(2);
  const corte = num.length - 4;
  return `(${ddd}) ${num.slice(0, corte)}-${num.slice(corte)}`;
}
