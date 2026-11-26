import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { api, mensagemDe, type PerfilUsuario, type Usuario } from '../api';
import { LADO_FOTO, MAX_BYTES_FOTO, barraPausa, recorteQuadrado, resumoHorario, tempoCurto } from '../perfil';
import { ouvir } from '../tempoReal';
import { usarFocoPreso } from './comum';
import { TrocarSenha } from './TrocarSenha';
import { FotoUsuario, urlFoto } from './Topo';

const TIPOS_ACEITOS = ['image/png', 'image/jpeg', 'image/webp'];
const fmtHora = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
const hora = (iso: string) => fmtHora.format(new Date(iso));

function blobDoCanvas(c: HTMLCanvasElement, tipo: string, qualidade: number): Promise<Blob | null> {
  return new Promise((ok) => c.toBlob(ok, tipo, qualidade));
}

/**
 * Foto escolhida → quadrado do centro com `LADO_FOTO` px, em WebP (JPEG se o navegador não gerar WebP), baixando
 * a qualidade até caber no limite. Devolve o base64 (sem o prefixo `data:`): o servidor confere o tipo pelos bytes.
 */
async function prepararFoto(arquivo: File): Promise<string> {
  if (!TIPOS_ACEITOS.includes(arquivo.type)) throw new Error('Use uma foto PNG, JPEG ou WebP');
  let imagem: ImageBitmap;
  try {
    imagem = await createImageBitmap(arquivo);
  } catch {
    throw new Error('Não deu para abrir esta foto. Tente outra (PNG, JPEG ou WebP).');
  }
  const r = recorteQuadrado(imagem.width, imagem.height);
  const lado = Math.min(LADO_FOTO, r.lado);
  const canvas = document.createElement('canvas');
  canvas.width = lado;
  canvas.height = lado;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Este navegador não consegue preparar a foto');
  ctx.drawImage(imagem, r.x, r.y, r.lado, r.lado, 0, 0, lado, lado);
  imagem.close();
  let blob: Blob | null = null;
  for (const q of [0.86, 0.75, 0.6, 0.45]) {
    blob = await blobDoCanvas(canvas, 'image/webp', q);
    if (blob && blob.type !== 'image/webp') blob = await blobDoCanvas(canvas, 'image/jpeg', q);
    if (blob && blob.size <= MAX_BYTES_FOTO) break;
  }
  if (!blob || blob.size > MAX_BYTES_FOTO) throw new Error('A foto ficou grande demais; tente outra');
  const url = await new Promise<string>((ok, falha) => {
    const leitor = new FileReader();
    leitor.onload = () => ok(String(leitor.result));
    leitor.onerror = () => falha(new Error('Não deu para ler a foto'));
    leitor.readAsDataURL(blob!);
  });
  return url.slice(url.indexOf(',') + 1);
}

/**
 * Gaveta do perfil (clique no nome, no topo): foto, nome, papel, unidade (WhatsApp, número e horário), ligações de
 * hoje e dos últimos 7 dias, pausas de hoje (SDR) e "Alterar senha". Só dados do próprio usuário.
 * Fecha com Esc, "Fechar" ou clique fora; o foco fica nela enquanto aberta.
 */
export function Perfil({ eu, fotoEm, aoMudarFoto, aoFechar, ligacaoAtiva }: {
  eu: Usuario; fotoEm: string | null; aoMudarFoto: (fotoEm: string | null) => void; aoFechar: () => void;
  /** Com ligação em andamento, "Alterar senha" fica bloqueado (como o Sair). */
  ligacaoAtiva: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const arquivo = useRef<HTMLInputElement>(null);
  const [perfil, setPerfil] = useState<PerfilUsuario | null>(null);
  const [erro, setErro] = useState('');
  const [estadoFoto, setEstadoFoto] = useState<{ texto: string; erro: boolean } | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [senha, setSenha] = useState(false);
  const fechar = useRef(aoFechar);
  fechar.current = aoFechar;
  // Com a troca de senha aberta por cima, o Esc é dela (a pilha de diálogos cuida disso).
  usarFocoPreso(ref, () => fechar.current());

  const carregar = useCallback(() => {
    api<PerfilUsuario>('GET', '/api/eu/perfil').then((p) => {
      setPerfil(p);
      setErro('');
    }, (e) => setErro(mensagemDe(e)));
  }, []);

  useEffect(() => {
    carregar();
    // Pausa, ligação e número da unidade mudam com a gaveta aberta; o saldo da pausa aberta desce sozinho.
    let agendado: ReturnType<typeof setTimeout> | null = null;
    const pedir = () => {
      if (agendado) clearTimeout(agendado);
      agendado = setTimeout(carregar, 400);
    };
    const cancelar = ['atendimento', 'ligacao', 'wa', 'aberto'].map((t) => ouvir(t, pedir));
    const periodico = setInterval(carregar, 30_000);
    return () => {
      cancelar.forEach((c) => c());
      clearInterval(periodico);
      if (agendado) clearTimeout(agendado);
    };
  }, [carregar]);

  async function escolher(ev: ChangeEvent<HTMLInputElement>) {
    const f = ev.target.files?.[0];
    ev.target.value = '';
    if (!f) return;
    setEnviando(true);
    setEstadoFoto({ texto: 'Enviando a foto…', erro: false });
    try {
      const imagem = await prepararFoto(f);
      const r = await api<{ fotoEm: string }>('PUT', '/api/eu/foto', { imagem });
      aoMudarFoto(r.fotoEm);
      setEstadoFoto({ texto: 'Foto atualizada.', erro: false });
    } catch (e) {
      setEstadoFoto({ texto: mensagemDe(e), erro: true });
    } finally {
      setEnviando(false);
    }
  }

  async function remover() {
    setEnviando(true);
    try {
      await api('DELETE', '/api/eu/foto');
      aoMudarFoto(null);
      setEstadoFoto({ texto: 'Foto removida.', erro: false });
    } catch (e) {
      setEstadoFoto({ texto: mensagemDe(e), erro: true });
    } finally {
      setEnviando(false);
    }
  }

  const gestor = eu.papel === 'gestor';
  const papel = gestor ? 'Gestor' : 'SDR';
  const un = perfil?.unidade ?? null;
  const n = perfil?.ligacoes;

  return (
    <div className="fundo-perfil" onPointerDown={(ev) => { if (ev.target === ev.currentTarget) aoFechar(); }}>
      <aside ref={ref} tabIndex={-1} className="perfil" role="dialog" aria-modal="true" aria-labelledby="titulo-perfil">
        <div className="capa-perfil">
          <button type="button" className="btn btn-claro fechar" onClick={aoFechar}>Fechar</button>
          <FotoUsuario nome={eu.nome} url={urlFoto(eu.id, fotoEm)} grande />
          <h2 id="titulo-perfil">{eu.nome}</h2>
          <p>{papel}{un ? ` · ${un.nome}` : gestor ? ' · todas as unidades' : ''}</p>
          <div className="acoes-foto">
            <input
              ref={arquivo} id="arquivo-foto" type="file" accept={TIPOS_ACEITOS.join(',')} className="so-leitor" tabIndex={-1}
              aria-hidden="true" onChange={escolher}
            />
            <button type="button" className="btn btn-claro" disabled={enviando} onClick={() => arquivo.current?.click()}>
              {fotoEm ? 'Trocar foto' : 'Adicionar foto'}
            </button>
            {fotoEm && <button type="button" className="btn btn-claro" disabled={enviando} onClick={remover}>Remover foto</button>}
          </div>
          <p className={estadoFoto?.erro ? 'estado-foto erro' : 'estado-foto'} role="status">{estadoFoto?.texto ?? ''}</p>
        </div>

        {erro && <p className="erro bloco-perfil" role="alert">{erro}</p>}
        {!perfil && !erro && <p className="suave bloco-perfil">Carregando…</p>}

        {un && (
          <section className="bloco-perfil" aria-labelledby="perfil-unidade">
            <h3 id="perfil-unidade">Unidade</h3>
            <div className="linha-perfil"><span className="suave">Unidade</span><b>{un.nome}</b></div>
            <div className="linha-perfil">
              <span className="suave">WhatsApp</span>
              <b className={un.waConectado ? 'ok-texto' : 'off-texto'}>{un.waConectado ? 'Conectado' : 'Desconectado'}</b>
            </div>
            <div className="linha-perfil"><span className="suave">Número</span><b>{un.waNumero ?? 'Não informado'}</b></div>
            <div className="linha-perfil"><span className="suave">Horário</span><b>{resumoHorario(un.horario)}</b></div>
          </section>
        )}

        {n && (
          <section className="bloco-perfil" aria-labelledby="perfil-ligacoes">
            <h3 id="perfil-ligacoes">Minhas ligações</h3>
            <table className="tabela-perfil">
              <thead>
                <tr><td /><th scope="col">Hoje</th><th scope="col">7 dias</th></tr>
              </thead>
              <tbody>
                <tr><th scope="row">Ligações</th><td>{n.hoje.ligacoes}</td><td>{n.semana.ligacoes}</td></tr>
                <tr><th scope="row">Atendidas</th><td>{n.hoje.atendidas}</td><td>{n.semana.atendidas}</td></tr>
                <tr><th scope="row">Tempo falado</th><td>{tempoCurto(n.hoje.segundosFalados)}</td><td>{tempoCurto(n.semana.segundosFalados)}</td></tr>
                <tr><th scope="row">Avaliações marcadas</th><td className="ok-texto">{n.hoje.marcadas}</td><td className="ok-texto">{n.semana.marcadas}</td></tr>
              </tbody>
            </table>
          </section>
        )}

        {perfil?.pausas && (
          <section className="bloco-perfil" aria-labelledby="perfil-pausas">
            <h3 id="perfil-pausas">Pausas de hoje</h3>
            {([['almoco', 'Almoço', perfil.pausas.saldo.almocoMin], ['banheiro', 'Banheiro', perfil.pausas.saldo.banheiroMin]] as const).map(([m, rotulo, limite]) => {
              const b = barraPausa(perfil.pausas!.saldo[m], limite);
              return (
                <div key={m} className="cota">
                  <small><span>{rotulo}</span><span>{b.texto}</span></small>
                  <div className="barra" role="progressbar" aria-label={`${rotulo}: ${b.texto}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={b.pct}>
                    <i style={{ width: `${b.pct}%` }} />
                  </div>
                </div>
              );
            })}
            {perfil.pausas.hoje.length === 0 ? (
              <p className="suave pequeno" style={{ margin: 0 }}>Nenhuma pausa hoje.</p>
            ) : perfil.pausas.hoje.map((p) => (
              <div key={p.id} className="linha-perfil">
                <span className="suave">
                  {p.aberta ? `Desde ${hora(p.inicio)}` : `${hora(p.inicio)} às ${hora(p.fim!)}`} · {p.motivoTexto}
                  {p.liberada ? ' (liberada pelo gestor)' : ''}{p.aberta ? ' (agora)' : ''}
                </span>
                <b>{tempoCurto(p.segundos)}</b>
              </div>
            ))}
          </section>
        )}

        <div className="bloco-acao-perfil" title={ligacaoAtiva ? 'Desligue a ligação antes de trocar a senha' : undefined}>
          <button type="button" className="btn" disabled={ligacaoAtiva} onClick={() => setSenha(true)}>Alterar senha</button>
        </div>
      </aside>
      {senha && <TrocarSenha aoFechar={() => setSenha(false)} />}
    </div>
  );
}
