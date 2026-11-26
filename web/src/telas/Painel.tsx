import { useEffect, useMemo, useState } from 'react';
import {
  api, mensagemDe, type EstadoWa, type ItemAusencia, type Painel as DadosPainel, type PlanilhaConfig, type CodigoPausa, type SituacaoSdr,
  type Unidade, type UsuarioGestor,
} from '../api';
import { haPausa } from './Atendimento';
import { Janela } from './comum';
import { ouvir } from '../tempoReal';
import { dataHora, diaCurto, diaCompleto, horaOuDia, horasMin, hojeSP, inteiro, minSeg, percentual, somarDias } from '../formato';
import { duracaoFora } from '../presenca';
import { usePermissaoNotificacao } from './AlertaAusencia';

// ---------- período e filtros (compartilhados com a lista de ligações) ----------

export type Preset = 'hoje' | '7' | '30' | 'personalizado';
const PRESETS: { id: Preset; rotulo: string }[] = [
  { id: 'hoje', rotulo: 'Hoje' }, { id: '7', rotulo: '7 dias' }, { id: '30', rotulo: '30 dias' }, { id: 'personalizado', rotulo: 'Personalizado' },
];

export type Filtros = {
  preset: Preset; setPreset: (p: Preset) => void;
  de: string; ate: string; setDe: (d: string) => void; setAte: (d: string) => void;
  unidade: string; setUnidade: (v: string) => void; sdr: string; setSdr: (v: string) => void;
  /** Texto de erro do período personalizado ('' quando válido). */
  erro: string;
  /** Parâmetros prontos para a URL (sem `?`). */
  consulta: string;
};

export function useFiltros(inicial: Preset = '7'): Filtros {
  const [preset, setPreset] = useState<Preset>(inicial);
  const hoje = hojeSP();
  const [deLivre, setDe] = useState(() => somarDias(hoje, -6));
  const [ateLivre, setAte] = useState(hoje);
  const [unidade, setUnidade] = useState('');
  const [sdr, setSdr] = useState('');

  let de = deLivre;
  let ate = ateLivre;
  if (preset === 'hoje') [de, ate] = [hoje, hoje];
  if (preset === '7') [de, ate] = [somarDias(hoje, -6), hoje];
  if (preset === '30') [de, ate] = [somarDias(hoje, -29), hoje];

  let erro = '';
  if (!de || !ate) erro = 'Informe as duas datas';
  else if (de > ate) erro = 'A data inicial deve ser anterior ou igual à final';
  else if (Date.parse(ate) - Date.parse(de) >= 366 * 86_400_000) erro = 'Período longo demais (máximo de 366 dias)';

  const p = new URLSearchParams({ de, ate });
  if (unidade) p.set('unidade', unidade);
  if (sdr) p.set('sdr', sdr);
  return { preset, setPreset, de, ate, setDe, setAte, unidade, setUnidade: (v) => { setUnidade(v); setSdr(''); }, sdr, setSdr, erro, consulta: p.toString() };
}

export function BarraFiltros({ f, gestor }: { f: Filtros; gestor: boolean }) {
  const [unidades, setUnidades] = useState<Unidade[]>([]);
  const [sdrs, setSdrs] = useState<UsuarioGestor[]>([]);
  useEffect(() => {
    if (!gestor) return;
    api<Unidade[]>('GET', '/api/gestor/unidades').then(setUnidades, () => undefined);
    api<UsuarioGestor[]>('GET', '/api/gestor/usuarios').then((us) => setSdrs(us.filter((u) => u.papel === 'sdr')), () => undefined);
  }, [gestor]);
  const sdrsVisiveis = sdrs.filter((s) => !f.unidade || String(s.unidadeId) === f.unidade);

  return (
    <div className="barra-filtros">
      <div role="group" aria-label="Período" className="segmentado">
        {PRESETS.map((p) => (
          <button key={p.id} type="button" aria-pressed={f.preset === p.id} onClick={() => f.setPreset(p.id)}>{p.rotulo}</button>
        ))}
      </div>
      {f.preset === 'personalizado' && (
        <>
          <label className="filtro"><span>De</span><input type="date" value={f.de} max={hojeSP()} onChange={(e) => f.setDe(e.target.value)} /></label>
          <label className="filtro"><span>Até</span><input type="date" value={f.ate} max={hojeSP()} onChange={(e) => f.setAte(e.target.value)} /></label>
        </>
      )}
      {gestor && (
        <>
          <label className="filtro">
            <span>Unidade</span>
            <select value={f.unidade} onChange={(e) => f.setUnidade(e.target.value)}>
              <option value="">Todas</option>
              {unidades.map((u) => <option key={u.id} value={u.id}>{u.nome}</option>)}
            </select>
          </label>
          <label className="filtro">
            <span>SDR</span>
            <select value={f.sdr} onChange={(e) => f.setSdr(e.target.value)}>
              <option value="">Todos</option>
              {sdrsVisiveis.map((s) => <option key={s.id} value={s.id}>{s.nome}</option>)}
            </select>
          </label>
        </>
      )}
      {f.erro && <span className="erro" role="alert">{f.erro}</span>}
    </div>
  );
}

// ---------- painel ----------

function Cartao({ rotulo, valor, extra, verde }: { rotulo: string; valor: string; extra?: string; verde?: boolean }) {
  return (
    <div className="numero">
      <div className="numero-rotulo">{rotulo}</div>
      <div className={verde ? 'numero-valor verde' : 'numero-valor'}>
        {valor}{extra && <span className="numero-extra"> {extra}</span>}
      </div>
    </div>
  );
}

type LinhaNumeros = DadosPainel['totais'];

const SITUACOES: Record<SituacaoSdr['situacao'], { texto: string; cor: string }> = {
  disponivel: { texto: 'Disponível', cor: 'verde' },
  em_ligacao: { texto: 'Em ligação', cor: 'azul' },
  resultado: { texto: 'Preenchendo resultado', cor: 'amarelo' },
  pausado: { texto: 'Pausado', cor: 'vermelho' },
  fora: { texto: 'Fora do sistema', cor: 'cinza' },
};
/** De quanto em quanto tempo a situação é pedida de novo (conexão que caiu não gera evento). */
const SITUACAO_MS = 30_000;

/** Minutos inteiros (arredondados para baixo) de um saldo em segundos. */
const minutos = (s: number) => `${Math.floor(s / 60)} min`;

/**
 * Situação agora de cada SDR: ao abrir, a cada 30 s, ao reconectar e no evento `situacao-sdr`. Mostra o que resta
 * de pausa hoje e o botão "Liberar pausa" (código de 6 dígitos, mostrado uma única vez).
 */
function SituacaoSdrs({ unidade }: { unidade: string }) {
  const [lista, setLista] = useState<SituacaoSdr[] | null>(null);
  const [erro, setErro] = useState('');
  const [liberando, setLiberando] = useState<number | null>(null);
  const [codigo, setCodigo] = useState<CodigoPausa | null>(null);
  const [erroLiberar, setErroLiberar] = useState('');
  // Alerta de SDR fora do discador também com o discador em segundo plano (o pedido precisa de um clique).
  const notificacao = usePermissaoNotificacao();

  useEffect(() => {
    let vivo = true;
    let pedido = 0;
    let espera: ReturnType<typeof setTimeout> | null = null;
    const buscar = () => {
      const n = ++pedido; // resposta de um pedido anterior que chegue depois é descartada
      api<SituacaoSdr[]>('GET', unidade ? `/api/painel/sdrs?unidade=${unidade}` : '/api/painel/sdrs').then(
        (l) => { if (vivo && n === pedido) { setLista(l); setErro(''); } },
        (e) => { if (vivo && n === pedido) setErro(mensagemDe(e)); },
      );
    };
    // Vários eventos seguidos viram uma consulta só.
    const pedir = () => {
      if (espera) return;
      espera = setTimeout(() => { espera = null; buscar(); }, 300);
    };
    setLista(null);
    buscar();
    const periodica = setInterval(buscar, SITUACAO_MS);
    const cancelar = [ouvir('situacao-sdr', pedir), ouvir('aberto', pedir), ouvir('ausencia', pedir)];
    return () => {
      vivo = false;
      clearInterval(periodica);
      if (espera) clearTimeout(espera);
      cancelar.forEach((c) => c());
    };
  }, [unidade]);

  async function liberar(s: SituacaoSdr) {
    setLiberando(s.id);
    setErroLiberar('');
    try {
      setCodigo(await api<CodigoPausa>('POST', `/api/painel/sdrs/${s.id}/liberar-pausa`, {}));
    } catch (e) {
      setErroLiberar(`${s.nome}: ${mensagemDe(e)}`);
    } finally {
      setLiberando(null);
    }
  }

  return (
    <section className="painel" aria-label="Situação dos SDRs">
      <div className="painel-topo">
        <h2>Situação dos SDRs</h2><span className="pequeno suave">agora</span>
        <span className="espaco" />
        {notificacao.permissao === 'default' && (
          <button type="button" className="link pequeno" onClick={notificacao.pedir}>Ativar notificações do sistema</button>
        )}
      </div>
      {erro && <p className="erro" role="alert" style={{ padding: '12px 20px' }}>{erro}</p>}
      {erroLiberar && <p className="erro" role="alert" style={{ padding: '12px 20px' }}>{erroLiberar}</p>}
      {lista === null && !erro && <p className="vazio">Carregando…</p>}
      {lista?.length === 0 && <p className="vazio">Nenhum SDR ativo.</p>}
      {!!lista?.length && (
        <ul className="lista-situacao">
          {lista.map((s) => {
            const t = SITUACOES[s.situacao];
            return (
              <li key={s.id}>
                <div className="situacao-nome">
                  <div className="forte">{s.nome}</div>
                  <div className="pequeno suave">
                    {s.unidade ? `${s.unidade} · ` : ''}pausa hoje: almoço {minutos(s.saldoPausa.almoco)}, banheiro {minutos(s.saldoPausa.banheiro)}
                  </div>
                </div>
                <div className="situacao-estado">
                  {s.ausente?.motivo === 'fechou' && (
                    <span className="selo selo-fora-discador">Fechou o discador às {horaOuDia(s.ausente.desde)}</span>
                  )}
                  {s.ausente?.motivo === 'saiu' && <span className="pequeno suave">Saiu às {horaOuDia(s.ausente.desde)}</span>}
                  <span className={`selo selo-${t.cor}`}>{t.texto}</span>
                  {s.pausa && (
                    <span className="pequeno suave">
                      {s.pausa.motivoTexto} · {haPausa(s.pausa.desde, Date.parse(s.pausa.desde) + s.pausa.segundos * 1000)}
                      {s.pausa.restante !== null && ` · termina em ${minutos(s.pausa.restante + 59)}`}
                    </span>
                  )}
                  <button
                    type="button" className="btn btn-pequeno" disabled={liberando !== null}
                    onClick={() => void liberar(s)} aria-label={`Liberar pausa para ${s.nome}`}
                  >
                    {liberando === s.id ? 'Gerando…' : 'Liberar pausa'}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {codigo && (
        <Janela titulo="Código para liberar pausa" aoFechar={() => setCodigo(null)} estreita fecharComEsc={false}>
          <p style={{ margin: 0 }}>
            Passe este código para <strong>{codigo.sdr.nome}</strong>. Ele vale para uma pausa extra, uma única vez, até{' '}
            {new Date(codigo.expiraEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}.
          </p>
          <p className="codigo-pausa" aria-label={`Código ${codigo.codigo.split('').join(' ')}`}>{codigo.codigo}</p>
          <p className="pequeno suave" style={{ margin: 0 }}>O código não aparece de novo: se perder, gere outro (o anterior deixa de valer).</p>
          <div className="linha-botoes">
            <button type="button" className="btn btn-primario" onClick={() => setCodigo(null)}>Fechar</button>
          </div>
        </Janela>
      )}
    </section>
  );
}

const MOTIVO_AUSENCIA: Record<ItemAusencia['motivo'], string> = { fechou: 'Fechou sem sair', saiu: 'Saiu' };

/**
 * Histórico de ausências por SDR no período (dentro do horário da unidade): fechou o discador sem sair (alerta) ou
 * saiu pelo botão; início, fim (volta ou fim do expediente) e duração. Atualiza com os eventos de ausência.
 */
function Ausencias({ consulta, valido }: { consulta: string; valido: boolean }) {
  const [lista, setLista] = useState<ItemAusencia[] | null>(null);
  const [erro, setErro] = useState('');
  const [atualiza, setAtualiza] = useState(0);
  useEffect(() => {
    let espera: ReturnType<typeof setTimeout> | null = null;
    const cancelar = ouvir('ausencia', () => {
      if (espera) return;
      espera = setTimeout(() => { espera = null; setAtualiza((n) => n + 1); }, 1000);
    });
    return () => { cancelar(); if (espera) clearTimeout(espera); };
  }, []);
  useEffect(() => {
    if (!valido) return;
    let vivo = true;
    api<ItemAusencia[]>('GET', `/api/painel/ausencias?${consulta}`).then(
      (l) => { if (vivo) { setLista(l); setErro(''); } },
      (e) => { if (vivo) setErro(mensagemDe(e)); },
    );
    return () => { vivo = false; };
  }, [consulta, valido, atualiza]);

  return (
    <section className="painel" aria-label="Ausências dos SDRs">
      <div className="painel-topo">
        <h2>Ausências</h2>
        <span className="pequeno suave">fechou o discador sem sair ou saiu, no horário da unidade</span>
      </div>
      {erro && <p className="erro" role="alert" style={{ padding: '12px 20px' }}>{erro}</p>}
      {lista === null && !erro && <p className="vazio">Carregando…</p>}
      {lista?.length === 0 && <p className="vazio">Nenhuma ausência no período.</p>}
      {!!lista?.length && (
        <div className="tabela-caixa">
          <table className="tabela tabela-cartoes">
            <thead>
              <tr>
                <th scope="col">SDR · unidade</th>
                <th scope="col">Motivo</th>
                <th scope="col">Início</th>
                <th scope="col">Fim</th>
                <th scope="col" className="num">Duração</th>
              </tr>
            </thead>
            <tbody>
              {lista.map((a) => (
                <tr key={a.id}>
                  <td data-rotulo="SDR"><div><div className="forte">{a.sdrNome}</div><div className="pequeno suave">{a.unidade}</div></div></td>
                  <td data-rotulo="Motivo">
                    <div>
                      <span className={a.motivo === 'fechou' ? 'selo selo-vermelho' : 'selo selo-cinza'}>{MOTIVO_AUSENCIA[a.motivo]}</span>
                      {a.motivo === 'fechou' && <div className="pequeno suave">{a.situacao}</div>}
                    </div>
                  </td>
                  <td data-rotulo="Início">{dataHora(a.inicio)}</td>
                  <td data-rotulo="Fim">
                    {a.fim ? `${dataHora(a.fim)}${a.fimPor === 'expediente' ? ' (fim do expediente)' : ''}` : 'Ainda fora'}
                  </td>
                  <td className="num" data-rotulo="Duração">{duracaoFora(a.segundos)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Tabela({ titulo, colunaNome, linhas, comPausa }: {
  titulo: string; colunaNome: string; linhas: { id: number; nome: string; detalhe?: string | null; n: LinhaNumeros }[];
  comPausa?: boolean;
}) {
  return (
    <section className="painel" aria-label={titulo}>
      <div className="painel-topo"><h2>{titulo}</h2></div>
      {linhas.length === 0 ? <p className="vazio">Nada no período.</p> : (
        <div className="tabela-caixa">
          <table className="tabela">
            <thead>
              <tr>
                <th scope="col">{colunaNome}</th>
                <th scope="col" className="num">Ligações</th>
                <th scope="col" className="num">Atendidas</th>
                <th scope="col" className="num">Tempo falado</th>
                {comPausa && <th scope="col" className="num">Pausado</th>}
                <th scope="col" className="num">Marcadas</th>
                <th scope="col" className="num">Conversão</th>
                <th scope="col" className="num">Leads novos</th>
                <th scope="col" className="num">Na fila</th>
              </tr>
            </thead>
            <tbody>
              {linhas.map(({ id, nome, detalhe, n }) => (
                <tr key={id}>
                  <th scope="row"><div className="forte">{nome}</div>{detalhe && <div className="pequeno suave">{detalhe}</div>}</th>
                  <td className="num">{inteiro(n.ligacoes)}</td>
                  <td className="num">{inteiro(n.atendidas)}</td>
                  <td className="num">{horasMin(n.segundosFalados)}</td>
                  {comPausa && <td className="num">{horasMin(n.segundosPausado)}</td>}
                  <td className="num marcadas">{inteiro(n.marcadas)}</td>
                  <td className="num">{percentual(n.conversao)}</td>
                  <td className="num">{inteiro(n.leadsNovos)}</td>
                  <td className="num">{inteiro(n.naFilaAgora)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PorDia({ dias }: { dias: DadosPainel['porDia'] }) {
  const maximo = Math.max(1, ...dias.map((d) => d.ligacoes));
  const rotular = dias.length <= 14;
  return (
    <section className="painel" aria-label="Ligações por dia">
      <div className="painel-topo">
        <h2>Ligações por dia</h2>
        <span className="legenda"><i className="amostra" /> ligações <i className="amostra verde" /> marcadas</span>
      </div>
      <div className="dias" role="list">
        {dias.map((d) => (
          <div key={d.dia} className="dia" role="listitem" title={`${diaCompleto(d.dia)}: ${d.ligacoes} ligações, ${d.marcadas} marcadas`}
            aria-label={`${diaCompleto(d.dia)}: ${d.ligacoes} ligações, ${d.marcadas} marcadas`}>
            <span className="dia-valor">{d.ligacoes || ''}</span>
            <div className="dia-coluna">
              <div className="dia-barra" style={{ height: `${(d.ligacoes / maximo) * 100}%` }}>
                <div className="dia-marcadas" style={{ height: d.ligacoes ? `${(d.marcadas / d.ligacoes) * 100}%` : 0 }} />
              </div>
            </div>
            <span className="dia-rotulo">{rotular ? diaCurto(d.dia) : ''}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function MotivosPerda({ motivos }: { motivos: DadosPainel['motivosPerda'] }) {
  const maximo = Math.max(1, ...motivos.map((m) => m.qtd));
  return (
    <section className="painel painel-corpo" aria-label="Motivos de perda">
      <h2>Por que não marcou</h2>
      {motivos.length === 0 && <p className="suave" style={{ margin: 0 }}>Nenhuma perda no período.</p>}
      {motivos.map((m) => (
        <div key={m.motivo} className="barra-h">
          <div className="barra-h-texto"><span>{m.motivo}</span><span className="forte">{inteiro(m.qtd)}</span></div>
          <div className="barra-h-trilho"><div className="barra-h-cheia" style={{ width: `${(m.qtd / maximo) * 100}%` }} /></div>
        </div>
      ))}
    </section>
  );
}

const TEXTO_WA: Record<string, { texto: string; cor: 'ok' | 'off' | 'espera' }> = {
  conectado: { texto: 'conectado', cor: 'ok' },
  aguardando_qr: { texto: 'aguardando leitura do QR', cor: 'espera' },
  sem_sessao: { texto: 'sem número conectado', cor: 'off' },
  indisponivel: { texto: 'estado indisponível', cor: 'espera' },
};
export const textoWa = (estado: string, conectado: boolean) => TEXTO_WA[conectado ? 'conectado' : estado] ?? { texto: 'desconectado', cor: 'off' as const };

function NumerosEPlanilha({ aoNavegar }: { aoNavegar?: (rota: string) => void }) {
  const [numeros, setNumeros] = useState<EstadoWa[] | null>(null);
  const [erro, setErro] = useState('');
  const [planilha, setPlanilha] = useState<{ cfg: PlanilhaConfig; pendentes: number; ultimoErro: string | null } | null>(null);

  useEffect(() => {
    api<EstadoWa[]>('GET', '/api/gestor/wa').then(setNumeros, (e) => setErro(mensagemDe(e)));
    Promise.all([api<PlanilhaConfig>('GET', '/api/gestor/planilha'), api<{ erro: string | null }[]>('GET', '/api/gestor/planilha/fila')])
      .then(([cfg, fila]) => setPlanilha({ cfg, pendentes: fila.length, ultimoErro: fila.find((x) => x.erro)?.erro ?? null }), () => undefined);
  }, []);
  useEffect(() => ouvir('wa', (ev: { unidadeId: number; conectado: boolean; estado?: string }) => {
    setNumeros((ns) => ns && ns.map((n) => (n.unidadeId === ev.unidadeId
      ? { ...n, conectado: ev.conectado, estado: ev.estado ?? (ev.conectado ? 'conectado' : 'desconectado') } : n)));
  }), []);

  return (
    <section className="painel painel-corpo" aria-label="Números das unidades">
      <h2>Números do WhatsApp</h2>
      {erro && <p className="erro">{erro}</p>}
      {numeros === null && !erro && <p className="suave" style={{ margin: 0 }}>Carregando…</p>}
      {numeros?.map((n) => {
        const t = textoWa(n.estado, n.conectado);
        return (
          <div key={n.unidadeId} className="linha-wa">
            <span className={`ponto-wa ${t.cor}`} aria-hidden="true" />
            <span>{n.nome}</span>
            {t.cor === 'ok'
              ? <span className="wa-estado ok">{t.texto}</span>
              : (
                <button type="button" className="link" onClick={() => aoNavegar?.('unidades')}>
                  {t.texto} · reconectar
                </button>
              )}
          </div>
        );
      })}
      {planilha && (
        <div className="rodape-painel">
          Planilha:{' '}
          {!planilha.cfg.configurada
            ? <button type="button" className="link" onClick={() => aoNavegar?.('planilha')}>não configurada</button>
            : planilha.pendentes === 0
              ? <span className="forte" style={{ color: 'var(--verde-texto)' }}>em dia</span>
              : (
                <button type="button" className="link" onClick={() => aoNavegar?.('planilha')}>
                  {planilha.pendentes} {planilha.pendentes === 1 ? 'envio pendente' : 'envios pendentes'}
                </button>
              )}
          {planilha.ultimoErro && <div className="pequeno suave">Último erro: {planilha.ultimoErro}</div>}
        </div>
      )}
    </section>
  );
}

export function Painel({ gestor, aoNavegar }: { gestor: boolean; aoNavegar?: (rota: string) => void }) {
  const f = useFiltros('7');
  const [dados, setDados] = useState<DadosPainel | null>(null);
  const [erro, setErro] = useState('');
  const [atualiza, setAtualiza] = useState(0);
  const [carregando, setCarregando] = useState(false);

  const consulta = f.consulta;
  const valido = f.erro === '';
  useEffect(() => {
    if (!valido) return;
    let vivo = true;
    setCarregando(true);
    api<DadosPainel>('GET', `/api/painel?${consulta}`).then(
      (d) => { if (vivo) { setDados(d); setErro(''); setCarregando(false); } },
      (e) => { if (vivo) { setErro(mensagemDe(e)); setCarregando(false); } },
    );
    return () => { vivo = false; };
  }, [consulta, valido, atualiza]);

  // Avisos (ex.: lead parado) e mudanças na fila atualizam os números, no máximo uma vez por segundo.
  useEffect(() => {
    let espera: ReturnType<typeof setTimeout> | null = null;
    const pedir = () => {
      if (espera) return;
      espera = setTimeout(() => { espera = null; setAtualiza((n) => n + 1); }, 1000);
    };
    const cancelar = [ouvir('aviso', pedir), ouvir('fila', pedir)];
    return () => { cancelar.forEach((c) => c()); if (espera) clearTimeout(espera); };
  }, []);

  const t = dados?.totais;
  const paradas = (dados?.porUnidade ?? []).filter((u) => u.leadsParados > 0);
  const textoLimite = (min: number) => (min % 60 === 0 ? `${min / 60} ${min === 60 ? 'hora' : 'horas'}` : `${min} min`);
  const linhasSdr = useMemo(() => (dados?.porSdr ?? []).map((s) => ({ id: s.id, nome: s.nome, detalhe: s.unidade, n: s })), [dados]);
  const linhasUnidade = useMemo(() => (dados?.porUnidade ?? []).map((u) => ({ id: u.id, nome: u.nome, n: u })), [dados]);

  return (
    <div className="pagina">
      <h1 className="titulo-pagina">{gestor ? 'Painel' : 'Meu desempenho'}</h1>
      <BarraFiltros f={f} gestor={gestor} />
      {erro && (
        <div className="faixa faixa-erro" role="alert" style={{ margin: 0 }}>
          <span className="faixa-texto">{erro}</span>
          <button type="button" className="btn btn-pequeno" onClick={() => setAtualiza((n) => n + 1)}>Tentar de novo</button>
        </div>
      )}
      <section className={carregando ? 'cartoes carregando' : 'cartoes'} aria-label="Totais do período" aria-busy={carregando}>
        <Cartao rotulo="Ligações" valor={t ? inteiro(t.ligacoes) : '–'} />
        <Cartao rotulo="Atendidas" valor={t ? inteiro(t.atendidas) : '–'} extra={t && t.ligacoes ? percentual(t.taxaAtendimento) : undefined} />
        <Cartao rotulo="Tempo falado" valor={t ? horasMin(t.segundosFalados) : '–'} />
        <Cartao rotulo="Média por atendida" valor={t ? minSeg(t.mediaSegundosAtendida) : '–'} />
        <Cartao rotulo="Avaliações marcadas" valor={t ? inteiro(t.marcadas) : '–'} verde />
        <Cartao rotulo="Conversão" valor={t ? percentual(t.conversao) : '–'} />
        {gestor && <Cartao rotulo="Leads novos" valor={t ? inteiro(t.leadsNovos) : '–'} />}
        {gestor && <Cartao rotulo="Na fila agora" valor={t ? inteiro(t.naFilaAgora) : '–'} />}
      </section>

      {dados && paradas.map((u) => (
        <div key={u.id} className="faixa faixa-erro" role="alert" style={{ margin: 0 }}>
          <span className="faixa-texto">
            {u.nome}: {u.leadsParados} {u.leadsParados === 1 ? 'lead novo sem nenhuma ligação' : 'leads novos sem nenhuma ligação'} há
            mais de {textoLimite(dados.alertaParadoMin)} (dentro do horário da unidade).
          </span>
        </div>
      ))}

      {dados && (
        <div className={gestor ? 'grade-painel' : 'grade-painel unica'}>
          <div className="coluna">
            {gestor && <SituacaoSdrs unidade={f.unidade} />}
            {gestor && <Tabela titulo="Por SDR" colunaNome="SDR · unidade" linhas={linhasSdr} comPausa />}
            {gestor && <Ausencias consulta={consulta} valido={valido} />}
            {gestor && <Tabela titulo="Por unidade" colunaNome="Unidade" linhas={linhasUnidade} />}
            <PorDia dias={dados.porDia} />
          </div>
          <div className="coluna">
            <MotivosPerda motivos={dados.motivosPerda} />
            {gestor && <NumerosEPlanilha aoNavegar={aoNavegar} />}
          </div>
        </div>
      )}
      {dados && (
        <p className="pequeno suave" style={{ margin: 0 }}>
          Período de {diaCompleto(f.de)} a {diaCompleto(f.ate)}. Atualizado às {dataHora(new Date().toISOString()).slice(-5)}.
          {' '}<button type="button" className="link" onClick={() => setAtualiza((n) => n + 1)}>Atualizar</button>
        </p>
      )}
    </div>
  );
}
