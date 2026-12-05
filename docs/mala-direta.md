# Mala Direta (UPD-404)

A API é a fonte de verdade para os perfis passageiro e motorista: convidado (`invite_only`), aberto (`open`) ou pausado (`paused`). Sem configuração o perfil fica pausado. Contas existentes e aprovação do motorista seguem as regras anteriores.

- Administrativo: Configurações → Cadastro e convites. Um administrador ativo define o modo, gera de 1 a 50 códigos por vez e revoga os ainda válidos. Geração não envia mensagens nem abre cadastro. Para o piloto, gere 10 por perfil e distribua só aos participantes combinados.
- O código é mostrado somente ao gerar; a base armazena seu hash e os quatro últimos caracteres. Cada convite expira após sete dias e só vale para seu perfil. A API resgata junto com a criação da conta, numa transação. Se a conta não puder ser gravada, o código continua disponível.
- As rotas de cadastro v2 e legadas seguem a mesma regra. Os apps consultam o modo e aceitam o código; o site institucional consulta a disponibilidade e encaminha ao app. Builds antigos não têm campo de convite; não iniciar a rodada com essas versões.
- Produção: verificar que a base usa replica set e que o acesso administrativo está protegido. Publicar API/Web e instalar os novos builds em homologação antes de ativar convites. Confirmar que o login de contas existentes e a revisão de motorista não mudaram.
- Teste local isolado em replica set: `npm run build`, depois `TMJ_REGISTRATION_TEST_MONGO='mongodb://127.0.0.1:PORT/?replicaSet=NAME' node --test scripts/registration-policy.integration.test.cjs`. A suíte cria e remove um banco local com nome aleatório.
