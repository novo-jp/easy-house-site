# EASY HOUSE · Manual do sistema /acompanhamento

> Gerado a partir do código em 07/12/2026 (repositório `easy-house-site`, branch `main`, último commit "Documentos: a leitura entra na ficha sozinha, sem tela de revisão").
> Serve de base de conhecimento para o assistente (Gabriel) e para treinar corretores. Quando o sistema mudar, atualize este arquivo.

## 1. O que é

**easyhouse.homes/acompanhamento** é uma página só, usada por dois públicos:

- **Equipe** (administrador e corretores): gerencia os processos de compra, a agenda, as fichas de crédito e os documentos.
- **Cliente**: acompanha a compra da própria casa pelo celular (etapas, documentos, datas e parcela).

Tudo passa pelo servidor do site (função `api/painel`). O navegador nunca fala direto com o banco de dados.

Criar processo, mexer em etapa e em compromisso passam pela **camada de serviço** (`lib/servico-*.mjs`). O painel e o Gabriel usam as mesmas regras:
- cada gravação fica registrada na auditoria;
- quem grava com uma versão velha do processo recebe a recusa, em vez de passar por cima do que outra pessoa salvou.

**Gabriel (ChatGPT):** conecta pelo endereço `https://easyhouse.homes/mcp` (função `api/mcp`). O login é o do painel, e só administrador autoriza. Conectado pelo administrador, ele consulta e grava processos, etapas e agenda de toda a equipe. Não apaga processo, não troca corretor nem banco, não vê documentos, crédito, renda nem notas. Para cortar o acesso: Equipe → Gabriel (ChatGPT) → Revogar. Passo a passo em `docs/SETUP_GABRIEL_MCP.md`.

## 2. Acesso

- **Login com usuário e senha** (não é e-mail). O usuário tem de 3 a 40 caracteres: letras minúsculas, números, ponto, hífen e _.
- **Contas são criadas pelo painel:**
  - o administrador cria membros da equipe;
  - a equipe cria o acesso do cliente dentro do processo.
  
  A senha gerada tem o formato `abcd-EFGH-2345`, para mandar por WhatsApp.
- **Trava:** 5 senhas erradas em 15 minutos bloqueiam o usuário por 15 minutos.
- **A sessão dura 7 dias.** Desativar uma pessoa corta o acesso na hora, mesmo com a sessão aberta.
- **Perfis:**
  - **Administrador:** tudo, inclusive apagar processos e fichas, gerenciar a equipe e editar bancos e taxas.
  - **Corretor:** processos, agenda, fichas de crédito (só as próprias), documentos, acesso de clientes. Não apaga processos e não gerencia outros membros da equipe.
  - **Cliente:** só o(s) processo(s) ligado(s) ao login dele.
- Qualquer pessoa troca a própria senha em "Conta".

## 3. Telas da equipe

A barra superior tem três abas: **Processos · Crédito · Equipe**.

### 3.1 Processos (lista)
- Todos os processos, com cliente, banco, corretor, etapa atual ("3 de 7 — Assinar a compra e venda") e a data da última atualização. Os arquivados ficam no fim.
- **Agenda geral** no topo: próximas datas de todos os processos mais a **agenda própria da equipe**.
  - Filtro **Todos / [nome de cada corretor]** (lembrado no navegador).
  - No celular aparecem 4 datas e o resto fica em "Ver mais".
  - **+ Evento**: marca um compromisso para um processo ou na agenda própria de alguém da equipe (reunião, curso, visita a imobiliária). Cliente nenhum vê a agenda própria.
  - **Calendário**: baixa um arquivo .ics daquele evento para o celular, **um evento por vez**, com lembrete 1 dia antes. Não existe sincronização automática.
- **Novo processo:** nome do cliente, banco (FLAT35, Tokai Rokin, DOCOMO ou AEON), corretor e código do lead (opcional, `EH-XXXXXX` do simulador).

### 3.2 Um processo
- **Capa:** cliente, banco, casa (título, endereço, preço, link e foto) e consultor com WhatsApp.
- **Datas (agenda do processo):** escolha uma etapa ou "Outro compromisso…", data e hora, e clique em **Marcar**.
  - **O cliente vê esta lista.**
  - "remover" tira a data da etapa ou apaga o compromisso avulso.
- **Etapas:** são 7, copiadas do modelo do banco na criação. Etapa atual = a primeira ainda não concluída.
  - **Bancos privados (Rokin, DOCOMO, AEON):** Escolher sua casa → Fazer a proposta → Assinar a compra e venda → Análise final do banco → Fazer a vistoria → Assinar com o banco → Receber as chaves.
  - **FLAT35:** Escolher sua casa → Fazer a proposta → **Análise final do banco → Assinar a compra e venda** → **Assinar com o banco → Fazer a vistoria** → Receber as chaves.
  - Cada etapa pode ser **concluída** (grava data e hora) ou **reaberta**. Concluir **não** muda a data de outra etapa e não manda aviso.
- **Documentos do processo:** listas por etapa, mais "Ter em mãos" (pré-avaliação) e "Outros" (pedidos pelo banco). Status: A preparar → Já tenho → Entregue. O cliente pode marcar "Já tenho". O FLAT35 pede documentos a mais (納税証明書, 所得証明書 de 2 anos, 3 vias para o contrato).
- **Atualizações (notas):** por etapa, visíveis ao cliente ou **internas** (só equipe).
- **Simulação de parcelas** (planilha Simular.xlsx):
  - **privado:** um empréstimo pela casa mais as taxas;
  - **FLAT35:** 90% FLAT35 + 10% financeira.
  
  Fórmulas:
  - taxa imobiliária = casa × 3,3% + ¥66.000;
  - taxa da financeira = (casa + taxas) × 2,21%, arredondada para cima em ¥10.000;
  - parcela = PGTO.
  
  Ao **publicar**, o cliente vê a parcela na aba "Parcela".
- **Guia do banco** (ex.: Rokin, com o usuário do MyPage), **dados da casa**, **foto da casa**.
- **Acesso do cliente:** cria o login do cliente (um casal pode ter dois logins no mesmo processo), redefine a senha, ativa ou desativa.
- **Apagar processo:** só o administrador, digitando "apagar".

### 3.3 Crédito (fichas de crédito)
Substitui a planilha `CLIENTE ローン審査用シート`. Cada corretor vê **só as próprias** fichas; o administrador vê todas.
- **Lista:** busca, filtro por status e por corretor (admin). Status da ficha: Lead · Ficha preenchida · Pré-aprovação (事前審査) · Pré-aprovado · Contrato (売買契約) · 本審査 · Entregue (決済) · Perdido.
- **Abas da ficha:**
  1. **Documentos 書類**
     - Checklist da lista oficial por pessoa (requerente e co-devedor).
     - Consentimento do cliente antes do primeiro envio.
     - Envio de fotos ou PDFs: a IA da Anthropic lê, o arquivo recebe o nome padrão (`01_REQ_ZairyuCard_Frente.jpg`) e vai para a pasta do cliente em **Processos** no Google Drive.
     - **A leitura entra na ficha sozinha** (decisão de 28/11/2026). O cartão "Conferir" mostra o que vale revisar.
     - Arquivo com **マイナンバー** é descartado e não vai ao Drive.
     - Limite de 60 documentos por corretor por dia; arquivo de até 3 MB depois de preparado.
     - Botões: **Gerar 個人書類.pdf** e salvar a ficha ou o 資金計画書 impressos no Drive.
  2. **Ficha (申込人)**: dados pessoais, família, trabalho e renda, empréstimos (com "Quitar?"), licença maternidade, observações.
  3. **Co-devedor (連帯・収入合算)**: mesmos campos; papel 連帯債務者 / 連帯保証人 / ペアローン / 収入合算者.
  4. **Crédito (借入可能額)**: limite por banco.
  5. **Simulação (資金計画書)**: custos, valor a financiar e plano de pagamento, impresso em A4.
- **Bancos e taxas:** o administrador edita; vale para todos.
- **Criar processo a partir da ficha:** usa o nome da ficha, o banco escolhido e o corretor da ficha, e copia o imóvel e o preço da simulação. Cada ficha gera só um processo.
- A ficha grava sozinha. Se duas telas editarem a mesma ficha, a segunda é avisada (controle de versão) em vez de sobrescrever.

**Contas do crédito** (as mesmas no navegador e no servidor):
- Limite de parcela = renda ÷ 12 × 返済負担率 − parcelas atuais
- Empréstimo máx. = limite ÷ (parcela por ¥1M na 審査金利) × ¥1M, arredondado para baixo em ¥10.000
- Casa máx. = empréstimo máx. ÷ fator de custos, arredondado para baixo em ¥10.000 · Recomendado = 80%
- 仲介手数料 = (preço × 3% + ¥60.000) × 1,1
- ローン事務手数料 = r × (preço + custos − 自己資金) ÷ (1 − r)
- 総予算 = preço + custos, arredondado para cima em ¥10.000

### 3.4 Equipe (administrador)
Membros (usuário, nome, papel, WhatsApp, ativo, último acesso). Criar membro, redefinir senha, ativar ou desativar.

## 4. Tela do cliente
As abas, no celular, são:
- **Início:** em que pé está a compra, a casa e o que fazer agora.
- **Etapas:** a linha do tempo.
- **Documentos:** o que falta, com o número de pendências na aba; o cliente marca "Já tenho".
- **Parcela:** a simulação publicada.

O cliente vê as datas e as notas não internas. **Nunca** vê fichas de crédito, documentos lidos por IA, notas internas nem a agenda própria da equipe.

## 5. Onde ficam os dados
- **Banco de dados (Supabase, projeto igtqdhesorahhdyvsjrl):**
  - tabelas `acomp_usuario`, `acomp_processo`, `acomp_etapa`, `acomp_documento`, `acomp_nota`, `acomp_evento_equipe`, `acomp_ficha`, `acomp_config`, `acomp_ficha_arquivo`;
  - agenda no Google: `acomp_google_conexao` (conta e calendário, token cifrado) e `acomp_agenda_sync` (o que já foi enviado);
  - `acomp_auditoria` (quem gravou o quê, só ids e nomes de campos) e `acomp_idempotencia` (pedidos repetidos do Gabriel não duplicam);
  - conexões do Gabriel: `acomp_oauth_cliente`, `acomp_oauth_codigo` e `acomp_oauth_conexao` (tokens só como hash);
  - os compromissos avulsos do processo ficam em `acomp_processo.extras.eventos`.
  
  Nenhuma política de acesso é aberta: só o servidor lê e grava.
- **Google Drive:** Drive compartilhado da empresa, pasta "Processos", uma pasta por cliente. O acesso é por federação de identidade da Vercel, sem chave guardada.
- **Fotos das casas:** bucket privado do Supabase, com links temporários.

## 6. O que o sistema NÃO faz (hoje)
- A sincronização com o Google Agenda vai num sentido só (painel → Google). Leva as datas dos processos e a agenda própria da equipe, esta com o apelido de quem é, por exemplo "Consulado (Kou)". Veja `docs/SETUP_AGENDA_GOOGLE.md`.
- Não manda WhatsApp nem e-mail automático.
- Não tem integração com ChatGPT ou com qualquer outro assistente.
- Os compromissos não têm hora de término, recorrência nem categoria "pessoal".
