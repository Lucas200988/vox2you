# Retomada — o que fazer ao voltar

## Situação em 2026-12-18: o servidor foi apagado

O que se apurou nesta data (sessão de 18/12):

- O **Deploy #8** falhou no passo *Prepare SSH*. A chave `DEPLOY_SSH_KEY` foi lida corretamente,
  mas o servidor não respondeu na porta 22. Esse deploy também rodou por engano na branch
  **master**; o certo é `claude/brave-fermat-k7tfvc`.
- https://vox.sonare.com.br não abre.
- Na conta AWS **lucas.sonare (561757826924)** o Lightsail não tem nenhuma instância e nenhum
  snapshot.
- A fatura de **novembro/2026** dessa conta tem **USD 23,22 de Lightsail em São Paulo**. Portanto o
  servidor estava nessa conta, rodou em novembro e foi apagado depois disso, sem snapshot.
- **Perdido**: tudo o que só existia no servidor, ou seja, o banco (usuários, unidade, agente,
  base de conhecimento, chaves Anthropic/OpenAI cadastradas no CRM) e os backups diários, que
  ficavam no próprio servidor (o backup externo via rclone nunca foi configurado). Como o WhatsApp
  não estava conectado, provavelmente não havia conversas reais de clientes.
- **Intacto**: todo o código, no GitHub, branch `claude/brave-fermat-k7tfvc`.

Pendente **antes** de recriar, para entender a causa:

1. **Fatura de dezembro/2026** (Faturamento → Faturas → período dezembro): o valor de Lightsail
   indica até que dia o servidor rodou.
2. **CloudTrail** em `sa-east-1` → *Event history*, filtro *Event name* = `DeleteInstance` (ou
   *Event source* = `lightsail.amazonaws.com`): mostra quem apagou e quando (guarda 90 dias). Se o
   usuário ou o horário forem desconhecidos, antes de tudo: trocar a senha da AWS, ativar MFA e
   revisar usuários IAM e chaves de acesso.

Depois, **recriar o servidor**:

- instância nova em São Paulo, com **IP estático**;
- DNS de `vox.sonare.com.br` e `api.vox.sonare.com.br` apontando para o IP novo;
- segredos `DEPLOY_HOST` e `DEPLOY_SSH_KEY` atualizados no GitHub;
- Deploy na branch `claude/brave-fermat-k7tfvc` **com seed marcado** (banco vazio);
- **snapshot automático** do Lightsail e **backup fora do servidor** (`BACKUP_RCLONE_REMOTE`,
  ver `DEPLOYMENT.md`) ligados desde o primeiro dia;
- cadastrar de novo as chaves Anthropic e OpenAI pela tela; trocar a senha do admin (§1).

As seções abaixo descrevem o servidor antigo (IP `56.125.141.144`) e serão revistas quando o novo
existir.

Código pronto e ainda não implantado (CI verde em `1773233`):

- `628b263`: as notificações de atendimento humano, SLA estourado e visita sem desfecho vão para o
  responsável **e** para gerentes/admins/donos da unidade (antes iam só para um deles).
- `1773233`: a tela *Conhecimento* aponta documentos indexados com outro modelo de embeddings e tem
  o botão **Reindexar todos**; também corrige o teste que deixou o CI de `628b263` vermelho.

## Histórico

Estado em 2026-09-14 (noite): **o CRM está no ar** em https://vox.sonare.com.br, com API em
https://api.vox.sonare.com.br e os sete containers rodando no Lightsail (`56.125.141.144`). O seed
criou a conta `lucas@sonareengenharia.com.br`, a unidade VOX2you Cuiabá, o funil, os produtos de
exemplo, os prompts e a base de conhecimento inicial. Providers ainda em modo simulação até você
cadastrar as chaves pela tela.

Regra de ouro no terminal do Lightsail: **cole só o conteúdo das caixas cinza**, nunca o texto em
volta. O terminal corrompe a primeira e a última linha coladas, por isso os blocos começam com
`echo inicio` e terminam com `echo fim`. E **nunca cole segredos** (chaves, tokens): o terminal os
mascara com bolinhas. Segredos entram pelo navegador (tela do CRM ou do GitHub) ou digitados.

## 1. Trocar a senha do admin (se ainda não trocou)

A senha gerada no deploy apareceu na tela; troque antes de qualquer outra coisa.

Cole (cria o script):

```
echo inicio
sudo tee /tmp/trocar-senha.sh >/dev/null <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
API=https://api.vox.sonare.com.br/api/v1
EMAIL=lucas@sonareengenharia.com.br
OLD=$(cat /root/.vox-admin-password)
read -r -s -p "Nova senha (mínimo 8 caracteres): " NP; echo
read -r -s -p "Repita a nova senha: " NP2; echo
[[ "$NP" == "$NP2" ]] || { echo "As senhas não conferem."; exit 1; }
[[ ${#NP} -ge 8 ]] || { echo "Muito curta."; exit 1; }
J() { python3 -c 'import json,sys;print(json.dumps(dict(zip(sys.argv[1::2],sys.argv[2::2]))))' "$@"; }
TOKEN=$(curl -fsS -X POST "$API/auth/login" -H 'content-type: application/json' -d "$(J email "$EMAIL" password "$OLD")" | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')
[[ -n "$TOKEN" ]] || { echo "Login com a senha atual falhou."; exit 1; }
ME=$(curl -fsS "$API/auth/me" -H "authorization: Bearer $TOKEN" | sed -n 's/.*"user":{"id":"\([^"]*\)".*/\1/p')
[[ -n "$ME" ]] || { echo "Não achei o usuário."; exit 1; }
curl -fsS -X PATCH "$API/users/$ME" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$(J password "$NP")" >/dev/null
rm -f /root/.vox-admin-password
echo "Senha alterada. Entre no CRM com a nova senha."
EOS
echo fim
```

Depois digite (não cole) e responda às perguntas pelo teclado:

```
sudo bash /tmp/trocar-senha.sh
```

Quando o servidor receber a atualização do passo 2, a troca de senha passa a existir na tela
(Configurações → Usuários → "Minha senha"), e os admins podem editar usuários e redefinir senhas.

## 2. Ativar o canal de atualização (uma vez só)

O servidor não consegue falar com o GitHub (o botão de chave de deploy não habilitou). Solução
definitiva: o **GitHub Actions** entra no servidor por SSH e copia o código. Precisa de três
segredos no GitHub e de uma chave no servidor. Nenhum segredo passa pelo terminal.

**2a. No servidor** (terminal do Lightsail), cole a caixa abaixo. Ela cria a chave sempre para o
usuário `ubuntu` — funciona igual se você estiver logado como `ubuntu` ou como root (`sudo -i`) — e
imprime a chave privada na tela. Rodar de novo apenas troca a chave (a antiga é removida).

```
echo inicio
sudo install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
sudo touch /home/ubuntu/.ssh/authorized_keys
sudo sed -i '/github-actions/d' /home/ubuntu/.ssh/authorized_keys
sudo rm -f /home/ubuntu/.ssh/gh_actions /home/ubuntu/.ssh/gh_actions.pub
sudo -u ubuntu ssh-keygen -q -t ed25519 -f /home/ubuntu/.ssh/gh_actions -N '' -C github-actions
sudo tee -a /home/ubuntu/.ssh/authorized_keys < /home/ubuntu/.ssh/gh_actions.pub >/dev/null
sudo chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys
sudo chmod 600 /home/ubuntu/.ssh/authorized_keys
sudo -u ubuntu sudo -n true && echo "sudo sem senha: OK"
echo "=== COPIE DA LINHA BEGIN ATE A LINHA END (botao Copy from terminal) ==="
sudo cat /home/ubuntu/.ssh/gh_actions
echo fim
```

O bloco que aparece entre `-----BEGIN OPENSSH PRIVATE KEY-----` e `-----END OPENSSH PRIVATE KEY-----`
é a chave privada. Copie-o inteiro, incluindo as duas linhas de BEGIN e END. **Não envie para
ninguém, nem no chat.** Ele vai só para o cofre de segredos do GitHub.

> O workflow limpa a colagem sozinho: texto em volta do bloco, indentação e quebras de linha do
> Windows são ignorados — basta que as linhas `-----BEGIN` e `-----END` estejam lá. Se ainda assim
> falhar, o log mostra quantas linhas chegaram e se achou BEGIN/END. **Alternativa sem passar pelo terminal:** a chave padrão do Lightsail já dá acesso ao
> usuário `ubuntu`. Baixe em https://lightsail.aws.amazon.com/ls/webapp/account/keys
> (aba **SSH keys** → região **São Paulo** → *Download*), abra o arquivo `.pem` no Bloco de Notas,
> selecione tudo (Ctrl+A, Ctrl+C) e cole no secret `DEPLOY_SSH_KEY`. É uma cópia limpa, sem risco
> de corromper a chave.

**2b. No GitHub**, abra https://github.com/Lucas200988/vox2you/settings/secrets/actions e crie
três segredos com **New repository secret**:

| Name | Value |
|---|---|
| `DEPLOY_HOST` | `56.125.141.144` |
| `DEPLOY_USER` | `ubuntu` |
| `DEPLOY_SSH_KEY` | a chave privada copiada em 2a |

**2c. Rodar o deploy**: https://github.com/Lucas200988/vox2you/actions/workflows/deploy.yml →
**Run workflow** → Branch `claude/brave-fermat-k7tfvc` → deixe *backup* marcado e *seed*
**desmarcado** (o seed é só do primeiro deploy) → **Run workflow**. Leva uns 8 minutos. As
migrações do banco são aplicadas sozinhas quando a API sobe; o último passo imprime o diagnóstico
do servidor. Repita isso sempre que eu avisar que há uma atualização.

Se algum passo falhar, o erro aparece no próprio log do Actions:

- `Permission denied (publickey)` → a chave colada no `DEPLOY_SSH_KEY` não é a mesma do servidor
  (refaça 2a e cole de novo, incluindo as linhas BEGIN e END).
- `Host key verification failed` → o `DEPLOY_HOST` está diferente do IP real do servidor.
- `sudo: a password is required` → o `DEPLOY_USER` não é o `ubuntu` (ou o usuário perdeu o sudo
  sem senha).
- `API did not become ready` → o deploy chegou ao servidor mas os containers não subiram; rode
  `sudo bash ops/status.sh` no servidor e veja `docs/RUNBOOKS.md` §1.

Depois de apagar a chave privada da tela, limpe o terminal com `clear`.

## 3. Configurar o CRM pela tela (Configurações)

Siga o **Checklist de ativação** na aba Integrações; ele mostra o que falta e leva à aba certa.

1. **Unidade**: endereço completo e telefone (o agente envia ao confirmar a visita), fuso.
2. **Integrações → Anthropic**: cole a API key, *Salvar*, *Testar conexão*. Idem **OpenAI**
   (embeddings da base de conhecimento e transcrição de áudio).
3. **Agente**: confira *Modo de venda = SDR*, nome do agente, persona. Preencha o **horário de
   atendimento**: é ele que gera os horários de visita oferecidos na conversa.
4. **Conhecimento**: se aparecer o aviso amarelo "documentos indexados com outro modelo de
   embeddings", clique em **Reindexar todos** (os documentos de exemplo foram indexados com o
   simulador antes da chave da OpenAI). Depois revise os 4 documentos de exemplo e suba o material
   real da unidade (metodologia, diferenciais, perguntas frequentes, políticas). Sem preços: em
   modo SDR o agente não fala de valor mesmo que estejam lá.
5. **Playground** (menu lateral): converse como cliente e veja a inspeção de cada resposta.
   Peça preço e confira que o agente convida para a visita com horários.
6. **Produtos**: só para reconhecer os programas; valores não são citados em modo SDR.
7. **Usuários**: crie os consultores que vão assumir conversas (papel Vendedor).

## 4. WhatsApp (quando tiver os dados da Meta)

No app Meta (developers.facebook.com), produto WhatsApp:

1. Pegue **Phone number ID**, **WhatsApp Business Account ID** e gere um **token permanente**
   de System User com permissões `whatsapp_business_messaging` e `whatsapp_business_management`.
2. Em **Configurações → Integrações → WhatsApp Business**, preencha tudo, escolha um **verify
   token** (qualquer frase sem espaços), *Salvar*, *Testar conexão*. O canal da unidade é criado
   automaticamente.
3. Na Meta, em WhatsApp → Configuration → Webhook: URL
   `https://api.vox.sonare.com.br/webhooks/whatsapp`, o mesmo verify token, e assine o campo
   **messages**.
4. Mande "oi" do seu celular para o número. A conversa aparece na Inbox e o agente responde.
5. Sincronize os templates (botão na aba Integrações) para follow-ups fora da janela de 24h.

## 5. Operação

- Diagnóstico completo: `cd /opt/vox2you/platform && sudo bash ops/status.sh`
- Logs ao vivo: `cd /opt/vox2you/platform && sudo docker compose -f docker-compose.prod.yml logs -f api worker`
- Backup: diário às 03:00 UTC no volume `backups`, restore ensaiado aos domingos. Backup manual:
  `sudo docker compose -f docker-compose.prod.yml exec backup backup.sh`
- Segredos gerados no deploy ficam em `/opt/vox2you/platform/.env` (senha do Postgres, JWT,
  chave de criptografia). Não apague esse arquivo: sem a chave de criptografia as credenciais
  cadastradas no CRM ficam ilegíveis.

## 6. Feito enquanto você esteve fora

Ver a seção "Estado verificado" em `ROADMAP.md`; os commits na branch trazem o detalhe.

Resumo das etapas entregues nesta rodada (todas com testes, CI verde e enviadas para a branch):

1. **Remarcar/cancelar visita pela conversa** — o agente reconhece "quero remarcar" e "preciso
   cancelar", age na visita já marcada (nunca cria uma segunda) e o cancelamento entra no
   follow-up automático.
2. **CI real** — o GitHub Actions roda lint, typecheck, 106 testes, build do web e das 3 imagens
   Docker a cada push da branch (`.github/workflows/platform-ci.yml`).
3. **Rodízio de leads** — no handoff o lead vai para o consultor da unidade com menos leads
   abertos; botão *Distribuir automaticamente* no painel do lead (`POST /leads/:id/auto-assign`).
4. **Isolamento entre contas provado na API** — teste com dois tenants; duas brechas menores
   fechadas (timeline de lead alheio e `unitId` de outra conta agora dão 404/403).
5. **Worker escalável** — os schedulers usam lock no Redis; pode subir mais réplicas sem duplicar
   trabalho.
6. **Notificações para o vendedor** — sino no topo do CRM (badge de não lidas, marcar como lida)
   e e-mail espelho quando o SMTP estiver configurado em *Configurações → Integrações → E-mail*.
   Dispara em: pedido de atendimento humano, SLA do estágio estourado, visita sem desfecho
   registrado e tarefa criada pelo agente/automação. Um usuário pode desligar o e-mail dele com
   `{"notifyByEmail": false}` em *Usuários* (campo settings).
7. **SLA por estágio** — em *Configurações → Funil / SLA* você define as horas máximas por
   estágio; o kanban marca os leads atrasados e o responsável é notificado (1x por lead por dia).
8. **Campanhas** — menu *Campanhas*: escolha um template aprovado do WhatsApp, filtre o segmento
   (estágios, score, origem, dias sem interação), defina limite por minuto e janela de horário,
   conte os destinatários e agende. Quem respondeu volta para o agente; respostas em 72h contam
   para a campanha. Contatos com opt-out nunca recebem.
9. **Motivos de perda sugeridos pela IA** e **métricas novas em Analytics** (tempo até
   qualificar/visita, no-show, abandono, follow-ups respondidos, motivos de perda).
10. **Runbooks** (`docs/RUNBOOKS.md`) para os incidentes mais prováveis do servidor.
11. **Laboratório no Playground** — comparar A × B (outra versão de prompt ou modelo) para a
    mensagem atual; salvar conversas como casos de teste num dataset (com regra padrão "nunca
    citar R$"); rodar o dataset ou comparar A × B nele e ver a taxa de acerto por configuração.
    Use antes de publicar qualquer mudança de prompt.
12. **Insights no Analytics** — o topo da página lista o que se destaca no período (produto que
    converte acima da média, poucas visitas marcadas, no-show, abandono, SLA estourado…).
13. **Sugerir melhoria (IA)** em *Agente → Prompts* — analisa respostas bloqueadas, avaliações
    negativas e handoffs recentes e cria um **rascunho** revisado com o diagnóstico nas notas.
    Nada muda em produção até você testar (Playground/dataset) e publicar.
14. **Slack** — em *Integrações → Slack* cole a URL de um Incoming Webhook; as notificações do
    vendedor passam a aparecer também no canal (teste de conexão manda uma mensagem).
15. **Instagram Direct + Messenger** — em *Integrações → Instagram Direct + Messenger* (por
    unidade) informe ID da Página, ID da conta do Instagram, Page Access Token, App Secret e um
    verify token; na Meta assine o webhook `https://api.vox.sonare.com.br/webhooks/meta` para
    Página e Instagram (campo `messages`). As DMs caem na mesma Inbox e o agente responde
    dentro da janela de 24h; fora dela abre tarefa para o consultor.

16. **Correção: o agente ignorava a chave de IA da conta** — no Playground as respostas vinham do
    simulador (`mock`, custo US$ 0,0000) mesmo com a Anthropic conectada. O CRM resolvia as
    credenciais certas, mas o *escopo da conta* se perdia entre o hook de autenticação e a rota:
    o Fastify encadeia hooks assíncronos com `promise.then(done)`, e esse `done` nasce antes do
    corpo do hook, então o `AsyncLocalStorage` entrado lá dentro já não valia no handler. Agora a
    requisição é presa à conta num hook de callback (`runWithTenantSync`), que mantém o escopo pelo
    resto do ciclo. O WhatsApp e o worker não eram afetados (já usavam `runWithTenant`). Há teste
    de regressão que falha sem a correção (`apps/api/src/tenant-providers.test.ts`).

Para o servidor receber tudo isso: faça o passo 2 (canal de atualização) e rode o workflow
**Deploy** no GitHub. A migração nova (`notifications`) é aplicada automaticamente pelo deploy.

### Conferir que a IA está mesmo respondendo

Depois do Deploy, rode o workflow **Diagnose server** marcando a caixa
*Make one tiny real AI call per account*. Na saída, para a conta VOX2you, procure:

- `Caminho da requisição: dentro do escopo do tenant = anthropic` (ou `fallback`, quando a OpenAI
  está conectada como reserva) — se aparecer `mock`, o servidor ainda está na versão antiga;
- `Teste real de IA: anthropic · modelo … · US$ 0,00…` — prova que a chave tem crédito e que o
  servidor alcança a API. Se falhar, a mensagem diz o motivo (chave inválida, sem créditos ou
  rede bloqueada).

No Playground, a resposta certa mostra o provedor **anthropic** e um custo maior que zero.

