/**
 * lib/agenda-sync.mjs — leva a agenda do painel para o Google Agenda.
 *
 * Direção única: Easy House → Google. O painel é o lugar de editar; o que
 * alguém mudar à mão no Google volta ao estado do painel no próximo envio.
 *
 * Como funciona (sem fila externa — o site está no plano Hobby da Vercel):
 *   1. depois de cada gravação que mexe em datas, o painel chama
 *      sincronizar({ processoId }) — ou sincronizar({ soEquipe: true }) na
 *      agenda própria da equipe — com um tempo máximo curto;
 *   2. o que não coube no tempo, ou falhou, fica "pendente"/"falha" em
 *      acomp_agenda_sync;
 *   3. o cron diário e o botão "Sincronizar agora" rodam sincronizar() sem
 *      processo: reconcilia tudo.
 * Repetir é seguro: cada evento tem id fixo no Google (idGoogle) e só sai
 * chamada para o que mudou (hash).
 *
 * Nada de conteúdo vai para o log: só contagens e ids.
 */

import { projetar, diferencas } from './agenda-projecao.mjs';
import {
  tokenDeAcesso, decifrar, gravarEvento, removerEvento, ErroAgenda,
} from './google-agenda.mjs';

export const DESTINO_PADRAO = 'trabalho';
export const destinoAtual = (env = process.env) => String(env.AGENDA_DESTINO || DESTINO_PADRAO).trim() || DESTINO_PADRAO;
export const nomeCalendario = (env = process.env) =>
  String(env.AGENDA_NOME_CALENDARIO || '').trim() || (destinoAtual(env) === DESTINO_PADRAO ? 'Easy House · Trabalho' : `Easy House · ${destinoAtual(env)}`);

const tabelaAusente = (e) => /PGRST205|42P01/.test(String(e?.message || ''));
export const SQL_AGENDA = 'falta rodar sql/acompanhamento-agenda-google.sql no Supabase';

export async function lerConexao(sb, destino) {
  try {
    const [c] = await sb(`acomp_google_conexao?select=*&destino=eq.${encodeURIComponent(destino)}`);
    return c || null;
  } catch (e) {
    if (tabelaAusente(e)) return { ausente: true };
    throw e;
  }
}

async function gravarConexao(sb, destino, mudanca) {
  await sb(`acomp_google_conexao?destino=eq.${encodeURIComponent(destino)}`, {
    method: 'PATCH', body: { ...mudanca, atualizado_em: new Date().toISOString() },
  });
}

async function gravarRegistro(sb, linha) {
  await sb('acomp_agenda_sync?on_conflict=destino,origem', {
    method: 'POST', prefer: 'resolution=merge-duplicates',
    body: { ...linha, atualizado_em: new Date().toISOString() },
  });
}

/**
 * Todas as linhas, de página em página. O Supabase devolve no máximo 1000
 * linhas por consulta e corta o resto EM SILÊNCIO: sem isto, um registro
 * que ficasse de fora nunca seria tirado do Google. `caminho` precisa de
 * ordem estável (order=) para as páginas não se sobreporem.
 */
export async function lerTudo(sb, caminho, { tamanho = 1000 } = {}) {
  const todas = [];
  for (let offset = 0; ; offset += tamanho) {
    const pagina = await sb(`${caminho}&limit=${tamanho}&offset=${offset}`);
    todas.push(...(pagina || []));
    if (!pagina || pagina.length < tamanho) return todas;
  }
}

/**
 * Agenda própria da equipe, já com o apelido de quem é (acomp_config
 * 'agenda_apelidos': { usuario: apelido }; sem apelido, o 1º nome).
 * Todos os eventos, sem janela de data: o que some daqui sai do Google.
 */
export async function carregarEquipe(sb) {
  let eventos;
  try {
    eventos = await lerTudo(sb, 'acomp_evento_equipe?select=id,dono_id,titulo,data&order=id');
  } catch (e) {
    if (tabelaAusente(e)) return [];
    throw e;
  }
  if (!eventos.length) return [];
  const [pessoas, config] = await Promise.all([
    sb('acomp_usuario?select=user_id,usuario,nome&papel=in.(admin,corretor)'),
    sb('acomp_config?select=valor&chave=eq.agenda_apelidos').catch(() => []),
  ]);
  const apelidos = config?.[0]?.valor && typeof config[0].valor === 'object' ? config[0].valor : {};
  const rotulo = (donoId) => {
    const p = pessoas.find((x) => x.user_id === donoId);
    if (!p) return '';
    return String(apelidos[p.usuario] || String(p.nome || '').trim().split(/\s+/)[0] || '').trim();
  };
  return eventos.map((ev) => ({ id: ev.id, titulo: ev.titulo, data: ev.data, rotulo: rotulo(ev.dono_id) }));
}

/**
 * Processos, etapas e agenda própria — de um processo só, só a equipe, ou tudo.
 */
async function carregarDados(sb, processoId, { soEquipe = false } = {}) {
  if (soEquipe) return { processos: [], etapas: [], equipe: await carregarEquipe(sb) };
  const equipe = processoId ? [] : await carregarEquipe(sb);
  const doProcesso = processoId ? `&id=eq.${processoId}` : '';
  const processos = await lerTudo(sb, `acomp_processo?select=id,cliente_nome,arquivado,extras${doProcesso}&order=id`);
  if (!processos.length) return { processos, etapas: [], equipe };
  // Sem lista de ids na URL: com muitos processos ela passaria do limite.
  const daEtapa = processoId ? `&processo_id=eq.${processoId}` : '';
  const etapas = await lerTudo(sb, `acomp_etapa?select=id,processo_id,chave,titulo,data_prevista,concluida_em&data_prevista=not.is.null${daEtapa}&order=id`);
  return { processos, etapas, equipe };
}

/** Registros vivos (o que já saiu do Google não pesa na conta). */
async function carregarRegistros(sb, destino, processoId, { soEquipe = false } = {}) {
  const filtro = soEquipe ? '&origem=like.equipe:*' : processoId ? `&processo_id=eq.${processoId}` : '';
  return lerTudo(sb, `acomp_agenda_sync?select=destino,origem,processo_id,google_id,hash,status,tentativas&destino=eq.${encodeURIComponent(destino)}&status=neq.removido${filtro}&order=origem`);
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

/** Uma chamada ao Google, com 1 nova tentativa em falha transitória. */
async function comRetentativa(fn, { pausaMs = 400 } = {}) {
  try { return await fn(); } catch (e) {
    if (!(e instanceof ErroAgenda) || e.motivo !== 'transitorio') throw e;
    await esperar(pausaMs);
    return fn();
  }
}

/**
 * @returns {{ pulado?: string, enviados, removidos, falhas, pendentes, autorizacao?: string }}
 */
export async function sincronizar({
  sb, processoId = null, soEquipe = false, env = process.env, fetchFn = fetch, agoraMs = Date.now(), tempoMaxMs = 6000, pausaMs = 400,
} = {}) {
  const destino = destinoAtual(env);
  const resumo = { enviados: 0, removidos: 0, falhas: 0, pendentes: 0 };
  const conexao = await lerConexao(sb, destino);
  if (!conexao || conexao.ausente) return { ...resumo, pulado: 'sem_conexao' };
  if (!conexao.ativo) return { ...resumo, pulado: 'pausado' };
  if (!conexao.refresh_cifrado || !conexao.calendario_id) return { ...resumo, pulado: 'sem_conexao' };

  const fim = Date.now() + tempoMaxMs;
  const parcial = { soEquipe };
  const [dados, registros] = await Promise.all([carregarDados(sb, processoId, parcial), carregarRegistros(sb, destino, processoId, parcial)]);
  const { enviar, remover } = diferencas(projetar(dados, { agoraMs }), registros);
  if (!enviar.length && !remover.length) {
    if (!processoId && !soEquipe) await gravarConexao(sb, destino, { ultima_sync: new Date(agoraMs).toISOString(), ultimo_erro: null });
    return resumo;
  }

  let token;
  try {
    token = await comRetentativa(() => tokenDeAcesso(decifrar(conexao.refresh_cifrado, env), { env, fetchFn, agoraMs }), { pausaMs });
  } catch (e) {
    if (e instanceof ErroAgenda && e.motivo === 'autorizacao') {
      // Revogado ou expirado: pausa e pede reconexão em vez de insistir.
      await gravarConexao(sb, destino, { ativo: false, status: 'reconectar', ultimo_erro: e.message });
      return { ...resumo, autorizacao: e.message };
    }
    throw e;
  }

  const prev = new Map(registros.map((r) => [r.origem, r]));
  const marcarPendentes = async (lista) => {
    for (const { ev, hash } of lista) {
      await gravarRegistro(sb, { destino, origem: ev.origem, processo_id: ev.processo_id, status: 'pendente', hash: prev.get(ev.origem)?.hash || null, titulo: ev.titulo, inicio: ev.inicio });
      resumo.pendentes += 1;
    }
  };

  for (let i = 0; i < enviar.length; i += 1) {
    if (Date.now() > fim) { await marcarPendentes(enviar.slice(i)); break; }
    const { ev, corpo, hash } = enviar[i];
    try {
      // Sem google_id = o Google ainda não tem (ou só tem apagado: o 409 resolve).
      const novo = !prev.get(ev.origem)?.google_id;
      await comRetentativa(() => gravarEvento(token, conexao.calendario_id, corpo, { fetchFn, novo }), { pausaMs });
      await gravarRegistro(sb, {
        destino, origem: ev.origem, processo_id: ev.processo_id, google_id: corpo.id, hash,
        status: 'sincronizado', tentativas: 0, erro: null, titulo: ev.titulo, inicio: ev.inicio,
      });
      resumo.enviados += 1;
    } catch (e) {
      if (e instanceof ErroAgenda && e.motivo === 'autorizacao') {
        await gravarConexao(sb, destino, { ativo: false, status: 'reconectar', ultimo_erro: e.message });
        await marcarPendentes(enviar.slice(i));
        return { ...resumo, autorizacao: e.message };
      }
      await gravarRegistro(sb, {
        destino, origem: ev.origem, processo_id: ev.processo_id, google_id: corpo.id,
        hash: prev.get(ev.origem)?.hash || null, status: 'falha',
        tentativas: (prev.get(ev.origem)?.tentativas || 0) + 1,
        erro: String(e.message || 'erro').slice(0, 200), titulo: ev.titulo, inicio: ev.inicio,
      });
      resumo.falhas += 1;
    }
  }

  for (const r of remover) {
    if (Date.now() > fim) { resumo.pendentes += 1; continue; }
    try {
      if (r.google_id) await comRetentativa(() => removerEvento(token, conexao.calendario_id, r.google_id, { fetchFn }), { pausaMs });
      await gravarRegistro(sb, { destino, origem: r.origem, processo_id: r.processo_id, status: 'removido', erro: null, tentativas: 0 });
      resumo.removidos += 1;
    } catch (e) {
      await gravarRegistro(sb, { destino, origem: r.origem, processo_id: r.processo_id, status: 'falha', erro: `remover: ${String(e.message || '').slice(0, 180)}`, tentativas: (r.tentativas || 0) + 1 });
      resumo.falhas += 1;
    }
  }

  await gravarConexao(sb, destino, {
    ultima_sync: new Date(agoraMs).toISOString(),
    ultimo_erro: resumo.falhas ? `${resumo.falhas} evento(s) com falha` : null,
  });
  console.log('[agenda] sincronizacao', { destino, processo: processoId, equipe: soEquipe || undefined, ...resumo });
  return resumo;
}

/** Para chamar depois de uma gravação do painel: nunca derruba a gravação. */
export async function sincronizarSemFalhar(opcoes) {
  try {
    return await sincronizar({ tempoMaxMs: 3500, pausaMs: 250, ...opcoes });
  } catch (e) {
    console.error('[agenda] sincronizacao falhou', { processo: opcoes?.processoId, erro: String(e?.message || e).slice(0, 120) });
    return { erro: true };
  }
}

/**
 * O que a sincronização manda: o mesmo filtro de diferencas() (tudo menos o
 * "antigo"), inclusive os últimos 30 dias. A prévia mostrava só de hoje em
 * diante e a primeira carga mandou o triplo do anunciado (07/12/2026).
 */
export async function previa({ sb, agoraMs = Date.now() }) {
  const dados = await carregarDados(sb, null);
  return projetar(dados, { agoraMs })
    .filter((e) => !e.antigo)
    .map(({ origem, titulo, inicio, dia_inteiro, duracao_min, processo_id }) => ({
      origem, titulo, inicio, dia_inteiro, duracao_min, processo_id,
      passado: new Date(inicio).getTime() < agoraMs,
    }));
}

/** Estado para a tela do administrador. Sem o token, claro. */
export async function estadoAgenda({ sb, env = process.env }) {
  const destino = destinoAtual(env);
  const conexao = await lerConexao(sb, destino);
  if (conexao?.ausente) return { disponivel: false, aviso: SQL_AGENDA };
  const registros = conexao
    ? await sb(`acomp_agenda_sync?select=origem,processo_id,status,erro,titulo,inicio,tentativas,atualizado_em&destino=eq.${encodeURIComponent(destino)}&status=neq.removido&order=inicio.desc&limit=500`)
    : [];
  const contagem = { sincronizado: 0, pendente: 0, falha: 0 };
  for (const r of registros) contagem[r.status] = (contagem[r.status] || 0) + 1;
  const c = conexao || {};
  return {
    disponivel: true,
    destino,
    conectado: !!c.refresh_cifrado,
    ativo: !!c.ativo,
    status: c.status || null,
    conta: c.conta_email || null,
    calendario: c.calendario_nome || null,
    ultima_sync: c.ultima_sync || null,
    ultimo_erro: c.ultimo_erro || null,
    conectado_por: c.conectado_por || null,
    contagem,
    falhas: registros.filter((r) => r.status === 'falha').slice(0, 30),
    pendentes: registros.filter((r) => r.status === 'pendente').slice(0, 30),
  };
}
