# Gabriel no ChatGPT — como conectar ao painel

> Publicado em 08/12/2026. Endereço do MCP: **`https://easyhouse.homes/mcp`**

O Gabriel conversa com o painel por um servidor MCP. O login é o mesmo do painel, e **só um administrador** autoriza a conexão. Toda alteração fica registrada no painel.

## O que o Gabriel faz

| Ferramenta | O que faz |
|---|---|
| `diagnostico_conexao` | Mostra em nome de quem ele age, a equipe, os bancos e o estado do Google Agenda. Bom para o primeiro teste. |
| `buscar_processos` | Lista processos com etapa atual, progresso e próxima data. Filtra por nome, código do lead ou casa. |
| `consultar_processo` | Um processo: cadastro, etapas e compromissos. |
| `listar_agenda` | Etapas, compromissos dos processos e agenda da equipe num período. |
| `verificar_conflitos` | O que já está marcado num horário. |
| `criar_processo` | Cria o processo com as etapas e documentos do banco. O corretor pode ser outra pessoa (ex.: `alan.yamanaka`). |
| `editar_processo` | Nome, código do lead, dados da casa, arquivar/desarquivar. |
| `atualizar_etapa` | Concluir, reabrir, marcar ou tirar data. |
| `criar_compromisso` | No processo (vai para o Google Agenda) ou na agenda de uma pessoa da equipe. |
| `remarcar_compromisso` / `cancelar_compromisso` | Muda ou tira um compromisso. |

**Não faz:** apagar processo, trocar corretor ou banco, ver documentos, crédito, renda ou notas. Isso continua só no painel.

Datas são do Japão. Data sem hora vira compromisso de dia inteiro.

## 1. Publicar como app no workspace Business (administrador)

1. No ChatGPT, entre com a conta de administrador do workspace.
2. Confira em **Workspace settings** se o seu papel tem a permissão **Create plugins with MCPs**.
3. Vá em **Plugins** → botão **+** → **Add custom MCP server**.
4. Preencha:
   - **Nome:** `Easy House Painel`
   - **Descrição:** `Processos de compra, etapas e agenda da Easy House`
   - **Connection / URL:** `https://easyhouse.homes/mcp`
   - **Autenticação:** OAuth. Não há client ID nem segredo para colar: o ChatGPT se registra sozinho.
5. Marque **I understand and want to continue** e escolha **Create as a plugin**.
6. Abre a tela de login da Easy House. Entre com **`easyhouse`** e a senha do painel, e clique em **Autorizar**. A senha é digitada só nessa tela, nunca no chat.
7. Confira a lista de ferramentas encontradas (11).
8. Publique: Admin Console → **Plugins** → **Manage Legacy Apps** → **Drafts** → **Publish**.

Permissões sugeridas: em **Actions**, ligar **Read actions** e **Write actions**. Para não aparecer confirmação a cada edição normal, use o nível mais aberto que o workspace oferecer (**Allow low-risk actions** ou **Allow all actions**). `cancelar_compromisso` vai marcado como destrutivo, então o ChatGPT pode continuar pedindo confirmação só nele.

## 2. Testar no Dot

1. Abra a conversa com o Dot no **navegador** (o artigo da OpenAI diz que MCP próprio é só na web).
2. Tente chamar o app: digite `@Easy House Painel` ou escolha o app no seletor da mensagem.
3. Peça: *"Use o Easy House Painel e rode o diagnóstico da conexão."* O esperado é *em nome de: easyhouse*, com `todos_os_processos: true`.
4. Teste de escrita sem tocar em cliente real: *"Crie um compromisso na agenda da equipe para easyhouse amanhã às 10h chamado TESTE DOT."* Depois: *"Cancele o compromisso TESTE DOT."*

Se o app não aparecer no Dot (sem @, sem seletor, ou o Dot diz que não tem acesso), vá para o plano B.

## 3. Plano B — Workspace Agent da Easy House

1. Crie um agente na área de **Agents** do workspace e adicione o app **Easy House Painel** como ferramenta.
2. Autenticação da conexão: **End-user account** (cada pessoa entra com o próprio login do painel; só administrador passa) ou **Agent-owned account** (uma conexão do `easyhouse` compartilhada por quem usa o agente).
3. Ações de escrita: o padrão é **Always ask**. O construtor pode trocar para **Never ask** nas edições normais.
4. Acesso: **Private to me** até terminar os testes.

## Revogar o acesso

- No painel: **Equipe → Gabriel (ChatGPT) → Revogar**. Corta na hora.
- Desativar ou rebaixar o login que autorizou também corta.
- O token de acesso dura 1 hora e é renovado sozinho por até 60 dias sem uso.

## Se algo der errado

| Sintoma | Causa provável |
|---|---|
| "Endereço de retorno inválido" na tela de login | O ChatGPT mudou o endereço de retorno. Incluir o host novo em `GABRIEL_REDIRECT_HOSTS` (Vercel, produção). Hoje: só `chatgpt.com`. |
| "Só administrador" | Entrou com login de corretor. Use `easyhouse`. |
| Ferramentas novas não aparecem | Atualizar a lista de ferramentas do app no ChatGPT (**Refresh**). |
| "o processo mudou desde a última leitura" | Alguém editou no meio. Peça para o Gabriel ler de novo e repetir. |

Fontes: [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), [Workspace Agents](https://help.openai.com/en/articles/20001143), [Admin controls for plugins and apps](https://help.openai.com/en/articles/11509118) (lidos em 08/12/2026).
