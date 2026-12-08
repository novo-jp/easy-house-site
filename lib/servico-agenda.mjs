/**
 * lib/servico-agenda.mjs — compromissos: os avulsos de um processo
 * (acomp_processo.extras.eventos) e a agenda própria da equipe
 * (acomp_evento_equipe).
 *
 * Fase 1 do plano: o que estava em api/painel.mjs (mexerEvento,
 * mexerEventoEquipe) mudou para cá sem mudar o que o painel faz, mais
 * "remarcar", que o Gabriel vai usar (fase 4).
 *
 * Avulsos do processo moram numa lista dentro de extras: a gravação passa por
 * gravarComVersao, que só grava se ninguém gravou no meio. Antes, dois cliques
 * quase juntos em "adicionar" faziam um apagar o outro.
 *
 * Gabriel autorizado por administrador: qualquer processo e a agenda de
 * qualquer pessoa da equipe. Autorizado por corretor: só os processos e os
 * compromissos dele.
 */

import { randomUUID } from 'node:crypto';
import { sb } from './painel-sessao.mjs';
import { sincronizarSemFalhar } from './agenda-sync.mjs';
import {
  Recusa, agora, txt, exigirUuid, exigirEquipe, exigirGravacaoNoProcesso, ehGabriel, gabrielAdmin,
  gravarComVersao, comIdempotencia, auditar,
} from './servico-base.mjs';

export const MAX_EVENTOS_POR_PROCESSO = 60;

const dataIso = (v) => {
  if (!v || Number.isNaN(Date.parse(v))) throw new Recusa(422, 'informe a data');
  return new Date(v).toISOString();
};
const autor = (ctx) => (ehGabriel(ctx) ? `Gabriel (${ctx.perfil.nome})` : ctx.perfil.nome);

// ── avulsos do processo ─────────────────────────────────────────────────────

/**
 * @param operacao 'adicionar' | 'remarcar' | 'remover'
 * @param dados    { evento_id?, titulo?, data? }
 * @param opcoes   { versao?, chave? } (chave: só em "adicionar")
 * @returns {{ ok, eventos, versao, evento?, agenda }}
 */
export async function mexerCompromisso(ctx, processoId, operacao, dados = {}, { versao, chave } = {}) {
  exigirEquipe(ctx);
  exigirUuid(processoId, 'processo');
  if (!['adicionar', 'remarcar', 'remover'].includes(operacao)) throw new Recusa(400, 'operação inválida');

  // Validação antes de ler o banco: o que é erro de quem pediu não gasta ida ao banco.
  let titulo = null; let data = null;
  if (operacao === 'adicionar') {
    titulo = txt(dados.titulo, 120);
    if (!titulo) throw new Recusa(422, 'escreva o que é o compromisso');
    data = dataIso(dados.data);
  }
  if (operacao === 'remarcar') {
    if (!dados.evento_id) throw new Recusa(400, 'compromisso inválido');
    titulo = dados.titulo === undefined ? null : txt(dados.titulo, 120);
    if (dados.titulo !== undefined && !titulo) throw new Recusa(422, 'escreva o que é o compromisso');
    data = dados.data === undefined ? null : dataIso(dados.data);
    if (!titulo && !data) throw new Recusa(422, 'informe a nova data ou o novo título');
  }

  const executar = async () => {
    let afetado = null;
    const r = await gravarComVersao(processoId, 'extras', (p) => {
      exigirGravacaoNoProcesso(ctx, p);
      const extras = { ...(p.extras || {}) };
      let eventos = Array.isArray(extras.eventos) ? [...extras.eventos] : [];
      if (operacao === 'adicionar') {
        if (eventos.length >= MAX_EVENTOS_POR_PROCESSO) throw new Recusa(422, 'compromissos demais neste processo');
        afetado = { id: randomUUID(), titulo, data, criado_por: autor(ctx), criado_em: agora() };
        eventos.push(afetado);
      } else if (operacao === 'remarcar') {
        const i = eventos.findIndex((e) => e?.id === dados.evento_id);
        if (i < 0) throw new Recusa(404, 'compromisso não encontrado');
        afetado = { ...eventos[i], ...(titulo ? { titulo } : {}), ...(data ? { data } : {}), atualizado_por: autor(ctx), atualizado_em: agora() };
        eventos[i] = afetado;
      } else {
        // Remover o que já não existe não é erro (duplo clique, repetição).
        eventos = eventos.filter((e) => e.id !== dados.evento_id);
      }
      extras.eventos = eventos;
      return { extras };
    }, { versao });

    await auditar(ctx, `compromisso_${operacao}`, processoId, { detalhes: { evento: afetado?.id || dados.evento_id || null } });
    return {
      ok: true,
      eventos: r.mudanca.extras.eventos,
      versao: r.versao,
      ...(afetado ? { evento: afetado } : {}),
      agenda: await sincronizarSemFalhar({ sb, processoId }),
    };
  };
  return operacao === 'adicionar' ? comIdempotencia(ctx, 'compromisso_adicionar', chave, executar) : executar();
}

// ── agenda própria da equipe ────────────────────────────────────────────────

/**
 * Compromissos de quem é da equipe (Alan, Luciana…) que não são de nenhum
 * cliente (sql/acompanhamento-agenda-equipe.sql). Vão ao Google Agenda com
 * o apelido de quem é, "Consulado (Kou)" (decisão do Alan, 08/12/2026).
 *
 * @param operacao 'adicionar' | 'remarcar' | 'remover'
 * @param dados    { evento_id?, dono_id?, titulo?, data? }
 * @returns adicionar/remarcar → { evento, agenda } · remover → { ok, agenda }
 */
export async function mexerCompromissoEquipe(ctx, operacao, dados = {}, { chave } = {}) {
  exigirEquipe(ctx);
  // Gabriel de corretor: só a própria agenda. Painel e Gabriel de administrador: a de todos.
  const soAPropria = ehGabriel(ctx) && !gabrielAdmin(ctx);
  const exigirDono = (dono) => {
    if (soAPropria && dono !== ctx.perfil.user_id) throw new Recusa(403, 'o Gabriel só mexe nos seus compromissos');
  };

  if (operacao === 'remover' || operacao === 'remarcar') {
    const id = exigirUuid(dados.evento_id, 'evento');
    const [ev] = await sb(`acomp_evento_equipe?select=id,dono_id&id=eq.${id}`);
    if (ev) exigirDono(ev.dono_id);
    if (operacao === 'remover') {
      await sb(`acomp_evento_equipe?id=eq.${id}`, { method: 'DELETE' });
      await auditar(ctx, 'compromisso_equipe_remover', id);
      return { ok: true, agenda: await sincronizarSemFalhar({ sb, soEquipe: true }) };
    }
    if (!ev) throw new Recusa(404, 'compromisso não encontrado');
    const mudanca = {};
    if (dados.titulo !== undefined) {
      mudanca.titulo = txt(dados.titulo, 120);
      if (!mudanca.titulo) throw new Recusa(422, 'escreva o que é o compromisso');
    }
    if (dados.data !== undefined) mudanca.data = dataIso(dados.data);
    if (!Object.keys(mudanca).length) throw new Recusa(422, 'informe a nova data ou o novo título');
    const [evento] = await sb(`acomp_evento_equipe?id=eq.${id}&select=id,dono_id,titulo,data,criado_por`, {
      method: 'PATCH', prefer: 'return=representation', body: mudanca,
    });
    await auditar(ctx, 'compromisso_equipe_remarcar', id, { detalhes: { campos: Object.keys(mudanca) } });
    return { evento, agenda: await sincronizarSemFalhar({ sb, soEquipe: true }) };
  }

  if (operacao !== 'adicionar') throw new Recusa(400, 'operação inválida');
  const dono = exigirUuid(dados.dono_id, 'pessoa');
  exigirDono(dono);
  const titulo = txt(dados.titulo, 120);
  if (!titulo) throw new Recusa(422, 'escreva o que é o compromisso');
  const data = dataIso(dados.data);

  return comIdempotencia(ctx, 'compromisso_equipe_adicionar', chave, async () => {
    const [m] = await sb(`acomp_usuario?select=user_id&user_id=eq.${dono}&papel=in.(admin,corretor)`);
    if (!m) throw new Recusa(404, 'pessoa da equipe não encontrada');
    const [evento] = await sb('acomp_evento_equipe?select=id,dono_id,titulo,data,criado_por', {
      method: 'POST', prefer: 'return=representation',
      body: { dono_id: dono, titulo, data, criado_por: autor(ctx) },
    });
    await auditar(ctx, 'compromisso_equipe_adicionar', evento.id, { detalhes: { dono } });
    return { evento, agenda: await sincronizarSemFalhar({ sb, soEquipe: true }) };
  });
}
