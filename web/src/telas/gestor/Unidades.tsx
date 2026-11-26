import { useEffect, useRef, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import { api, mensagemDe, type EstadoWa, type Horario, type Unidade } from '../../api';
import { ouvir } from '../../tempoReal';
import { Confirmar, Janela } from '../comum';
import { textoWa } from '../Painel';

const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

/** Desenha o texto do QR num canvas (preto sobre branco, legível também no tema escuro). */
function CodigoQr({ texto }: { texto: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [falhou, setFalhou] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    setFalhou(false);
    QRCode.toCanvas(ref.current, texto, { width: 260, margin: 2, errorCorrectionLevel: 'M' }).catch(() => setFalhou(true));
  }, [texto]);
  if (falhou) return <p className="erro">Não foi possível desenhar o QR. Clique em Conectar de novo.</p>;
  return <canvas ref={ref} className="qr" role="img" aria-label="QR code para parear o WhatsApp" />;
}

type Estado = { estado: string; conectado: boolean };

export function Unidades() {
  const [unidades, setUnidades] = useState<Unidade[] | null>(null);
  const [estados, setEstados] = useState<Record<number, Estado>>({});
  const [qrs, setQrs] = useState<Record<number, string>>({});
  const [ocupada, setOcupada] = useState<number | null>(null);
  const [erro, setErro] = useState('');
  const [editando, setEditando] = useState<Unidade | null>(null);
  const [desconectando, setDesconectando] = useState<Unidade | null>(null);

  function carregar() {
    api<Unidade[]>('GET', '/api/gestor/unidades').then(setUnidades, (e) => setErro(mensagemDe(e)));
    api<EstadoWa[]>('GET', '/api/gestor/wa').then((ws) => {
      setEstados(Object.fromEntries(ws.map((w) => [w.unidadeId, { estado: w.estado, conectado: w.conectado }])));
    }, () => undefined);
  }
  useEffect(carregar, []);

  useEffect(() => ouvir('wa', (ev: { unidadeId: number; conectado: boolean; estado?: string; qr?: string }) => {
    setEstados((e) => ({
      ...e,
      [ev.unidadeId]: { conectado: ev.conectado, estado: ev.estado ?? (ev.conectado ? 'conectado' : 'desconectado') },
    }));
    setQrs((q) => {
      if (ev.qr && !ev.conectado) return { ...q, [ev.unidadeId]: ev.qr };
      if (!ev.conectado && ev.estado !== 'desconectado') return q; // estado intermediário: mantém o QR na tela
      const { [ev.unidadeId]: _antigo, ...resto } = q;
      return resto;
    });
  }), []);

  async function conectar(u: Unidade) {
    setOcupada(u.id);
    setErro('');
    try {
      const r = await api<{ ok: boolean; sessao: string }>('POST', `/api/gestor/unidades/${u.id}/conectar`);
      // A sessão nasce no primeiro Conectar: sem guardá-la aqui, "Desconectar" ficaria desabilitado até recarregar.
      setUnidades((us) => us && us.map((x) => (x.id === u.id ? { ...x, sessaoWa: r.sessao } : x)));
      // O QR chega pelo evento `wa`; até lá, a unidade fica "aguardando".
      setEstados((e) => (e[u.id]?.conectado ? e : { ...e, [u.id]: { estado: 'aguardando_qr', conectado: false } }));
    } catch (e) {
      setErro(`${u.nome}: ${mensagemDe(e)}`);
    } finally {
      setOcupada(null);
    }
  }

  async function desconectar(u: Unidade) {
    setOcupada(u.id);
    setErro('');
    try {
      await api('POST', `/api/gestor/unidades/${u.id}/desconectar`);
      setQrs((q) => {
        const { [u.id]: _x, ...resto } = q;
        return resto;
      });
      setEstados((e) => ({ ...e, [u.id]: { estado: 'desconectado', conectado: false } }));
      setDesconectando(null);
    } catch (e) {
      setErro(`${u.nome}: ${mensagemDe(e)}`);
      setDesconectando(null);
    } finally {
      setOcupada(null);
    }
  }

  return (
    <div className="pagina">
      <h1 className="titulo-pagina">Unidades</h1>
      {erro && <p className="faixa faixa-erro" role="alert" style={{ margin: 0 }}>{erro}</p>}
      {unidades === null && !erro && <p className="suave">Carregando…</p>}
      <div className="cartoes-unidade">
        {unidades?.map((u) => {
          const e = estados[u.id] ?? { estado: u.conectado ? 'conectado' : u.sessaoWa ? 'desconectado' : 'sem_sessao', conectado: u.conectado };
          const t = textoWa(e.estado, e.conectado);
          const qr = qrs[u.id];
          const aguardando = !e.conectado && (e.estado === 'aguardando_qr' || !!qr);
          return (
            <section key={u.id} className="painel painel-corpo" aria-label={u.nome}>
              <div className="cabeca-unidade">
                <h2>{u.nome}</h2>
                {!u.ativo && <span className="selo selo-cinza">inativa</span>}
                <span className="espaco" />
                <span className={`selo ${t.cor === 'ok' ? 'selo-verde' : t.cor === 'espera' ? 'selo-amarelo' : 'selo-vermelho'}`} role="status">
                  {t.cor === 'ok' ? 'Conectado' : t.cor === 'espera' ? 'Aguardando leitura' : 'Desconectado'}
                </span>
              </div>
              <p className="pequeno suave" style={{ margin: 0 }}>
                {e.conectado ? 'O número está pareado e recebendo mensagens.'
                  : aguardando ? 'No celular do número: WhatsApp → Aparelhos conectados → Conectar um aparelho, e leia o QR.'
                    : t.texto === 'estado indisponível' ? 'Não foi possível consultar o motor agora.' : 'Clique em Conectar para gerar o QR e parear o número.'}
              </p>
              {!e.conectado && aguardando && (
                <div className="qr-caixa">
                  {qr ? <CodigoQr texto={qr} /> : <p className="suave" style={{ margin: 0 }}>Gerando o QR…</p>}
                </div>
              )}
              <div className="linha-botoes alinhar-esq">
                {!e.conectado && (
                  <button type="button" className="btn btn-primario" disabled={ocupada === u.id} onClick={() => conectar(u)}>
                    {ocupada === u.id ? 'Aguarde…' : aguardando ? 'Gerar QR de novo' : 'Conectar WhatsApp'}
                  </button>
                )}
                {(e.conectado || u.sessaoWa) && (
                  <button type="button" className="btn" disabled={ocupada === u.id} onClick={() => setDesconectando(u)}>Desconectar</button>
                )}
                <button type="button" className="btn" onClick={() => setEditando(u)}>Editar frases e horário</button>
              </div>
            </section>
          );
        })}
      </div>

      {editando && (
        <EditarUnidade
          unidade={editando}
          aoFechar={() => setEditando(null)}
          aoSalvar={(nova) => {
            setUnidades((us) => us && us.map((x) => (x.id === nova.id ? { ...x, ...nova } : x)));
            setEditando(null);
          }}
        />
      )}
      {desconectando && (
        <Confirmar
          titulo={`Desconectar ${desconectando.nome}?`}
          texto="O número deixa de receber mensagens e de gerar leads novos até ser conectado de novo. As ligações em andamento não são afetadas."
          rotulo="Desconectar"
          trabalhando={ocupada === desconectando.id}
          aoConfirmar={() => desconectar(desconectando)}
          aoFechar={() => setDesconectando(null)}
        />
      )}
    </div>
  );
}

type LinhaDia = { aberto: boolean; abre: string; fecha: string };

function EditarUnidade({ unidade, aoFechar, aoSalvar }: { unidade: Unidade; aoFechar: () => void; aoSalvar: (u: Unidade) => void }) {
  const [nome, setNome] = useState(unidade.nome);
  const [frases, setFrases] = useState(unidade.frases.join('\n'));
  const [dias, setDias] = useState<LinhaDia[]>(() => DIAS.map((_, i) => {
    const h = unidade.horario[String(i)];
    return { aberto: !!h, abre: h?.abre ?? '08:00', fecha: h?.fecha ?? '18:00' };
  }));
  const [erro, setErro] = useState('');
  const [salvando, setSalvando] = useState(false);

  const mudar = (i: number, p: Partial<LinhaDia>) => setDias((ds) => ds.map((d, j) => (j === i ? { ...d, ...p } : d)));

  async function salvar(ev: FormEvent) {
    ev.preventDefault();
    setErro('');
    const lista = frases.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!nome.trim()) return setErro('Informe o nome da unidade');
    if (lista.length > 10) return setErro('No máximo 10 frases');
    if (lista.some((s) => s.length > 300)) return setErro('Cada frase pode ter no máximo 300 caracteres');
    const horario: Horario = {};
    for (const [i, d] of dias.entries()) {
      if (!d.aberto) continue;
      if (!d.abre || !d.fecha || d.abre >= d.fecha) return setErro(`${DIAS[i]}: o horário de abrir deve ser antes do de fechar`);
      horario[String(i)] = { abre: d.abre, fecha: d.fecha };
    }
    setSalvando(true);
    try {
      aoSalvar(await api<Unidade>('PUT', `/api/gestor/unidades/${unidade.id}`, { nome: nome.trim(), frases: lista, horario }));
    } catch (e) {
      setErro(mensagemDe(e));
      setSalvando(false);
    }
  }

  return (
    <Janela titulo={`Editar ${unidade.nome}`} aoFechar={aoFechar}>
      <form onSubmit={salvar} noValidate>
        <label className="campo">
          <span>Nome da unidade</span>
          <input value={nome} onChange={(e) => setNome(e.target.value)} maxLength={100} />
        </label>
        <label className="campo">
          <span>Frases do formulário (uma por linha)</span>
          <textarea rows={5} value={frases} onChange={(e) => setFrases(e.target.value)} />
          <small className="suave">
            A mensagem que chega no WhatsApp vira lead quando contém uma destas frases (sem diferenciar acento nem maiúscula). Até 10 frases.
          </small>
        </label>
        <fieldset className="horarios">
          <legend>Horário de atendimento</legend>
          {dias.map((d, i) => (
            <div key={DIAS[i]} className="linha-horario">
              <label className="marcar">
                <input type="checkbox" checked={d.aberto} onChange={(e) => mudar(i, { aberto: e.target.checked })} />
                <span>{DIAS[i]}</span>
              </label>
              {d.aberto ? (
                <>
                  <input type="time" aria-label={`${DIAS[i]}: abre`} value={d.abre} onChange={(e) => mudar(i, { abre: e.target.value })} />
                  <span className="suave">às</span>
                  <input type="time" aria-label={`${DIAS[i]}: fecha`} value={d.fecha} onChange={(e) => mudar(i, { fecha: e.target.value })} />
                </>
              ) : <span className="suave">fechado</span>}
            </div>
          ))}
        </fieldset>
        {erro && <p className="erro" role="alert">{erro}</p>}
        <div className="linha-botoes">
          <button type="button" className="btn" onClick={aoFechar}>Cancelar</button>
          <button type="submit" className="btn btn-primario" disabled={salvando}>{salvando ? 'Salvando…' : 'Salvar'}</button>
        </div>
      </form>
    </Janela>
  );
}
