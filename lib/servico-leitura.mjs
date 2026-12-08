/**
 * lib/servico-leitura.mjs — o que o Gabriel lê do painel.
 *
 * Só o necessário para acompanhar processos e agenda: cadastro, etapas,
 * compromissos e a agenda da equipe. Ficam de FORA, de propósito: documentos
 * (e o que a IA leu deles), notas, simulação, fichas de crédito, renda,
 * acessos de clientes. Isso continua só no painel.
 *
 * Toda leitura devolve a `versao` do processo (atualizado_em): o Gabriel
 * manda de volta ao gravar, e o servidor recusa se alguém mudou no meio.
 */

import { sb } from './painel-sessao.mjs';
import { lerTudo } from './agenda-sync.mjs';
import { DURACAO_MIN, DURACAO_PADRAO, diaInteiro } from './agenda-projecao.mjs';
import { MODELOS } from './servico-processos.mjs';
import { Recusa, exigirUuid, exigirEquipe, tabelaAusente } from './servico-base.mjs';

const nomeBanco = (b) => MODELOS.bancos[b]?.nome || b;
const semAcento = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
const DIA_MS = 86_400_000;
const JST_MS = 9 * 3600_000;
const diaJst = (iso) => new Date(new Date(iso).getTime() + JST_MS).toISOString().slice(0, 10);

/** Bancos que o painel conhece, para quem cria processo. */
export const BANCOS = Object.fromEntries(Object.entries(MODELOS.bancos).map(([k, b]) => [k, b.nome]));

async function equipe() {
  return sb('acomp_usuario?select=user_id,usuario,nome,papel,ativo&papel=in.(admin,corretor)&order=nome');
}

/** "alan.yamanaka" ou o user_id → a pessoa da equipe (ativa). */
export async function pessoaDaEquipe(quem) {
  const v = String(quem || '').trim().toLowerCase();
  if (!v) return null;
  const p = (await equipe()).find((x) => x.ativo && (x.usuario === v || x.user_id === v || semAcento(x.nome) === semAcento(v)));
  if (!p) throw new Recusa(404, `pessoa da equipe não encontrada: ${quem}`);
  return p;
}

function resumoEtapas(etapas) {
  const ordenadas = [...etapas].sort((a, b) => a.ordem - b.ordem);
  const atual = ordenadas.find((e) => !e.concluida_em) || null;
  return {
    etapa_atual: atual ? atual.titulo : 'Concluído',
    progresso: `${ordenadas.filter((e) => e.concluida_em).length}/${ordenadas.length}`,
  };
}

/**
 * Lista de processos, com filtro por texto (nome do cliente, código do lead,
 * casa), sem acento e sem diferença de maiúscula.
 */
export async function buscarProcessos(ctx, { texto = '', incluirArquivados = false } = {}) {
  exigirEquipe(ctx);
  const [processos, etapas, pessoas] = await Promise.all([
    lerTudo(sb, 'acomp_processo?select=id,cliente_nome,banco,corretor_id,lead_code,casa_titulo,arquivado,atualizado_em,eventos:extras->eventos&order=id'),
    lerTudo(sb, 'acomp_etapa?select=id,processo_id,ordem,chave,titulo,data_prevista,concluida_em&order=id'),
    equipe(),
  ]);
  const busca = semAcento(texto).trim();
  const agora = Date.now();
  return processos
    .filter((p) => incluirArquivados || !p.arquivado)
    .filter((p) => !busca || [p.cliente_nome, p.lead_code, p.casa_titulo].some((c) => semAcento(c).includes(busca)))
    .map((p) => {
      const desta = etapas.filter((e) => e.processo_id === p.id);
      const datas = [
        ...desta.filter((e) => e.data_prevista && !e.concluida_em).map((e) => ({ titulo: e.titulo, data: e.data_prevista })),
        ...(Array.isArray(p.eventos) ? p.eventos : []).filter((e) => e?.data).map((e) => ({ titulo: e.titulo, data: e.data })),
      ].filter((d) => new Date(d.data).getTime() >= agora - DIA_MS).sort((a, b) => new Date(a.data) - new Date(b.data));
      return {
        id: p.id,
        cliente: p.cliente_nome,
        banco: nomeBanco(p.banco),
        corretor: pessoas.find((x) => x.user_id === p.corretor_id)?.usuario || null,
        lead_code: p.lead_code || null,
        casa: p.casa_titulo || null,
        arquivado: !!p.arquivado,
        ...resumoEtapas(desta),
        proxima_data: datas[0] || null,
        versao: p.atualizado_em,
      };
    })
    .sort((a, b) => Number(a.arquivado) - Number(b.arquivado) || String(a.cliente).localeCompare(String(b.cliente)));
}

/** Um processo: cadastro, etapas e compromissos. Sem documentos, notas nem simulação. */
export async function consultarProcesso(ctx, id) {
  exigirEquipe(ctx);
  exigirUuid(id, 'processo');
  const [[p], etapas, pessoas] = await Promise.all([
    sb(`acomp_processo?select=id,cliente_nome,banco,corretor_id,lead_code,casa_titulo,casa_endereco,casa_preco_yen,casa_url,arquivado,criado_em,atualizado_em,eventos:extras->eventos&id=eq.${id}`),
    sb(`acomp_etapa?select=id,ordem,chave,titulo,data_prevista,concluida_em&processo_id=eq.${id}&order=ordem`),
    equipe(),
  ]);
  if (!p) throw new Recusa(404, 'processo não encontrado');
  return {
    processo: {
      id: p.id,
      cliente: p.cliente_nome,
      banco: p.banco,
      banco_nome: nomeBanco(p.banco),
      corretor: pessoas.find((x) => x.user_id === p.corretor_id)?.usuario || null,
      lead_code: p.lead_code,
      casa_titulo: p.casa_titulo,
      casa_endereco: p.casa_endereco,
      casa_preco_yen: p.casa_preco_yen,
      casa_url: p.casa_url,
      arquivado: !!p.arquivado,
      criado_em: p.criado_em,
      versao: p.atualizado_em,
    },
    ...resumoEtapas(etapas),
    etapas: etapas.map((e) => ({
      id: e.id, chave: e.chave, titulo: e.titulo, ordem: e.ordem,
      data: e.data_prevista, dia_inteiro: e.data_prevista ? diaInteiro(e.data_prevista) : null,
      concluida_em: e.concluida_em,
    })),
    compromissos: (Array.isArray(p.eventos) ? p.eventos : []).filter((e) => e?.id && e.data)
      .map((e) => ({ id: e.id, titulo: e.titulo, data: e.data, dia_inteiro: diaInteiro(e.data), criado_por: e.criado_por || null }))
      .sort((a, b) => new Date(a.data) - new Date(b.data)),
  };
}

/**
 * Agenda de um período: datas de etapas, compromissos dos processos e a
 * agenda própria da equipe, numa lista só, em ordem.
 * @param de/ate ISO; padrão: de ontem a 30 dias. No máximo 120 dias.
 */
export async function listarAgenda(ctx, { de, ate } = {}) {
  exigirEquipe(ctx);
  const ini = de ? new Date(de).getTime() : Date.now() - DIA_MS;
  const fim = ate ? new Date(ate).getTime() : ini + 31 * DIA_MS;
  if (!Number.isFinite(ini) || !Number.isFinite(fim) || fim < ini) throw new Recusa(422, 'período inválido');
  if (fim - ini > 120 * DIA_MS) throw new Recusa(422, 'período longo demais (máximo 120 dias)');
  const deIso = new Date(ini).toISOString(); const ateIso = new Date(fim).toISOString();
  const dentro = (iso) => { const t = new Date(iso).getTime(); return t >= ini && t <= fim; };

  const [processos, etapas, pessoas, daEquipe] = await Promise.all([
    lerTudo(sb, 'acomp_processo?select=id,cliente_nome,arquivado,eventos:extras->eventos&arquivado=eq.false&order=id'),
    lerTudo(sb, `acomp_etapa?select=id,processo_id,chave,titulo,data_prevista,concluida_em&data_prevista=gte.${encodeURIComponent(deIso)}&data_prevista=lte.${encodeURIComponent(ateIso)}&order=id`),
    equipe(),
    sb(`acomp_evento_equipe?select=id,dono_id,titulo,data&data=gte.${encodeURIComponent(deIso)}&data=lte.${encodeURIComponent(ateIso)}&order=data&limit=500`)
      .catch((e) => { if (tabelaAusente(e)) return []; throw e; }),
  ]);
  const porId = new Map(processos.map((p) => [p.id, p]));
  const itens = [];
  for (const e of etapas) {
    const p = porId.get(e.processo_id);
    if (!p) continue;   // arquivado
    itens.push({
      tipo: 'etapa', id: e.id, etapa: e.chave, titulo: e.titulo, inicio: e.data_prevista,
      dia_inteiro: diaInteiro(e.data_prevista), duracao_min: DURACAO_MIN[e.chave] || DURACAO_PADRAO,
      processo_id: p.id, cliente: p.cliente_nome, concluida: !!e.concluida_em,
    });
  }
  for (const p of processos) {
    for (const ev of Array.isArray(p.eventos) ? p.eventos : []) {
      if (!ev?.id || !ev.data || !dentro(ev.data)) continue;
      itens.push({
        tipo: 'compromisso', id: ev.id, titulo: ev.titulo, inicio: ev.data,
        dia_inteiro: diaInteiro(ev.data), duracao_min: DURACAO_PADRAO, processo_id: p.id, cliente: p.cliente_nome,
      });
    }
  }
  for (const ev of daEquipe) {
    const dono = pessoas.find((x) => x.user_id === ev.dono_id);
    itens.push({
      tipo: 'equipe', id: ev.id, titulo: ev.titulo, inicio: ev.data,
      dia_inteiro: diaInteiro(ev.data), duracao_min: DURACAO_PADRAO, pessoa: dono?.usuario || null,
    });
  }
  return { de: deIso, ate: ateIso, itens: itens.sort((a, b) => new Date(a.inicio) - new Date(b.inicio)) };
}

/**
 * O que bate com um horário. Evento com hora: sobreposição real (com a
 * duração padrão de cada tipo). Dia inteiro: aparece como aviso se for no
 * mesmo dia (no Japão).
 */
export async function verificarConflitos(ctx, { inicio, duracaoMin = 60, ignorarId = null } = {}) {
  const t0 = new Date(inicio).getTime();
  if (!Number.isFinite(t0)) throw new Recusa(422, 'informe o início');
  const dur = Math.min(Math.max(Number(duracaoMin) || 60, 5), 12 * 60);
  const t1 = t0 + dur * 60_000;
  const { itens } = await listarAgenda(ctx, { de: new Date(t0 - DIA_MS).toISOString(), ate: new Date(t1 + DIA_MS).toISOString() });
  const dia = diaJst(new Date(t0).toISOString());
  const conflitos = []; const mesmoDia = [];
  for (const it of itens) {
    if (it.id === ignorarId) continue;
    if (it.dia_inteiro) { if (diaJst(it.inicio) === dia) mesmoDia.push(it); continue; }
    const a = new Date(it.inicio).getTime(); const b = a + it.duracao_min * 60_000;
    if (a < t1 && b > t0) conflitos.push(it);
  }
  return { inicio: new Date(t0).toISOString(), duracao_min: dur, livre: conflitos.length === 0, conflitos, dia_inteiro_no_mesmo_dia: mesmoDia };
}
