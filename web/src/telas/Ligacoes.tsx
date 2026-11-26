import { useCallback, useEffect, useState } from 'react';
import { api, mensagemDe, type ItemLigacao, type Ligacao, type PaginaLigacoes } from '../api';
import { dataHora, duracao, inteiro } from '../formato';
import { BarraFiltros, useFiltros } from './Painel';
import { Resultado } from './Resultado';
import { DetalheLead } from './DetalheLead';

/** A linha da lista no formato que o formulário de resultado usa (com o fim, para mostrar o tempo de conversa). */
function comoLigacao(l: ItemLigacao): Ligacao {
  return {
    id: l.id, direcao: l.direcao === 'entrada' ? 'entrada' : 'saida', callId: null,
    lead: { id: l.leadId, nome: l.leadNome, telefoneFormatado: l.telefoneFormatado },
    estado: l.emAndamento ? (l.atendidaEm ? 'em_ligacao' : 'chamando') : 'encerrada',
    iniciadaEm: l.iniciadaEm, atendidaEm: l.atendidaEm, encerradaEm: l.encerradaEm, fimMotivo: l.fimMotivo, atendida: l.atendidaEm !== null,
  };
}

function textoDuracao(l: ItemLigacao): string {
  if (l.emAndamento) return l.atendidaEm ? 'em curso' : 'chamando';
  if (!l.atendidaEm) return 'não atendeu';
  return l.duracaoSegundos !== null ? duracao(l.duracaoSegundos) : 'em curso';
}

/**
 * Lista de ligações do período, com os mesmos filtros do painel, 50 por página. O servidor restringe o SDR
 * às próprias ("Minhas ligações", sem a coluna do SDR). Gestor: corrige um resultado salvo ou salva o pendente
 * de um SDR depois que a ligação termina (em andamento não tem ação: salvar desligaria a conversa).
 * O nome do lead abre o detalhe (histórico; transferir, para o gestor). No celular, cada linha vira um cartão.
 */
export function Ligacoes({ gestor = true }: { gestor?: boolean }) {
  const f = useFiltros('7');
  const [pagina, setPagina] = useState(1);
  const [dados, setDados] = useState<PaginaLigacoes | null>(null);
  const [erro, setErro] = useState('');
  const [carregando, setCarregando] = useState(false);
  const [recarga, setRecarga] = useState(0);
  const [formulario, setFormulario] = useState<{ item: ItemLigacao; modo: 'correcao' | 'pelo_gestor' } | null>(null);
  const [detalhe, setDetalhe] = useState<number | null>(null);

  const consulta = f.consulta;
  // Filtro novo volta para a primeira página.
  useEffect(() => setPagina(1), [consulta]);

  const valido = f.erro === '';
  useEffect(() => {
    if (!valido) return;
    let vivo = true;
    setCarregando(true);
    api<PaginaLigacoes>('GET', `/api/ligacoes?${consulta}&pagina=${pagina}`).then(
      (d) => { if (vivo) { setDados(d); setErro(''); setCarregando(false); } },
      (e) => { if (vivo) { setErro(mensagemDe(e)); setCarregando(false); } },
    );
    return () => { vivo = false; };
  }, [consulta, pagina, valido, recarga]);

  const recarregar = useCallback(() => setRecarga((n) => n + 1), []);
  const totalPaginas = dados ? Math.max(1, Math.ceil(dados.total / dados.porPagina)) : 1;
  const titulo = gestor ? 'Ligações' : 'Minhas ligações';

  return (
    <div className="pagina">
      <h1 className="titulo-pagina">{titulo}</h1>
      <BarraFiltros f={f} gestor={gestor} />
      {erro && <p className="erro" role="alert">{erro}</p>}
      <section className="painel" aria-label="Lista de ligações" aria-busy={carregando}>
        <div className="painel-topo">
          <h2>{titulo}</h2>
          {dados && <span className="contador">{inteiro(dados.total)}</span>}
        </div>
        {dados && dados.itens.length === 0 && <p className="vazio">Nenhuma ligação no período.</p>}
        {dados && dados.itens.length > 0 && (
          <div className="tabela-caixa">
            <table className="tabela tabela-cartoes">
              <thead>
                <tr>
                  <th scope="col">Quando</th>
                  <th scope="col">Lead</th>
                  {gestor && <th scope="col">SDR · unidade</th>}
                  <th scope="col">Direção</th>
                  <th scope="col" className="num">Duração</th>
                  <th scope="col">Resultado</th>
                  <th scope="col">Observação</th>
                  {gestor && <th scope="col"><span className="so-leitor">Ações</span></th>}
                </tr>
              </thead>
              <tbody>
                {dados.itens.map((l) => (
                  <tr key={l.id}>
                    <td className="nowrap" data-rotulo="Quando">{dataHora(l.iniciadaEm)}</td>
                    {/* Cada célula tem um só filho: no celular a célula é uma grade "rótulo | conteúdo". */}
                    <td data-rotulo="Lead">
                      <div>
                        <button type="button" className="link" onClick={() => setDetalhe(l.leadId)}>{l.leadNome || 'Sem nome'}</button>
                        <div className="pequeno suave">{l.telefoneFormatado ?? ''}</div>
                      </div>
                    </td>
                    {gestor && <td data-rotulo="SDR"><div><div>{l.sdrNome}</div><div className="pequeno suave">{l.unidade}</div></div></td>}
                    <td data-rotulo="Direção">{l.direcao === 'entrada' ? 'Recebida' : 'Feita'}</td>
                    <td className="num nowrap" data-rotulo="Duração">{textoDuracao(l)}</td>
                    <td data-rotulo="Resultado">
                      <div>
                        {l.motivo
                          ? <span className={l.marcou ? 'selo selo-verde' : 'selo selo-cinza'}>{l.motivo}</span>
                          : l.emAndamento
                            ? <span className="selo selo-azul">Em andamento</span>
                            : <span className="selo selo-amarelo">{l.pendente ? 'Resultado pendente' : 'sem resultado'}</span>}
                        {l.corrigidoEm && <div className="pequeno suave">corrigido em {dataHora(l.corrigidoEm)}</div>}
                      </div>
                    </td>
                    <td className={l.observacao ? 'obs' : 'obs vazia-cel'} data-rotulo="Observação">{l.observacao ?? ''}</td>
                    {gestor && (
                      <td className="acoes-cel">
                        {l.emAndamento ? (
                          <span className="pequeno suave" title="Salvar o resultado agora desligaria a conversa do SDR">em andamento</span>
                        ) : l.pendente ? (
                          <button type="button" className="btn btn-pequeno" onClick={() => setFormulario({ item: l, modo: 'pelo_gestor' })}>
                            Salvar resultado
                          </button>
                        ) : (
                          <button type="button" className="btn btn-pequeno" onClick={() => setFormulario({ item: l, modo: 'correcao' })}>
                            Corrigir resultado
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {dados && dados.total > 0 && (
          <div className="paginacao">
            <button type="button" className="btn btn-pequeno" disabled={pagina <= 1} onClick={() => setPagina(pagina - 1)}>Anterior</button>
            <span className="pequeno">Página {pagina} de {totalPaginas}</span>
            <button type="button" className="btn btn-pequeno" disabled={pagina >= totalPaginas} onClick={() => setPagina(pagina + 1)}>Próxima</button>
          </div>
        )}
        {!dados && !erro && <p className="vazio">Carregando…</p>}
      </section>
      {formulario && (
        <Resultado
          key={`${formulario.modo}-${formulario.item.id}`}
          ligacao={comoLigacao(formulario.item)} modo={formulario.modo}
          salvo={{ motivoId: formulario.item.motivoId, observacao: formulario.item.observacao, retornoEm: formulario.item.retornoEm }}
          aoFechar={() => setFormulario(null)}
          aoSalvar={() => { setFormulario(null); recarregar(); }}
        />
      )}
      {detalhe !== null && <DetalheLead leadId={detalhe} gestor={gestor} aoFechar={() => setDetalhe(null)} aoMudar={recarregar} />}
    </div>
  );
}
