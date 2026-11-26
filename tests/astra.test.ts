import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { criarClienteAstra } from '../server/astra/cliente.js';
import { assinarEventos } from '../server/astra/eventos.js';
import { ErroAstra } from '../server/astra/porta.js';

interface Req {
  metodo: string;
  url: string;
  cabecalhos: http.IncomingHttpHeaders;
  corpo: string;
}
type Resp = { status?: number; json?: unknown; texto?: string };

let servidores: http.Server[] = [];
afterEach(async () => {
  for (const s of servidores) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  servidores = [];
});

async function subir(
  tratar: (r: Req, res: http.ServerResponse) => void,
  porta = 0,
): Promise<{ url: string; porta: number; reqs: Req[]; srv: http.Server }> {
  const reqs: Req[] = [];
  const srv = http.createServer((req, res) => {
    const partes: Buffer[] = [];
    req.on('data', (c) => partes.push(c));
    req.on('end', () => {
      const r: Req = { metodo: req.method ?? '', url: req.url ?? '', cabecalhos: req.headers, corpo: Buffer.concat(partes).toString() };
      reqs.push(r);
      tratar(r, res);
    });
  });
  // Porta fixa (religar no mesmo endereço): tenta de novo se o SO ainda não liberou a porta.
  for (let tentativa = 0; ; tentativa++) {
    try {
      await new Promise<void>((ok, falha) => {
        srv.once('error', falha);
        srv.listen(porta, '127.0.0.1', () => {
          srv.off('error', falha);
          ok();
        });
      });
      break;
    } catch (e) {
      if (porta === 0 || tentativa >= 50) throw e;
      await esperar(100);
    }
  }
  servidores.push(srv);
  const p = (srv.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${p}`, porta: p, reqs, srv };
}

function responder(res: http.ServerResponse, r: Resp) {
  res.statusCode = r.status ?? 200;
  if (r.json !== undefined) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(r.json));
  } else res.end(r.texto ?? '');
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function ate(cond: () => boolean, ms = 8000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('timeout esperando condição');
    await esperar(20);
  }
}

describe('cliente do AstraCalls', () => {
  it('ligar envia X-API-Key, X-Client-Id e corpo {phone}', async () => {
    const s = await subir((_r, res) => responder(res, { json: { call: { callId: 'c1' } } }));
    const astra = criarClienteAstra({ url: s.url, chave: 'segredo-123' });
    const r = await astra.ligar('sess1', '5511987654321', 'ligar-sdr-7');
    expect(r).toEqual({ callId: 'c1' });
    const q = s.reqs[0];
    expect(q.metodo).toBe('POST');
    expect(q.url).toBe('/api/sessions/sess1/calls');
    expect(q.cabecalhos['x-api-key']).toBe('segredo-123');
    expect(q.cabecalhos['x-client-id']).toBe('ligar-sdr-7');
    expect(q.cabecalhos['content-type']).toContain('application/json');
    expect(JSON.parse(q.corpo)).toEqual({ phone: '5511987654321' });
  });

  it('503 vira ErroAstra "Número da unidade desconectado" sem vazar a chave', async () => {
    const s = await subir((_r, res) => responder(res, { status: 503, json: { error: 'not paired' } }));
    const astra = criarClienteAstra({ url: s.url, chave: 'segredo-123' });
    const e = await astra.ligar('s', '5511987654321', 'x').catch((x) => x);
    expect(e).toBeInstanceOf(ErroAstra);
    expect(e.status).toBe(503);
    expect(e.message).toBe('Número da unidade desconectado');
    expect(String(e.message) + String(e.stack)).not.toContain('segredo-123');
  });

  it('429 vira "Limite de ligações simultâneas"; outros status mantêm o texto do motor', async () => {
    let status = 429;
    const s = await subir((_r, res) =>
      responder(res, status === 429 ? { status, json: { error: 'max' } } : { status, json: { error: 'phone required' } }));
    const astra = criarClienteAstra({ url: s.url, chave: 'k' });
    const e1 = await astra.ligar('s', '1', 'x').catch((x) => x);
    expect(e1.status).toBe(429);
    expect(e1.message).toBe('Limite de ligações simultâneas');
    status = 400;
    const e2 = await astra.ligar('s', '', 'x').catch((x) => x);
    expect(e2).toBeInstanceOf(ErroAstra);
    expect(e2.status).toBe(400);
    expect(e2.message).toBe('phone required');
  });

  it('desligar com 404 não lança; outro erro lança', async () => {
    let status = 404;
    const s = await subir((_r, res) => responder(res, { status, json: { error: 'x' } }));
    const astra = criarClienteAstra({ url: s.url, chave: 'k' });
    await expect(astra.desligar('s', 'c1', 'ligar-sdr-1')).resolves.toBeUndefined();
    expect(s.reqs[0].metodo).toBe('DELETE');
    expect(s.reqs[0].url).toBe('/api/sessions/s/calls/c1');
    expect(s.reqs[0].cabecalhos['x-client-id']).toBe('ligar-sdr-1');
    status = 500;
    await expect(astra.desligar('s', 'c1', 'x')).rejects.toBeInstanceOf(ErroAstra);
    status = 204;
    await expect(astra.desligar('s', 'c1', 'x')).resolves.toBeUndefined();
  });

  it('checarNumero usa o number do motor; cai para o jid; existe=false dá telefone null', async () => {
    const resp: unknown[] = [
      { exists: true, jid: '551187654321@s.whatsapp.net', number: '551187654321', lid: 'l' },
      { exists: true, jid: '5511987654321@s.whatsapp.net', lid: 'l' },
      { exists: false },
    ];
    const s = await subir((_r, res) => responder(res, { json: resp.shift() }));
    const astra = criarClienteAstra({ url: s.url, chave: 'k' });
    expect(await astra.checarNumero('s', '5511987654321')).toEqual({ existe: true, telefone: '551187654321' });
    expect(s.reqs[0].url).toBe('/api/sessions/s/contacts/check?phone=5511987654321');
    expect(await astra.checarNumero('s', '5511987654321')).toEqual({ existe: true, telefone: '5511987654321' });
    expect(await astra.checarNumero('s', '5511987654321')).toEqual({ existe: false, telefone: null });
  });

  it('resolverTelefone devolve phone, null se vazio ou 404, e codifica o LID na URL', async () => {
    const s = await subir((r, res) => {
      if (r.url.includes('desconhecido')) return responder(res, { status: 404, json: { error: 'nf' } });
      if (r.url.includes('vazio')) return responder(res, { json: { jid: 'x', number: '123', phone: '', lid: '123@lid' } });
      responder(res, { json: { jid: 'x', number: '123', phone: '5511987654321', lid: '123@lid' } });
    });
    const astra = criarClienteAstra({ url: s.url, chave: 'k' });
    expect(await astra.resolverTelefone('s', '123@lid')).toBe('5511987654321');
    expect(s.reqs[0].url).toBe('/api/sessions/s/contacts/123%40lid');
    expect(await astra.resolverTelefone('s', 'vazio@lid')).toBeNull();
    expect(await astra.resolverTelefone('s', 'desconhecido@lid')).toBeNull();
  });

  it('enviarSdp, atender, recusar, sessões e webhook usam os caminhos e corpos do motor', async () => {
    const s = await subir((r, res) => {
      if (r.url.endsWith('/webrtc')) return responder(res, { json: { sdp_answer: 'RESP' } });
      if (r.url === '/api/sessions' && r.metodo === 'POST') return responder(res, { json: { id: 'novo' } });
      if (r.url === '/api/sessions') {
        return responder(res, { json: { sessions: [{ id: 'a', name: 'n', jid: 'j', state: 'open', paired: true, sip_password: 'NAO' }] } });
      }
      if (r.url.endsWith('/accept')) return responder(res, { json: { call: { callId: 'c' } } });
      res.statusCode = 204;
      res.end();
    });
    const astra = criarClienteAstra({ url: s.url, chave: 'k' });
    expect(await astra.enviarSdp('s', 'c', 'OFERTA', 'u')).toBe('RESP');
    expect(JSON.parse(s.reqs[0].corpo)).toEqual({ sdp_offer: 'OFERTA' });
    await astra.atender('s', 'c', 'u');
    await astra.recusar('s', 'c', 'u');
    expect(s.reqs[1].url).toBe('/api/sessions/s/calls/c/accept');
    expect(s.reqs[2].url).toBe('/api/sessions/s/calls/c/reject');
    expect(s.reqs[1].cabecalhos['x-client-id']).toBe('u');
    expect(await astra.criarSessao('Unidade 1')).toBe('novo');
    expect(JSON.parse(s.reqs[3].corpo)).toEqual({ name: 'Unidade 1' });
    await astra.parear('s');
    expect(s.reqs[4].url).toBe('/api/sessions/s/pair');
    await astra.desconectar('s');
    expect(s.reqs[5].url).toBe('/api/sessions/s/logout');
    await astra.configurarWebhook('s', 'http://x/hook', 'seg');
    expect(s.reqs[6].url).toBe('/api/sessions/s/webhook');
    expect(JSON.parse(s.reqs[6].corpo)).toEqual({ url: 'http://x/hook', secret: 'seg', events: ['message'], ignoreGroups: true });
    const lista = await astra.listarSessoes();
    expect(lista).toEqual([{ id: 'a', state: 'open', paired: true, jid: 'j' }]);
  });
});

describe('eventos do AstraCalls', () => {
  function sse(res: http.ServerResponse) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': keepalive\n\n');
  }

  it('conecta com a chave, emite eventos por type (inclusive picotados e multi-linha) e conectado', async () => {
    const s = await subir((_r, res) => {
      sse(res);
      res.write('data: {"type":"call-status","sessionId":"s","id":"c1","status":"ringing","peer":"p"}\n\n');
      // evento picotado em dois pedaços, com CRLF
      res.write('data: {"type":"call-ended","sessionId":"s",');
      setTimeout(() => res.write('"id":"c1","reason":"hangup","endedAt":5}\r\n\r\n'), 30);
      // payload em duas linhas data:
      setTimeout(() => res.write('data: {"type":"session-qr",\ndata: "sessionId":"s","qr":"QR"}\n\n'), 60);
      setTimeout(() => res.write('data: {"type":"desconhecido"}\n\ndata: nao-json\n\n'), 80);
      // sentinela: o TCP preserva a ordem, então tudo o que veio antes já foi processado quando ela chega
      setTimeout(() => res.write('data: {"type":"call-list","calls":[]}\n\n'), 100);
    });
    const ev = assinarEventos(s.url, 'chave-x');
    const recebidos: [string, any][] = [];
    for (const t of ['call-status', 'call-ended', 'session-qr', 'call-list', 'conectado']) ev.on(t, (d) => recebidos.push([t, d]));
    // espera a sentinela (último evento enviado), não um evento do meio: pedaços podem chegar juntos
    await ate(() => recebidos.some(([t]) => t === 'call-list'));
    ev.fechar();
    expect(s.reqs[0].url).toBe('/api/events?clientId=ligar-servidor');
    expect(s.reqs[0].cabecalhos['x-api-key']).toBe('chave-x');
    expect(recebidos.map(([t]) => t)).toEqual(['conectado', 'call-status', 'call-ended', 'session-qr', 'call-list']);
    expect(recebidos[1][1]).toMatchObject({ sessionId: 's', id: 'c1', status: 'ringing', peer: 'p' });
    expect(recebidos[2][1]).toMatchObject({ reason: 'hangup', endedAt: 5 });
    expect(recebidos[3][1]).toMatchObject({ sessionId: 's', qr: 'QR' });
  });

  it('recebe 2 eventos em stream e reconecta (emite desconectado e conectado de novo) quando o servidor cai', async () => {
    const tratar = (_r: Req, res: http.ServerResponse) => {
      sse(res);
      res.write('data: {"type":"incoming","sessionId":"s","id":"i1","peer":"p","offeredAt":1}\n\n');
      res.write('data: {"type":"incoming-claimed","sessionId":"s","id":"i1","owner":"o"}\n\n');
    };
    const s1 = await subir(tratar);
    const ev = assinarEventos(s1.url, 'k');
    const lista: string[] = [];
    for (const t of ['conectado', 'desconectado', 'incoming', 'incoming-claimed']) ev.on(t, () => lista.push(t));
    await ate(() => lista.includes('incoming-claimed'));
    expect(lista).toEqual(['conectado', 'incoming', 'incoming-claimed']);

    // derruba o servidor
    s1.srv.closeAllConnections();
    await new Promise((r) => s1.srv.close(r));
    await ate(() => lista.includes('desconectado'));

    // sobe de novo na mesma porta
    await subir(tratar, s1.porta);
    // 'conectado' sai com os cabeçalhos; os eventos podem chegar num pedaço seguinte, então espera os dois
    await ate(() => lista.filter((t) => t === 'conectado').length === 2 && lista.filter((t) => t === 'incoming-claimed').length === 2, 10000);
    expect(lista.filter((t) => t === 'incoming').length).toBe(2);
    ev.fechar();
  }, 20000);

  it('status não-2xx reconecta; fechar() para para sempre', async () => {
    let n = 0;
    const s = await subir((_r, res) => {
      n++;
      res.statusCode = 401;
      res.end('nao');
    });
    const ev = assinarEventos(s.url, 'k');
    await ate(() => n >= 2, 5000);
    ev.fechar();
    const vistos = n;
    await esperar(2300);
    expect(n).toBe(vistos);
  }, 15000);
});

describe('AstraFalso', () => {
  it('registra chamadas e aceita retornos e erros configurados', async () => {
    const { AstraFalso } = await import('./ajuda/falsos.js');
    const f = new AstraFalso();
    expect(await f.ligar('s', '551', 'u')).toEqual({ callId: 'call-1' });
    f.retornos.checarNumero = { existe: false, telefone: null };
    expect(await f.checarNumero('s', '551')).toEqual({ existe: false, telefone: null });
    f.retornos.resolverTelefone = (_s, jid) => (jid === 'a@lid' ? '5511' : null);
    expect(await f.resolverTelefone('s', 'a@lid')).toBe('5511');
    f.erros.desligar = new ErroAstra(503, 'x');
    await expect(f.desligar('s', 'c', 'u')).rejects.toBeInstanceOf(ErroAstra);
    expect(f.de('ligar')).toEqual([['s', '551', 'u']]);
    expect(f.chamadas.map((c) => c.metodo)).toEqual(['ligar', 'checarNumero', 'resolverTelefone', 'desligar']);
  });
});
