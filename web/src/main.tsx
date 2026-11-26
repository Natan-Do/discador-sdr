import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, quandoDeslogar, type Usuario } from './api';
import { desligarTempoReal, ligarTempoReal, ouvir } from './tempoReal';
import { liberarSom } from './toque';
import { Login } from './telas/Login';
import { Discador, useCelular, type SituacaoLigacao } from './telas/Discador';
import { Painel } from './telas/Painel';
import { Ligacoes } from './telas/Ligacoes';
import { Unidades } from './telas/gestor/Unidades';
import { Usuarios } from './telas/gestor/Usuarios';
import { Motivos } from './telas/gestor/Motivos';
import { Planilha } from './telas/gestor/Planilha';
import { Sino, type AvisoRecebido } from './telas/comum';
import { Perfil } from './telas/Perfil';
import { Topo } from './telas/Topo';
import { AlertasAusencia, useAlertasAusencia, usePermissaoNotificacao } from './telas/AlertaAusencia';
import '@fontsource/poppins/latin-400.css';
import '@fontsource/poppins/latin-500.css';
import '@fontsource/poppins/latin-600.css';
import '@fontsource/poppins/latin-700.css';
import './estilo.css';
import './estilo-gestor.css';

type Rota = 'discador' | 'painel' | 'ligacoes' | 'unidades' | 'usuarios' | 'motivos' | 'planilha';

const ROTAS_GESTOR: { id: Rota; rotulo: string }[] = [
  { id: 'discador', rotulo: 'Discador' }, { id: 'painel', rotulo: 'Painel' }, { id: 'ligacoes', rotulo: 'Ligações' },
  { id: 'unidades', rotulo: 'Unidades' }, { id: 'usuarios', rotulo: 'Usuários' }, { id: 'motivos', rotulo: 'Motivos' },
  { id: 'planilha', rotulo: 'Planilha' },
];
const ROTAS_SDR: { id: Rota; rotulo: string }[] = [
  { id: 'discador', rotulo: 'Discador' }, { id: 'painel', rotulo: 'Meu desempenho' }, { id: 'ligacoes', rotulo: 'Minhas ligações' },
];

/**
 * Tela pedida no endereço (`#/painel`); o que o papel não vê cai no discador, e o endereço passa a dizer
 * isso (um SDR que digita `#/unidades` não fica com esse endereço na barra).
 */
function rotaDoEndereco(gestor: boolean): Rota {
  const id = window.location.hash.replace(/^#\/?/, '');
  if ((gestor ? ROTAS_GESTOR : ROTAS_SDR).some((r) => r.id === id)) return id as Rota;
  if (id && id !== 'discador') {
    try {
      window.history.replaceState(null, '', '#/discador');
    } catch {
      /* sem history: só o endereço fica velho */
    }
  }
  return 'discador';
}

function useRota(gestor: boolean): [Rota, (r: Rota) => void] {
  const [rota, setRota] = useState<Rota>(() => rotaDoEndereco(gestor));
  useEffect(() => {
    const mudou = () => setRota(rotaDoEndereco(gestor));
    window.addEventListener('hashchange', mudou);
    mudou();
    return () => window.removeEventListener('hashchange', mudou);
  }, [gestor]);
  const ir = useCallback((r: Rota) => {
    window.location.hash = `#/${r}`;
  }, []);
  return [rota, ir];
}

function Menu({ rotas, atual }: { rotas: { id: Rota; rotulo: string }[]; atual: Rota }) {
  return (
    <nav className="menu" aria-label="Telas">
      {rotas.map((r) => (
        <a key={r.id} href={`#/${r.id}`} aria-current={r.id === atual ? 'page' : undefined}>{r.rotulo}</a>
      ))}
    </nav>
  );
}

/**
 * Avisos não lidos do servidor (`GET /api/avisos`), carregados ao entrar e de novo a cada aviso ao vivo
 * (SSE) ou reconexão. Ler marca no servidor (`POST /api/avisos/lidos`); os já lidos ficam na lista até
 * recarregar a página.
 */
function useAvisos() {
  const [avisos, setAvisos] = useState<AvisoRecebido[]>([]);
  const agendado = useRef<ReturnType<typeof setTimeout> | null>(null);

  const carregar = useCallback(() => {
    api<{ id: number; texto: string; criadoEm: string }[]>('GET', '/api/avisos').then((lista) => {
      setAvisos((atuais) => {
        const porId = new Map(atuais.map((a) => [a.id, a]));
        for (const n of lista) if (!porId.has(n.id)) porId.set(n.id, { id: n.id, texto: n.texto, em: n.criadoEm, lido: false });
        return [...porId.values()].sort((a, b) => b.em.localeCompare(a.em) || b.id - a.id).slice(0, 100);
      });
    }, () => undefined);
  }, []);

  useEffect(() => {
    carregar();
    // Vários avisos seguidos viram uma consulta só.
    const pedir = () => {
      if (agendado.current) clearTimeout(agendado.current);
      agendado.current = setTimeout(() => { agendado.current = null; carregar(); }, 300);
    };
    const cancelar = [ouvir('aviso', pedir), ouvir('aberto', pedir)];
    return () => {
      cancelar.forEach((c) => c());
      if (agendado.current) clearTimeout(agendado.current);
    };
  }, [carregar]);

  const atuais = useRef(avisos);
  atuais.current = avisos;
  const lerTodos = useCallback(() => {
    const ids = atuais.current.filter((x) => !x.lido).map((x) => x.id);
    if (!ids.length) return;
    api('POST', '/api/avisos/lidos', { ids }).catch(() => undefined);
    setAvisos((a) => a.map((x) => (ids.includes(x.id) ? { ...x, lido: true } : x)));
  }, []);
  return { avisos, lerTodos };
}

function Logado({ eu, aoSair, entrouAgora }: { eu: Usuario; aoSair: () => void; entrouAgora: boolean }) {
  const gestor = eu.papel === 'gestor';
  const celular = useCelular();
  const [rota, ir] = useRota(gestor);
  const { avisos, lerTodos } = useAvisos();
  const [perfil, setPerfil] = useState(false);
  const [fotoEm, setFotoEm] = useState<string | null>(eu.fotoEm ?? null);
  const [situacao, setSituacao] = useState<SituacaoLigacao>({ ativa: false, nome: null, recebidas: 0 });
  const voltarAoDiscador = useCallback(() => ir('discador'), [ir]);
  const abrirPerfil = useCallback(() => setPerfil(true), []);
  const fecharPerfil = useCallback(() => setPerfil(false), []);
  // Gestor: alerta de SDR fora do discador (abre sozinho, com som; notificação do sistema com a aba em segundo plano).
  const ausencias = useAlertasAusencia(gestor, eu.id);
  const notificacao = usePermissaoNotificacao();

  const rotas = gestor ? ROTAS_GESTOR : ROTAS_SDR;
  // SDR no celular: "Meu desempenho" e "Ligações" são abas do discador (barra de baixo), não telas à parte.
  const sdrCelular = !gestor && celular;
  const emDiscador = rota === 'discador' || sdrCelular;
  const menu = sdrCelular ? null : <Menu rotas={rotas} atual={rota} />;
  const sino = <Sino avisos={avisos} aoLer={lerTodos} />;

  return (
    <>
      {/* O discador fica montado (escondido) em outras telas: a ligação e o áudio não caem ao navegar. */}
      <div hidden={!emDiscador}>
        <Discador
          eu={eu} aoSair={aoSair} visivel={emDiscador} aoPrecisarDeTela={voltarAoDiscador} aoMudarSituacao={setSituacao}
          comecarAoEntrar={entrouAgora} aoAbrirPerfil={abrirPerfil} aoFecharPerfil={fecharPerfil} fotoEm={fotoEm}
          menu={menu} sino={sino} desempenho={sdrCelular ? <Painel gestor={false} /> : undefined}
          ligacoes={sdrCelular ? <Ligacoes gestor={false} /> : undefined}
        />
      </div>
      {!emDiscador && (
        <div className={celular ? 'app app-cel' : 'app'}>
          {/* Como no discador: sair no meio da ligação deixaria o lead ouvindo silêncio. */}
          <Topo
            eu={eu} gestor={gestor} celular={celular} menu={menu} sino={sino} ativa={situacao.ativa}
            aoSair={aoSair} aoAbrirPerfil={abrirPerfil} fotoEm={fotoEm}
          />
          {(situacao.ativa || situacao.recebidas > 0) && (
            <div className={situacao.ativa ? 'faixa faixa-recebida faixa-topo' : 'faixa faixa-alerta faixa-topo'} role="status">
              <span className="faixa-texto">
                {situacao.ativa
                  ? <strong>Em ligação com {situacao.nome}</strong>
                  : <strong>{situacao.recebidas === 1 ? 'Ligação recebida' : `${situacao.recebidas} ligações recebidas`} na unidade</strong>}
              </span>
              <button type="button" className="btn btn-pequeno" onClick={voltarAoDiscador}>
                {situacao.ativa ? 'Voltar à ligação' : 'Ver no discador'}
              </button>
            </div>
          )}
          <div className="app-conteudo" style={{ minHeight: 0 }}>
            {rota === 'painel' && <Painel gestor={gestor} aoNavegar={(r) => ir(r as Rota)} />}
            {rota === 'ligacoes' && <Ligacoes gestor={gestor} />}
            {gestor && rota === 'unidades' && <Unidades />}
            {gestor && rota === 'usuarios' && <Usuarios eu={eu} />}
            {gestor && rota === 'motivos' && <Motivos />}
            {gestor && rota === 'planilha' && <Planilha />}
          </div>
        </div>
      )}
      {perfil && (
        <Perfil eu={eu} fotoEm={fotoEm} aoMudarFoto={setFotoEm} aoFechar={fecharPerfil} ligacaoAtiva={situacao.ativa} />
      )}
      {gestor && (
        <AlertasAusencia {...ausencias} aoCiente={ausencias.ciente} permissao={notificacao.permissao} aoPedirPermissao={notificacao.pedir} />
      )}
    </>
  );
}

function App() {
  // undefined = conferindo a sessão; null = tela de login.
  const [eu, setEu] = useState<Usuario | null | undefined>(undefined);
  const [erroInicio, setErroInicio] = useState('');
  // Entrou por esta tela (clique de Entrar): o SDR começa o atendimento sem outro clique. Sessão que já existia não.
  const [entrouAgora, setEntrouAgora] = useState(false);

  const conferir = useCallback(() => {
    setErroInicio('');
    api<Usuario>('GET', '/api/eu').then(setEu, (e: { status?: number; message?: string }) => {
      if (e.status === 401) setEu(null);
      else setErroInicio(e.message ?? 'Erro ao carregar');
    });
  }, []);

  useEffect(() => {
    quandoDeslogar(() => setEu(null));
    conferir();
    // O navegador só libera som (toque de ligação recebida) depois de um gesto do usuário.
    const liberar = () => liberarSom();
    document.addEventListener('pointerdown', liberar, { once: true });
    document.addEventListener('keydown', liberar, { once: true });
    return () => quandoDeslogar(null);
  }, [conferir]);

  const logado = !!eu;
  useEffect(() => {
    if (!logado) return;
    ligarTempoReal();
    return () => desligarTempoReal();
  }, [logado]);

  if (eu === undefined) {
    return (
      <div className="tela-centro">
        {erroInicio ? (
          <div className="cartao-centro">
            <p className="erro" role="alert">{erroInicio}</p>
            <button type="button" className="btn btn-primario" onClick={conferir}>Tentar de novo</button>
          </div>
        ) : (
          <p className="suave">Carregando…</p>
        )}
      </div>
    );
  }
  // Depois do login, busca /api/eu para trazer a unidade e o estado do WhatsApp.
  if (eu === null) {
    return <Login aoEntrar={(u) => { setEntrouAgora(true); api<Usuario>('GET', '/api/eu').then(setEu, () => setEu(u)); }} />;
  }

  const sair = async () => {
    await api('POST', '/api/sair').catch(() => undefined);
    setEntrouAgora(false);
    setEu(null);
  };
  return <Logado key={eu.id} eu={eu} aoSair={sair} entrouAgora={entrouAgora} />;
}

createRoot(document.getElementById('raiz')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
