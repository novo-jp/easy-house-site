-- ════════════════════════════════════════════════════════════════════════
-- Documentos do cliente na ficha de crédito (aba "Documentos 書類")
--
-- O corretor sobe fotos/PDFs; a IA classifica e lê; o arquivo vai renomeado
-- para a pasta do cliente no Drive compartilhado "Processos"; a ficha
-- recebe uma proposta que o corretor revisa antes de aplicar.
--
-- Rodar UMA vez no SQL Editor do projeto igtqdhesorahhdyvsjrl, depois de
-- acompanhamento-credito.sql. Pode rodar de novo sem estragar nada.
--
-- Mesma regra das outras acomp_*: RLS ligado e NENHUMA política. Quem lê e
-- grava é só api/painel.mjs, com a service key. Quem vê o quê segue a ficha:
-- o corretor dono e o administrador.
--
-- O ARQUIVO não fica aqui: fica no Drive (drive_file_id). Aqui só o que a
-- IA leu, para o corretor revisar. マイナンバー nunca é lida nem gravada; o
-- número do 在留カード e do 免許 também não.
-- ════════════════════════════════════════════════════════════════════════

create table if not exists public.acomp_ficha_arquivo (
  id                    uuid primary key default gen_random_uuid(),
  ficha_id              uuid not null references public.acomp_ficha(id) on delete cascade,
  -- De quem é o documento: requerente ou co-devedor.
  pessoa                text not null check (pessoa in ('REQ', 'CO')),
  codigo                text not null default 'Outro'
                        check (codigo in ('ZairyuCard', 'Menkyo', 'ShakaiHoken', 'ContratoTrabalho',
                                          'Gensen', 'Holerite', 'Emprestimo', 'Outro')),
  -- Frente/Verso, p1, 2025, 2026-09, ToyotaFinance...
  detalhe               text not null default '',
  -- Nome no Drive: 01_REQ_ZairyuCard_Frente.jpg
  nome_arquivo          text not null default '',
  drive_file_id         text,
  mime                  text not null default '',
  tamanho               integer,
  -- bloqueado = apareceu マイナンバー: o arquivo é descartado, não vai ao Drive.
  status                text not null default 'processando'
                        check (status in ('processando', 'extraido', 'aplicado', 'erro', 'bloqueado')),
  extracao              jsonb,
  modelo                text,
  tokens_entrada        integer not null default 0,
  tokens_cache_leitura  integer not null default 0,
  tokens_cache_escrita  integer not null default 0,
  tokens_saida          integer not null default 0,
  erro                  text,
  enviado_por           uuid references public.acomp_usuario(user_id) on delete set null,
  criado_em             timestamptz not null default now(),
  atualizado_em         timestamptz not null default now()
);

create index if not exists acomp_ficha_arquivo_ficha_idx
  on public.acomp_ficha_arquivo (ficha_id, criado_em);
-- Limite de documentos por corretor por dia.
create index if not exists acomp_ficha_arquivo_envio_idx
  on public.acomp_ficha_arquivo (enviado_por, criado_em);
-- Três envios em paralelo não podem ganhar o mesmo nome (a regra do _2, _3).
create unique index if not exists acomp_ficha_arquivo_nome_idx
  on public.acomp_ficha_arquivo (ficha_id, nome_arquivo) where nome_arquivo <> '';
create unique index if not exists acomp_ficha_arquivo_drive_idx
  on public.acomp_ficha_arquivo (drive_file_id) where drive_file_id is not null;

-- Pasta do cliente no Drive e o consentimento para usar os documentos.
alter table public.acomp_ficha add column if not exists drive_pasta_id    text;
alter table public.acomp_ficha add column if not exists drive_pasta_nome  text;
alter table public.acomp_ficha add column if not exists consentimento_por uuid
  references public.acomp_usuario(user_id) on delete set null;
alter table public.acomp_ficha add column if not exists consentimento_em  timestamptz;

alter table public.acomp_ficha_arquivo enable row level security;
