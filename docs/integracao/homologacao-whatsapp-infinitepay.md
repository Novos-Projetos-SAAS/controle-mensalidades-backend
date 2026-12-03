# Homologação ponta a ponta — WhatsApp e InfinitePay

## Resultado em 29/11/2026 (America/Sao_Paulo)

Ambiente de desenvolvimento, cliente de teste com consentimento registrado, número autorizado e checkout real de R$ 1,00. O envio foi iniciado pelo comando de homologação `homologarCheckoutBaileys`, não pelo agendador. O frontend e o backend locais estavam acessíveis por um túnel HTTPS temporário.

| Etapa | Resultado |
| --- | --- |
| Nova mensalidade de fevereiro/2027 | Confirmada |
| Checkout InfinitePay com credencial atual e URLs de retorno/webhook vigentes | Confirmado |
| Mensagem recebida no WhatsApp e acesso ao checkout pelo celular | Confirmado |
| PIX real de R$ 1,00 | Confirmado |
| Evento `paid`, origem `WEBHOOK` | `CONCLUIDO`, 1 tentativa, sem erro |
| Transação de pagamento | `APLICADO`, 100 centavos, PIX |
| Cobrança | `PAGO_VERIFICADO` |
| Conta a receber | `PAGO`, um recebimento de R$ 1,00, origem `INFINITEPAY` |
| Tela pública de pagamento confirmado | Confirmada pelo operador |
| Comprovante na interface administrativa | Pendente de verificação |

A baixa ocorreu às 23:58:13 no horário de Brasília (02:58:13 UTC de 30/11/2026), sem alteração manual dos registros desta cobrança. A existência de um único recebimento foi conferida; não constitui um novo teste de reentrega de webhook.

## Lições e pendências

- A troca não planejada de `ENCRYPTION_KEY` tornou credenciais e tokens antigos ilegíveis. Preservar a chave por ambiente; projetar rotação versionada, migração auditável e recuperação de cobranças legadas. Não substituir snapshots em massa nem marcar pagamentos como pagos sem confirmação oficial.
- Um teste anterior exigiu recuperação da credencial após consulta oficial e reprocessamento do evento. Um relógio local atrasado impediu a aquisição do evento até a sincronização do Windows. Avaliar uso consistente do relógio do banco em filas e leases.
- Um Quick Tunnel muda de endereço ao reiniciar. Usar uma origem HTTPS estável para produção. Atualizar a configuração não altera callbacks de checkouts já emitidos; não recriar cobranças incertas sem conciliação.
- O comando de homologação rejeitou outro cadastro sem consentimento registrado e com telefone diferente do número autorizado. Não contornar essas verificações.
- Validar a exibição do comprovante na área administrativa, reentrega idempotente de webhook, cancelamento de lembretes após quitação e disparo programado real dentro da janela permitida.
- Manter envio automático e multi-tenant real desativados até revisão das pendências, CI e autorização de publicação. Baileys é uma integração não oficial e permanece sujeita a riscos operacionais.

Não versionar arquivos `.env`, chaves, tokens de pagamento, QR codes, números de telefone ou URLs temporárias. O registro documenta a evidência observada, não representa autorização de produção nem certificação completa do agendador.
