/**
 * lib/servico-base.mjs — o que toda operação da camada de serviço usa.
 *
 * Fase 1 do plano (docs/PLANO_GABRIEL_AGENDA.md). O painel e, depois, o
 * Gabriel (MCP, api/mcp.mjs) chamam as MESMAS funções para criar processo e
 * mexer em etapas e compromissos (lib/servico-processos.mjs e
 * lib/servico-agenda.mjs). Assim a regra mora num lugar só, e o Gabriel não
 * ganha um "atalho" que o painel não tem. Aqui ficam:
 *   - Recusa: erro esperado, com status HTTP (o painel devolve como está);
 *   - o contexto de quem pede: perfil, canal ('painel' | 'gabriel'), quem pediu;
 *   - versão (concorrência otimista) e idempotência;
 *   - auditoria (acomp_auditoria);
 *   - o limite do Gabriel. Decisão do Alan em 08/12/2026: autorizado por
 *     um administrador, ele grava em qualquer processo, sem a trava por
 *     corretor (só nessa integração). Se um corretor autorizar, vale a
 *     trava: só nos processos dele.
 */

import { sb, ehEquipe } from './painel-sessao.mjs';

export class Recusa extends Error {
  // extra: campos a mais na resposta de erro (ex.: as pastas com o mesmo nome)
  constructor(status, msg, extra = null) { super(msg); this.status = status; this.extra = extra; }
}

export const agora = () => new Date().toISOString();
export const uuidOk = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
export const txt = (v, max = 500) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};
export function exigirUuid(v, nome = 'id') {
  if (!uuidOk(v)) throw new Recusa(400, `${nome} inválido`);
  return v;
}
/** Tabela que ainda não existe (SQL não rodado): PostgREST PGRST205 / Postgres 42P01. */
export const tabelaAusente = (e) => /PGRST205|42P01/.test(e.message);

// ── contexto ────────────────────────────────────────────────────────────────

const CANAIS = new Set(['painel', 'gabriel']);

/**
 * Quem está pedindo. `perfil` é sempre um login do painel: no Gabriel, é a
 * pessoa que autorizou o app (o Gabriel age em nome dela). `solicitante` é
 * quem pediu na conversa, só para a auditoria.
 */
export function contexto(perfil, { canal = 'painel', solicitante = null, correlacao = null } = {}) {
  if (!CANAIS.has(canal)) throw new Error(`canal desconhecido: ${canal}`);
  return Object.freeze({ perfil, canal, solicitante, correlacao });
}

export const ehGabriel = (ctx) => ctx.canal === 'gabriel';

/** Só a equipe grava processo, etapa e compromisso (cliente só lê o dele). */
export function exigirEquipe(ctx) {
  if (!ctx?.perfil || !ehEquipe(ctx.perfil)) throw new Recusa(403, 'sem permissão');
}

/** Gabriel autorizado por administrador: sem trava por corretor (decisão de 08/12/2026). */
export const gabrielAdmin = (ctx) => ehGabriel(ctx) && ctx.perfil?.papel === 'admin';

/**
 * No painel, a equipe inteira grava em qualquer processo. No Gabriel,
 * autorizado por administrador, também. Autorizado por um corretor, só nos
 * processos em que ele é o corretor.
 */
export function exigirGravacaoNoProcesso(ctx, processo) {
  exigirEquipe(ctx);
  if (ehGabriel(ctx) && !gabrielAdmin(ctx) && processo.corretor_id !== ctx.perfil.user_id) {
    throw new Recusa(403, 'o Gabriel só grava nos processos em que você é o corretor');
  }
}

// ── versão ──────────────────────────────────────────────────────────────────

/**
 * Versão do processo = atualizado_em. Toda gravação já atualiza essa coluna,
 * então ela muda sempre que algo muda. Quem leu e quer gravar manda a versão
 * que leu; se o processo mudou no meio-tempo, a gravação é recusada (409) em
 * vez de passar por cima. Sem versão (o painel hoje), grava como antes.
 */
export const conflito = () => new Recusa(409, 'o processo mudou desde a última leitura — leia de novo antes de gravar', { conflito: true });

const mesmaVersao = (a, b) => Date.parse(a) === Date.parse(b);

/**
 * Lê o processo, monta a mudança e grava SÓ se ninguém gravou no meio:
 * o PATCH filtra por atualizado_em igual ao lido. Antes, dois cliques quase
 * juntos em "adicionar compromisso" faziam um apagar o outro: os dois liam a
 * mesma lista em extras e o segundo regravava a lista sem o primeiro.
 *
 * @param colunas  colunas a mais para ler (além de id, corretor_id, atualizado_em)
 * @param montar   (processo) => mudança | Promise<mudança>; pode lançar Recusa
 * @returns {{ processo, mudanca, versao }}  versao = a nova, depois de gravar
 */
export async function gravarComVersao(id, colunas, montar, { versao = null, tentativas = 5 } = {}) {
  exigirUuid(id, 'processo');
  const sel = ['id', 'corretor_id', 'atualizado_em', ...String(colunas || '').split(',').filter(Boolean)].join(',');
  for (let i = 0; i < tentativas; i += 1) {
    const [p] = await sb(`acomp_processo?select=${sel}&id=eq.${id}`);
    if (!p) throw new Recusa(404, 'processo não encontrado');
    if (versao && !mesmaVersao(p.atualizado_em, versao)) throw conflito();
    const mudanca = await montar(p);
    // A versão nova é sempre MAIOR que a lida: duas gravações no mesmo
    // milissegundo dariam o mesmo atualizado_em, e a trava não veria a segunda.
    const nova = new Date(Math.max(Date.now(), (Date.parse(p.atualizado_em) || 0) + 1)).toISOString();
    const linhas = await sb(
      `acomp_processo?id=eq.${id}&atualizado_em=eq.${encodeURIComponent(p.atualizado_em)}&select=atualizado_em`,
      { method: 'PATCH', prefer: 'return=representation', body: { ...mudanca, atualizado_em: nova } },
    );
    if (linhas?.length) return { processo: p, mudanca, versao: linhas[0].atualizado_em };
    if (versao) throw conflito();   // alguém gravou entre a leitura e a gravação
    // Perdeu a corrida: espera um pouco (aleatório, para não colidir de novo
    // em sincronia com as outras) e refaz a partir do que está no banco.
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 40 * (i + 1)));
  }
  throw new Recusa(409, 'outra gravação no mesmo processo ao mesmo tempo — tente de novo');
}

// ── idempotência ────────────────────────────────────────────────────────────

const SQL_SERVICO = 'falta rodar sql/acompanhamento-servico.sql no Supabase';
const ABANDONADA_MS = 2 * 60_000;   // reserva sem resposta depois disso: a função caiu no meio

/**
 * O Gabriel repete o pedido quando a resposta demora. Com a mesma chave, a
 * repetição devolve a resposta da primeira vez em vez de criar de novo.
 *
 * Reserva primeiro (a chave é primary key: o segundo insert dá 409), executa,
 * guarda a resposta. Se falhar, apaga a reserva para a repetição poder tentar.
 * A chave vale por canal e por pessoa: a de um não colide com a de outro.
 * Sem chave (o painel), executa direto.
 */
export async function comIdempotencia(ctx, operacao, chave, executar) {
  if (chave === undefined || chave === null || chave === '') return executar();
  const k = String(chave).trim();
  if (!/^[\w.:-]{8,120}$/.test(k)) throw new Recusa(400, 'chave de idempotência inválida (8 a 120 letras, números, . : _ -)');
  const id = `${ctx.canal}:${ctx.perfil.user_id}:${k}`;
  const onde = `acomp_idempotencia?chave=eq.${encodeURIComponent(id)}`;

  for (let volta = 0; volta < 2; volta += 1) {
    try {
      await sb('acomp_idempotencia', { method: 'POST', body: { chave: id, operacao, status: 'em_andamento', criado_em: agora() } });
    } catch (e) {
      if (tabelaAusente(e)) throw new Recusa(503, SQL_SERVICO);
      if (!/banco 409/.test(e.message)) throw e;
      const [r] = await sb(`${onde}&select=operacao,status,resposta,criado_em`);
      if (!r) continue;                                   // sumiu no meio: tenta reservar de novo
      if (r.operacao !== operacao) throw new Recusa(409, 'esta chave de idempotência já foi usada em outra operação');
      if (r.status === 'feito') return { ...(r.resposta || {}), repetido: true };
      if (Date.now() - Date.parse(r.criado_em) > ABANDONADA_MS) {
        await sb(`${onde}&status=eq.em_andamento`, { method: 'DELETE' });
        continue;
      }
      throw new Recusa(409, 'o mesmo pedido ainda está em andamento — tente de novo em instantes');
    }
    let resposta;
    try {
      resposta = await executar();
    } catch (e) {
      await sb(onde, { method: 'DELETE' }).catch(() => {});
      throw e;
    }
    // Feito: se guardar a resposta falhar, a ação já aconteceu e não se desfaz.
    await sb(onde, { method: 'PATCH', body: { status: 'feito', resposta, concluido_em: agora() } }).catch(() => {});
    return resposta;
  }
  throw new Recusa(409, 'o mesmo pedido ainda está em andamento — tente de novo em instantes');
}

// ── auditoria ───────────────────────────────────────────────────────────────

/**
 * Uma linha por gravação. Só ids, nomes de campos e operações — nunca o
 * conteúdo (nome de cliente, nota, valor). Falhar a auditoria não derruba a
 * ação: a gravação já aconteceu.
 */
export async function auditar(ctx, operacao, alvo, { resultado = 'ok', detalhes = {} } = {}) {
  await sb('acomp_auditoria', {
    method: 'POST',
    body: {
      canal: ctx.canal, ator: ctx.perfil?.usuario || 'sistema', solicitante: ctx.solicitante || null,
      operacao, alvo: alvo || null, resultado, detalhes, correlacao: ctx.correlacao || null,
    },
  }).catch(() => {});
}
