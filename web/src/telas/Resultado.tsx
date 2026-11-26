import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ErroApi, api, mensagemDe, type Efeito, type Lead, type Ligacao, type Motivo } from '../api';
import { agoraLocalSP, duracao, iniciais, instanteDeSaoPaulo, localDeSaoPaulo } from '../formato';
import { usarFocoPreso } from './comum';

/** Resultado já salvo (correção): o formulário abre com ele preenchido. */
export type ResultadoSalvo = { motivoId: number | null; observacao: string | null; retornoEm: string | null };

const DICA: Record<Efeito, string> = {
  marcou: 'O lead fica como avaliação marcada.',
  reagendar: 'Tenta de novo automaticamente, no horário da unidade, em intervalos crescentes (padrão: 30 min, depois 1 h 30, depois 2 h); depois da 4ª ligação seguida sem resposta, o lead fica só na fila manual.',
  pedir_retorno: 'Escolha o dia e a hora do retorno.',
  perder: 'Encerra o lead como perdido.',
  manter: 'Nada muda: a avaliação continua marcada.',
  reabrir: 'O lead volta para a fila (Em contato).',
};

const GRUPOS: { titulo: string; efeitos: Efeito[] }[] = [
  { titulo: 'Tentar de novo', efeitos: ['reagendar', 'pedir_retorno'] },
  { titulo: 'Encerrar como perdido', efeitos: ['perder'] },
  { titulo: 'Lead que já marcou avaliação', efeitos: ['manter', 'reabrir'] },
];

function resumo(l: Ligacao, lead: Lead | null): string {
  const partes: string[] = [];
  if (l.fimMotivo === 'sem_whatsapp') partes.push('Número sem WhatsApp');
  else if (l.atendida && l.atendidaEm && l.encerradaEm) {
    partes.push(`Atendida · falou ${duracao((Date.parse(l.encerradaEm) - Date.parse(l.atendidaEm)) / 1000)}`);
  } else partes.push(l.atendida ? 'Atendida' : 'Não atendida');
  if (l.direcao === 'entrada') partes.push('ligação recebida');
  if (lead) partes.push(`tentativa ${lead.tentativas}`);
  return partes.join(' · ');
}

/**
 * Formulário do resultado (spec §6.6). `obrigatorio` (SDR, padrão): sem botão de fechar, Esc e clique fora
 * não fecham. `pelo_gestor`: o gestor salva o pendente de um SDR (POST). `correcao`: o gestor corrige um
 * resultado salvo (PUT), que abre preenchido com `salvo` (e a data da avaliação do lead). Nos dois do gestor
 * há Cancelar/Esc e o erro do servidor aparece no formulário.
 */
export function Resultado({ ligacao, aoSalvar, modo = 'obrigatorio', aoFechar, salvo }: {
  ligacao: Ligacao; aoSalvar: () => void; modo?: 'obrigatorio' | 'pelo_gestor' | 'correcao'; aoFechar?: () => void;
  salvo?: ResultadoSalvo;
}) {
  const obrigatorio = modo === 'obrigatorio';
  const correcao = modo === 'correcao';
  const ref = useRef<HTMLElement>(null);
  const [motivos, setMotivos] = useState<Motivo[] | null>(null);
  const [lead, setLead] = useState<Lead | null>(null);
  const [erroCarga, setErroCarga] = useState('');
  const [marcou, setMarcou] = useState<boolean | null>(null);
  const [motivoId, setMotivoId] = useState<number | ''>('');
  const [nome, setNome] = useState(ligacao.lead.nome ?? '');
  const [observacao, setObservacao] = useState(correcao ? salvo?.observacao ?? '' : '');
  const [retorno, setRetorno] = useState(correcao && salvo?.retornoEm ? localDeSaoPaulo(salvo.retornoEm) : '');
  const [avaliacao, setAvaliacao] = useState('');
  const avaliacaoPreenchida = useRef(false);
  const [erro, setErro] = useState('');
  const [salvando, setSalvando] = useState(false);
  const [tentativa, setTentativa] = useState(0);

  usarFocoPreso(ref, obrigatorio ? undefined : aoFechar);

  useEffect(() => {
    let vivo = true;
    setErroCarga('');
    // Correção: o que o servidor aceita corrigir (inclui mantida/cancelada quando o lead marcou).
    const url = correcao ? `/api/motivos?ligacaoId=${ligacao.id}&correcao=true` : `/api/motivos?ligacaoId=${ligacao.id}`;
    api<Motivo[]>('GET', url).then(
      (m) => vivo && setMotivos(m),
      (e) => vivo && setErroCarga(mensagemDe(e)),
    );
    api<Lead>('GET', `/api/leads/${ligacao.lead.id}`).then((l) => vivo && setLead(l), () => undefined);
    return () => {
      vivo = false;
    };
  }, [ligacao.id, ligacao.lead.id, correcao, tentativa]);

  // Correção: a data da avaliação do lead vem preenchida (uma vez, quando o lead carrega).
  useEffect(() => {
    if (!correcao || !lead || avaliacaoPreenchida.current) return;
    avaliacaoPreenchida.current = true;
    if (lead.dataAvaliacao) setAvaliacao(localDeSaoPaulo(lead.dataAvaliacao));
  }, [correcao, lead]);

  const temSim = !!motivos?.some((m) => m.marcou);
  const temNao = !!motivos?.some((m) => !m.marcou);
  // Só há um lado possível (ex.: ligação não atendida): já vem escolhido.
  useEffect(() => {
    if (!motivos || marcou !== null) return;
    // Correção: abre com o motivo salvo (se ele ainda está na lista).
    const anterior = correcao && salvo?.motivoId ? motivos.find((m) => m.id === salvo.motivoId) : undefined;
    if (anterior) {
      setMarcou(anterior.marcou);
      setMotivoId(anterior.id);
      return;
    }
    // Ligação registrada como "sem WhatsApp": o motivo já vem escolhido (o SDR ainda pode trocar).
    const semWhats = ligacao.fimMotivo === 'sem_whatsapp' ? motivos.find((m) => !m.marcou && /sem whatsapp/i.test(m.nome)) : undefined;
    if (semWhats) {
      setMarcou(false);
      setMotivoId(semWhats.id);
      return;
    }
    if (temSim && !temNao) setMarcou(true);
    if (!temSim && temNao) setMarcou(false);
  }, [motivos, marcou, temSim, temNao, ligacao.fimMotivo, correcao, salvo]);

  const lista = useMemo(() => (motivos ?? []).filter((m) => marcou !== null && m.marcou === marcou), [motivos, marcou]);
  const motivo = lista.find((m) => m.id === motivoId) ?? null;
  const pedeRetorno = motivo?.efeito === 'pedir_retorno';

  function escolher(v: boolean) {
    setMarcou(v);
    setErro('');
    if (motivo && motivo.marcou !== v) setMotivoId('');
  }

  async function salvar(ev: FormEvent) {
    ev.preventDefault();
    setErro('');
    if (marcou === null) return setErro('Responda se marcou avaliação');
    if (!motivo) return setErro('Escolha o motivo');
    const corpo: Record<string, unknown> = { motivoId: motivo.id };
    if (nome.trim()) corpo.nome = nome.trim();
    // Correção: a observação vai sempre (vazia apaga); omitida, o servidor manteria a antiga.
    if (correcao || observacao.trim()) corpo.observacao = observacao.trim();
    if (pedeRetorno) {
      const iso = instanteDeSaoPaulo(retorno);
      if (!iso) return setErro('Informe a data e a hora do retorno');
      if (Date.parse(iso) <= Date.now()) return setErro('A data de retorno precisa ser no futuro');
      corpo.retornoEm = iso;
    }
    if (motivo.efeito === 'marcou' && avaliacao) {
      const iso = instanteDeSaoPaulo(avaliacao);
      if (!iso) return setErro('Data da avaliação inválida');
      corpo.dataAvaliacao = iso;
    }
    setSalvando(true);
    try {
      await api(correcao ? 'PUT' : 'POST', `/api/ligacoes/${ligacao.id}/resultado`, corpo);
      aoSalvar();
    } catch (e) {
      // Já salvo (outra aba) ou ligação inexistente: só recarrega o estado.
      if (obrigatorio && e instanceof ErroApi && (e.status === 409 || e.status === 404) && /salvo|não encontrada/i.test(e.message)) {
        aoSalvar();
        return;
      }
      setErro(mensagemDe(e));
      setSalvando(false);
    }
  }

  const perdaEmDestaque = !!lead?.selo && marcou === false;
  const grupos = marcou
    ? [{ titulo: '', itens: lista }]
    : (perdaEmDestaque ? [GRUPOS[1], GRUPOS[0], GRUPOS[2]] : GRUPOS)
      .map((g) => ({ titulo: g.titulo, itens: lista.filter((m) => g.efeitos.includes(m.efeito)) }))
      .filter((g) => g.itens.length);

  return (
    <div className="fundo-modal">
      <section ref={ref} className="modal resultado" tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="titulo-resultado">
        <form onSubmit={salvar} noValidate>
          <div className="modal-topo">
            <h2 id="titulo-resultado">{modo === 'correcao' ? 'Corrigir resultado' : 'Resultado da ligação'}</h2>
            {obrigatorio && <span className="selo selo-vermelho">Obrigatório</span>}
            {modo === 'pelo_gestor' && <span className="selo selo-amarelo">Salvo pelo gestor, no lugar do SDR</span>}
          </div>

          <div className="resumo-lead">
            <div className="avatar avatar-p" aria-hidden="true">{iniciais(ligacao.lead.nome)}</div>
            <div>
              <div className="forte">{ligacao.lead.nome || 'Sem nome'} · {ligacao.lead.telefoneFormatado ?? 'telefone pendente'}</div>
              <div className="suave pequeno">{resumo(ligacao, lead)}</div>
            </div>
          </div>

          {erroCarga && (
            <div className="aviso aviso-erro" role="alert">
              <span>{erroCarga}</span>
              <button type="button" className="btn" onClick={() => setTentativa((n) => n + 1)}>Tentar de novo</button>
            </div>
          )}

          <fieldset className="sim-nao">
            <legend>Marcou avaliação?</legend>
            <div className="sim-nao-botoes">
              <button
                type="button" className="btn-sim" aria-pressed={marcou === true} disabled={!motivos || !temSim}
                onClick={() => escolher(true)}
              >
                Sim, marcou
              </button>
              <button
                type="button" className="btn-nao" aria-pressed={marcou === false} disabled={!motivos || !temNao}
                onClick={() => escolher(false)}
              >
                Não marcou
              </button>
            </div>
            {motivos && !temSim && (
              <p className="suave pequeno">
                {ligacao.atendida ? 'Este lead já marcou avaliação.' : 'Ninguém atendeu: só os motivos de não atendimento valem.'}
              </p>
            )}
          </fieldset>

          {perdaEmDestaque && (
            <p className="aviso aviso-alerta">
              {lead!.tentativas} tentativas sem sucesso. Se não fizer mais sentido insistir, encerre como perdido.
            </p>
          )}

          <div className="grade-2">
            <label className="campo">
              <span>Motivo</span>
              <select
                value={motivoId} disabled={marcou === null}
                onChange={(e) => setMotivoId(e.target.value ? Number(e.target.value) : '')}
              >
                <option value="">{marcou === null ? 'Responda Sim ou Não' : 'Escolha…'}</option>
                {grupos.map((g) =>
                  g.titulo ? (
                    <optgroup key={g.titulo} label={g.titulo}>
                      {g.itens.map((m) => <option key={m.id} value={m.id}>{m.nome}</option>)}
                    </optgroup>
                  ) : (
                    g.itens.map((m) => <option key={m.id} value={m.id}>{m.nome}</option>)
                  ))}
              </select>
              {motivo && <small className="suave">{DICA[motivo.efeito]}</small>}
            </label>

            {pedeRetorno && (
              <label className="campo">
                <span>Data de retorno</span>
                <input type="datetime-local" required min={agoraLocalSP()} value={retorno} onChange={(e) => setRetorno(e.target.value)} />
              </label>
            )}
            {marcou === true && motivo?.efeito === 'marcou' && (
              <label className="campo">
                <span>Data da avaliação (opcional)</span>
                <input type="datetime-local" value={avaliacao} onChange={(e) => setAvaliacao(e.target.value)} />
              </label>
            )}
          </div>

          <label className="campo">
            <span>Nome do lead</span>
            <input value={nome} maxLength={120} autoComplete="off" onChange={(e) => setNome(e.target.value)} />
          </label>

          <label className="campo">
            <span>Observação (opcional)</span>
            <textarea rows={2} maxLength={1000} value={observacao} onChange={(e) => setObservacao(e.target.value)} />
          </label>

          {erro && <p className="erro" role="alert">{erro}</p>}

          {obrigatorio ? (
            <>
              <button type="submit" className="btn btn-primario btn-grande" disabled={salvando || !motivos}>
                {salvando ? 'Salvando…' : 'Salvar resultado'}
              </button>
              <p className="suave pequeno centro">
                Sem botão de fechar: a próxima ligação só libera depois de salvar. Recarregar a página traz esta janela de volta.
              </p>
            </>
          ) : (
            <div className="linha-botoes">
              <button type="button" className="btn" onClick={aoFechar}>Cancelar</button>
              <button type="submit" className="btn btn-primario" disabled={salvando || !motivos}>
                {salvando ? 'Salvando…' : modo === 'correcao' ? 'Salvar correção' : 'Salvar resultado'}
              </button>
            </div>
          )}
          {modo === 'correcao' && (
            <p className="suave pequeno">A correção fica registrada com seu nome. O lead só é recalculado se esta for a última ligação dele.</p>
          )}
        </form>
      </section>
    </div>
  );
}
