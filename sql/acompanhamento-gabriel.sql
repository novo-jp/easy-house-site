-- ════════════════════════════════════════════════════════════════════════
-- Gabriel (ChatGPT → painel): OAuth do MCP (api/mcp.mjs, lib/gabriel-oauth.mjs)
--
-- Rodar UMA vez no SQL Editor do projeto igtqdhesorahhdyvsjrl, depois de
-- acompanhamento-servico.sql. Pode rodar de novo sem estragar nada.
--
-- Tokens e códigos NUNCA ficam no banco: só o hash (sha256). Vazar esta
-- tabela não dá acesso a nada.
--
-- Mesma regra das outras acomp_*: RLS ligado e NENHUMA política. Quem lê e
-- grava é só o servidor, com a service key.
-- ════════════════════════════════════════════════════════════════════════

-- Apps que podem pedir autorização. 'cimd': o client_id é a URL do documento
-- do app (só de hosts permitidos, ex.: chatgpt.com), guardado como cache.
-- 'dcr': registrado pelo próprio app (RFC 7591), com redirecionamento só
-- para hosts permitidos.
create table if not exists public.acomp_oauth_cliente (
  client_id      text primary key,
  tipo           text not null check (tipo in ('cimd', 'dcr')),
  nome           text,
  redirect_uris  jsonb not null default '[]'::jsonb,
  metodo         text not null default 'none',
  segredo_hash   text,
  documento      jsonb,
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz
);
create index if not exists acomp_oauth_cliente_criado_idx on public.acomp_oauth_cliente (tipo, criado_em);

-- Código de autorização: 5 minutos, uso único, preso ao PKCE.
create table if not exists public.acomp_oauth_codigo (
  codigo_hash   text primary key,
  client_id     text not null references public.acomp_oauth_cliente(client_id) on delete cascade,
  user_id       uuid not null references public.acomp_usuario(user_id) on delete cascade,
  redirect_uri  text not null,
  desafio       text not null,
  recurso       text not null,
  escopo        text not null,
  usado         boolean not null default false,
  expira_em     timestamptz not null,
  criado_em     timestamptz not null default now()
);
create index if not exists acomp_oauth_codigo_expira_idx on public.acomp_oauth_codigo (expira_em);

-- Uma linha por conexão autorizada (o "Revogar" do painel marca revogado_em).
-- Acesso: 1 h. Refresh: 60 dias, trocado a cada uso.
create table if not exists public.acomp_oauth_conexao (
  id                     uuid primary key default gen_random_uuid(),
  client_id              text not null references public.acomp_oauth_cliente(client_id) on delete cascade,
  cliente_nome           text,
  user_id                uuid not null references public.acomp_usuario(user_id) on delete cascade,
  recurso                text not null,
  escopo                 text not null,
  acesso_hash            text not null unique,
  acesso_expira          timestamptz not null,
  refresh_hash           text not null unique,
  refresh_expira         timestamptz not null,
  refresh_anterior_hash  text,
  refresh_girado_em      timestamptz,
  ultimo_uso             timestamptz,
  revogado_em            timestamptz,
  revogado_por           text,
  criado_em              timestamptz not null default now()
);
create index if not exists acomp_oauth_conexao_anterior_idx on public.acomp_oauth_conexao (refresh_anterior_hash);
create index if not exists acomp_oauth_conexao_user_idx on public.acomp_oauth_conexao (user_id);

alter table public.acomp_oauth_cliente enable row level security;
alter table public.acomp_oauth_codigo  enable row level security;
alter table public.acomp_oauth_conexao enable row level security;

-- Conferir (deve dar rls = true e 0 políticas nas três):
-- select c.relname, c.relrowsecurity as rls,
--        (select count(*) from pg_policies p where p.tablename = c.relname) as politicas
-- from pg_class c where c.relname like 'acomp_oauth_%' and c.relkind = 'r';
