# Sentinela XP 📻 — v1.4.0

Backend novo do rádio PTT para equipes de segurança, já no desenho final:
**o servidor manda, o cliente obedece**. Nasceu da evolução do Sentinela
PTT (v1.8.0) como projeto limpo e independente — o repositório e o
serviço antigos não foram alterados.

## A ideia central: cliente fino dirigido pelo backend

O aplicativo (web, Android, desktop) implementa uma única vez as
capacidades genéricas — gravar, tocar, listar, confirmar — e descobre
**como se comportar** perguntando ao servidor:

- `GET /api/v1/config` (e o snapshot no `POST /join`) devolve
  `protocolVersion`, `communicationMode`, `features`, `capabilities`,
  limites e `clientGuidance`.
- Mudou o modo de comunicação no servidor? Os clientes se adaptam na
  próxima entrada, **sem APK novo**.
- O contrato é versionado e **aditivo**: campos novos entram sem quebrar
  cliente antigo; cliente deve ignorar o que não conhece. Se o servidor
  pedir uma capacidade que o aplicativo não tem, ele avisa na tela sem
  quebrar.
- Limite honesto: permissão nova do Android, hardware novo ou recurso
  nativo novo ainda exige APK novo. Comportamento, regra e modo de
  comunicação são só backend.

Contrato completo em [`docs/API.md`](docs/API.md).

> **Web v1.4.0 — layout limpo:** botão **FALAR retangular grande no
> topo** (largura total, estados gravando/falando/ouvindo claros),
> faixa de estado fina, ações secundárias (Grupo, Mãos livres,
> Participantes, Recado p/ central) numa linha discreta, mensagens e
> participantes enxutos embaixo com 3 itens visíveis e rolagem
> interna. Sem botões flutuantes, sem abas/selos duplicados. Pensado
> p/ painel estreito (Conecta Hub) e tela larga (duas colunas).


## Modos de comunicação (`SENTINELA_MODE`)

| modo | comportamento |
|------|---------------|
| `message` (**padrão**) | Mensagens de voz gravadas tipo WhatsApp: canal geral e privado central↔colaborador com isolamento no servidor, fila offline (quem entra recebe e ouve em sequência), status entregue/ouvida por destinatário, replay, histórico/auditoria e retenção configurável. Voz geral ao vivo desativada por configuração — mas as **chamadas em grupo/individual funcionam** (ver abaixo). |
| `live` | Voz ao vivo pelo servidor via WebSocket, PCM 16 kHz mono, frames de 20 ms — sem WebRTC, sem STUN/TURN, funciona em qualquer rede. Logs de diagnóstico por transmissão. |
| `hybrid` | Os dois ao mesmo tempo. |

Trocar o modo é só mudar a variável de ambiente e reiniciar/redeployar.

## Chamadas: grupo selecionável, ocupado e interrupção da central (v1.3.0)

Capacidade **aditiva sobre qualquer modo** — inclusive `message` sem
central/PIN: qualquer pessoa autenticada inicia **chamada em grupo
com participantes selecionados** (só escolhidos entram ouvindo;
vários grupos simultâneos; quem entra na sala não entra em grupo
existente; sem lista, compatibilidade = todos os presentes livres)
ou **chamada individual** com outra pessoa da sala (só o par recebe
eventos e áudio; terceiro só vê `busy`/Ocupado, sem participantes
alheios). Starter/central gerencia participantes durante o grupo
(adicionar/remover).

**Ocupado:** colaborador chamando ocupado recebe `409 target_busy`,
o ocupado recebe `call-waiting` discreto (sem interromper o áudio) e
pode receber **recado ao ocupado**, represado até sair da chamada.
Colaborador nunca interrompe. **A central pode interromper qualquer
chamada:** entra na chamada do alvo (`join`), puxa o alvo urgente
p/ individual (`pull`), puxa ocupados selecionados p/ grupo e a
privada legada também puxa — sempre com `call-interrupted` aos
envolvidos e auditoria (`selectedParticipantIds`,
`participantChanges`, `interruptions` no `callLog`, só operador).

Dentro da chamada, falar é por toque alternado (Falar/Parar), um por
vez, com prioridade da central. O resumo mostra quem está nela, quem
fala e quem está **sem áudio pronto** (`audioReady`). Encerrar/sair
volta ao modo mensagem e toca recados represados. Desligável com
`SENTINELA_CALLS=0` (features v1.3.0 acompanham). Contrato completo
em `docs/API.md`.

Mãos livres/VOX é foco do Android; no web há toggle simples dentro
de chamada/ao vivo (monitora o nível e fala/para sozinho) e, fora
disso, o falar é por toque (microfone só captura transmitindo).

## O que o backend faz

- **Entrada**: colaborador com nome + PIN da sala (`ROOM_PIN`); central
  (operador) com senha de ambiente (`OPERATOR_PASSWORD`, sem valor
  padrão — sem ela, ninguém entra como central). Proteção contra força
  bruta nos dois.
- **Presença** em tempo real via SSE (com replay por cursor) e
  long-polling de reserva; heartbeat mantém quem está online.
- **Mensagens de voz**: geral para a sala e privada central↔colaborador,
  online ou offline, com confirmação entregue/ouvida, cancelamento
  enquanto ninguém ouviu, validade do áudio (`VOICE_MESSAGE_TTL_MS`,
  padrão 24 h) e retenção do histórico configurável.
- **Mensagem atrasada x recado**: normal não ouvida só toca sozinha
  dentro da validade de autoplay (`VOICE_MESSAGE_AUTOPLAY_TTL_MS`,
  padrão 2 h); depois sai da fila daquele destinatário, aparece no
  resumo de expiradas ao entrar e continua ouvível manualmente no
  histórico enquanto o áudio existir. **Recado**
  (`?to=<nome>&recado=1`, botão "Recado" por pessoa no web): central
  p/ colaborador toca ao entrar mesmo dias depois; qualquer um p/
  pessoa **ocupada** fica represado e toca ao sair da chamada — até
  ser ouvido, sem expirar p/ autoplay.
- **Auditoria**: cada mensagem e cada transmissão ao vivo geram registro
  consultável pela central (quem, para quem, quando, duração, resultado),
  com exportação CSV. **Gravação do áudio desligada por padrão**
  (`RECORD_AUDIO=1` liga, com retenção configurável) — antes de ligar em
  produção, avalie consentimento e legislação trabalhista/LGPD.
- **Logs sem segredos**: PIN, senha da central e token de sessão nunca
  aparecem em log.
- **Cliente web incluído** em `public/`, **com a cara do app
  Android**: fundo azul-marinho, laranja destaque, verde livre, azul
  no PTT; login enxuto (ícone circular, título+versão, status do
  servidor, Colaborador/Central, ENTRAR laranja); sala PTT (topo com
  sala/versão/nome/sair, faixa de estado do canal, mensagens em
  cartões mais recentes no topo alternando com participantes no
  mesmo espaço, botão circular azul **TOQUE P/ FALAR** fixo — verde
  transmitindo, vermelho gravando — e só três ações secundárias:
  Grupo, Mãos livres e Participantes). Seleção de grupo, gerenciar
  participantes, ocupado/aguardando, central entrando/puxando,
  recados, autoplay/fila/resumo e auditoria da central recolhida.
  No computador, duas colunas mensagens+participantes. Modal de
  logs 📋 e selo de versão vindo do servidor.
- **Sem banco de dados e sem dependências**: Node.js puro; estado em
  JSON e arquivos em `data/` (defina `SENTINELA_DATA_DIR` se quiser outro
  lugar). Em hospedagem com disco efêmero (ex.: Render free), mensagens
  aguardando, auditoria e gravações somem em restart — auditoria
  permanente pede servidor próprio ou disco persistente.

## Como rodar

```bash
npm start          # sobe em http://localhost:3000 (PORT configurável)
npm test           # suíte completa
```

Use `.env.example` como referência das variáveis (ou defina no painel da
hospedagem) e ajuste pelo menos `ROOM_PIN` e `OPERATOR_PASSWORD`. Nunca
commite valores reais.

## Deploy no Render

O `render.yaml` já vem pronto (serviço `sentinela-xp`, health check em
`/api/v1/health`, `SENTINELA_MODE=message` com chamadas ligadas). `ROOM_PIN` e
`OPERATOR_PASSWORD` são pedidos no painel (`sync: false`), nunca vão
para o Git.

## Versionamento

A versão visível (selo no layout, `/health`, `/config`) vem de
`package.json`, fonte única. Regra do projeto: correção = patch,
recurso novo = minor, quebra de contrato = major — e toda mudança
entregue sobe a versão no layout.

## Web dentro do Conecta Hub (WebView2/C#): liberar o microfone

A página **não pede microfone no login**: entrar e ouvir mensagens/
chamadas funciona sem ele. O microfone só é capturado ao tocar para
falar/gravar ou ligar mãos livres. Se o programa hospedeiro negar,
a página mostra um aviso não bloqueante e a pessoa continua ouvindo.

Para a central conseguir **falar** dentro do WebView2, o Conecta Hub
precisa conceder a permissão de microfone para a origem do Sentinela.
Cole no C# logo após `EnsureCoreWebView2Async` (ajuste o nome do
controle `webView` e, se quiser, restrinja à sua origem):

```csharp
// Sentinela XP no WebView2: libera microfone (e câmera, se um dia
// precisar) só para a origem do rádio. Sem isto, getUserMedia é
// negado pelo hospedeiro mesmo com HTTPS.
webView.CoreWebView2.PermissionRequested += (sender, e) =>
{
    var uri = new Uri(e.Uri);
    bool origemSentinela =
        uri.Host.Equals("sentinela-xp.onrender.com",
            StringComparison.OrdinalIgnoreCase);

    if (origemSentinela &&
        (e.PermissionKind == CoreWebView2PermissionKind.Microphone ||
         e.PermissionKind == CoreWebView2PermissionKind.Camera))
    {
        e.State = CoreWebView2PermissionState.Allow;
        e.Handled = true; // não mostra prompt do WebView2
    }
};

// Recomendado p/ rádio: não suspender a página em segundo plano e
// permitir autoplay do áudio recebido (mensagens/chamadas tocam
// sozinhas). Requer Microsoft.Web.WebView2 recente.
webView.CoreWebView2.Settings.IsGeneralAutofillEnabled = false;
```

Observações:

- Também é preciso o Windows permitir o microfone para aplicativos
  da área de trabalho (Configurações → Privacidade → Microfone) e
  haver um microfone/headset conectado.
- Se mesmo assim negar, confira nos Logs da página (botão 📋) a
  linha `getUserMedia falhou` — ela diz se foi ambiente embutido,
  falta de HTTPS ou nenhum dispositivo.
- Não use `--use-fake-ui-for-media-stream` em produção: ele aprova
  tudo para qualquer site aberto no mesmo WebView2.

> **Nota de regressão (v1.3.1/v1.3.2):** o fluxo de microfone da web
> nova era idêntico ao da antiga (sondagem de permissão na entrada,
> mesmas constraints `echoCancellation/noiseSuppression/autoGainControl`,
> mesmo AudioWorklet). O que mudou foi a **origem**: a permissão estava
> concedida no WebView2 para `sentinella-gazi.onrender.com`; o XP roda
> em `sentinela-xp.onrender.com`, origem nova que o hospedeiro ainda
> não liberou — por isso o erro só apareceu no XP. Correção: a
> sondagem continua (para disparar o `PermissionRequested`), mas
> negar não bloqueia mais a entrada; e o trecho C# acima deve liberar
> a nova origem.
