# Mala Direta (UPD-404)

**Nesta revisão, produção é sempre OFF.** A imagem e o workflow oficiais usam `NODE_ENV=production`; nessa condição, nem uma lista de perfis nem a flag de e-mail herdadas ativam modos, geram ou enviam convites. As rotas continuam registradas e respondem indisponível; cadastro e login continuam como antes. Para ativar produção é necessária outra mudança de código aprovada, além das flags. Os ambientes de QA isolados podem exercitar o fluxo abaixo com `NODE_ENV=test`, dados fictícios e captura de e-mail. A lista vazia mantém o fluxo legado também em QA, e SMTP continua com flag independente.

A API é a fonte de verdade para os perfis passageiro e motorista: convidado (`invite_only`), aberto (`open`) ou pausado (`paused`). Sem configuração o perfil fica pausado. Contas existentes e aprovação do motorista seguem as regras anteriores.

- Administrativo: Configurações → Cadastro e convites. Um administrador ativo define o modo, gera de 1 a 50 códigos por vez e revoga os ainda válidos. Geração não envia mensagens nem abre cadastro. Para o piloto, gere 10 por perfil e distribua só aos participantes combinados.
- O código é mostrado somente ao gerar; a base armazena seu hash e os quatro últimos caracteres. Cada convite expira após sete dias e só vale para seu perfil. A API resgata junto com a criação da conta, numa transação. Se a conta não puder ser gravada, o código continua disponível.
- As rotas de cadastro v2 e legadas seguem a mesma regra. Os apps consultam o modo e aceitam o código; o site institucional consulta a disponibilidade e encaminha ao app. Builds antigos não têm campo de convite; não iniciar a rodada com essas versões.
- Produção: verificar que a base usa replica set e que o acesso administrativo está protegido. Publicar API/Web e instalar os novos builds em homologação antes de ativar convites. Confirmar que o login de contas existentes e a revisão de motorista não mudaram.
- Teste local isolado em replica set: `npm run build`, depois `TMJ_REGISTRATION_TEST_MONGO='mongodb://127.0.0.1:PORT/?replicaSet=NAME' node --test scripts/registration-policy.integration.test.cjs`. A suíte cria e remove um banco local com nome aleatório.

## Modelo de e-mail (Admin)
- `GET /api/v2/admin/registration/:role/email-template` lê assunto, mensagem, revisão e os links de loja. Sem modelo salvo, devolve o padrão do perfil, revisão 0.
- `PUT .../email-template` recebe `{subject, body, revision}`. Revisão desatualizada retorna 409; gravação e auditoria são atômicas.
- `POST .../email-template/preview` recebe `{subject, body}` e retorna assunto, partes de texto/código, links e `sample: true`. Só emprega dados fictícios, sem ler códigos reais, criar convites ou enviar mensagens. O CRM renderiza texto, não HTML do usuário.
- Configurar `TMJ_PASSENGER_GOOGLE_PLAY_URL`, `TMJ_PASSENGER_APP_STORE_URL`, `TMJ_DRIVER_GOOGLE_PLAY_URL` e `TMJ_DRIVER_APP_STORE_URL` com os mesmos destinos oficiais do site. Vazio ou inválido aparece como “link não configurado”; não há redirecionamento alternativo. As três rotas exigem administrador ativo.

### Envio individual (opcional, desligado por padrão)
- `POST .../:role/invite-email/preview` recebe código recém-gerado, nome e um e-mail. Retorna a mensagem real para revisão e um comprovante de revisão válido por cinco minutos. A revisão não dispara e-mail.
- `POST .../:role/invite-email/send` recebe os mesmos dados e o comprovante. Exige administrador ativo, cadastro do perfil em Somente por convite, dois links oficiais, SMTP configurado e `TMJ_INVITE_EMAIL_ENABLED=true`. Vincula a confirmação ao operador, ao convite, ao destinatário, ao conteúdo renderizado e à revisão do modelo.
- Não guarda o código, a mensagem nem o destinatário na auditoria de envio. A reserva atômica impede duplicidade, inclusive entre abas. Em resposta incerta ou queda após reservar, o convite fica protegido contra reenvio; conferir o provedor antes de emitir outro. O status “aceito” não confirma entrega.
- Antes de ligar, validar o pipeline do SMTP com um destinatário interno aprovado. Não ativar envio em lote e não habilitar em produção sem concordar com a TMJ.
