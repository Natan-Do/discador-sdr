import { useEffect, useState, type FormEvent } from 'react';
import { api, mensagemDe, type ItemFilaPlanilha, type PlanilhaConfig } from '../../api';
import { dataHora, haQuanto } from '../../formato';

type Teste = { ok: true; cabecalhoCriado: boolean; linhas: number } | { ok: false; erro: string };

export function Planilha() {
  const [config, setConfig] = useState<PlanilhaConfig | null>(null);
  const [fila, setFila] = useState<ItemFilaPlanilha[] | null>(null);
  const [erroGeral, setErroGeral] = useState('');
  const [planilhaId, setPlanilhaId] = useState('');
  const [aba, setAba] = useState('Leads');
  const [json, setJson] = useState('');
  const [erro, setErro] = useState('');
  const [salvo, setSalvo] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [testando, setTestando] = useState(false);
  const [teste, setTeste] = useState<Teste | null>(null);
  const [reenviando, setReenviando] = useState<number | null>(null);

  const carregarFila = () => api<ItemFilaPlanilha[]>('GET', '/api/gestor/planilha/fila').then(setFila, (e) => setErroGeral(mensagemDe(e)));

  useEffect(() => {
    api<PlanilhaConfig>('GET', '/api/gestor/planilha').then((c) => {
      setConfig(c);
      setPlanilhaId(c.planilhaId ?? '');
      setAba(c.aba ?? 'Leads');
    }, (e) => setErroGeral(mensagemDe(e)));
    void carregarFila();
  }, []);

  async function salvar(ev: FormEvent) {
    ev.preventDefault();
    setErro('');
    setSalvo(false);
    if (!planilhaId.trim()) return setErro('Informe o ID da planilha');
    if (!aba.trim()) return setErro('Informe o nome da aba');
    if (!json.trim()) {
      return setErro(config?.configurada
        ? 'Cole o JSON da conta de serviço de novo para salvar (ele não fica guardado na tela por segurança)'
        : 'Cole o JSON da conta de serviço do Google');
    }
    setSalvando(true);
    try {
      const nova = await api<PlanilhaConfig>('PUT', '/api/gestor/planilha', { planilhaId: planilhaId.trim(), aba: aba.trim(), credencialJson: json.trim() });
      setConfig(nova);
      setJson('');
      setSalvo(true);
      setTeste(null);
    } catch (e) {
      setErro(mensagemDe(e));
    } finally {
      setSalvando(false);
    }
  }

  async function testar() {
    setTestando(true);
    setTeste(null);
    try {
      setTeste({ ...(await api<{ ok: true; cabecalhoCriado: boolean; linhas: number }>('POST', '/api/gestor/planilha/testar')), ok: true });
    } catch (e) {
      setTeste({ ok: false, erro: mensagemDe(e) });
    } finally {
      setTestando(false);
    }
  }

  async function reenviar(item: ItemFilaPlanilha) {
    setReenviando(item.leadId);
    try {
      await api('POST', `/api/gestor/planilha/reenviar/${item.leadId}`);
      await carregarFila();
    } catch (e) {
      setErroGeral(mensagemDe(e));
    } finally {
      setReenviando(null);
    }
  }

  return (
    <div className="pagina">
      <h1 className="titulo-pagina">Planilha do Google</h1>
      <p className="suave" style={{ margin: 0 }}>Cada lead com resultado salvo vira uma linha numa aba desta planilha, atualizada a cada ligação.</p>
      {erroGeral && <p className="faixa faixa-erro" role="alert" style={{ margin: 0 }}>{erroGeral}</p>}

      <section className="painel painel-corpo" aria-label="Configuração da planilha">
        <h2>Configuração</h2>
        {config?.configurada && config.clientEmail && (
          <p className="aviso aviso-ok" role="status">Configurada: <strong>{config.clientEmail}</strong></p>
        )}
        {config && !config.configurada && <p className="aviso aviso-alerta">Ainda não configurada.</p>}
        <form onSubmit={salvar} noValidate className="form-planilha">
          <label className="campo">
            <span>ID da planilha</span>
            <input value={planilhaId} onChange={(e) => { setPlanilhaId(e.target.value); setSalvo(false); }} autoComplete="off" spellCheck={false} />
            <small className="suave">É o trecho do endereço entre /d/ e /edit.</small>
          </label>
          <label className="campo">
            <span>Nome da aba</span>
            <input value={aba} onChange={(e) => { setAba(e.target.value); setSalvo(false); }} autoComplete="off" maxLength={100} />
          </label>
          <label className="campo">
            <span>JSON da conta de serviço</span>
            <textarea
              rows={6} value={json} onChange={(e) => { setJson(e.target.value); setSalvo(false); }} autoComplete="off" spellCheck={false}
              placeholder={config?.configurada ? 'Cole aqui só se for trocar a credencial' : '{ "type": "service_account", … }'}
              className="mono"
            />
            <small className="suave">Compartilhe a planilha com o e-mail da conta de serviço como Editor.</small>
          </label>
          {erro && <p className="erro" role="alert">{erro}</p>}
          {salvo && <p className="aviso aviso-ok" role="status">Configuração salva. Use “Testar” para conferir o acesso.</p>}
          <div className="linha-botoes alinhar-esq">
            <button type="submit" className="btn btn-primario" disabled={salvando}>{salvando ? 'Salvando…' : 'Salvar'}</button>
            <button type="button" className="btn" disabled={testando || !config?.configurada} onClick={testar}>{testando ? 'Testando…' : 'Testar'}</button>
          </div>
        </form>
        {teste && (teste.ok ? (
          <p className="aviso aviso-ok" role="status">
            Tudo certo: a planilha respondeu{teste.cabecalhoCriado ? ' (o cabeçalho foi criado agora)' : ''}. {teste.linhas} {teste.linhas === 1 ? 'lead já enviado' : 'leads já enviados'}.
          </p>
        ) : (
          <p className="aviso aviso-erro" role="alert">O Google respondeu: {teste.erro}</p>
        ))}
      </section>

      <section className="painel" aria-label="Fila de envios">
        <div className="painel-topo">
          <h2>Envios pendentes</h2>
          {fila && <span className="contador">{fila.length}</span>}
        </div>
        {fila === null && !erroGeral && <p className="vazio">Carregando…</p>}
        {fila && fila.length === 0 && <p className="vazio">Nenhum envio pendente. A planilha está em dia.</p>}
        {fila && fila.length > 0 && (
          <div className="tabela-caixa">
            <table className="tabela">
              <thead>
                <tr>
                  <th scope="col">Lead</th><th scope="col">Na fila desde</th><th scope="col" className="num">Tentativas</th>
                  <th scope="col">Próxima tentativa</th><th scope="col">Erro</th><th scope="col"><span className="so-leitor">Ações</span></th>
                </tr>
              </thead>
              <tbody>
                {fila.map((f) => (
                  <tr key={f.leadId}>
                    <th scope="row"><div className="forte">{f.nome || 'Sem nome'}</div><div className="pequeno suave">{f.telefoneFormatado ?? ''}</div></th>
                    <td className="nowrap">{dataHora(f.desde)} <span className="pequeno suave">({haQuanto(f.desde)})</span></td>
                    <td className="num">{f.tentativas}</td>
                    <td className="nowrap">{dataHora(f.proximaEm)}</td>
                    <td className="obs">{f.erro ?? <span className="suave">—</span>}</td>
                    <td>
                      <button type="button" className="btn btn-pequeno" disabled={reenviando === f.leadId} onClick={() => reenviar(f)}>
                        {reenviando === f.leadId ? 'Aguarde…' : 'Reenviar'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
