import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ErroApi, api, mensagemDe, textoDuplicado, type Lead, type Unidade } from '../api';
import { dataHora, origemTexto } from '../formato';
import { Janela } from './comum';

const ESTADOS: Record<string, { texto: string; cor: string }> = {
  novo: { texto: 'Novo', cor: 'azul' },
  em_contato: { texto: 'Em contato', cor: 'cinza' },
  aguardando_retorno: { texto: 'Aguardando retorno', cor: 'amarelo' },
  marcou: { texto: 'Marcou avaliação', cor: 'verde' },
  perdido: { texto: 'Perdido', cor: 'vermelho' },
};

type MotivoEncerrar = 'telefone_nao_identificado' | 'duplicado';

/**
 * Detalhe do lead (gaveta): dados, histórico completo e as ações que não passam por ligação:
 * encerrar sem ligação (telefone não identificado / duplicado) e, para o gestor, transferir de unidade.
 */
export function DetalheLead({ leadId, gestor, aoFechar, aoMudar }: {
  leadId: number; gestor: boolean; aoFechar: () => void; aoMudar?: () => void;
}) {
  const [lead, setLead] = useState<Lead | null>(null);
  const [erro, setErro] = useState('');
  const [unidades, setUnidades] = useState<Unidade[]>([]);
  const [destino, setDestino] = useState<number | ''>('');
  const [encerrar, setEncerrar] = useState<MotivoEncerrar | null>(null);
  const [observacao, setObservacao] = useState('');
  const [erroAcao, setErroAcao] = useState('');
  const [ok, setOk] = useState('');
  const [trabalhando, setTrabalhando] = useState(false);

  const carregar = useCallback(() => {
    api<Lead>('GET', `/api/leads/${leadId}`).then((l) => { setLead(l); setErro(''); }, (e) => setErro(mensagemDe(e)));
  }, [leadId]);

  useEffect(() => { carregar(); }, [carregar]);
  useEffect(() => {
    if (!gestor) return;
    api<Unidade[]>('GET', '/api/gestor/unidades').then((us) => setUnidades(us.filter((u) => u.ativo)), () => undefined);
  }, [gestor]);

  const aberto = !!lead && lead.estado !== 'marcou' && lead.estado !== 'perdido';
  const emLigacao = !!lead && lead.travadoPor !== null;
  const podeEncerrar = aberto && !emLigacao && (lead!.telefonePendente || lead!.duplicado);

  async function transferir(ev: FormEvent) {
    ev.preventDefault();
    if (!lead || destino === '') return;
    setErroAcao('');
    setOk('');
    setTrabalhando(true);
    try {
      await api('POST', `/api/leads/${lead.id}/transferir`, { unidadeId: destino });
      setOk(`Lead transferido para ${unidades.find((u) => u.id === destino)?.nome ?? 'a outra unidade'}.`);
      setDestino('');
      carregar();
      aoMudar?.();
    } catch (e) {
      setErroAcao(e instanceof ErroApi && e.status === 409
        ? 'O lead está em ligação agora. Transfira depois que o resultado for salvo.'
        : mensagemDe(e));
    } finally {
      setTrabalhando(false);
    }
  }

  async function confirmarEncerrar(ev: FormEvent) {
    ev.preventDefault();
    if (!lead || !encerrar) return;
    setErroAcao('');
    setOk('');
    setTrabalhando(true);
    try {
      await api('POST', `/api/leads/${lead.id}/encerrar-sem-ligacao`, { motivo: encerrar, observacao: observacao.trim() || undefined });
      setEncerrar(null);
      setObservacao('');
      setOk('Lead encerrado como perdido.');
      carregar();
      aoMudar?.();
    } catch (e) {
      setErroAcao(mensagemDe(e));
    } finally {
      setTrabalhando(false);
    }
  }

  const estado = lead ? ESTADOS[lead.estado] ?? { texto: lead.estado, cor: 'cinza' } : null;

  return (
    <Janela titulo={lead ? lead.nome || 'Lead sem nome' : 'Lead'} aoFechar={aoFechar} gaveta>
      {erro && <p className="aviso aviso-erro" role="alert">{erro}</p>}
      {!lead && !erro && <p className="vazio">Carregando…</p>}
      {lead && estado && (
        <>
          <div className="selos-lead">
            <span className={`selo selo-${estado.cor}`}>{estado.texto}</span>
            {lead.telefonePendente && <span className="selo selo-amarelo">Telefone ainda não identificado</span>}
            {lead.duplicado && <span className="selo selo-vermelho">{textoDuplicado(lead)}</span>}
            {emLigacao && <span className="selo selo-verde">Em ligação</span>}
          </div>
          <dl className="dados-lead">
            <dt>Telefone</dt><dd>{lead.telefoneFormatado ?? 'Ainda não identificado'}</dd>
            <dt>Unidade</dt><dd>{lead.unidadeNome}</dd>
            <dt>Origem</dt><dd>{origemTexto(lead.origem)}</dd>
            <dt>Entrada</dt><dd>{lead.entradaEm ? dataHora(lead.entradaEm) : '–'}</dd>
            <dt>Tentativas</dt><dd>{lead.tentativas}</dd>
            {lead.proximoContato && aberto && (<><dt>Próximo contato</dt><dd>{dataHora(lead.proximoContato)}</dd></>)}
            {lead.dataAvaliacao && (<><dt>Avaliação</dt><dd>{dataHora(lead.dataAvaliacao)}</dd></>)}
            <dt>Lead nº</dt><dd>#{lead.id}</dd>
          </dl>

          {ok && <p className="aviso aviso-ok" role="status">{ok}</p>}
          {erroAcao && <p className="aviso aviso-erro" role="alert">{erroAcao}</p>}

          {podeEncerrar && !encerrar && (
            <div className="acao-lead">
              <p className="suave pequeno" style={{ margin: 0 }}>
                {lead.duplicado
                  ? `Este contato já é ${lead.duplicadoDe !== null ? `o lead #${lead.duplicadoDe}` : `um lead da unidade ${lead.duplicadoUnidade ?? 'outra unidade'}`}. Encerre este como duplicado.`
                  : 'Sem telefone não há como ligar. Se o telefone não aparecer, encerre o lead.'}
              </p>
              <div className="linha-botoes alinhar-esq">
                {lead.duplicado && (
                  <button type="button" className="btn btn-perigo" onClick={() => setEncerrar('duplicado')}>Encerrar como duplicado</button>
                )}
                {lead.telefonePendente && (
                  <button type="button" className="btn" onClick={() => setEncerrar('telefone_nao_identificado')}>Encerrar: telefone não identificado</button>
                )}
              </div>
            </div>
          )}
          {encerrar && (
            <form className="acao-lead" onSubmit={confirmarEncerrar}>
              <strong>{encerrar === 'duplicado' ? 'Encerrar como “Lead duplicado”?' : 'Encerrar como “Telefone não identificado”?'}</strong>
              <span className="suave pequeno">O lead vai para Perdido. Se a pessoa mandar mensagem de novo, ele volta para a fila.</span>
              <label className="campo">
                <span>Observação (opcional)</span>
                <textarea rows={2} maxLength={1000} value={observacao} onChange={(e) => setObservacao(e.target.value)} />
              </label>
              <div className="linha-botoes">
                <button type="button" className="btn" onClick={() => setEncerrar(null)}>Cancelar</button>
                <button type="submit" className="btn btn-perigo" disabled={trabalhando}>{trabalhando ? 'Aguarde…' : 'Encerrar lead'}</button>
              </div>
            </form>
          )}

          {gestor && (
            <form className="acao-lead" onSubmit={transferir}>
              <label className="campo">
                <span>Transferir para unidade…</span>
                <select value={destino} onChange={(e) => setDestino(e.target.value ? Number(e.target.value) : '')}>
                  <option value="">Escolha a unidade</option>
                  {unidades.filter((u) => u.id !== lead.unidadeId).map((u) => <option key={u.id} value={u.id}>{u.nome}</option>)}
                </select>
              </label>
              <div className="linha-botoes">
                <button type="submit" className="btn btn-primario" disabled={trabalhando || destino === ''}>Transferir</button>
              </div>
            </form>
          )}

          <section aria-label="Histórico do lead">
            <h3 className="rotulo">HISTÓRICO</h3>
            {lead.historico.length === 0 ? <p className="vazio">Sem registros.</p> : (
              <ol className="historico-lead">
                {[...lead.historico].reverse().map((h) => (
                  <li key={h.id}>
                    <span className="pequeno suave">{dataHora(h.quando)}{h.usuarioNome ? ` · ${h.usuarioNome}` : ''}</span>
                    <span>{h.texto}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>
          <div className="linha-botoes">
            <button type="button" className="btn" onClick={aoFechar}>Fechar</button>
          </div>
        </>
      )}
      {!lead && <div className="linha-botoes"><button type="button" className="btn" onClick={aoFechar}>Fechar</button></div>}
    </Janela>
  );
}
