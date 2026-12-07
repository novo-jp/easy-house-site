-- ════════════════════════════════════════════════════════════════════════
-- Agenda do painel → Google Agenda (e iPhone), mais a trilha de auditoria
--
-- Rodar UMA vez no SQL Editor do projeto igtqdhesorahhdyvsjrl, depois de
-- acompanhamento.sql. Pode rodar de novo sem estragar nada.
--
-- Mesma regra das outras acomp_*: RLS ligado e NENHUMA política. Quem lê e
-- grava é só o servidor (api/painel.mjs e api/mcp.mjs), com a service key.
-- ════════════════════════════════════════════════════════════════════════

-- Conexão com a conta Google que recebe os calendários (yamanaka@).
-- "destino" separa produção ('trabalho') de homologação (ex.: 'teste'),
-- escolhido pela variável AGENDA_DESTINO de cada ambiente da Vercel.
create table if not exists public.acomp_google_conexao (
  destino          text primary key,
  conta_email      text,
  refresh_cifrado  text,                 -- AES-256-GCM; nunca em texto puro
  calendario_id    text,
  calendario_nome  text,
  ativo            boolean not null default false,   -- só depois da prévia
  status           text,                 -- 'conectado' | 'reconectar' | 'desconectado'
  ultima_sync      timestamptz,
  ultimo_erro      text,
  conectado_por    text,
  conectado_em     timestamptz,
  atualizado_em    timestamptz not null default now()
);

-- Um registro por data do painel espelhada no Google: liga a origem
-- ("etapa:<processo>:<etapa>" / "evento:<processo>:<evento>") ao id do
-- evento no Google e guarda o hash do que foi mandado.
create table if not exists public.acomp_agenda_sync (
  destino        text not null,
  origem         text not null,
  processo_id    uuid,
  google_id      text,
  hash           text,
  status         text not null default 'pendente'
                 check (status in ('pendente', 'sincronizado', 'falha', 'removido')),
  tentativas     int  not null default 0,
  erro           text,
  titulo         text,                   -- o mesmo título do Google (etapa – SOBRENOME)
  inicio         timestamptz,
  atualizado_em  timestamptz not null default now(),
  primary key (destino, origem)
);

create index if not exists acomp_agenda_sync_processo_idx on public.acomp_agenda_sync (destino, processo_id);
create index if not exists acomp_agenda_sync_status_idx   on public.acomp_agenda_sync (destino, status);

-- Trilha de auditoria: quem pediu, quem executou, o quê e o resultado.
-- Campos mínimos — nada de conteúdo de documento, renda ou token.
create table if not exists public.acomp_auditoria (
  id           uuid primary key default gen_random_uuid(),
  em           timestamptz not null default now(),
  canal        text not null,            -- 'painel' | 'gabriel' | 'cron'
  ator         text not null,            -- quem executou (usuário ou "Gabriel Makoto")
  solicitante  text,                     -- quem pediu (ex.: Alan, quando o Gabriel executa)
  operacao     text not null,
  alvo         text,                     -- id do registro
  resultado    text not null,            -- 'ok' | 'recusado' | 'erro'
  detalhes     jsonb not null default '{}'::jsonb,
  correlacao   text
);

create index if not exists acomp_auditoria_em_idx on public.acomp_auditoria (em desc);

alter table public.acomp_google_conexao enable row level security;
alter table public.acomp_agenda_sync    enable row level security;
alter table public.acomp_auditoria      enable row level security;
