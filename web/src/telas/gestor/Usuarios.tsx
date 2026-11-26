import { useEffect, useState, type FormEvent } from 'react';
import { api, mensagemDe, type Unidade, type Usuario, type UsuarioGestor } from '../../api';
import { Confirmar, Janela } from '../comum';

type Ativa = { usuario: UsuarioGestor } | null;

/** Mostra a senha gerada uma única vez. */
function SenhaUnica({ nome, login, senha, aoFechar }: { nome: string; login: string; senha: string; aoFechar: () => void }) {
  const [copiada, setCopiada] = useState<'sim' | 'nao' | ''>('');
  async function copiar() {
    try {
      await navigator.clipboard.writeText(senha);
      setCopiada('sim');
    } catch {
      setCopiada('nao');
    }
  }
  return (
    // Esc não fecha: a senha só aparece uma vez, e sair por engano a perderia. Fecha só em "Já anotei".
    <Janela titulo="Senha gerada" aoFechar={aoFechar} estreita fecharComEsc={false}>
      <p style={{ margin: 0 }}>Senha de <strong>{nome}</strong> (login <strong>{login}</strong>):</p>
      <div className="senha-gerada">
        <code aria-label="Senha gerada">{senha}</code>
        <button type="button" className="btn btn-pequeno" onClick={copiar}>{copiada === 'sim' ? 'Copiada' : 'Copiar'}</button>
      </div>
      {copiada === 'nao' && <p className="pequeno suave" role="status" style={{ margin: 0 }}>Não deu para copiar sozinho: selecione a senha e copie.</p>}
      <p className="aviso aviso-alerta" role="alert">Anote agora: ela não aparece de novo.</p>
      <p className="pequeno suave" style={{ margin: 0 }}>A pessoa pode trocar a senha depois, no perfil (clique no nome, no topo).</p>
      <div className="linha-botoes">
        <button type="button" className="btn btn-primario" onClick={aoFechar}>Já anotei</button>
      </div>
    </Janela>
  );
}

export function Usuarios({ eu }: { eu: Usuario }) {
  const [usuarios, setUsuarios] = useState<UsuarioGestor[] | null>(null);
  const [unidades, setUnidades] = useState<Unidade[]>([]);
  const [erro, setErro] = useState('');
  const [formulario, setFormulario] = useState<Ativa | 'novo'>(null);
  const [novaSenha, setNovaSenha] = useState<UsuarioGestor | null>(null);
  const [trabalhando, setTrabalhando] = useState(false);
  const [senha, setSenha] = useState<{ nome: string; login: string; senha: string } | null>(null);

  useEffect(() => {
    api<UsuarioGestor[]>('GET', '/api/gestor/usuarios').then(setUsuarios, (e) => setErro(mensagemDe(e)));
    api<Unidade[]>('GET', '/api/gestor/unidades').then(setUnidades, () => undefined);
  }, []);

  const nomeUnidade = (id: number | null) => unidades.find((u) => u.id === id)?.nome ?? (id ? `Unidade ${id}` : '—');
  const trocar = (u: UsuarioGestor) => setUsuarios((us) => us && us.map((x) => (x.id === u.id ? u : x)));

  async function alternarAtivo(u: UsuarioGestor) {
    setErro('');
    try {
      trocar(await api<UsuarioGestor>('PUT', `/api/gestor/usuarios/${u.id}`, { ativo: !u.ativo }));
    } catch (e) {
      setErro(`${u.nome}: ${mensagemDe(e)}`);
    }
  }

  async function gerarSenha(u: UsuarioGestor) {
    setTrabalhando(true);
    setErro('');
    try {
      const r = await api<{ senha: string }>('POST', `/api/gestor/usuarios/${u.id}/senha`);
      setNovaSenha(null);
      setSenha({ nome: u.nome, login: u.login, senha: r.senha });
    } catch (e) {
      setNovaSenha(null);
      setErro(`${u.nome}: ${mensagemDe(e)}`);
    } finally {
      setTrabalhando(false);
    }
  }

  return (
    <div className="pagina">
      <div className="titulo-linha">
        <h1 className="titulo-pagina">Usuários</h1>
        <button type="button" className="btn btn-primario" onClick={() => setFormulario('novo')}>Novo usuário</button>
      </div>
      {erro && <p className="faixa faixa-erro" role="alert" style={{ margin: 0 }}>{erro}</p>}
      <section className="painel" aria-label="Lista de usuários">
        {usuarios === null && !erro && <p className="vazio">Carregando…</p>}
        {usuarios && (
          <div className="tabela-caixa">
            <table className="tabela">
              <thead>
                <tr>
                  <th scope="col">Nome</th><th scope="col">Login</th><th scope="col">Papel</th><th scope="col">Unidade</th>
                  <th scope="col">Situação</th><th scope="col"><span className="so-leitor">Ações</span></th>
                </tr>
              </thead>
              <tbody>
                {usuarios.map((u) => (
                  <tr key={u.id} className={u.ativo ? undefined : 'inativo'}>
                    <th scope="row"><div className="forte">{u.nome}{u.id === eu.id && <span className="suave"> (você)</span>}</div></th>
                    <td>{u.login}</td>
                    <td>{u.papel === 'gestor' ? 'Gestor' : 'SDR'}</td>
                    <td>{u.papel === 'gestor' ? '—' : nomeUnidade(u.unidadeId)}</td>
                    <td><span className={u.ativo ? 'selo selo-verde' : 'selo selo-cinza'}>{u.ativo ? 'Ativo' : 'Desativado'}</span></td>
                    <td>
                      <div className="acoes-linha">
                        <button type="button" className="btn btn-pequeno" onClick={() => setFormulario({ usuario: u })}>Editar</button>
                        <button type="button" className="btn btn-pequeno" onClick={() => setNovaSenha(u)}>Gerar senha nova</button>
                        <button type="button" className="btn btn-pequeno" disabled={u.id === eu.id && u.ativo} onClick={() => alternarAtivo(u)}>
                          {u.ativo ? 'Desativar' : 'Ativar'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {formulario && (
        <FormularioUsuario
          existente={formulario === 'novo' ? null : formulario.usuario}
          unidades={unidades}
          aoFechar={() => setFormulario(null)}
          aoSalvar={(u, senhaGerada) => {
            setFormulario(null);
            if (senhaGerada) {
              setUsuarios((us) => (us ? [...us, u].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')) : us));
              setSenha({ nome: u.nome, login: u.login, senha: senhaGerada });
            } else trocar(u);
          }}
        />
      )}
      {novaSenha && (
        <Confirmar
          titulo={`Gerar senha nova para ${novaSenha.nome}?`}
          texto="A senha antiga deixa de valer e a pessoa é desconectada de todos os aparelhos. A senha nova aparece uma única vez."
          rotulo="Gerar senha nova"
          trabalhando={trabalhando}
          aoConfirmar={() => gerarSenha(novaSenha)}
          aoFechar={() => setNovaSenha(null)}
        />
      )}
      {senha && <SenhaUnica {...senha} aoFechar={() => setSenha(null)} />}
    </div>
  );
}

function FormularioUsuario({ existente, unidades, aoFechar, aoSalvar }: {
  existente: UsuarioGestor | null; unidades: Unidade[]; aoFechar: () => void;
  aoSalvar: (u: UsuarioGestor, senha?: string) => void;
}) {
  const [nome, setNome] = useState(existente?.nome ?? '');
  const [login, setLogin] = useState(existente?.login ?? '');
  const [papel, setPapel] = useState<'gestor' | 'sdr'>(existente?.papel ?? 'sdr');
  const [unidadeId, setUnidadeId] = useState<string>(String(existente?.unidadeId ?? unidades.find((u) => u.ativo)?.id ?? ''));
  const [erro, setErro] = useState('');
  const [salvando, setSalvando] = useState(false);

  async function enviar(ev: FormEvent) {
    ev.preventDefault();
    setErro('');
    if (!nome.trim()) return setErro('Informe o nome');
    if (!login.trim() || /\s/.test(login.trim())) return setErro('O login é obrigatório e não pode ter espaços');
    if (papel === 'sdr' && !unidadeId) return setErro('Escolha a unidade do SDR');
    const corpo = { nome: nome.trim(), login: login.trim(), papel, ...(papel === 'sdr' ? { unidadeId: Number(unidadeId) } : {}) };
    setSalvando(true);
    try {
      if (existente) aoSalvar(await api<UsuarioGestor>('PUT', `/api/gestor/usuarios/${existente.id}`, corpo));
      else {
        const { senha, ...u } = await api<UsuarioGestor & { senha: string }>('POST', '/api/gestor/usuarios', corpo);
        aoSalvar(u, senha);
      }
    } catch (e) {
      setErro(mensagemDe(e));
      setSalvando(false);
    }
  }

  return (
    <Janela titulo={existente ? `Editar ${existente.nome}` : 'Novo usuário'} aoFechar={aoFechar} estreita>
      <form onSubmit={enviar} noValidate>
        <label className="campo"><span>Nome</span><input value={nome} onChange={(e) => setNome(e.target.value)} maxLength={100} autoFocus /></label>
        <label className="campo"><span>Login</span><input value={login} onChange={(e) => setLogin(e.target.value)} maxLength={100} autoCapitalize="none" autoComplete="off" /></label>
        <label className="campo">
          <span>Papel</span>
          <select value={papel} onChange={(e) => setPapel(e.target.value as 'gestor' | 'sdr')}>
            <option value="sdr">SDR</option>
            <option value="gestor">Gestor</option>
          </select>
        </label>
        {papel === 'sdr' && (
          <label className="campo">
            <span>Unidade</span>
            <select value={unidadeId} onChange={(e) => setUnidadeId(e.target.value)}>
              {!unidadeId && <option value="">Escolha</option>}
              {unidades.map((u) => <option key={u.id} value={u.id}>{u.nome}{u.ativo ? '' : ' (inativa)'}</option>)}
            </select>
          </label>
        )}
        {!existente && <p className="pequeno suave" style={{ margin: 0 }}>A senha é gerada ao salvar e aparece uma única vez.</p>}
        {erro && <p className="erro" role="alert">{erro}</p>}
        <div className="linha-botoes">
          <button type="button" className="btn" onClick={aoFechar}>Cancelar</button>
          <button type="submit" className="btn btn-primario" disabled={salvando}>{salvando ? 'Salvando…' : existente ? 'Salvar' : 'Criar usuário'}</button>
        </div>
      </form>
    </Janela>
  );
}
