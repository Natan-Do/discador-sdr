import { useEffect, useState, type FormEvent } from 'react';
import { api, mensagemDe, type ConfigGestor, type Efeito, type MotivoGestor } from '../../api';
import { Janela } from '../comum';

const EFEITOS: { id: Efeito; rotulo: string; dica: string }[] = [
  { id: 'marcou', rotulo: 'Marcou avaliação', dica: 'O lead fica como avaliação marcada.' },
  { id: 'reagendar', rotulo: 'Tentar de novo sozinho', dica: 'Não atendeu: novas tentativas automáticas nos intervalos configurados abaixo, no horário da unidade; depois da 4ª ligação seguida sem resposta o lead fica só na fila manual.' },
  { id: 'pedir_retorno', rotulo: 'Pedir data de retorno', dica: 'O SDR escolhe o dia e a hora do retorno.' },
  { id: 'perder', rotulo: 'Encerrar como perdido', dica: 'Encerra o lead como perdido (entra em “Por que não marcou”).' },
  { id: 'manter', rotulo: 'Manter como está', dica: 'Para lead que já marcou: nada muda.' },
  { id: 'reabrir', rotulo: 'Reabrir o lead', dica: 'Para lead que já marcou: volta para a fila.' },
];
const rotuloEfeito = (e: Efeito) => EFEITOS.find((x) => x.id === e)?.rotulo ?? e;

export function Motivos() {
  const [motivos, setMotivos] = useState<MotivoGestor[] | null>(null);
  const [erro, setErro] = useState('');
  const [formulario, setFormulario] = useState<MotivoGestor | 'novo' | null>(null);

  useEffect(() => {
    api<MotivoGestor[]>('GET', '/api/gestor/motivos').then(setMotivos, (e) => setErro(mensagemDe(e)));
  }, []);

  const ordenar = (ms: MotivoGestor[]) => [...ms].sort((a, b) => a.ordem - b.ordem || a.id - b.id);

  async function alternarAtivo(m: MotivoGestor) {
    setErro('');
    try {
      const novo = await api<MotivoGestor>('PUT', `/api/gestor/motivos/${m.id}`, { ativo: !m.ativo });
      setMotivos((ms) => ms && ms.map((x) => (x.id === novo.id ? novo : x)));
    } catch (e) {
      setErro(`${m.nome}: ${mensagemDe(e)}`);
    }
  }

  return (
    <div className="pagina">
      <div className="titulo-linha">
        <h1 className="titulo-pagina">Motivos</h1>
        <button type="button" className="btn btn-primario" onClick={() => setFormulario('novo')}>Novo motivo</button>
      </div>
      <p className="suave" style={{ margin: 0 }}>
        Opções que o SDR vê ao registrar o resultado de uma ligação. Motivos não são apagados: desative os que não usa mais.
      </p>
      {erro && <p className="faixa faixa-erro" role="alert" style={{ margin: 0 }}>{erro}</p>}
      <section className="painel" aria-label="Lista de motivos">
        {motivos === null && !erro && <p className="vazio">Carregando…</p>}
        {motivos && (
          <div className="tabela-caixa">
            <table className="tabela">
              <thead>
                <tr>
                  <th scope="col" className="num">Ordem</th><th scope="col">Nome</th><th scope="col">Marcou?</th>
                  <th scope="col">Efeito</th><th scope="col">Exige atendida</th><th scope="col">Situação</th><th scope="col"><span className="so-leitor">Ações</span></th>
                </tr>
              </thead>
              <tbody>
                {motivos.map((m) => (
                  <tr key={m.id} className={m.ativo ? undefined : 'inativo'}>
                    <td className="num">{m.ordem}</td>
                    <th scope="row">
                      <span className="forte">{m.nome}</span>
                      {m.sistema && <div className="pequeno suave">sistema · encerrar sem ligação</div>}
                    </th>
                    <td>{m.marcou ? <span className="selo selo-verde">Sim</span> : <span className="selo selo-cinza">Não</span>}</td>
                    <td>{rotuloEfeito(m.efeito)}</td>
                    <td>{m.exigeAtendida ? 'Sim' : 'Não'}</td>
                    <td><span className={m.ativo ? 'selo selo-verde' : 'selo selo-cinza'}>{m.ativo ? 'Ativo' : 'Desativado'}</span></td>
                    <td>
                      <div className="acoes-linha">
                        <button type="button" className="btn btn-pequeno" onClick={() => setFormulario(m)}>Editar</button>
                        <button type="button" className="btn btn-pequeno" onClick={() => alternarAtivo(m)}>{m.ativo ? 'Desativar' : 'Ativar'}</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Configuracoes />
      {formulario && (
        <FormularioMotivo
          existente={formulario === 'novo' ? null : formulario}
          outros={motivos ?? []}
          proximaOrdem={(motivos ?? []).reduce((m, x) => Math.max(m, x.ordem), 0) + 10}
          aoFechar={() => setFormulario(null)}
          aoSalvar={(m) => {
            setMotivos((ms) => ms && ordenar(ms.some((x) => x.id === m.id) ? ms.map((x) => (x.id === m.id ? m : x)) : [...ms, m]));
            setFormulario(null);
          }}
        />
      )}
    </div>
  );
}

/** Nome comparável (o servidor também recusa repetido, sem diferenciar maiúsculas e espaços). */
const chaveNome = (s: string) => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');

function FormularioMotivo({ existente, outros, proximaOrdem, aoFechar, aoSalvar }: {
  existente: MotivoGestor | null; outros: MotivoGestor[]; proximaOrdem: number; aoFechar: () => void; aoSalvar: (m: MotivoGestor) => void;
}) {
  const nomesUsados = new Set(outros.filter((m) => m.id !== existente?.id).map((m) => chaveNome(m.nome)));
  const [nome, setNome] = useState(existente?.nome ?? '');
  const [efeito, setEfeito] = useState<Efeito>(existente?.efeito ?? 'perder');
  const [exige, setExige] = useState(existente?.exigeAtendida ?? false);
  const [ordem, setOrdem] = useState(String(existente?.ordem ?? proximaOrdem));
  const [ativo, setAtivo] = useState(existente?.ativo ?? true);
  const [erro, setErro] = useState('');
  const [salvando, setSalvando] = useState(false);
  const sistema = !!existente?.sistema;

  async function enviar(ev: FormEvent) {
    ev.preventDefault();
    setErro('');
    const n = Number(ordem);
    if (!nome.trim()) return setErro('Informe o nome do motivo');
    if (nomesUsados.has(chaveNome(nome))) return setErro('Já existe um motivo com este nome');
    if (ordem.trim() === '' || !Number.isInteger(n) || n < 0 || n > 10000) return setErro('A ordem deve ser um número inteiro entre 0 e 10000');
    setSalvando(true);
    try {
      // "Marcou" não é escolha: vale quando, e só quando, o efeito é "marcou". Motivo do sistema: o efeito nem vai.
      const corpo = sistema
        ? { nome: nome.trim(), ordem: n, ativo }
        : { nome: nome.trim(), efeito, marcou: efeito === 'marcou', exigeAtendida: exige, ordem: n, ativo };
      aoSalvar(existente
        ? await api<MotivoGestor>('PUT', `/api/gestor/motivos/${existente.id}`, corpo)
        : await api<MotivoGestor>('POST', '/api/gestor/motivos', corpo));
    } catch (e) {
      setErro(mensagemDe(e));
      setSalvando(false);
    }
  }

  return (
    <Janela titulo={existente ? 'Editar motivo' : 'Novo motivo'} aoFechar={aoFechar} estreita>
      <form onSubmit={enviar} noValidate>
        <label className="campo"><span>Nome</span><input value={nome} onChange={(e) => setNome(e.target.value)} maxLength={100} autoFocus /></label>
        <label className="campo">
          <span>O que acontece com o lead</span>
          <select value={efeito} disabled={sistema} onChange={(e) => setEfeito(e.target.value as Efeito)}>
            {EFEITOS.map((x) => <option key={x.id} value={x.id}>{x.rotulo}</option>)}
          </select>
          {sistema ? (
            <small className="suave">Motivo do sistema: usado ao encerrar um lead sem ligação. O efeito não pode mudar; o nome, a ordem e a situação podem.</small>
          ) : (
            <small className="suave">{EFEITOS.find((x) => x.id === efeito)?.dica} {efeito === 'marcou' ? 'Conta como avaliação marcada no painel.' : 'Não conta como avaliação marcada.'}</small>
          )}
        </label>
        {!sistema && (
          <label className="marcar"><input type="checkbox" checked={exige} onChange={(e) => setExige(e.target.checked)} /><span>Só aparece quando a ligação foi atendida</span></label>
        )}
        <label className="campo">
          <span>Ordem na lista</span>
          <input type="number" inputMode="numeric" min={0} max={10000} value={ordem} onChange={(e) => setOrdem(e.target.value)} />
        </label>
        <label className="marcar"><input type="checkbox" checked={ativo} onChange={(e) => setAtivo(e.target.checked)} /><span>Ativo</span></label>
        {erro && <p className="erro" role="alert">{erro}</p>}
        <div className="linha-botoes">
          <button type="button" className="btn" onClick={aoFechar}>Cancelar</button>
          <button type="submit" className="btn btn-primario" disabled={salvando}>{salvando ? 'Salvando…' : 'Salvar'}</button>
        </div>
      </form>
    </Janela>
  );
}

const CAMPOS_CONFIG: { chave: keyof ConfigGestor; rotulo: string; dica: string; min: number; max: number }[] = [
  { chave: 'nova_tentativa_1_min', rotulo: '1ª nova tentativa depois de (min)', dica: 'Depois da 1ª ligação seguida sem resposta (“Não atendeu”), no horário da unidade.', min: 1, max: 10080 },
  { chave: 'nova_tentativa_2_min', rotulo: '2ª nova tentativa depois de (min)', dica: 'Contado a partir da 1ª nova tentativa.', min: 1, max: 10080 },
  { chave: 'nova_tentativa_3_min', rotulo: '3ª nova tentativa (a última) depois de (min)', dica: 'Contado a partir da 2ª. Sem resposta nela, o lead sai da ligação automática e fica na fila manual.', min: 1, max: 10080 },
  { chave: 'selo_tentativas', rotulo: 'Selo de tentativas a partir de', dica: 'Na fila e no resultado, destaca o lead com essa quantidade de tentativas.', min: 1, max: 100 },
  { chave: 'alerta_lead_parado_min', rotulo: 'Alerta de lead parado após (min úteis)', dica: 'Avisa quando um lead novo espera sem ligação.', min: 1, max: 10080 },
  { chave: 'pausa_almoco_min', rotulo: 'Pausa de almoço por dia (min)', dica: 'Somando as pausas de almoço do SDR no dia; esgotado, a pausa termina sozinha.', min: 1, max: 240 },
  { chave: 'pausa_banheiro_min', rotulo: 'Pausa de banheiro por dia (min)', dica: 'Somando as pausas de banheiro do dia. Também é a duração da pausa liberada com código.', min: 1, max: 240 },
];

/** Valores ajustáveis das regras da fila (`GET/PUT /api/gestor/config`). */
function Configuracoes() {
  const [valores, setValores] = useState<Record<string, string> | null>(null);
  const [erro, setErro] = useState('');
  const [ok, setOk] = useState('');
  const [salvando, setSalvando] = useState(false);

  const aplicar = (c: ConfigGestor) =>
    setValores(Object.fromEntries(CAMPOS_CONFIG.map((x) => [x.chave, c[x.chave] === null ? '' : String(c[x.chave])])));

  useEffect(() => {
    api<ConfigGestor>('GET', '/api/gestor/config').then(aplicar, (e) => setErro(mensagemDe(e)));
  }, []);

  async function salvar(ev: FormEvent) {
    ev.preventDefault();
    if (!valores) return;
    setErro('');
    setOk('');
    const corpo: Record<string, number> = {};
    for (const c of CAMPOS_CONFIG) {
      const n = Number(valores[c.chave]);
      if (valores[c.chave].trim() === '' || !Number.isInteger(n) || n < c.min || n > c.max) {
        return setErro(`${c.rotulo}: use um número inteiro entre ${c.min} e ${c.max}`);
      }
      corpo[c.chave] = n;
    }
    setSalvando(true);
    try {
      aplicar(await api<ConfigGestor>('PUT', '/api/gestor/config', corpo));
      setOk('Configurações salvas.');
    } catch (e) {
      setErro(mensagemDe(e));
    } finally {
      setSalvando(false);
    }
  }

  return (
    <section className="painel painel-corpo" aria-label="Configurações da fila">
      <div className="painel-topo"><h2>Configurações da fila</h2></div>
      {!valores && !erro && <p className="vazio">Carregando…</p>}
      {valores && (
        <form className="form-config" onSubmit={salvar} noValidate>
          <div className="grade-config">
            {CAMPOS_CONFIG.map((c) => (
              <label key={c.chave} className="campo">
                <span>{c.rotulo}</span>
                <input
                  type="number" inputMode="numeric" min={c.min} max={c.max} value={valores[c.chave]}
                  onChange={(e) => {
                    setValores({ ...valores, [c.chave]: e.target.value });
                    setOk(''); // "salvas" só vale até o próximo ajuste
                  }}
                />
                <small className="suave">{c.dica}</small>
              </label>
            ))}
          </div>
          {erro && <p className="erro" role="alert">{erro}</p>}
          {ok && <p className="aviso aviso-ok" role="status">{ok}</p>}
          <div className="linha-botoes">
            <button type="submit" className="btn btn-primario" disabled={salvando}>{salvando ? 'Salvando…' : 'Salvar configurações'}</button>
          </div>
        </form>
      )}
      {!valores && erro && <p className="erro" role="alert">{erro}</p>}
    </section>
  );
}
