# Rotação de chaves InfinitePay

A chave de criptografia local não é a API Key da InfinitePay. Não gere uma nova chave para corrigir um erro de API. O chaveiro da InfinitePay permite recuperar envelopes antigos somente quando as chaves originais estiverem disponíveis.

## Implantação em fases

1. Faça backup protegido e teste a restauração. Atualize todas as instâncias para esta versão sem mudar as chaves; mantenha `INFINITEPAY_ENCRYPTION_VERSIONED_WRITES=false`. O formato de escrita continua v1 e a leitura aceita v1/v2.
2. Em manutenção, pare instâncias e workers que compartilham o banco. Guarde as chaves antigas no gerenciador de segredos. Defina `INFINITEPAY_ENCRYPTION_KEY` com uma chave canônica Base64 de 32 bytes; deixe `ENCRYPTION_KEY` intacta, pois a AbacatePay continua usando essa variável. Configure `INFINITEPAY_ENCRYPTION_PREVIOUS_KEYS` com as chaves anteriores, separadas por vírgulas, no máximo oito, sem duplicatas. O segredo atual deve ser diferente dos anteriores.
3. Depois de atualizar todas as instâncias, ative `INFINITEPAY_ENCRYPTION_VERSIONED_WRITES=true`. Novos envelopes v2 contêm um identificador derivado da chave; o AES-256-GCM autentica esse identificador e o escopo original. Não há fallback para outra organização ou conta. As chaves anteriores servem somente para leitura.
4. Antes de reabrir o serviço, faça a verificação por organização no ambiente de desenvolvimento. Nunca use os comandos abaixo com um banco de produção. Substitua os placeholders pelo UUID e hostname efetivos do banco autorizado.

```powershell
node --env-file=.env --import tsx src/diagnostics/rotacionar-infinitepay.ts --dry-run --org=UUID --host=HOSTNAME
```

O dry-run usa uma transação read-only. Retorna somente contagens: integrações, cobranças, envelopes atuais, pendentes, ilegíveis e alterados. Inclui registros históricos, inclusive excluídos logicamente. Se houver qualquer envelope ilegível, não aplique. Chaves ausentes não podem ser reconstruídas; um pagamento já feito requer conferência oficial e recuperação específica, não baixa manual automática.

5. Com backup restaurável, serviços parados, resultado sem ilegíveis e destino conferido, o operador pode aplicar no desenvolvimento:

```powershell
node --env-file=.env --import tsx src/diagnostics/rotacionar-infinitepay.ts --apply --org=UUID --host=HOSTNAME --confirm=INFINITEPAY-ROTACAO-DESENV
```

A aplicação é atômica por organização, bloqueia as linhas em manutenção, limita a operação a mil registros e aborta sem escrever se algum envelope não puder ser recuperado. Preserva o texto original da credencial e do token, o hash do token, URLs, identificadores, status e valores financeiros; somente os envelopes e os timestamps de atualização mudam. Registra auditoria sem chaves ou tokens. Não altera pagamentos ou webhooks. Não use para organizações acima do limite sem planejar uma migração paginada. A CLI não permite aplicação em produção; uma operação de produção exige procedimento próprio aprovado.

6. Repita o dry-run, confira os links antigos, os webhooks e a conciliação. Só considere remover chaves anteriores depois de auditar todas as organizações, dados históricos e backups que dependem delas. Nunca remova a chave de backups ainda retidos. Não volte a uma versão antiga do código que não consiga ler v2.

O chaveiro não recupera links que apontavam para um túnel expirado nem substitui a conciliação oficial da InfinitePay.
