import { api } from './api';

export type ConexaoAudio = { mudo(on: boolean): void; fechar(): void };
export type EstadoAudio = 'conectando' | 'conectado' | 'falhou';

export const MSG_MICROFONE = 'Libere o microfone no navegador';
export const MSG_REDE = 'Sem áudio — rede bloqueando a conexão';

const ESPERA_ICE_MS = 3000;

/** A abertura foi cancelada (a ligação acabou ou outra começou); não é erro para mostrar. */
export class AudioCancelado extends Error {
  constructor() {
    super('Áudio cancelado');
  }
}

/** Espera o ICE terminar de coletar candidatos (no máximo 3 s): a oferta vai inteira, sem trickle. */
function esperarIce(pc: RTCPeerConnection): Promise<void> {
  return new Promise((pronto) => {
    if (pc.iceGatheringState === 'complete') return pronto();
    const t = setTimeout(fim, ESPERA_ICE_MS);
    function fim() {
      clearTimeout(t);
      pc.removeEventListener('icegatheringstatechange', mudou);
      pronto();
    }
    function mudou() {
      if (pc.iceGatheringState === 'complete') fim();
    }
    pc.addEventListener('icegatheringstatechange', mudou);
  });
}

/**
 * Abre o áudio WebRTC da ligação com o motor: microfone (com cancelamento de eco, redução de ruído e
 * ganho automático) + um transceptor só de recepção; a oferta SDP vai por `POST /api/ligacoes/:id/audio`
 * e o áudio remoto toca num `<audio autoplay>`. O motor está em IP público: sem servidores STUN/TURN.
 * `aoEstado` avisa conexão estabelecida ou falha do ICE (rede bloqueando).
 * `cancelado` (ex.: a ligação já acabou) é conferido antes de pedir o microfone, depois dele, antes e depois
 * de enviar a oferta: cancelado → solta o microfone, fecha tudo e rejeita com `AudioCancelado`, sem POST.
 */
export async function abrirAudio(
  ligacaoId: number, aoEstado?: (e: EstadoAudio) => void, cancelado: () => boolean = () => false,
): Promise<ConexaoAudio> {
  if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
    throw new Error('Este navegador não permite áudio nesta página (use um navegador atualizado)');
  }
  if (cancelado()) throw new AudioCancelado();
  let mic: MediaStream;
  try {
    mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    throw new Error(MSG_MICROFONE);
  }
  if (cancelado()) {
    for (const t of mic.getTracks()) t.stop();
    throw new AudioCancelado();
  }

  const pc = new RTCPeerConnection({ iceServers: [] });
  const saida = document.createElement('audio');
  saida.autoplay = true;
  saida.setAttribute('playsinline', '');
  saida.hidden = true;
  document.body.appendChild(saida);
  const remoto = new MediaStream();
  saida.srcObject = remoto;

  let fechado = false;
  const fechar = () => {
    if (fechado) return;
    fechado = true;
    for (const t of mic.getTracks()) t.stop();
    pc.ontrack = null;
    pc.oniceconnectionstatechange = null;
    pc.close();
    saida.srcObject = null;
    saida.remove();
  };

  try {
    pc.ontrack = (ev) => {
      if (!remoto.getTracks().includes(ev.track)) remoto.addTrack(ev.track);
      saida.play().catch(() => undefined);
    };
    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (s === 'failed') aoEstado?.('falhou');
      else if (s === 'connected' || s === 'completed') aoEstado?.('conectado');
    };
    const faixa = mic.getAudioTracks()[0];
    if (!faixa) throw new Error(MSG_MICROFONE);
    pc.addTrack(faixa, mic);
    pc.addTransceiver('audio', { direction: 'recvonly' });

    await pc.setLocalDescription(await pc.createOffer());
    await esperarIce(pc);
    const sdpOferta = pc.localDescription?.sdp;
    if (!sdpOferta) throw new Error('Não foi possível preparar o áudio');
    if (cancelado() || fechado) throw new AudioCancelado();
    const { sdpResposta } = await api<{ sdpResposta: string }>('POST', `/api/ligacoes/${ligacaoId}/audio`, { sdpOferta });
    if (cancelado() || fechado) throw new AudioCancelado();
    await pc.setRemoteDescription({ type: 'answer', sdp: sdpResposta });
    if (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') aoEstado?.('conectando');
  } catch (e) {
    fechar();
    throw e;
  }

  return {
    mudo(on: boolean) {
      for (const t of mic.getAudioTracks()) t.enabled = !on;
    },
    fechar,
  };
}
