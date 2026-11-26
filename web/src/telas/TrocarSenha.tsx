import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, mensagemDe } from '../api';
import { usarFocoPreso } from './comum';

/** Troca da própria senha (`POST /api/eu/senha`). Esta janela pode ser fechada (Esc ou Cancelar); o foco fica nela. */
export function TrocarSenha({ aoFechar }: { aoFechar: () => void }) {
  const [atual, setAtual] = useState('');
  const [nova, setNova] = useState('');
  const [confirma, setConfirma] = useState('');
  const [erro, setErro] = useState('');
  const [ok, setOk] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const primeiro = useRef<HTMLInputElement>(null);
  const caixa = useRef<HTMLElement>(null);

  usarFocoPreso(caixa, aoFechar);
  useEffect(() => {
    primeiro.current?.focus();
  }, []);

  async function enviar(ev: FormEvent) {
    ev.preventDefault();
    setErro('');
    if (nova.length < 8) return setErro('A nova senha precisa ter ao menos 8 caracteres');
    if (nova !== confirma) return setErro('A confirmação não confere com a nova senha');
    setEnviando(true);
    try {
      await api('POST', '/api/eu/senha', { atual, nova });
      setOk(true);
    } catch (e) {
      setErro(mensagemDe(e));
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div className="fundo-modal">
      <section ref={caixa} tabIndex={-1} className="modal modal-estreito" role="dialog" aria-modal="true" aria-labelledby="titulo-senha">
        <form onSubmit={enviar} noValidate>
          <h2 id="titulo-senha">Trocar senha</h2>
          {ok ? (
            <>
              <p>Senha alterada. As outras sessões abertas foram encerradas.</p>
              <button type="button" className="btn btn-primario" onClick={aoFechar}>Fechar</button>
            </>
          ) : (
            <>
              <label className="campo">
                <span>Senha atual</span>
                <input ref={primeiro} type="password" autoComplete="current-password" value={atual} onChange={(e) => setAtual(e.target.value)} />
              </label>
              <label className="campo">
                <span>Nova senha (mínimo 8 caracteres)</span>
                <input type="password" autoComplete="new-password" value={nova} onChange={(e) => setNova(e.target.value)} />
              </label>
              <label className="campo">
                <span>Confirme a nova senha</span>
                <input type="password" autoComplete="new-password" value={confirma} onChange={(e) => setConfirma(e.target.value)} />
              </label>
              {erro && <p className="erro" role="alert">{erro}</p>}
              <div className="linha-botoes">
                <button type="button" className="btn" onClick={aoFechar}>Cancelar</button>
                <button type="submit" className="btn btn-primario" disabled={enviando}>{enviando ? 'Salvando…' : 'Salvar'}</button>
              </div>
            </>
          )}
        </form>
      </section>
    </div>
  );
}
