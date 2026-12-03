# WhatsApp por QR Code com Baileys — Orbe Gestão

**Estado:** candidato à homologação. A conexão real inicial e um envio controlado já foram demonstrados pelo desenvolvedor; esta revisão não equivale à homologação no Neon nem autoriza envios em produção. Baileys é extraoficial e o número pode sofrer restrições ou bloqueio.

## Arquitetura

O backend Express no Render hospeda a Baileys. O PostgreSQL no Neon guarda a sessão por organização e área em `whatsapp_baileys_sessoes`. Credenciais e chaves Signal são serializadas com `BufferJSON` e cifradas por AES-256-GCM com nonce aleatório e AAD contendo o escopo. A chave Base64 de 32 bytes fica exclusivamente no backend. Não há persistência em disco do Render. Um lease atômico no banco impede duas conexões simultâneas ao mesmo escopo; ao fim da execução o socket é encerrado. O frontend Next.js no Vercel recebe somente status e QR Code temporário pela API administrativa. A integração oficial da Meta permanece separada.

O agendador HTTP externo acorda a API em cinco horários. A rota valida Bearer token, reserva uma execução persistente em `rotinas_http_execucoes` e responde `202` rapidamente. O trabalho continua no processo, sem timer periódico de keep-alive. Se o processo cair, o lease expira; a chamada seguinte recupera tarefas ainda pendentes. Uma tarefa muda atomicamente para `RESULTADO_INCERTO` antes da chamada de envio e **nunca é reenviada automaticamente**. Um identificador retornado pela Baileys significa submissão, não entrega. Não há confirmação de recibos após a hibernação.

A rotina só abre socket se houver tarefas elegíveis. Ela consulta novamente cliente, consentimento, área, mensalidade, saldo, situação de conciliação e checkout antes do envio. A baixa financeira confirmada cancela tarefas pendentes na mesma transação usada pelos fluxos manual, InfinitePay e AbacatePay. D-1, D0 e D+3 são calculados em `America/Sao_Paulo`; envios só ocorrem de 09:00 a 18:59. O limite por chamada é de cinco mensagens por área e dez áreas; existe limite diário configurável de 1 a 100 por área. Falha ou resultado incerto pausa a área até revisão administrativa.

## Dependências e migrations

Node >=20 é requerido pela Baileys 7.0.0-rc14; o projeto foi verificado com Node 24. `pino` 9.x, `qrcode` 1.5.x e `@types/qrcode` são usados no backend. `qrcode-terminal` é apenas do smoke test manual. O lockfile deve acompanhar `package.json`.

As migrations aditivas são `090_whatsapp_baileys_demo`, `091_financeiro_rotinas_diarias`, `092_whatsapp_baileys_fila` e `093_whatsapp_baileys_operacao`. A 093 adiciona preferências por área, trava HTTP e separa a unicidade das tarefas por provedor. Não edite as migrations anteriores. Confirme que a branch principal e o ledger do banco não trazem outro arquivo com números 090–093 antes de migrar.

Em **banco isolado de testes**, configure `DATABASE_URL_TEST` e `DATABASE_URL_MIGRATIONS` para esse banco e confirme o nome do banco antes de qualquer DDL. O arquivo `.env.test` local pode apontar para um banco remoto; confira seu destino antes de usar `npm run test:whatsapp` ou `migrate:latest`. Para o Neon de desenvolvimento, execute primeiro o preflight somente leitura:

```powershell
$env:NODE_ENV='development'
npm run migrations:preflight -- --env development
npm run migrate:status -- --env development
```

Se houver migration aplicada sem arquivo local, número lógico duplicado ou ambiente incerto, interrompa a migração e reconcilie o ledger. Somente após confirmar que o alvo é desenvolvimento/homologação, use `npm run migrate:latest -- --env development`. Nenhuma migration de produção deve ser executada sem autorização expressa.

## Variáveis privadas

Defina no Render para o backend; nunca no Vercel, Git, URL do cron ou cliente web. Os valores abaixo são nomes e padrões, não segredos:

| Variável | Uso |
| --- | --- |
| `WHATSAPP_BAILEYS_ENCRYPTION_KEY` | 32 bytes aleatórios em Base64, estáveis entre deploys |
| `WHATSAPP_BAILEYS_DEMO_ENABLED=false` | Libera somente o escopo de demonstração quando ativado |
| `WHATSAPP_BAILEYS_DEMO_ORG_ID`, `WHATSAPP_BAILEYS_DEMO_AREA_ID` | Escopo da demonstração |
| `WHATSAPP_BAILEYS_DEMO_TEST_NUMBER` | Destinatário controlado, formato 55+DDD+número, sem `+` |
| `WHATSAPP_BAILEYS_MULTI_TENANT_ENABLED=false` | Permite conexão por outras organizações e áreas; não libera envios reais sozinho |
| `WHATSAPP_BAILEYS_REAL_SEND_ENABLED=false` | Bloqueio global de mensagens de teste e cobranças reais fora do escopo demo |
| `WHATSAPP_BAILEYS_AUTOMATIC_ENABLED=false` | Bloqueio global da rotina de envio |
| `WHATSAPP_BAILEYS_CHECKOUT_ORIGIN` | Origem HTTPS do frontend, incluída no CORS do backend |
| `WHATSAPP_BAILEYS_ROTINA_TOKEN` | Segredo Bearer independente, mínimo 32 caracteres |
| `FINANCEIRO_GERACAO_PROGRAMADA_ENABLED=false` | Habilita geração diária por HTTP |
| `FINANCEIRO_ROTINA_TOKEN` | Outro segredo Bearer, mínimo 32 caracteres |

Gere a chave uma vez no backend com `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` e armazene-a no gerenciador de segredos. A perda ou troca da chave impede restaurar sessões já gravadas. No Vercel, mantenha apenas a configuração existente de URL pública da API; o proxy Next.js encaminha autenticação e contexto, sem conhecer a chave Baileys.

**Liberação gradual:** deixe `REAL_SEND_ENABLED=false` em produção até autorização expressa. Na demonstração, use somente organização, área, cliente fictício e números controlados pelo desenvolvedor. Cada área precisa conectar seu próprio número e ativar as cobranças na interface. Revogação de consentimento cancela tarefas pendentes. A Meta oficial continua disponível como opção futura.

## Agendador HTTP para Render gratuito

O [cron-job.org limita a chamada HTTP a 30 segundos](https://cron-job.org/en/faq/), enquanto o [Render gratuito pode levar cerca de um minuto para acordar](https://render.com/docs/free). Por isso, o cron-job.org **não é confiável como agendador principal** para esse serviço hibernado. A resposta `202` rápida só acontece *depois* do cold start. O workflow [rotinas-http.yml](../../.github/workflows/rotinas-http.yml) usa GitHub Actions como agendador HTTP externo, com timeout de 180 segundos na chamada e fuso `America/Sao_Paulo`. Ele não faz keep-alive: só chama a API nos horários de trabalho.

Após a homologação e o merge na branch principal, configure no repositório backend em **Settings → Secrets and variables → Actions**:

| Tipo | Nome | Valor |
| --- | --- | --- |
| Variable | `ORBE_BACKEND_URL` | Origem HTTPS pública do backend Render, sem caminho |
| Secret | `FINANCEIRO_ROTINA_TOKEN` | Mesmo valor privado de `FINANCEIRO_ROTINA_TOKEN` no Render |
| Secret | `WHATSAPP_BAILEYS_ROTINA_TOKEN` | Mesmo valor privado de `WHATSAPP_BAILEYS_ROTINA_TOKEN` no Render |

O workflow executa POST com `Content-Type: application/json`, corpo `{}` e `Authorization: Bearer <segredo>`. O `curl` exige `202` (aceita) ou `409` (lease já ocupado), com timeout total de 180 segundos. Pode ser acionado manualmente em **Actions → Rotinas HTTP → Run workflow**, escolhendo `financeiro` ou `whatsapp`. Os jobs programados só funcionam quando o arquivo estiver na branch padrão. O GitHub [pode atrasar ou deixar de disparar horários agendados sob carga e desabilitar agendamentos de repositórios públicos sem atividade por 60 dias](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows); monitore falhas e o ledger `rotinas_http_execucoes`. Os horários são:

| Job | Horário diário | URL | Header `Authorization` |
| --- | --- | --- | --- |
| Geração de mensalidades | 07:00 | `https://<backend>/api/v1/rotinas/financeiro/gerar-mensalidades` | `Bearer <FINANCEIRO_ROTINA_TOKEN>` |
| Lembretes | 09:00, 12:00, 15:00, 18:00 | `https://<backend>/api/v1/whatsapp/baileys/rotina` | `Bearer <WHATSAPP_BAILEYS_ROTINA_TOKEN>` |

Se usar cron-job.org em um ambiente que comprovadamente responde em menos de 30 segundos, crie **dois jobs** com as URLs e horários da tabela, fuso `America/Sao_Paulo`, método **POST**, header `Content-Type: application/json`, header `Authorization` com o respectivo Bearer token, corpo `{}`, gravação de resposta desativada e alerta de falha ativado. Não use essa opção para o Render gratuito hibernado. Nunca coloque tokens na URL ou em arquivos versionados.

Cada chamada aceita trabalho com HTTP `202`; `409` significa que a execução anterior ainda ocupa o lease e `401` indica token ausente ou incorreto. O resultado final fica em `rotinas_http_execucoes.ultimo_status`, não no corpo da resposta inicial. Não crie pings para evitar hibernação. O job financeiro é idempotente por dia e usa lock transacional; uma falha pode ser repetida manualmente após conferir o estado. A rotina WhatsApp usa reserva por sessão e por tarefa.

## Conexão e operação

1. Entre como administrador, selecione a organização e a área e abra **WhatsApp Business → WhatsApp por QR Code**.
2. Clique em **Conectar WhatsApp**. No celular remetente, abra **Aparelhos conectados → Conectar um aparelho** e leia o QR exibido. Não compartilhe o QR.
3. Confira o número conectado. **Encerrar conexão** fecha o socket e preserva a sessão cifrada. Após reinício ou hibernação, **Reconectar WhatsApp** deve reutilizar a sessão sem novo QR se ela continuar válida.
4. **Apagar sessão** remove o estado local cifrado e desativa cobranças da área. Para desvincular também na plataforma WhatsApp, remova o aparelho em **Aparelhos conectados** no celular; apagar a sessão no Orbe não revoga remotamente o dispositivo.
5. Na demonstração, envie uma mensagem ao número controlado configurado no backend. Fora dela, escolha um cliente da própria área com consentimento registrado. Confirme o recebimento no aparelho: o painel mostra apenas a submissão da biblioteca.
6. Ajuste D-1, D0, D+3 e o limite diário. Ative cobranças somente após configurar os jobs e homologar o fluxo financeiro. **Desativar cobranças** atua por área imediatamente.

Se uma sessão for revogada no celular, a conexão fecha e o estado salvo é apagado. Sessões inválidas ou sem chave válida não disparam cobranças. Se uma mensagem ficar com resultado incerto, revise o aparelho e o histórico; a automação é pausada e essa tarefa não é repetida automaticamente. Recibos de entrega offline não são reconstruídos, portanto métricas de entrega só podem contar confirmações efetivamente registradas.

## Testes e publicação

```powershell
npm ci
npm run typecheck
npm run lint
npm run build
npm audit --omit=dev
node --import tsx --test tests/modules/whatsapp/whatsapp.baileys.crypto.test.ts tests/modules/whatsapp/whatsapp.janela.test.ts tests/modules/whatsapp/whatsapp.baileys.rotina.auth.test.ts
```

Com PostgreSQL **isolado e descartável** e URL confirmada, execute migrations e `npm run test:whatsapp`; o CI faz isso com PostgreSQL efêmero, sem enviar mensagens reais. No frontend, na branch correspondente, execute `npm ci`, `npm run typecheck`, `npm run lint`, `npm test -- --run src/features/whatsapp/whatsapp.test.tsx` e `npm run build`. Execute Playwright com backend e banco de teste descartáveis. Para homologar manualmente, teste QR, reinício do backend, reconexão, opt-out, pagamento antes da chamada das 09:00, pagamento parcial, link inválido, isolamento entre duas organizações e duas áreas, e recepção no celular controlado. Nunca use dados clínicos ou mensagens reais em testes automatizados.

Antes de publicar, verifique PRs e CI, preflight do Neon de desenvolvimento, conexão e reconexão reais, tokens do agendador e consumo de horas. A implantação em produção e a ativação de `REAL_SEND_ENABLED` exigem autorização expressa. Para parada emergencial, desative `WHATSAPP_BAILEYS_AUTOMATIC_ENABLED` no Render e use **Desativar cobranças** em cada área; desabilite também o workflow agendado em Actions. Preserve o banco e o histórico para conciliação.

## Custos e monitoramento

Cinco chamadas por dia representam cerca de 150 despertares por mês. Se cada uma mantiver o serviço ativo por aproximadamente 15 minutos antes de hibernar, mais um minuto de cold start, isso equivale a **cerca de 40 horas por mês**, além do tráfego normal da API, webhooks e uso manual. Esse é um cenário de planejamento, não uma medição nem garantia do Render. Confira mensalmente as horas compartilhadas no painel Render, tempos de cold start, histórico do GitHub Actions, `rotinas_http_execucoes` e o volume de mensagens e pausas por área. Não há Redis, worker separado, container pago ou keep-alive.

## Homologação local sem credencial de pagamento

Com NODE_ENV=development, demo habilitada, multi-tenant e envio real desabilitados, configure WHATSAPP_BAILEYS_SIMULAR_CHECKOUT=true e WHATSAPP_BAILEYS_SIMULAR_CLIENTE_ID com o UUID do cliente fictício da área demo. O telefone cadastrado e o consentimento devem corresponder ao número demo. A rotina exige o token e a ativação por área; respeita a janela de 09h a 19h. Use uma mensalidade pendente sem cobrança externa registrada. O link reservado https://example.invalid/pagamento-teste não funciona como checkout; a mensagem avisa explicitamente que é uma simulação. Não cria registros em cobrancas_pagamento e não chama provedores externos. Tarefas usam provedor_execucao BAILEYS_SIMULACAO, separado da fila real; histórico de mensagens usa modo_processamento BAILEYS_SIMULACAO. Não reverta migrations com histórico de simulação. Ao finalizar, desative as cobranças pela área e volte WHATSAPP_BAILEYS_AUTOMATIC_ENABLED e WHATSAPP_BAILEYS_SIMULAR_CHECKOUT para false. O fluxo verdadeiro permanece inalterado e requer configuração de checkout real.
