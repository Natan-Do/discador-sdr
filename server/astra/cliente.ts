import { ErroAstra, type AstraPorta, type SessaoAstra } from './porta.js';

const TEMPO_LIMITE_MS = 10_000;

export interface OpcoesAstra {
  /** Endereço do motor, ex.: http://127.0.0.1:8095 */
  url: string;
  /** Chave da API (cabeçalho X-API-Key). Nunca vai para mensagens de erro nem para log. */
  chave: string;
}

const MENSAGENS: Record<number, string> = {
  503: 'Número da unidade desconectado',
  429: 'Limite de ligações simultâneas',
};

const digitos = (s: unknown): string => (typeof s === 'string' || typeof s === 'number' ? String(s).replace(/\D/g, '') : '');
const seg = (s: string) => encodeURIComponent(s);

/** Cliente HTTP do AstraCalls. */
export function criarClienteAstra(opcoes: OpcoesAstra): AstraPorta {
  const base = opcoes.url.replace(/\/+$/, '');

  async function pedir(
    metodo: string,
    caminho: string,
    opts: { corpo?: unknown; clienteId?: string; aceitar?: number[] } = {},
  ): Promise<{ status: number; dados: any }> {
    const cabecalhos: Record<string, string> = { 'X-API-Key': opcoes.chave };
    if (opts.clienteId) cabecalhos['X-Client-Id'] = opts.clienteId;
    let corpo: string | undefined;
    if (opts.corpo !== undefined) {
      cabecalhos['Content-Type'] = 'application/json';
      corpo = JSON.stringify(opts.corpo);
    }
    let res: Response;
    let texto: string;
    try {
      res = await fetch(base + caminho, { method: metodo, headers: cabecalhos, body: corpo, signal: AbortSignal.timeout(TEMPO_LIMITE_MS) });
      texto = await res.text();
    } catch (e) {
      const expirou = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new ErroAstra(expirou ? 504 : 502, expirou ? 'Motor de ligações demorou para responder' : 'Motor de ligações indisponível');
    }
    let dados: any = null;
    if (texto) {
      try {
        dados = JSON.parse(texto);
      } catch {
        dados = null;
      }
    }
    if (res.ok || opts.aceitar?.includes(res.status)) return { status: res.status, dados };
    const msg =
      MENSAGENS[res.status] ??
      (typeof dados?.error === 'string' && dados.error ? dados.error : typeof dados?.message === 'string' && dados.message ? dados.message : `Erro do motor de ligações (HTTP ${res.status})`);
    throw new ErroAstra(res.status, msg);
  }

  const chamadas = (sessao: string) => `/api/sessions/${seg(sessao)}/calls`;

  return {
    async checarNumero(sessao, tel) {
      const { dados } = await pedir('GET', `/api/sessions/${seg(sessao)}/contacts/check?phone=${seg(tel)}`);
      if (!dados?.exists) return { existe: false, telefone: null };
      const jidUsuario = typeof dados.jid === 'string' ? dados.jid.split('@')[0].split(':')[0] : '';
      const telefone = digitos(dados.number) || digitos(jidUsuario) || null;
      return { existe: true, telefone };
    },

    async resolverTelefone(sessao, jidOuLid) {
      const { status, dados } = await pedir('GET', `/api/sessions/${seg(sessao)}/contacts/${seg(jidOuLid)}`, { aceitar: [404] });
      if (status === 404) return null;
      return digitos(dados?.phone) || null;
    },

    async ligar(sessao, tel, clienteId) {
      const { dados } = await pedir('POST', chamadas(sessao), { corpo: { phone: tel }, clienteId });
      const callId = dados?.call?.callId;
      if (typeof callId !== 'string' || !callId) throw new ErroAstra(502, 'Resposta inválida do motor de ligações');
      return { callId };
    },

    async enviarSdp(sessao, callId, sdpOferta, clienteId) {
      const { dados } = await pedir('POST', `${chamadas(sessao)}/${seg(callId)}/webrtc`, { corpo: { sdp_offer: sdpOferta }, clienteId });
      if (typeof dados?.sdp_answer !== 'string') throw new ErroAstra(502, 'Resposta inválida do motor de ligações');
      return dados.sdp_answer;
    },

    async desligar(sessao, callId, clienteId) {
      await pedir('DELETE', `${chamadas(sessao)}/${seg(callId)}`, { clienteId, aceitar: [404] });
    },

    async atender(sessao, callId, clienteId) {
      await pedir('POST', `${chamadas(sessao)}/${seg(callId)}/accept`, { corpo: {}, clienteId });
    },

    async recusar(sessao, callId, clienteId) {
      await pedir('POST', `${chamadas(sessao)}/${seg(callId)}/reject`, { corpo: {}, clienteId });
    },

    async criarSessao(nome) {
      const { dados } = await pedir('POST', '/api/sessions', { corpo: { name: nome } });
      if (typeof dados?.id !== 'string' || !dados.id) throw new ErroAstra(502, 'Resposta inválida do motor de ligações');
      return dados.id;
    },

    async parear(sessao) {
      await pedir('POST', `/api/sessions/${seg(sessao)}/pair`, { corpo: {} });
    },

    async desconectar(sessao) {
      await pedir('POST', `/api/sessions/${seg(sessao)}/logout`, { corpo: {} });
    },

    async configurarWebhook(sessao, url, segredo) {
      await pedir('POST', `/api/sessions/${seg(sessao)}/webhook`, {
        corpo: { url, secret: segredo, events: ['message'], ignoreGroups: true },
      });
    },

    async listarSessoes() {
      const { dados } = await pedir('GET', '/api/sessions');
      const lista: any[] = Array.isArray(dados?.sessions) ? dados.sessions : [];
      // Só os campos usados: os sip_* do motor são credenciais e não passam daqui.
      return lista.map(
        (s): SessaoAstra => ({
          id: String(s.id),
          state: String(s.state ?? ''),
          paired: Boolean(s.paired),
          jid: typeof s.jid === 'string' ? s.jid : '',
        }),
      );
    },
  };
}
