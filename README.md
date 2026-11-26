# Discador para SDRs

Discador web para equipes de SDR. Liga pelo WhatsApp de cada unidade direto do navegador, com fila automática de leads, resultado obrigatório, pausas com limite, alerta ao gestor e envio dos leads para o Google Sheets.

## O que faz

**Para o SDR**
- O atendimento começa no login: o navegador libera o microfone e a fila passa a andar.
- **Ligação automática:** quando um lead está pronto, abre uma contagem de 10 segundos que não pode ser pulada; ao zerar, a ligação sai.
- Leads novos são chamados 5 minutos depois da primeira mensagem; retornos agendados, no horário marcado; chamadas perdidas viram retorno automático.
- **Resultado obrigatório** depois de cada ligação: a próxima só sai depois de salvar.
- **Novas tentativas** para quem não atendeu: 30 min, 2 h e 4 h depois da primeira ligação. Depois da 4ª, o lead fica só para ligação manual. O sistema nunca marca um lead como perdido sozinho.
- **Pausas** com saldo diário por motivo (padrão: almoço 60 min, banheiro 25 min). Acabou o saldo, a pausa termina sozinha.

**Para o gestor**
- Conecta o WhatsApp de cada unidade por QR Code.
- Define a frase que identifica os leads (ex.: mensagens com "formulário") e o horário de cada unidade.
- **Painel ao vivo:** situação de cada SDR (disponível, em ligação, preenchendo resultado, em pausa), ligações e tempo falado.
- **Código de pausa extra:** 6 dígitos, uso único, válido por 10 minutos.
- **Alerta** que abre sozinho na tela quando um SDR fecha o discador durante o atendimento.
- Um lead por telefone e uma linha por lead numa planilha do **Google Sheets**, atualizada a cada ligação.

## Como funciona

```
Navegador (React) ──HTTPS──> Fastify (Node) ──HTTP──> AstraCalls (motor de ligações WhatsApp)
                              │      ▲
                              │      └── webhooks de mensagens e chamadas
                              ├──> PostgreSQL
                              └──> Google Sheets (conta de serviço)
```

- **Servidor:** Node 20, Fastify 5, PostgreSQL 16, TypeScript. As migrações rodam ao subir.
- **Tela:** React 18 + Vite 6, com atualização ao vivo por Server-Sent Events.
- **Ligações:** AstraCalls (imagem Docker `astraonline/astracalls`, AGPL-3.0), usado apenas pela API HTTP. Cada número entra como *aparelho conectado* do WhatsApp.
- **Testes:** Vitest 3 com banco de teste real.

> ⚠️ A conexão com o WhatsApp não é oficial. Há risco de bloqueio do número; use para falar com quem procurou a empresa.

## Configuração

Variáveis de ambiente do servidor:

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DATABASE_URL` | sim | Conexão do PostgreSQL |
| `ASTRA_URL` | sim | Endereço da API do AstraCalls (ex.: `http://127.0.0.1:8095`) |
| `ASTRA_KEY` | sim | Chave da API do AstraCalls |
| `SEGREDO_CIFRA` | sim | Segredo usado para cifrar a credencial da planilha no banco |
| `HOST` / `PORTA` | não | Endereço de escuta (padrão `172.18.0.1:3020`) |
| `WEBHOOK_BASE` | não | Endereço em que o motor alcança o servidor |
| `WEB_DIR` | não | Pasta da tela compilada |

```bash
npm ci
npm run build                                                  # servidor e tela
node dist/server/cli.js criar-gestor gestor "Nome do gestor"   # mostra a senha uma vez
npm start
```

SDRs, unidades, frases, horários, pausas e planilha são configurados pelo gestor na própria tela.

### Testes

Os testes precisam de um PostgreSQL de teste em `DATABASE_URL_TESTE`:

```bash
DATABASE_URL_TESTE=postgres://... npm run typecheck && npm test
```

### Publicação

A pasta `deploy/` tem exemplos de serviço systemd, bloco do Caddy (com `flush_interval -1` para os eventos ao vivo e `/interno/*` fechado por fora) e backup diário. `scripts/publicar.sh` constrói e testa numa pasta nova, faz backup do banco, troca a versão e volta para a anterior se o serviço não responder; defina `SERVIDOR` com o alias ssh do servidor.
