-- ════════════════════════════════════════════════════════════════════════
-- Camada de serviço: idempotência (fase 1 do plano Gabriel)
--
-- Rodar UMA vez no SQL Editor do projeto igtqdhesorahhdyvsjrl, depois de
-- acompanhamento-agenda-google.sql. Pode rodar de novo sem estragar nada.
--
-- Só é usada quando o pedido traz uma chave de idempotência, ou seja, pelo
-- Gabriel (api/mcp.mjs). O painel não manda chave e funciona sem esta tabela.
--
-- Mesma regra das outras acomp_*: RLS ligado e NENHUMA política. Quem lê e
-- grava é só o servidor, com a service key.
-- ════════════════════════════════════════════════════════════════════════

-- Uma linha por pedido com chave. "chave" = canal:usuário:chave-do-cliente
-- (a de um não colide com a de outro). Reserva com status 'em_andamento'
-- antes de executar; 'feito' guarda a resposta, que a repetição devolve.
create table if not exists public.acomp_idempotencia (
  chave         text primary key,
  operacao      text not null,
  status        text not null default 'em_andamento' check (status in ('em_andamento', 'feito')),
  resposta      jsonb,
  criado_em     timestamptz not null default now(),
  concluido_em  timestamptz
);

-- Para limpar as antigas (uma repetição chega em segundos, não em semanas).
create index if not exists acomp_idempotencia_criado_idx on public.acomp_idempotencia (criado_em);

alter table public.acomp_idempotencia enable row level security;

-- Conferir (deve dar rls = true e 0 políticas):
-- select relrowsecurity as rls,
--        (select count(*) from pg_policies where tablename = 'acomp_idempotencia') as politicas
-- from pg_class where relname = 'acomp_idempotencia';
