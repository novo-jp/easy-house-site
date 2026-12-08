/**
 * lib/agenda-projecao.mjs — como uma data do painel vira um evento no Google.
 *
 * Puro: nada aqui toca em rede ou banco. Recebe processos e etapas como o
 * painel já guarda e devolve os eventos "desejados" no calendário de
 * trabalho. Quem compara com o que já está no Google e manda as mudanças é
 * lib/agenda-sync.mjs.
 *
 * Origens:
 *   - etapa com data_prevista          → origem "etapa:<processo>:<etapa>"
 *   - compromisso avulso do processo   → origem "evento:<processo>:<evento>"
 *   - agenda própria da equipe         → origem "equipe:<evento>"
 *     (decisão do Alan, 08/12/2026: vai TODA para o calendário de trabalho,
 *     com o apelido de quem é: "Consulado (Kou)", "Unha (Luh)".)
 *
 * Título (decisão do Alan, 07/12/2026): "<Etapa ou compromisso> – SOBRENOME".
 * Agenda própria: "<título> (<apelido>)" — apelidos em acomp_config,
 * chave 'agenda_apelidos' ({ usuario: apelido }); sem apelido, o 1º nome.
 * Nada além disso sai do painel: sem nome completo, banco, valores, notas ou
 * links. A descrição é só "Easy House".
 *
 * Fuso: o painel grava em UTC o que a pessoa digitou no horário do Japão.
 * 00:00 no Japão = "sem hora" (é assim que a página decide, temHora()) e vira
 * evento de dia inteiro, com a data final exclusiva, como o Google exige.
 */

import { createHash } from 'node:crypto';

export const FUSO = 'Asia/Tokyo';
const JST_MS = 9 * 3600_000;

/** Duração em minutos por etapa (o painel não grava hora de término). */
export const DURACAO_MIN = { vistoria: 60, compra_venda: 90, contrato_banco: 90, chaves: 120 };
export const DURACAO_PADRAO = 60;

/** Quantos dias para trás ainda vão ao Google (histórico recente). */
export const JANELA_PASSADO_DIAS = 30;

/** Partes da data no horário do Japão. */
function jst(iso) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  const d = new Date(t + JST_MS);
  return { ano: d.getUTCFullYear(), mes: d.getUTCMonth() + 1, dia: d.getUTCDate(), h: d.getUTCHours(), m: d.getUTCMinutes() };
}
const doisDig = (n) => String(n).padStart(2, '0');
const dataJst = (p) => `${p.ano}-${doisDig(p.mes)}-${doisDig(p.dia)}`;

/** "Sem hora" = meia-noite no Japão (igual a temHora() da página). */
export function diaInteiro(iso) {
  const p = jst(iso);
  return !!p && p.h === 0 && p.m === 0;
}

/** Dia seguinte, AAAA-MM-DD (data final exclusiva do Google). */
function diaSeguinte(data) {
  const [a, m, d] = data.split('-').map(Number);
  const x = new Date(Date.UTC(a, m - 1, d + 1));
  return `${x.getUTCFullYear()}-${doisDig(x.getUTCMonth() + 1)}-${doisDig(x.getUTCDate())}`;
}

/** "2026-12-10T14:30:00+09:00" — hora local do Japão, com o fuso explícito. */
function dataHoraJst(ms) {
  const p = jst(new Date(ms).toISOString());
  return `${dataJst(p)}T${doisDig(p.h)}:${doisDig(p.m)}:00+09:00`;
}

/**
 * Sobrenome para o título. No 在留カード (e na ficha) o nome vem em romaji
 * com o sobrenome primeiro: "HAYASHIDA MARISA CRISTINA" → "HAYASHIDA".
 * `exibicao` (extras.sobrenome_exibicao) ganha quando o corretor corrigiu.
 */
export function sobrenomeDe(nome, exibicao) {
  const proprio = String(exibicao || '').trim();
  if (proprio) return proprio.toUpperCase().slice(0, 40);
  const primeiro = String(nome || '').normalize('NFKC').trim().split(/\s+/)[0] || '';
  return primeiro.toUpperCase().slice(0, 40);
}

export function tituloGoogle(titulo, cliente, exibicao) {
  const base = String(titulo || '').trim().slice(0, 120) || 'Compromisso';
  const sob = sobrenomeDe(cliente, exibicao);
  return sob ? `${base} – ${sob}` : base;
}

/** "Consulado brasileiro (Kou)": compromisso da agenda própria, com o apelido. */
export function tituloEquipe(titulo, rotulo) {
  const base = String(titulo || '').trim().slice(0, 120) || 'Compromisso';
  const r = String(rotulo || '').trim().slice(0, 30);
  return r ? `${base} (${r})` : base;
}

/** ID estável e aceito pelo Google (base32hex: 0-9 a-v; hex é subconjunto). */
export function idGoogle(origem) {
  return `eh${createHash('sha256').update(String(origem)).digest('hex').slice(0, 40)}`;
}

/**
 * Eventos desejados no calendário de trabalho.
 * @param processos [{ id, cliente_nome, arquivado, extras }]
 * @param etapas    [{ id, processo_id, chave, titulo, data_prevista, concluida_em }]
 * @param equipe    agenda própria [{ id, titulo, data, rotulo }] (rotulo = apelido de quem é)
 * @param agoraMs   relógio (testes)
 */
export function projetar({ processos = [], etapas = [], equipe = [] }, { agoraMs = Date.now() } = {}) {
  const limite = agoraMs - JANELA_PASSADO_DIAS * 86_400_000;
  const saida = [];
  const porId = new Map(processos.map((p) => [p.id, p]));

  const empurrar = (origem, processoId, titulo, iso, duracaoMin) => {
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return;
    saida.push({
      origem,
      // Antigo: não vai ao Google se ainda não foi, mas também não sai de lá
      // — sumir da janela não é o mesmo que ser apagado no painel.
      antigo: t < limite,
      processo_id: processoId,
      titulo,
      inicio: iso,
      dia_inteiro: diaInteiro(iso),
      duracao_min: duracaoMin,
    });
  };
  const incluir = (origem, p, titulo, iso, duracaoMin) =>
    empurrar(origem, p.id, tituloGoogle(titulo, p.cliente_nome, p.extras?.sobrenome_exibicao), iso, duracaoMin);

  for (const e of etapas) {
    const p = porId.get(e.processo_id);
    if (!p || p.arquivado || !e.data_prevista) continue;
    // Concluir a etapa não apaga o histórico no calendário: o evento fica.
    incluir(`etapa:${p.id}:${e.id}`, p, e.titulo, e.data_prevista, DURACAO_MIN[e.chave] || DURACAO_PADRAO);
  }
  for (const p of processos) {
    if (p.arquivado) continue;
    const eventos = Array.isArray(p.extras?.eventos) ? p.extras.eventos : [];
    for (const ev of eventos) {
      if (!ev?.id || !ev.data) continue;
      incluir(`evento:${p.id}:${ev.id}`, p, ev.titulo, ev.data, DURACAO_PADRAO);
    }
  }
  for (const ev of equipe) {
    if (!ev?.id || !ev.data) continue;
    empurrar(`equipe:${ev.id}`, null, tituloEquipe(ev.titulo, ev.rotulo), ev.data, DURACAO_PADRAO);
  }
  return saida.sort((a, b) => new Date(a.inicio) - new Date(b.inicio));
}

/**
 * Corpo do evento na API do Google. Sem convidados, sem lembretes (alertas
 * são opt-in), sem dados do cliente além do sobrenome no título.
 */
export function corpoGoogle(ev) {
  const corpo = {
    id: idGoogle(ev.origem),
    // Explícito: o Google guarda o evento apagado como "cancelled" com o
    // mesmo id. Tirar a data e marcar de novo precisa trazê-lo de volta.
    status: 'confirmed',
    summary: ev.titulo,
    description: 'Easy House',
    reminders: { useDefault: false, overrides: [] },
    guestsCanInviteOthers: false,
    guestsCanSeeOtherGuests: false,
    extendedProperties: { private: { easyhouse_origem: ev.origem } },
  };
  if (ev.dia_inteiro) {
    const data = dataJst(jst(ev.inicio));
    corpo.start = { date: data };
    corpo.end = { date: diaSeguinte(data) };
  } else {
    const ini = new Date(ev.inicio).getTime();
    corpo.start = { dateTime: dataHoraJst(ini), timeZone: FUSO };
    corpo.end = { dateTime: dataHoraJst(ini + (ev.duracao_min || DURACAO_PADRAO) * 60_000), timeZone: FUSO };
  }
  return corpo;
}

/** Impressão digital do que vai ao Google: mudou o hash, manda de novo. */
export function hashCorpo(corpo) {
  const { summary, start, end, description } = corpo;
  return createHash('sha256').update(JSON.stringify({ summary, start, end, description })).digest('hex').slice(0, 32);
}

/**
 * O que fazer, comparando o desejado com o registro do que já foi mandado.
 * @param desejados   saída de projetar()
 * @param registros   linhas de acomp_agenda_sync [{ origem, hash, status, google_id }]
 * @returns {{ enviar: [{ ev, corpo, hash }], remover: [registro] }}
 *   enviar: novos, alterados, ou que falharam da última vez.
 *   remover: o que o painel não tem mais (data tirada, compromisso apagado,
 *            processo arquivado ou apagado). Só o que NÓS criamos.
 */
export function diferencas(desejados, registros) {
  const porOrigem = new Map(registros.map((r) => [r.origem, r]));
  const enviar = [];
  const vistos = new Set();
  for (const ev of desejados) {
    vistos.add(ev.origem);
    if (ev.antigo) continue;
    const corpo = corpoGoogle(ev);
    const hash = hashCorpo(corpo);
    const r = porOrigem.get(ev.origem);
    if (!r || r.status === 'removido' || r.hash !== hash || r.status !== 'sincronizado') enviar.push({ ev, corpo, hash });
  }
  const remover = registros.filter((r) => !vistos.has(r.origem) && r.status !== 'removido');
  return { enviar, remover };
}
