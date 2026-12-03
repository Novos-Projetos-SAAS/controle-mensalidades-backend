# Backup, restauração e monitoramento

## Antes da ativação

- Bucket R2 privado, sem domínio público; credencial dedicada restrita a esse bucket, com permissão de leitura e escrita de objetos. Não reutilizar bucket de outro produto.
- URL direta (não pooler) do PostgreSQL correto com TLS obrigatório, credencial de backup com leitura suficiente de todas as tabelas e sequências; confirme que as políticas de RLS não omitem registros. Não usar banco de desenvolvimento como produção.
- Gere uma identidade age X25519 **fora do GitHub**, em máquina confiável: `age-keygen -o orbe-backup-identity.txt`. Guarde duas cópias protegidas separadas. O GitHub recebe somente o destinatário público `age1...`. A chave privada nunca deve estar em Actions, no repositório ou no R2.
- Configure as variáveis do repositório `ORBE_BACKUP_AGE_RECIPIENT`, `ORBE_R2_ACCOUNT_ID`, `ORBE_R2_BACKUP_BUCKET`, `ORBE_BACKUP_EXPECTED_HOST` e `ORBE_BACKUP_EXPECTED_DATABASE` (destino conferido independentemente). Secrets: `ORBE_BACKUP_DATABASE_URL`, `ORBE_R2_ACCESS_KEY_ID`, `ORBE_R2_SECRET_ACCESS_KEY`, opcional `HEALTHCHECKS_BACKUP_URL` (URL secreta hc-ping.com). Não imprima seus valores.
- Configure lifecycle no bucket para expirar objetos do prefixo `orbe/postgres/` após a retenção aprovada (proposta inicial: 30 dias, validar requisitos contratuais e legais). O código não apaga objetos.
- Só após autorização configure `ORBE_BACKUP_ENABLED=true`. Sem essa variável, o workflow não roda o job de backup, inclusive em dispatch manual.

O workflow diário 04:17 Brasília usa pg_dump custom com cliente PostgreSQL 18 e age (ChaCha20-Poly1305). Não cria dump em claro no disco; envia apenas arquivo cifrado e checksum SHA-256. Lê de volta os bytes do R2 para verificar integridade. GitHub Actions pode atrasar ou perder execuções; use Healthchecks com período diário e tolerância adequada. Erros durante preparação do runner podem não enviar /fail; ausência do ping deve alertar.

## Teste de restauração

O CI cria um PostgreSQL 18 descartável, aplica as migrations reais, gera uma identidade efêmera, restaura o schema e dados sintéticos em banco vazio, rejeita arquivo adulterado e destino não vazio. Não usa credenciais ou dados reais.

O teste manual deve baixar um backup cifrado e seu checksum do R2, usando uma identidade local protegida. Crie PostgreSQL isolado, com versão 18 ou superior (e nunca inferior à origem) e extensões compatíveis, nome de banco `orbe_restore_*`, somente loopback. O script exige `RESTORE_CONFIRM=RESTORE-EMPTY-LOCAL`, `RESTORE_AGE_IDENTITY_FILE` e `RESTORE_DATABASE_URL`. Execute:

```bash
bash scripts/backup/restore-encrypted-local.sh /caminho/orbe.dump.age
```

O destino deve ser vazio e descartável; não conecte à produção. Verifique contagens de entidades, constraints, migrations, amostras autorizadas, leitura de dados cifrados com chaves originais e fluxo do aplicativo. Não habilite WhatsApp, jobs, webhooks ou pagamentos no ambiente restaurado. Não compartilhe dados de pacientes.

O dump lógico não inclui roles e grants de cluster, configurações do Neon, objetos externos, chaves de aplicação, secrets de integração ou arquivos fora do banco. Mantenha inventário protegido desses itens e procedimento de reprovisionamento; o restore usa --no-owner/--no-acl para compatibilidade e exige reaplicação e validação de privilégios clínicos/RLS antes de qualquer acesso. Nunca inicie o aplicativo em restauração real sem isso. Defina RPO/RTO e registre a duração observada. Proposta inicial: RPO de 24h mais tolerância do agendador, RTO a medir.

## Rotinas e alertas

`ORBE_ROTINAS_ENABLED=true` é opt-in separado. Configure `ORBE_BACKEND_URL` como origem HTTPS permanente, os dois tokens independentes e, opcionalmente, `HEALTHCHECKS_FINANCEIRO_URL` e `HEALTHCHECKS_WHATSAPP_URL`. Habilite os flags no backend apenas após homologação. O scheduler verifica o identificador da execução e o resultado final (não apenas HTTP 202); conflito, falha, atraso fora da janela e resultado incerto não contam como sucesso. O monitoramento faz polling limitado e não cria keep-alive permanente. Configure check diário para financeiro, cron 09/12/15/18 para WhatsApp no fuso America/Sao_Paulo, com tolerância que permita detectar atrasos sem suprimir falhas.

Não configure os secrets de produção durante o CI. A ativação real, a restauração de um backup do R2 e a verificação de alertas são passos manuais obrigatórios.
