import { useEffect, useState, type ReactNode } from 'react';
import type { Usuario } from '../api';
import { iniciais } from '../formato';
import logoBranco from '../assets/logo-branco.png';

export const MSG_SAIR = 'Desligue a ligação antes de sair';

/** Endereço da foto de um usuário (versão na URL: trocar a foto troca o endereço). */
export const urlFoto = (usuarioId: number, fotoEm: string | null) =>
  fotoEm ? `/api/usuarios/${usuarioId}/foto?v=${encodeURIComponent(fotoEm)}` : null;

/** Foto redonda do usuário, ou as iniciais (sem foto ou se a foto não carregar). Decorativa: o nome vem ao lado. */
export function FotoUsuario({ nome, url, grande = false }: { nome: string; url: string | null; grande?: boolean }) {
  const [falhou, setFalhou] = useState(false);
  useEffect(() => setFalhou(false), [url]);
  return (
    <span className={grande ? 'foto-usuario foto-grande' : 'foto-usuario'} aria-hidden="true">
      {url && !falhou ? <img src={url} alt="" onError={() => setFalhou(true)} /> : iniciais(nome)}
    </span>
  );
}

/**
 * Topo azul-marinho de todas as telas: logo, menu, unidade e estado do número, sino, nome (abre o perfil) e Sair.
 * Sair fica bloqueado com ligação em andamento (o lead ficaria ouvindo silêncio).
 */
export function Topo({
  eu, gestor, celular, menu, sino, unidade, ativa, aoSair, aoAbrirPerfil, fotoEm, children,
}: {
  eu: Usuario; gestor: boolean; celular: boolean; menu: ReactNode; sino: ReactNode;
  /** Seletor de unidade (gestor) ou nome da unidade (SDR), com o estado do WhatsApp. */
  unidade?: ReactNode;
  ativa: boolean; aoSair: () => void; aoAbrirPerfil: () => void; fotoEm: string | null;
  /** Abaixo da linha do topo (números do dia no celular). */
  children?: ReactNode;
}) {
  return (
    <header className={gestor ? 'topo topo-gestor' : 'topo'}>
      <div className="topo-linha">
        <img className="topo-logo" src={logoBranco} alt="Discador" width={110} height={42} />
        {!celular && menu}
        <div className="espaco" />
        {unidade && <span className="topo-unidade">{unidade}</span>}
        {sino}
        <button
          type="button" className="btn btn-claro quem" onClick={aoAbrirPerfil} aria-haspopup="dialog"
          aria-label={`Meu perfil: ${eu.nome} (${gestor ? 'Gestor' : 'SDR'})`}
        >
          <FotoUsuario nome={eu.nome} url={urlFoto(eu.id, fotoEm)} />
          {!celular && <span className="quem-nome">{eu.nome}</span>}
          {!celular && <span className="quem-seta" aria-hidden="true">▾</span>}
        </button>
        <span className="botoes-topo" title={ativa ? MSG_SAIR : undefined}>
          <button type="button" className="btn btn-claro btn-pequeno" disabled={ativa} onClick={aoSair} aria-label={`Sair (${eu.nome})`}>Sair</button>
        </span>
      </div>
      {celular && menu}
      {children}
    </header>
  );
}
