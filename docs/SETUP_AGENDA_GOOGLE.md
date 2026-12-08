# Agenda → Google Agenda e iPhone: o que o Alan precisa fazer

Código pronto no branch **`agenda-gabriel`** (commit "Agenda: datas dos processos espelhadas no Google Agenda (fase 2)").
Nada foi publicado: o site no ar continua igual até o merge no `main`.

## 1. Supabase (2 min)
SQL Editor do projeto **igtqdhesorahhdyvsjrl** → New query → cole `sql/acompanhamento-agenda-google.sql` → **Run**.

## 2. Google Cloud (10 min) — logado como yamanaka@easyhouse.homes
Use o mesmo projeto do Drive (`easyhouse-documentos`).
1. **APIs e serviços → Biblioteca →** "Google Calendar API" → **Ativar**.
2. **Tela de permissão OAuth** (OAuth consent screen):
   - Tipo de usuário: **Interno** (só contas @easyhouse.homes; não precisa de verificação do Google).
   - Nome do app: `Easy House Agenda`; e-mail de suporte: o seu.
   - Escopos: `openid`, `email` e `https://www.googleapis.com/auth/calendar.app.created`.
3. **Credenciais → Criar credenciais → ID do cliente OAuth:**
   - Tipo: **Aplicativo da Web**. Nome: `Agenda painel`.
   - **URIs de redirecionamento autorizados:**
     - `https://easyhouse.homes/agenda-google/retorno`
     - o endereço do preview do branch + `/agenda-google/retorno`. Ele aparece na Vercel depois do push do passo 4 e tem o formato `https://easy-house-site-git-agenda-gabriel-….vercel.app`.
   - Guarde o **ID do cliente** e a **chave secreta do cliente**.

## 3. Vercel → easy-house-site → Settings → Environment Variables
| Variável | Valor | Ambientes |
|---|---|---|
| `GOOGLE_AGENDA_CLIENT_ID` | ID do cliente do passo 2 | Production + Preview |
| `GOOGLE_AGENDA_CLIENT_SECRET` | chave secreta do passo 2 (marque **Sensitive**) | Production + Preview |
| `AGENDA_CHAVE_CIFRA` | gere no Terminal do Mac: `openssl rand -hex 32` (marque **Sensitive**) | Production + Preview |
| `CRON_SECRET` | gere: `openssl rand -hex 24` (marque **Sensitive**) | Production |
| `AGENDA_DESTINO` | `teste` | **só Preview** |

`AGENDA_DESTINO=teste` faz o preview usar outro calendário, "Easy House · teste", que pode ser apagado depois. Assim o teste não mexe no calendário de verdade. O banco de dados é o mesmo, mas os registros ficam separados por destino.

Não cole esses valores em chat nenhum.

## 4. Publicar o preview (homologação)
No Terminal do Mac:
```
cd ~/"Site Easy House"
git push -u origin agenda-gabriel
```
A Vercel cria o preview sozinha. Pegue a URL do preview, volte ao passo 2.3 e cadastre o redirecionamento dela.

## 5. Testar no preview
> **Atenção:** o preview grava no **mesmo banco** do site no ar. O que você remarcar ou arquivar lá muda o processo de verdade, e o cliente vê. Para os passos 6 a 8, crie um processo de teste, por exemplo "TESTE AGENDA", e marque as datas nele. Apague esse processo antes da etapa 6 (Produção), senão as datas dele vão para o calendário de trabalho.

1. Abra `<preview>/acompanhamento`, entre como administrador e vá em **Equipe** → cartão **Google Agenda**.
2. **Conectar conta Google**: escolha **yamanaka@easyhouse.homes**. Outra conta é recusada.
3. **Ver prévia**: confira se os títulos estão no formato `Fazer a vistoria – HAYASHIDA`, sem nome completo, banco ou valor. O sobrenome é a **primeira palavra** do nome do processo, como no 在留カード. Um processo cadastrado como "Marisa Hayashida" sairia como "– MARISA": corrija o nome no processo.
4. **Ativar sincronização**. No Google Agenda (computador) aparece o calendário **"Easy House · teste"**. Como o banco é o mesmo, ele recebe também as datas dos clientes reais (só "Etapa – SOBRENOME"). Depois do teste, apague esse calendário no Google Agenda: ⋮ → Configurações → Excluir.
5. **iPhone:**
   - Ajustes → Calendário → Contas → a conta yamanaka@ → ligue **Calendários**.
   - No app Calendário → **Calendários** → marque "Easy House · teste".
   - Se o calendário não aparecer: abra `https://calendar.google.com/calendar/syncselect` no navegador e marque esse calendário.
6. No processo de teste, **remarque** uma data. O mesmo evento muda no Google, sem cópia. **Tire** a data: o evento some. **Marque de novo**: ele volta.
7. **Arquive** o processo de teste: as datas dele saem do Google. Desarquive: voltam.
8. Feche o navegador e remarque pelo celular: continua sincronizando, porque o token fica no servidor.

## 6. Produção (só depois do teste)
1. Me avise: eu faço o merge em `main`, e a Vercel publica.
2. Em `https://easyhouse.homes/acompanhamento` → Equipe → Google Agenda → **Conectar** → **Ver prévia** → **Ativar**. Cria o "Easy House · Trabalho".
3. A Lu vê no iPhone dela se você **compartilhar** o calendário pelo Google Agenda: ⋮ ao lado do calendário → Configurações e compartilhamento → Compartilhar com pessoas específicas → e-mail da Lu → "Ver todos os detalhes do evento". O app não mexe em compartilhamento.
4. O cron diário (03:00 no Japão) refaz o que tiver ficado pendente.

## Como funciona e limites
- **Uma direção só:** painel → Google. Mudar algo no Google não volta para o painel e é sobrescrito no próximo envio. Edite sempre no painel.
- **Quando sincroniza:**
  - na hora em que você marca, remarca ou tira uma data, cria ou apaga compromisso, renomeia ou arquiva um processo;
  - pelo botão "Sincronizar agora";
  - pelo cron diário.
  
  No plano Hobby da Vercel o cron só roda uma vez por dia. Por isso o que falhar na hora fica "pendente" até o botão ou a madrugada.
- **O que vai para o Google:**
  - datas de **processos**, com o título "Etapa – SOBRENOME";
  - desde 08/12/2026, também a **agenda própria da equipe** inteira (pedido do Alan), com o apelido de quem é: "Consulado brasileiro (Kou)", "Apresentação (Luh)".
  
  A descrição é sempre "Easy House". Os apelidos ficam no banco, em `acomp_config`, chave `agenda_apelidos`. Hoje: `alan.yamanaka` → Kou, `luciana.yamanaka` → Luh, `easyhouse` → Equipe. Pessoa nova sem apelido aparece com o primeiro nome. Para mudar, edite a linha no Supabase e clique em **Sincronizar agora**: os títulos são renomeados.
- **Quais datas:** de hoje em diante e as dos **últimos 30 dias** (histórico recente). A prévia mostra o total e quantas já passaram. Na primeira carga, o botão segue mandando em levas até acabar. Cada chamada tem uns 7 segundos, cerca de 1 evento por segundo.
- **Durações:** vistoria 1 h · assinaturas 1 h 30 · chaves 2 h · outros 1 h · data sem hora = dia inteiro.
- **Sem convites e sem lembretes automáticos.** Ninguém recebe e-mail.
- **Desconectar** para de sincronizar e revoga o acesso, mas **não apaga** o que já está no Google. **Cuidado:** no Google, revogar derruba a autorização do app inteira nessa conta. Desconectar no preview desliga também a produção, que vai pedir "Reconectar". O preview de teste foi desconectado em 08/12, antes de conectar a produção. Para testar de novo no preview, conecte, teste e só desconecte se for reconectar a produção em seguida.
- O botão antigo "Calendário" (.ics) continua funcionando, mas depois de ativar a sincronização ele cria uma **cópia duplicada**. Prefira o calendário sincronizado.
