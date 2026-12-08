/**
 * lib/servico-processos.mjs — criar e mexer em processos e etapas.
 *
 * Fase 1 do plano: o que estava em api/painel.mjs (criarProcesso,
 * editarProcesso, mexerEtapa, trocarBanco) mudou para cá sem mudar o que o
 * painel faz. O Gabriel (api/mcp.mjs) chama estas mesmas funções com canal
 * 'gabriel', e aí valem os limites dele (lib/servico-base.mjs):
 *   - autorizado por administrador, grava em qualquer processo;
 *   - nunca troca o corretor nem o banco de um processo existente, porque
 *     isso refaz documentos e etapas (só pelo painel);
 *   - autorizado por corretor, só nos processos dele, e cria com ele.
 *
 * Toda gravação aceita `versao` (o atualizado_em lido): se o processo mudou
 * desde a leitura, recusa com 409. A criação aceita `chave` (idempotência).
 */

import { readFileSync } from 'node:fs';
import { sb } from './painel-sessao.mjs';
import { sincronizarSemFalhar } from './agenda-sync.mjs';
import {
  Recusa, agora, uuidOk, txt, exigirUuid, exigirEquipe, exigirGravacaoNoProcesso, ehGabriel, gabrielAdmin,
  gravarComVersao, comIdempotencia, auditar,
} from './servico-base.mjs';

export const MODELOS = JSON.parse(readFileSync(new URL('./acompanhamento-modelos.json', import.meta.url), 'utf8'));

// ── montagem a partir do modelo ─────────────────────────────────────────────

export function etapasDoBanco(banco) {
  const caminho = MODELOS.caminhos[MODELOS.bancos[banco].caminho];
  return caminho.map((chave, i) => ({
    ordem: i + 1, chave,
    titulo: MODELOS.etapas[chave].titulo,
    descricao: MODELOS.etapas[chave].descricao,
  }));
}

/** Documentos do modelo. A lista depende do caminho: o FLAT35 pede coisas que
 *  os bancos privados não pedem (Nozei Shomeisho, Shotoku de 2 anos, 3 vias
 *  para o contrato com o banco). */
export function documentosIniciais(banco) {
  const caminho = MODELOS.bancos[banco].caminho;
  const lista = [];
  for (const [grupo, docs] of Object.entries(MODELOS.documentos[caminho] || {})) {
    docs.forEach((d, i) => lista.push({ grupo, ordem: i, nome: d.nome, detalhe: d.detalhe || null }));
  }
  return lista;
}

// ── criar ───────────────────────────────────────────────────────────────────

/**
 * @param dados { cliente_nome, banco, corretor_id?, lead_code? }
 * @param opcoes { chave? } idempotência: repetir com a mesma chave não duplica
 * @returns {{ id, versao }}
 */
export async function criarProcesso(ctx, dados, { chave } = {}) {
  exigirEquipe(ctx);
  const cliente_nome = txt(dados.cliente_nome, 120);
  if (!cliente_nome) throw new Recusa(422, 'informe o nome do cliente');
  if (!MODELOS.bancos[dados.banco]) throw new Recusa(422, 'banco inválido');
  // Corretor escolhido: painel e Gabriel de administrador. Gabriel de
  // corretor cria sempre com o próprio corretor.
  const podeEscolher = !ehGabriel(ctx) || gabrielAdmin(ctx);
  const corretor_id = podeEscolher && dados.corretor_id && uuidOk(dados.corretor_id) ? dados.corretor_id : ctx.perfil.user_id;

  return comIdempotencia(ctx, 'criar_processo', chave, async () => {
    const [p] = await sb('acomp_processo', {
      method: 'POST', prefer: 'return=representation',
      body: { cliente_nome, banco: dados.banco, corretor_id, lead_code: txt(dados.lead_code, 20) },
    });
    try {
      await sb('acomp_etapa', { method: 'POST', body: etapasDoBanco(dados.banco).map((e) => ({ ...e, processo_id: p.id })) });
      await sb('acomp_documento', { method: 'POST', body: documentosIniciais(dados.banco).map((d) => ({ ...d, processo_id: p.id })) });
    } catch (e) {
      // sem etapas o processo fica inútil e confuso na lista — desfaz
      await sb(`acomp_processo?id=eq.${p.id}`, { method: 'DELETE' });
      throw e;
    }
    await auditar(ctx, 'criar_processo', p.id, { detalhes: { banco: dados.banco } });
    return { id: p.id, versao: p.atualizado_em };
  });
}

// ── editar o cadastro ───────────────────────────────────────────────────────

export const CAMPOS_PROCESSO = {
  cliente_nome: (v) => txt(v, 120),
  lead_code: (v) => txt(v, 20),
  casa_titulo: (v) => txt(v, 160),
  casa_endereco: (v) => txt(v, 240),
  casa_url: (v) => {
    const s = txt(v, 400);
    if (!s) return null;
    if (!/^https:\/\//i.test(s)) throw new Recusa(422, 'o link da casa precisa começar com https://');
    return s;
  },
  casa_preco_yen: (v) => {
    if (v === null || v === '' || v === undefined) return null;
    const n = Math.round(Number(String(v).replace(/[^\d.]/g, '')));
    if (!Number.isFinite(n) || n < 0 || n > 10_000_000_000) throw new Recusa(422, 'preço inválido');
    // ¥26.990 chegou a ser gravado no lugar de ¥26.990.000 — faltaram os
    // zeros, e o cliente viu a casa "custando" 27 mil ienes.
    if (n > 0 && n < 1_000_000) throw new Recusa(422, `preço da casa: ${n.toLocaleString('ja-JP')} ienes parece sem os zeros — digite o valor inteiro (ex.: 26990000)`);
    return n;
  },
  arquivado: (v) => !!v,
};

/**
 * @param campos  { cliente_nome?, casa_*?, arquivado?, corretor_id?, banco?, extras? }
 * @returns {{ ok, versao, agenda? }}
 */
export async function editarProcesso(ctx, id, campos = {}, { versao } = {}) {
  exigirEquipe(ctx);
  exigirUuid(id, 'processo');
  // Trocar corretor ou banco refaz documentos e etapas: só pelo painel.
  if (ehGabriel(ctx)) {
    const proibidos = ['corretor_id', 'banco'].filter((k) => k in campos);
    if (proibidos.length) throw new Recusa(403, `o Gabriel não troca ${proibidos.map((k) => (k === 'banco' ? 'o banco' : 'o corretor')).join(' nem ')} — use o painel`);
  }

  const mudanca = {};
  for (const [campo, limpar] of Object.entries(CAMPOS_PROCESSO)) {
    if (campo in campos) mudanca[campo] = limpar(campos[campo]);
  }
  if ('cliente_nome' in mudanca && !mudanca.cliente_nome) throw new Recusa(422, 'o nome do cliente não pode ficar vazio');
  if ('corretor_id' in campos) {
    const c = campos.corretor_id;
    if (c && !uuidOk(c)) throw new Recusa(422, 'corretor inválido');
    mudanca.corretor_id = c || null;
  }
  const trocaBanco = 'banco' in campos && campos.banco;
  if (trocaBanco && !MODELOS.bancos[campos.banco]) throw new Recusa(422, 'banco inválido');

  const r = await gravarComVersao(id, 'extras,banco', async (p) => {
    exigirGravacaoNoProcesso(ctx, p);
    const final = { ...mudanca };
    if ('extras' in campos) {
      // Só chaves conhecidas dos guias — nada de JSON livre vindo do navegador.
      const permitidas = new Set(
        Object.values(MODELOS.guias).flatMap((g) => g.itens.map((i) => i.campo).filter(Boolean)),
      );
      const extras = { ...(p.extras || {}) };
      for (const [k, v] of Object.entries(campos.extras || {})) {
        if (permitidas.has(k)) extras[k] = txt(v, 120);
      }
      final.extras = extras;
    }
    if (trocaBanco) {
      await trocarBanco(id, p.banco, campos.banco);
      final.banco = campos.banco;
    }
    return final;
  }, { versao });

  await auditar(ctx, 'editar_processo', id, { detalhes: { campos: Object.keys(r.mudanca) } });
  // Nome (sobrenome no título) ou arquivar (sai do Google) mudam a agenda.
  if (['cliente_nome', 'arquivado', 'extras'].some((k) => k in r.mudanca)) {
    return { ok: true, versao: r.versao, agenda: await sincronizarSemFalhar({ sb, processoId: id }) };
  }
  return { ok: true, versao: r.versao };
}

async function trocarBanco(processoId, bancoAntes, banco) {
  const caminhoAntes = MODELOS.bancos[bancoAntes]?.caminho;
  const caminhoNovo = MODELOS.bancos[banco].caminho;
  const nova = MODELOS.caminhos[caminhoNovo];
  const etapas = await sb(`acomp_etapa?select=id,chave,ordem&processo_id=eq.${processoId}`);
  if (etapas.some((e) => !nova.includes(e.chave))) {
    throw new Recusa(409, 'as etapas deste processo não batem com o caminho do banco novo');
  }
  // Duas passadas: a ordem é única por processo, e trocar 3↔4 direto colidiria.
  for (const e of etapas) {
    await sb(`acomp_etapa?id=eq.${e.id}`, { method: 'PATCH', body: { ordem: e.ordem + 100 } });
  }
  for (const e of etapas) {
    await sb(`acomp_etapa?id=eq.${e.id}`, { method: 'PATCH', body: { ordem: nova.indexOf(e.chave) + 1 } });
  }
  if (caminhoAntes !== caminhoNovo) await trocarDocumentos(processoId, banco);
}

/**
 * Mudou de caminho (privado ↔ FLAT35): a lista de documentos é outra.
 * Sai só o que veio do modelo antigo e ninguém tocou ainda (pendente). Fica o
 * que já foi marcado ("já tenho"/"entregue") e o que o corretor adicionou à
 * mão — esses têm ordem 999. Do modelo novo, entra o que ainda não existe.
 */
async function trocarDocumentos(processoId, banco) {
  const docs = await sb(`acomp_documento?select=id,grupo,nome,status,ordem&processo_id=eq.${processoId}`);
  const intocados = docs.filter((d) => d.status === 'pendente' && d.ordem < 999 && d.grupo !== 'outros');
  if (intocados.length) {
    await sb(`acomp_documento?id=in.(${intocados.map((d) => d.id).join(',')})`, { method: 'DELETE' });
  }
  const ficam = new Set(docs.filter((d) => !intocados.includes(d)).map((d) => `${d.grupo}|${d.nome}`));
  const novos = documentosIniciais(banco).filter((d) => !ficam.has(`${d.grupo}|${d.nome}`));
  if (novos.length) {
    await sb('acomp_documento', { method: 'POST', body: novos.map((d) => ({ ...d, processo_id: processoId })) });
  }
}

// ── etapas ──────────────────────────────────────────────────────────────────

const OPERACOES_ETAPA = new Set(['concluir', 'reabrir', 'data']);

/**
 * @param operacao 'concluir' | 'reabrir' | 'data'
 * @param opcoes   { data? (ISO ou vazio = tirar a data), versao? }
 * @returns {{ ok, versao, agenda? }}
 */
export async function mexerEtapa(ctx, etapaId, operacao, { data, versao } = {}) {
  exigirEquipe(ctx);
  exigirUuid(etapaId, 'etapa');
  if (!OPERACOES_ETAPA.has(operacao)) throw new Recusa(400, 'operação inválida');
  if (operacao === 'data' && data && Number.isNaN(Date.parse(data))) throw new Recusa(422, 'data inválida');

  const [e] = await sb(`acomp_etapa?select=processo_id,chave&id=eq.${etapaId}`);
  if (!e) throw new Recusa(404, 'etapa não encontrada');

  const mudanca = operacao === 'concluir' ? { concluida_em: agora() }
    : operacao === 'reabrir' ? { concluida_em: null }
      : { data_prevista: data ? new Date(data).toISOString() : null };

  // Primeiro a versão do processo (recusa se mudou), depois a etapa.
  const r = await gravarComVersao(e.processo_id, '', (p) => { exigirGravacaoNoProcesso(ctx, p); return {}; }, { versao });
  await sb(`acomp_etapa?id=eq.${etapaId}`, { method: 'PATCH', body: mudanca });
  await auditar(ctx, 'etapa', etapaId, { detalhes: { operacao, etapa: e.chave, processo: e.processo_id } });

  // Só a data vai ao Google. Concluir não mexe no evento (o histórico fica).
  if (operacao === 'data') return { ok: true, versao: r.versao, agenda: await sincronizarSemFalhar({ sb, processoId: e.processo_id }) };
  return { ok: true, versao: r.versao };
}
