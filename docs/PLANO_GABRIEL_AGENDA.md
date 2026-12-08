# Plano de implementação — Agenda sincronizada + Gabriel (MCP)

> Fase 0 concluída em 07/12/2026: leitura do código e `docs/MANUAL_SISTEMA.md`.
>
> **Andamento (08/12/2026):**
> - **Fase 2:** no ar em produção. Calendário "Easy House · Trabalho" na conta yamanaka@, conferido no iPhone. Passo a passo em `docs/SETUP_AGENDA_GOOGLE.md`.
> - **Fase 1:** pronta. Camada de serviço com versão, idempotência, auditoria e o limite do Gabriel, tudo com testes.
> - **Fases 3 e 4 juntas (08/12/2026):** MCP com OAuth em `https://easyhouse.homes/mcp`, leitura e escrita, testado no preview com um processo fictício (criado, lido, alterado e apagado). Conectar no ChatGPT: `docs/SETUP_GABRIEL_MCP.md`.
> - **Próxima:** confirmar se o app aparece e funciona no Dot pessoal do Alan. Se não funcionar, plano B: um Workspace Agent separado da Easy House.
>
> **Decisões tomadas:**
> 1. Continua no Hobby.
> 2. Opção B, OAuth da conta yamanaka@.
> 3. ~~Lê todos, grava só nos de quem autorizou.~~ **Substituída em 08/12/2026:** conectado pelo administrador `easyhouse` (OAuth), o Gabriel lê e grava em **qualquer** processo (inclusive os do `alan.yamanaka`), sem trava por corretor. Isso vale **só nessa integração**: o painel não mudou, e um Gabriel conectado por corretor continua preso aos processos dele. Sem confirmação extra por edição normal. Ficam fora: apagar processo, trocar corretor ou banco, documentos, crédito, renda e notas.
> 4. A Luciana tem login `luciana.yamanaka` e é corretora.
> 5. Durações: as propostas na seção 2.
> Este plano substitui as partes das specs (`prompt-gabriel-agenda.md`) que pressupunham uma arquitetura diferente da real.

## 1. Como o sistema é de verdade (e o que muda nas specs)

| As specs supunham | O código real | Consequência |
|---|---|---|
| Supabase Auth no navegador, RLS com políticas, Edge Functions | **Uma função Vercel (`api/painel.mjs`)** com a service key; tabelas `acomp_*` com RLS ligado e **nenhuma** política; sessão em cookie próprio (HMAC, 7 dias); login por **usuário**, não e-mail | As permissões ficam na **camada de serviço do servidor** (como já é hoje), não em políticas RLS. Nada de Edge Functions. |
| OAuth 2.1 do Supabase | Ninguém tem sessão Supabase no navegador; a CSP só permite `connect-src 'self'` | O servidor OAuth fica **dentro do site**, reaproveitando o login e a trava do painel (`entrar()`). Mais controle e nenhuma dependência de recurso em beta. |
| Conta de serviço com chave JSON | A organização **proíbe chave**; o Drive usa **federação de identidade Vercel → Google** (`leitor-documentos`) | A agenda usa a mesma federação. Sem chave e sem refresh token guardado (ver decisão 2). |
| Agenda com categorias e duração | Três origens: `acomp_etapa.data_prevista`, `acomp_processo.extras.eventos` (avulsos do processo) e `acomp_evento_equipe` (agenda própria por pessoa). **Sem hora de término, sem categoria, sem visibilidade.** Datas sem hora existem. | Precisa de uma camada que "projete" as três origens num evento único, mais os campos novos (categoria, visibilidade, duração). |
| Funções à vontade | Limite de **12 funções** e o site usa **11** | O MCP ocupa a 12ª e última vaga. A sincronização roda dentro do `painel` (na gravação) e num cron diário. |

## 2. Decisões que preciso do Alan antes de codar

1. **Plano da Vercel → Pro.** O Hobby é para uso pessoal e não comercial, a cron roda só uma vez por dia e o limite de 12 funções acaba com o MCP. Com o Pro (US$ 20/mês por membro): uso comercial regular, cron a cada minuto (sincronização com até 1 minuto de atraso) e folga de funções.
   *Sem o Pro, ainda funciona:* a sincronização acontece na hora da gravação, e o cron diário só refaz o que falhou.
2. **Como a agenda entra na conta Google.** Recomendo a opção A.
   - **A (recomendada):** uma conta de serviço da Easy House é **dona** dos calendários "Easy House · Trabalho" (e depois Alan, Lu e Família) e **compartilha** com yamanaka@easyhouse.homes e com a Lu. No seu Google Agenda e no iPhone ficam iguais aos seus. Zero segredo guardado, a mesma federação do Drive, e nada de acesso às agendas de outras pessoas da empresa.
   - **B:** OAuth da conta yamanaka@ (app "Interno" do Workspace), com o refresh token criptografado no banco. Os calendários ficam literalmente na sua conta. Mais um segredo para proteger e renovar.
   - **Não recomendo** delegação em todo o domínio (domain-wide delegation): dá à conta de serviço acesso às agendas de **todos** os usuários do domínio, e o próprio Google orienta evitar quando dá para resolver de outro jeito.
3. **O que o Gabriel enxerga.** Você é administrador e enxerga tudo. As specs dizem "registros do Alan ou explicitamente delegados". Escolha:
   - **(a)** só os processos em que o corretor é o Alan;
   - **(b)** todos os processos, só para leitura, com gravação apenas nos seus.
4. **Lu na agenda.** A Luciana tem login no painel? Qual o usuário dela? Ela é corretora (aparece no filtro da agenda)?
5. **Duração padrão por tipo** (o painel não grava a hora de término). Proposta:
   - vistoria: 1 h;
   - assinaturas (compra e venda e banco): 1 h 30;
   - receber as chaves: 2 h;
   - avulsos: 1 h;
   - data sem hora: dia inteiro.

## 3. Fases

| Fase | Entrega | Precisa de |
|---|---|---|
| **1 — Camada de serviço** | `lib/servico-processos.mjs` e `lib/servico-agenda.mjs`: criar processo, concluir etapa, datas e compromissos, com **versão** e **idempotência**. O painel passa a chamar essas funções, sem mudar o comportamento. Tabela `acomp_auditoria`. Testes. | nada |
| **2 — Sincronização Easy House → Google** | `lib/google-agenda.mjs` (mesma federação do Drive), tabela `acomp_agenda_sync` (evento → calendário → ID no Google, versão, status). Título `Etapa – SOBRENOME`, sem outros dados. Status **Pendente / Sincronizado / Falha** no painel, com "Reprocessar". Prévia antes da primeira carga. Primeiro num calendário de teste, depois no "Trabalho". | decisões 1, 2 e 5; você liberar a Calendar API e compartilhar |
| **3 — Gabriel, só leitura** | `api/mcp.mjs`: servidor MCP (HTTP) com OAuth 2.1 próprio (registro dinâmico, PKCE, rotação e revogação). Ferramentas: `diagnostico_conexao`, `buscar_processos`, `consultar_processo`, `listar_agenda`, `verificar_conflitos`. O cliente OAuth "Gabriel" fica **limitado pelo servidor**: sem exclusão, sem troca de corretor, sem taxas, sem documentos, Drive, crédito ou renda — mesmo sendo o seu login de admin. Teste automático provando isso. | decisões 1 e 3; você publicar o app no ChatGPT Business |
| **4 — Gabriel grava** | `criar_processo`, `concluir_etapa_processo`, `criar_compromisso`, `remarcar_compromisso`, `cancelar_compromisso`, com versão, idempotência e auditoria. Resposta "salvo no painel, sincronização pendente" até o Google confirmar. | seu OK no teste da fase 3 |
| **5 — Calendários pessoais** | Categorias e visibilidade nos compromissos da equipe; calendários "Alan", "Lu" e "Família"; "Ocupado" para o que é privado. | decisão 4; prévia aprovada pela Lu |

## 4. Como vou entregar
- Tudo num **branch** (`agenda-gabriel`), nunca direto no `main`: um push no `main` publica o site sozinho.
- O push do branch gera um **preview da Vercel**, que serve de homologação.
- SQL novo em `sql/acompanhamento-agenda-sync.sql` (você roda no Supabase), no mesmo padrão dos outros: idempotente, RLS ligado, nenhuma política.
- Ao fim de cada fase: o que mudou, como testar, a saída dos testes e o que você precisa conferir.
