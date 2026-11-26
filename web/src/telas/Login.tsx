import { useState, type FormEvent } from 'react';
import { api, mensagemDe, type Usuario } from '../api';
import { liberarSom } from '../toque';
import logo from '../assets/logo.png';
import logoBranco from '../assets/logo-branco.png';

export function Login({ aoEntrar }: { aoEntrar: (u: Usuario) => void }) {
  const [login, setLogin] = useState('');
  const [senha, setSenha] = useState('');
  const [erro, setErro] = useState('');
  const [enviando, setEnviando] = useState(false);

  async function entrar(ev: FormEvent) {
    ev.preventDefault();
    // O clique de Entrar é o gesto que libera o som (e, para o SDR, começa o atendimento com o microfone).
    liberarSom();
    if (!login.trim() || !senha) {
      setErro('Informe login e senha');
      return;
    }
    setEnviando(true);
    setErro('');
    try {
      aoEntrar(await api<Usuario>('POST', '/api/entrar', { login: login.trim(), senha }));
    } catch (e) {
      setErro(mensagemDe(e));
      setEnviando(false);
    }
  }

  return (
    <main className="tela-centro tela-login">
      <form className="cartao-centro login" onSubmit={entrar} noValidate>
        {/* No tema escuro o cartão é escuro: a versão branca do logo. */}
        <picture>
          <source srcSet={logoBranco} media="(prefers-color-scheme: dark)" />
          <img className="logo-login" src={logo} alt="Discador" width={210} height={80} />
        </picture>
        <h1>Discador</h1>
        <label className="campo">
          <span>Login</span>
          <input
            name="login" autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus
            value={login} onChange={(e) => setLogin(e.target.value)}
          />
        </label>
        <label className="campo">
          <span>Senha</span>
          <input name="senha" type="password" autoComplete="current-password" value={senha} onChange={(e) => setSenha(e.target.value)} />
        </label>
        {erro && <p className="erro" role="alert">{erro}</p>}
        <button type="submit" className="btn btn-primario btn-grande" disabled={enviando}>
          {enviando ? 'Entrando…' : 'Entrar'}
        </button>
        <p className="pequeno suave centro" style={{ margin: 0 }}>Para o SDR, o atendimento começa ao entrar.</p>
      </form>
    </main>
  );
}
