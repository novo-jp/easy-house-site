/**
 * api/painel.mjs — acompanhamento do processo de compra.
 *
 * Uma função só para tudo: o plano da Vercel permite 12 funções e o site já
 * usa 11. As ações vão em ?acao=... (GET) ou no corpo { acao } (POST).
 *
 * Quem pode o quê está numa tabela só, ACOES, logo abaixo. Cada ação declara
 * o nível exigido e o despachante confere antes de rodar — não existe ação
 * que dependa de "lembrar de checar" dentro dela. A única regra que não cabe
 * ali é "este cliente pode ver ESTE processo", e ela mora em exigirProcesso().
 *
 * Sem Supabase no navegador: a página fala só com esta função, e esta fala com
 * o banco usando a service key. As tabelas acomp_* têm RLS ligado e nenhuma
 * política, então a chave pública não enxerga nada delas.
 */

import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  sb, entrar, quemEsta, ehEquipe, emitirCookie, cookieApagado,
  normalizarUsuario, gerarSenha, criarContaAuth, trocarSenhaAuth, apagarContaAuth,
} from '../lib/painel-sessao.mjs';
import { calcular, validarEntrada, entradaPadrao, MODELOS_SIMULACAO } from '../lib/acompanhamento-simulacao.mjs';
import {
  fichaNova, limparParte, PARTES_DA_FICHA, statusValido, limparBancos, completarBancos, jurosDoProcesso,
} from '../lib/acompanhamento-credito.mjs';
import {
  verificarDrive, tokenOidcDe, tokenDeAcesso, credenciais, pastasComNome, pastaViva, criarPasta, enviarArquivo,
  baixarArquivo, miniatura, renomear, mandarParaLixeira, nomeDaPasta, linkDaPasta, linkDoArquivo, gravarArquivoNaPasta,
} from '../lib/google-drive.mjs';
import { kojinShorui } from '../lib/documentos-checklist.mjs';
import { folhasFicha, folhaSimulacao } from '../lib/acompanhamento-impressos.mjs';
import { montarKojinShorui, pdfDasFolhas } from '../lib/documentos-pdf.mjs';
import {
  lerDocumento, ErroLeitura, MIMES, CODIGOS, nomeArquivo, conteudoBate, iaConfigurada,
  detalheValido, DICA_DETALHE, extracaoCorrigida,
} from '../lib/documentos-ia.mjs';

import {
  configurado as agendaConfigurada, uriRetorno, criarState, lerState, urlAutorizacao, trocarCodigo,
  criarCalendario, calendarioVivo, cifrar, decifrar, revogar, ErroAgenda,
} from '../lib/google-agenda.mjs';
import {
  sincronizar, sincronizarSemFalhar, previa as previaAgenda, estadoAgenda, lerConexao, destinoAtual, nomeCalendario, SQL_AGENDA,
} from '../lib/agenda-sync.mjs';
import { timingSafeEqual } from 'node:crypto';

const MODELOS = JSON.parse(readFileSync(new URL('../lib/acompanhamento-modelos.json', import.meta.url), 'utf8'));
const BUCKET = 'acompanhamento';
const WHATSAPP_PADRAO = '818028867708';

class Recusa extends Error {
  // extra: campos a mais na resposta de erro (ex.: as pastas com o mesmo nome)
  constructor(status, msg, extra = null) { super(msg); this.status = status; this.extra = extra; }
}

// ── helpers ─────────────────────────────────────────────────────────────────

const agora = () => new Date().toISOString();
const uuidOk = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
const txt = (v, max = 500) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};

function exigirUuid(v, nome = 'id') {
  if (!uuidOk(v)) throw new Recusa(400, `${nome} inválido`);
  return v;
}

/** Equipe vê qualquer processo; cliente só os ligados ao login dele. */
async function exigirProcesso(perfil, processoId) {
  exigirUuid(processoId, 'processo');
  if (ehEquipe(perfil)) return;
  const v = await sb(`acomp_processo_cliente?select=processo_id&processo_id=eq.${processoId}&user_id=eq.${perfil.user_id}`);
  // 404 e não 403: não confirmar a quem não tem acesso que o processo existe.
  if (!v.length) throw new Recusa(404, 'processo não encontrado');
}

async function tocarProcesso(processoId) {
  await sb(`acomp_processo?id=eq.${processoId}`, { method: 'PATCH', body: { atualizado_em: agora() } });
}

async function urlFoto(caminho) {
  if (!caminho) return null;
  const r = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/sign/${BUCKET}/${caminho}`, {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expiresIn: 3600 }),
  });
  if (!r.ok) return null;
  const { signedURL } = await r.json();
  return signedURL ? `${process.env.SUPABASE_URL}/storage/v1${signedURL}` : null;
}

/** Etapa atual = a primeira, na ordem, que ainda não foi concluída. */
function etapaAtual(etapas) {
  return [...etapas].sort((a, b) => a.ordem - b.ordem).find((e) => !e.concluida_em) || null;
}

const nomeBanco = (b) => MODELOS.bancos[b]?.nome || b;

// ── montagem de processo a partir do modelo ─────────────────────────────────

function etapasDoBanco(banco) {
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
function documentosIniciais(banco) {
  const caminho = MODELOS.bancos[banco].caminho;
  const lista = [];
  for (const [grupo, docs] of Object.entries(MODELOS.documentos[caminho] || {})) {
    docs.forEach((d, i) => lista.push({ grupo, ordem: i, nome: d.nome, detalhe: d.detalhe || null }));
  }
  return lista;
}

// ── leitura ─────────────────────────────────────────────────────────────────

async function carregarProcesso(perfil, id) {
  await exigirProcesso(perfil, id);
  const equipe = ehEquipe(perfil);

  // A tabela de bancos só interessa à equipe: dela sai o juro padrão do
  // formulário de simulação. Se falhar, o formulário abre com o padrão fixo.
  const [[p], etapas, documentos, notasTodas, tabelaBancos] = await Promise.all([
    sb(`acomp_processo?select=*&id=eq.${id}`),
    sb(`acomp_etapa?select=*&processo_id=eq.${id}&order=ordem`),
    sb(`acomp_documento?select=*&processo_id=eq.${id}&order=grupo,ordem,atualizado_em`),
    sb(`acomp_nota?select=*&processo_id=eq.${id}&order=criado_em.desc`),
    equipe ? bancosCredito().catch(() => null) : null,
  ]);
  if (!p) throw new Recusa(404, 'processo não encontrado');

  const ids = [...new Set([p.corretor_id, ...notasTodas.map((n) => n.autor_id)].filter(Boolean))];
  // Pessoas, acessos e o link da foto não dependem um do outro: em paralelo.
  const [pessoas, vincAcessos, fotoUrl] = await Promise.all([
    ids.length ? sb(`acomp_usuario?select=user_id,nome,whatsapp,papel&user_id=in.(${ids.join(',')})`) : [],
    equipe ? sb(`acomp_processo_cliente?select=user_id&processo_id=eq.${id}`) : [],
    urlFoto(p.casa_foto_path),
  ]);
  const nomeDe = (uid) => pessoas.find((x) => x.user_id === uid)?.nome || null;
  const corretor = pessoas.find((x) => x.user_id === p.corretor_id);

  // Cliente nunca recebe nota interna, nem dados que só servem à equipe.
  const notas = (equipe ? notasTodas : notasTodas.filter((n) => !n.interna))
    .map((n) => ({ ...n, autor: nomeDe(n.autor_id) }));

  const acessos = vincAcessos.length
    ? await sb(`acomp_usuario?select=user_id,usuario,nome,ativo,ultimo_acesso&user_id=in.(${vincAcessos.map((v) => v.user_id).join(',')})`)
    : [];

  const banco = MODELOS.bancos[p.banco];
  const guia = banco?.guia ? MODELOS.guias[banco.guia] : null;
  const { simulacao: simGuardada, eventos: eventosGuardados, ...extrasVisiveis } = p.extras || {};
  let simulacao = null;
  if (simGuardada?.entrada) {
    try {
      simulacao = {
        resultado: calcular(simGuardada.entrada),
        atualizado_em: simGuardada.atualizado_em,
        atualizado_por: simGuardada.atualizado_por,
        // feita para o outro tipo de banco (privado × FLAT35): o corretor refaz
        desatualizada: simGuardada.entrada.modelo !== banco?.caminho,
        ...(equipe ? { entrada: simGuardada.entrada } : {}),
      };
    } catch { simulacao = null; }
    // Feita para o outro tipo de banco, a conta é outra: o cliente não recebe
    // nem os números (não basta a tela esconder).
    if (simulacao?.desatualizada && !equipe) simulacao = null;
  }

  return {
    processo: {
      id: p.id,
      cliente_nome: p.cliente_nome,
      banco: p.banco,
      banco_nome: nomeBanco(p.banco),
      caminho: banco?.caminho,
      casa_titulo: p.casa_titulo,
      casa_endereco: p.casa_endereco,
      casa_preco_yen: p.casa_preco_yen,
      casa_url: p.casa_url,
      casa_foto_url: fotoUrl,
      extras: extrasVisiveis,
      atualizado_em: p.atualizado_em,
      ...(equipe ? { lead_code: p.lead_code, corretor_id: p.corretor_id, arquivado: p.arquivado, criado_em: p.criado_em } : {}),
    },
    consultor: {
      nome: corretor?.nome || 'Equipe Easy House',
      whatsapp: (corretor?.whatsapp || WHATSAPP_PADRAO).replace(/\D/g, ''),
    },
    etapas,
    etapa_atual: etapaAtual(etapas)?.chave || null,
    documentos,
    notas,
    guia,
    simulacao,
    eventos: (eventosGuardados || []).filter((e) => e && e.data),
    ...(equipe ? {
      simulacao_modelo: {
        caminho: banco?.caminho,
        campos: MODELOS_SIMULACAO[banco?.caminho],
        padrao: entradaPadrao(banco?.caminho, jurosDoProcesso(tabelaBancos?.bancos, p.banco)),
      },
    } : {}),
    orientacoes: MODELOS.orientacoes?.[banco?.caminho] || {},
    avisos: MODELOS.avisos,
    lembretes: MODELOS.lembretes,
    aviso_legal: MODELOS.aviso_legal,
    ...(equipe ? { acessos } : {}),
  };
}

async function listarProcessos() {
  // Só os compromissos de extras (eventos), não a simulação inteira: a lista
  // geral mostra a agenda de todos os processos sem abrir cada um.
  const processos = await sb('acomp_processo?select=id,cliente_nome,banco,corretor_id,casa_titulo,arquivado,atualizado_em,lead_code,eventos:extras->eventos&order=arquivado,atualizado_em.desc');
  if (!processos.length) return [];
  const ids = processos.map((p) => p.id).join(',');
  const [etapas, corretores] = await Promise.all([
    sb(`acomp_etapa?select=id,processo_id,ordem,chave,titulo,data_prevista,concluida_em&processo_id=in.(${ids})&order=ordem`),
    sb('acomp_usuario?select=user_id,nome&papel=in.(admin,corretor)'),
  ]);
  return processos.map((p) => {
    const desta = etapas.filter((e) => e.processo_id === p.id);
    const atual = etapaAtual(desta);
    return {
      ...p,
      eventos: Array.isArray(p.eventos) ? p.eventos : [],
      etapas: desta.map(({ processo_id, ...e }) => e),
      etapa_atual: atual?.chave || null,
      banco_nome: nomeBanco(p.banco),
      corretor: corretores.find((c) => c.user_id === p.corretor_id)?.nome || null,
      etapa_ordem: atual ? atual.ordem : desta.length,
      etapa_titulo: atual ? atual.titulo : 'Concluído',
      etapas_total: desta.length,
      concluido: !atual,
    };
  });
}

// ── escrita: processo ───────────────────────────────────────────────────────

async function criarProcesso(perfil, b) {
  const cliente_nome = txt(b.cliente_nome, 120);
  if (!cliente_nome) throw new Recusa(422, 'informe o nome do cliente');
  if (!MODELOS.bancos[b.banco]) throw new Recusa(422, 'banco inválido');
  let corretor_id = b.corretor_id && uuidOk(b.corretor_id) ? b.corretor_id : perfil.user_id;

  const [p] = await sb('acomp_processo', {
    method: 'POST', prefer: 'return=representation',
    body: {
      cliente_nome, banco: b.banco, corretor_id,
      lead_code: txt(b.lead_code, 20),
    },
  });
  try {
    await sb('acomp_etapa', { method: 'POST', body: etapasDoBanco(b.banco).map((e) => ({ ...e, processo_id: p.id })) });
    await sb('acomp_documento', { method: 'POST', body: documentosIniciais(b.banco).map((d) => ({ ...d, processo_id: p.id })) });
  } catch (e) {
    // sem etapas o processo fica inútil e confuso na lista — desfaz
    await sb(`acomp_processo?id=eq.${p.id}`, { method: 'DELETE' });
    throw e;
  }
  return { id: p.id };
}

const CAMPOS_PROCESSO = {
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

async function editarProcesso(perfil, b) {
  const id = exigirUuid(b.processo_id, 'processo');
  const mudanca = {};
  for (const [campo, limpar] of Object.entries(CAMPOS_PROCESSO)) {
    if (campo in (b.campos || {})) mudanca[campo] = limpar(b.campos[campo]);
  }
  if ('cliente_nome' in mudanca && !mudanca.cliente_nome) throw new Recusa(422, 'o nome do cliente não pode ficar vazio');

  if (b.campos && 'corretor_id' in b.campos) {
    const c = b.campos.corretor_id;
    if (c && !uuidOk(c)) throw new Recusa(422, 'corretor inválido');
    mudanca.corretor_id = c || null;
  }

  if (b.campos && 'extras' in b.campos) {
    // Só chaves conhecidas dos guias — nada de JSON livre vindo do navegador.
    const permitidas = new Set(
      Object.values(MODELOS.guias).flatMap((g) => g.itens.map((i) => i.campo).filter(Boolean))
    );
    const [atual] = await sb(`acomp_processo?select=extras&id=eq.${id}`);
    const extras = { ...(atual?.extras || {}) };
    for (const [k, v] of Object.entries(b.campos.extras || {})) {
      if (permitidas.has(k)) extras[k] = txt(v, 120);
    }
    mudanca.extras = extras;
  }

  if (b.campos && 'banco' in b.campos && b.campos.banco) {
    await trocarBanco(id, b.campos.banco);
    mudanca.banco = b.campos.banco;
  }

  mudanca.atualizado_em = agora();
  await sb(`acomp_processo?id=eq.${id}`, { method: 'PATCH', body: mudanca });
  // Nome (sobrenome no título) ou arquivar (sai do Google) mudam a agenda.
  if (['cliente_nome', 'arquivado', 'extras'].some((k) => k in mudanca)) {
    return { ok: true, agenda: await sincronizarSemFalhar({ sb, processoId: id }) };
  }
  return { ok: true };
}

/**
 * Trocar o banco muda o caminho. As 7 etapas têm as mesmas chaves nos dois
 * caminhos — só a ordem muda —, então basta reordenar: o que já foi concluído
 * e os documentos (presos à chave da etapa) seguem junto.
 */
async function trocarBanco(processoId, banco) {
  if (!MODELOS.bancos[banco]) throw new Recusa(422, 'banco inválido');
  const [atual] = await sb(`acomp_processo?select=banco&id=eq.${processoId}`);
  const caminhoAntes = MODELOS.bancos[atual?.banco]?.caminho;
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

// ── escrita: etapas, documentos, notas ──────────────────────────────────────

async function mexerEtapa(perfil, b) {
  const etapaId = exigirUuid(b.etapa_id, 'etapa');
  const [e] = await sb(`acomp_etapa?select=processo_id&id=eq.${etapaId}`);
  if (!e) throw new Recusa(404, 'etapa não encontrada');

  const mudanca = {};
  if (b.operacao === 'concluir') mudanca.concluida_em = agora();
  else if (b.operacao === 'reabrir') mudanca.concluida_em = null;
  else if (b.operacao === 'data') {
    if (b.data && Number.isNaN(Date.parse(b.data))) throw new Recusa(422, 'data inválida');
    mudanca.data_prevista = b.data ? new Date(b.data).toISOString() : null;
  } else throw new Recusa(400, 'operação inválida');

  await Promise.all([
    sb(`acomp_etapa?id=eq.${etapaId}`, { method: 'PATCH', body: mudanca }),
    tocarProcesso(e.processo_id),
  ]);
  // Só a data vai ao Google. Concluir não mexe no evento (o histórico fica).
  if (b.operacao === 'data') return { ok: true, agenda: await sincronizarSemFalhar({ sb, processoId: e.processo_id }) };
  return { ok: true };
}

async function mexerDocumento(perfil, b) {
  const equipe = ehEquipe(perfil);

  if (b.operacao === 'adicionar') {
    if (!equipe) throw new Recusa(403, 'só a equipe adiciona documentos');
    await exigirProcesso(perfil, b.processo_id);
    const nome = txt(b.nome, 160);
    if (!nome) throw new Recusa(422, 'informe o nome do documento');
    const gruposValidos = new Set(['ter_em_maos', 'outros', ...Object.keys(MODELOS.etapas)]);
    const grupo = gruposValidos.has(b.grupo) ? b.grupo : 'outros';
    const [documento] = await sb('acomp_documento', {
      method: 'POST', prefer: 'return=representation',
      body: { processo_id: b.processo_id, grupo, ordem: 999, nome, detalhe: txt(b.detalhe, 240), atualizado_por: perfil.user_id },
    });
    await tocarProcesso(b.processo_id);
    // devolve a linha criada: a página põe na lista sem buscar o processo de novo
    return { ok: true, documento };
  }

  const docId = exigirUuid(b.documento_id, 'documento');
  const [d] = await sb(`acomp_documento?select=processo_id,status&id=eq.${docId}`);
  if (!d) throw new Recusa(404, 'documento não encontrado');
  await exigirProcesso(perfil, d.processo_id);

  if (b.operacao === 'status') {
    const status = b.status;
    if (!['pendente', 'pronto', 'entregue'].includes(status)) throw new Recusa(422, 'status inválido');
    // O cliente marca "já tenho" e desmarca. "Entregue" é a equipe que confirma
    // — e um documento já entregue o cliente não volta para pendente.
    if (!equipe && (status === 'entregue' || d.status === 'entregue')) {
      throw new Recusa(403, 'quem confirma a entrega é o seu consultor');
    }
    await Promise.all([
      sb(`acomp_documento?id=eq.${docId}`, { method: 'PATCH', body: { status, atualizado_em: agora(), atualizado_por: perfil.user_id } }),
      tocarProcesso(d.processo_id),
    ]);
  } else if (b.operacao === 'remover') {
    if (!equipe) throw new Recusa(403, 'só a equipe remove documentos');
    await Promise.all([sb(`acomp_documento?id=eq.${docId}`, { method: 'DELETE' }), tocarProcesso(d.processo_id)]);
  } else {
    throw new Recusa(400, 'operação inválida');
  }
  return { ok: true };
}

async function mexerNota(perfil, b) {
  if (b.operacao === 'remover') {
    const id = exigirUuid(b.nota_id, 'nota');
    const [n] = await sb(`acomp_nota?select=processo_id&id=eq.${id}`);
    if (!n) throw new Recusa(404, 'nota não encontrada');
    await sb(`acomp_nota?id=eq.${id}`, { method: 'DELETE' });
    return { ok: true };
  }
  await exigirProcesso(perfil, b.processo_id);
  const texto = txt(b.texto, 2000);
  if (!texto) throw new Recusa(422, 'escreva a atualização');
  const etapa_chave = b.etapa_chave && MODELOS.etapas[b.etapa_chave] ? b.etapa_chave : null;
  const [nota] = await sb('acomp_nota', {
    method: 'POST', prefer: 'return=representation',
    body: { processo_id: b.processo_id, autor_id: perfil.user_id, etapa_chave, texto, interna: !!b.interna },
  });
  await tocarProcesso(b.processo_id);
  return { ok: true, nota: { ...nota, autor: perfil.nome } };
}

/**
 * Foto da casa. A página já reduz a imagem (máx. 1600 px, JPEG) antes de
 * mandar, então o que chega aqui é pequeno — o limite da Vercel é 4,5 MB por
 * requisição. Ainda assim confere: precisa ser JPEG de verdade (assinatura
 * FF D8 FF), não só dizer que é.
 */
async function subirFoto(perfil, b) {
  const id = exigirUuid(b.processo_id, 'processo');
  const m = String(b.imagem || '').match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Recusa(422, 'envie a foto em JPEG');
  const bytes = Buffer.from(m[1], 'base64');
  if (bytes.length > 3_000_000) throw new Recusa(413, 'foto grande demais (máx. 3 MB)');
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new Recusa(422, 'o arquivo não é um JPEG');

  const caminho = `processos/${id}/casa-${Date.now()}.jpg`;
  const r = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/${BUCKET}/${caminho}`, {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'image/jpeg',
    },
    body: bytes,
  });
  if (!r.ok) throw new Error(`storage ${r.status}: ${(await r.text()).slice(0, 160)}`);

  const [antes] = await sb(`acomp_processo?select=casa_foto_path&id=eq.${id}`);
  await sb(`acomp_processo?id=eq.${id}`, { method: 'PATCH', body: { casa_foto_path: caminho, atualizado_em: agora() } });
  if (antes?.casa_foto_path && antes.casa_foto_path !== caminho) {
    await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/${BUCKET}/${antes.casa_foto_path}`, {
      method: 'DELETE',
      headers: { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` },
    }).catch(() => {});
  }
  return { ok: true, url: await urlFoto(caminho) };
}

// ── compromissos do calendário ──────────────────────────────────────────────

/**
 * Datas que não são de uma etapa ("Ir à prefeitura buscar o Juminhyo",
 * "Reunião no banco"). Ficam em extras.eventos — sem tabela nova, sem SQL.
 * As datas das etapas continuam em acomp_etapa.data_prevista; a página junta
 * as duas numa lista só.
 */
async function mexerEvento(perfil, b) {
  const id = exigirUuid(b.processo_id, 'processo');
  const [p] = await sb(`acomp_processo?select=extras&id=eq.${id}`);
  if (!p) throw new Recusa(404, 'processo não encontrado');
  const extras = { ...(p.extras || {}) };
  let eventos = Array.isArray(extras.eventos) ? [...extras.eventos] : [];

  if (b.operacao === 'remover') {
    eventos = eventos.filter((e) => e.id !== b.evento_id);
  } else if (b.operacao === 'adicionar') {
    const titulo = txt(b.titulo, 120);
    if (!titulo) throw new Recusa(422, 'escreva o que é o compromisso');
    if (!b.data || Number.isNaN(Date.parse(b.data))) throw new Recusa(422, 'informe a data');
    if (eventos.length >= 60) throw new Recusa(422, 'compromissos demais neste processo');
    eventos.push({ id: randomUUID(), titulo, data: new Date(b.data).toISOString(), criado_por: perfil.nome, criado_em: agora() });
  } else {
    throw new Recusa(400, 'operação inválida');
  }
  extras.eventos = eventos;
  await sb(`acomp_processo?id=eq.${id}`, { method: 'PATCH', body: { extras, atualizado_em: agora() } });
  return { ok: true, eventos, agenda: await sincronizarSemFalhar({ sb, processoId: id }) };
}

// ── agenda própria da equipe ────────────────────────────────────────────────

/**
 * Compromissos de quem é da equipe (Alan, Luciana…) que não são de nenhum
 * cliente: ficam em acomp_evento_equipe (sql/acompanhamento-agenda-equipe.sql)
 * e só ações de nível 'equipe' tocam nessa tabela — cliente nunca vê.
 *
 * As pessoas fixas da agenda são os corretores ativos. Antes de o SQL rodar a
 * tabela não existe: a resposta diz disponivel=false e a página não oferece a
 * opção, em vez de quebrar a lista de processos.
 */
const tabelaAusente = (e) => /PGRST205|42P01/.test(e.message);

async function agendaEquipe() {
  // Desde anteontem: a página decide o que já passou pelo dia local dela.
  const desde = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const [membros, eventos] = await Promise.all([
    sb('acomp_usuario?select=user_id,nome&papel=eq.corretor&ativo=is.true&order=nome'),
    sb(`acomp_evento_equipe?select=id,dono_id,titulo,data,criado_por&data=gte.${desde}&order=data&limit=300`)
      .catch((e) => { if (tabelaAusente(e)) return null; throw e; }),
  ]);
  return { disponivel: eventos !== null, membros, eventos: eventos || [] };
}

async function mexerEventoEquipe(perfil, b) {
  if (b.operacao === 'remover') {
    const id = exigirUuid(b.evento_id, 'evento');
    await sb(`acomp_evento_equipe?id=eq.${id}`, { method: 'DELETE' });
    return { ok: true };
  }
  if (b.operacao !== 'adicionar') throw new Recusa(400, 'operação inválida');
  const dono = exigirUuid(b.dono_id, 'pessoa');
  const titulo = txt(b.titulo, 120);
  if (!titulo) throw new Recusa(422, 'escreva o que é o compromisso');
  if (!b.data || Number.isNaN(Date.parse(b.data))) throw new Recusa(422, 'informe a data');
  const [m] = await sb(`acomp_usuario?select=user_id&user_id=eq.${dono}&papel=in.(admin,corretor)`);
  if (!m) throw new Recusa(404, 'pessoa da equipe não encontrada');
  const [evento] = await sb('acomp_evento_equipe?select=id,dono_id,titulo,data,criado_por', {
    method: 'POST', prefer: 'return=representation',
    body: { dono_id: dono, titulo, data: new Date(b.data).toISOString(), criado_por: perfil.nome },
  });
  return { evento };
}

// ── apagar processo (só administrador) ──────────────────────────────────────

/** Arquivos do processo no bucket privado (foto da casa e versões antigas). */
async function apagarArquivosDoProcesso(id) {
  const base = `${process.env.SUPABASE_URL}/storage/v1/object`;
  const cab = {
    apikey: process.env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
    'Content-Type': 'application/json',
  };
  const r = await fetch(`${base}/list/${BUCKET}`, { method: 'POST', headers: cab, body: JSON.stringify({ prefix: `processos/${id}`, limit: 1000 }) });
  const lista = r.ok ? await r.json() : [];
  const caminhos = (lista || []).filter((o) => o.name).map((o) => `processos/${id}/${o.name}`);
  if (caminhos.length) {
    await fetch(`${base}/${BUCKET}`, { method: 'DELETE', headers: cab, body: JSON.stringify({ prefixes: caminhos }) });
  }
  return caminhos.length;
}

/**
 * Apaga o processo e tudo que pendura nele (etapas, documentos, notas e
 * vínculos saem em cascata no banco; a foto sai do bucket aqui).
 *
 * Login de cliente que só servia para este processo também é apagado: sem
 * isso sobraria um usuário com senha válida que entra e não vê nada. Quem
 * também está em outro processo (um casal com duas compras, por exemplo)
 * continua com acesso.
 *
 * Exige confirmacao = "apagar" no corpo: a página só manda depois que a
 * pessoa digita a palavra, e uma chamada solta não apaga nada.
 */
async function apagarProcesso(perfil, b) {
  const id = exigirUuid(b.processo_id, 'processo');
  if (String(b.confirmacao || '').trim().toLowerCase() !== 'apagar') {
    throw new Recusa(422, 'para apagar, digite APAGAR');
  }
  const [p] = await sb(`acomp_processo?select=id,cliente_nome&id=eq.${id}`);
  if (!p) throw new Recusa(404, 'processo não encontrado');

  const vinc = await sb(`acomp_processo_cliente?select=user_id&processo_id=eq.${id}`);
  const soDeste = [];
  for (const { user_id } of vinc) {
    const [outros, [u]] = await Promise.all([
      sb(`acomp_processo_cliente?select=processo_id&user_id=eq.${user_id}&processo_id=neq.${id}`),
      sb(`acomp_usuario?select=papel&user_id=eq.${user_id}`),
    ]);
    if (!outros.length && u?.papel === 'cliente') soDeste.push(user_id);
  }

  const arquivos = await apagarArquivosDoProcesso(id);
  await sb(`acomp_processo?id=eq.${id}`, { method: 'DELETE' });
  for (const uid of soDeste) {
    await sb(`acomp_usuario?user_id=eq.${uid}`, { method: 'DELETE' });
    await apagarContaAuth(uid);
  }
  // Processo sumiu: as datas dele saem do Google (só o que nós criamos).
  await sincronizarSemFalhar({ sb, processoId: id });
  console.log('[painel] processo apagado', { id, cliente: p.cliente_nome, por: perfil.usuario, acessos: soDeste.length, arquivos });
  return { ok: true, cliente: p.cliente_nome, acessos_apagados: soDeste.length };
}

// ── simulação de parcelas ───────────────────────────────────────────────────

/** Guarda o que o corretor digitou. O resultado é recalculado a cada leitura. */
async function salvarSimulacao(perfil, b) {
  const id = exigirUuid(b.processo_id, 'processo');
  const [p] = await sb(`acomp_processo?select=banco,extras&id=eq.${id}`);
  if (!p) throw new Recusa(404, 'processo não encontrado');
  const extras = { ...(p.extras || {}) };

  if (b.operacao === 'remover') {
    delete extras.simulacao;
  } else {
    const modelo = MODELOS.bancos[p.banco]?.caminho;
    let entrada;
    try { entrada = validarEntrada(b.entrada || {}, modelo); }
    catch (e) { throw new Recusa(422, e.message); }
    extras.simulacao = { entrada, atualizado_em: agora(), atualizado_por: perfil.nome };
  }
  await sb(`acomp_processo?id=eq.${id}`, { method: 'PATCH', body: { extras, atualizado_em: agora() } });
  return { ok: true, resultado: extras.simulacao ? calcular(extras.simulacao.entrada) : null };
}

// ── ficha de crédito (área do corretor) ─────────────────────────────────────

/**
 * Ficha do cliente antes do processo: dados pessoais, co-devedor, limite por
 * banco e 資金計画書 (lib/acompanhamento-credito.mjs). Tabelas acomp_ficha e
 * acomp_config — sql/acompanhamento-credito.sql.
 *
 * Quem vê: cada corretor só as fichas dele; o administrador, todas. A regra
 * mora em exigirFicha() e no filtro de listarFichas() — as ações são de nível
 * 'equipe', e o dono é conferido aqui, a cada chamada. Cliente nunca chega
 * perto: a ficha tem renda, dívidas, visto e família.
 */
const CAMPOS_FICHA = 'id,corretor_id,nome,status,ficha,codevedor,credito,simulacao,processo_id,versao,criado_em,atualizado_em,'
  + 'drive_pasta_id,drive_pasta_nome,consentimento_por,consentimento_em';
const SQL_CREDITO = 'falta rodar sql/acompanhamento-credito.sql no Supabase';

const filtroDono = (perfil) => (perfil.papel === 'admin' ? '' : `&corretor_id=eq.${perfil.user_id}`);
const corretoresDaEquipe = () => sb('acomp_usuario?select=user_id,nome,ativo,whatsapp&papel=in.(admin,corretor)&order=nome');

/** 404 e não 403: não confirmar a outro corretor que a ficha existe. */
async function exigirFicha(perfil, id, select = CAMPOS_FICHA) {
  exigirUuid(id, 'ficha');
  const [f] = await sb(`acomp_ficha?select=${select}&id=eq.${id}${filtroDono(perfil)}`);
  if (!f) throw new Recusa(404, 'ficha não encontrada');
  return f;
}

/**
 * Tabela de bancos e taxas. Enquanto ninguém salvar (ou antes de o SQL
 * rodar), valem os padrões do código — a tela funciona nos dois casos.
 */
async function bancosCredito() {
  const linhas = await sb('acomp_config?select=valor,atualizado_em,atualizado_por&chave=eq.bancos_credito')
    .catch((e) => { if (tabelaAusente(e)) return null; throw e; });
  const gravado = linhas?.[0];
  return {
    bancos: completarBancos(gravado?.valor),
    padrao: !gravado,
    disponivel: linhas !== null,
    atualizado_em: gravado?.atualizado_em || null,
    atualizado_por: gravado?.atualizado_por || null,
  };
}

async function listarFichas(perfil) {
  const admin = perfil.papel === 'admin';
  // Só o que a lista mostra: nada de ficha inteira (e a renda sai por caminho
  // JSON, sem trazer o resto dos dados pessoais).
  const fichas = await sb(`acomp_ficha?select=id,corretor_id,nome,status,processo_id,atualizado_em,renda_anual:ficha->renda_anual${filtroDono(perfil)}&order=atualizado_em.desc&limit=1000`)
    .catch((e) => { if (tabelaAusente(e)) return null; throw e; });
  if (fichas === null) return { disponivel: false, fichas: [], corretores: [] };
  return { disponivel: true, fichas, corretores: admin ? await corretoresDaEquipe() : [] };
}

async function carregarFicha(perfil, b) {
  const [f, tabela] = await Promise.all([exigirFicha(perfil, b.id), bancosCredito()]);
  const [corretores, [responsavel]] = await Promise.all([
    perfil.papel === 'admin' ? corretoresDaEquipe() : [],
    // 融資担当 dos documentos impressos: o corretor da ficha, não quem imprime.
    f.corretor_id ? sb(`acomp_usuario?select=nome,whatsapp&user_id=eq.${f.corretor_id}`) : [],
  ]);
  return { ficha: f, bancos: tabela.bancos, corretores, responsavel: responsavel || null };
}

async function criarFicha(perfil, b) {
  const nome = txt(b.nome, 120) || '';
  const partes = fichaNova();
  if (nome) partes.ficha.nome = nome;
  const [f] = await sb('acomp_ficha?select=id', {
    method: 'POST', prefer: 'return=representation',
    body: { corretor_id: perfil.user_id, nome, status: 'lead', ...partes },
  }).catch((e) => { if (tabelaAusente(e)) throw new Recusa(409, SQL_CREDITO); throw e; });
  return { id: f.id };
}

/**
 * Salvamento automático, por partes. A página manda só o que mudou, com a
 * versão que ela carregou; se outra tela gravou no meio, a versão não bate e
 * nada é gravado — em vez de uma tela apagar em silêncio o que a outra fez.
 */
async function salvarFicha(perfil, b) {
  const atual = await exigirFicha(perfil, b.id, 'id');
  const versao = Number(b.versao);
  if (!Number.isInteger(versao) || versao < 1) throw new Recusa(400, 'versão inválida');
  const m = b.mudanca && typeof b.mudanca === 'object' ? b.mudanca : {};

  const mudanca = {};
  for (const parte of PARTES_DA_FICHA) {
    if (parte in m) mudanca[parte] = limparParte(parte, m[parte]);
  }
  // O nome da lista é o nome da ficha: um campo só para o corretor manter.
  if (mudanca.ficha) mudanca.nome = mudanca.ficha.nome || '';
  if ('status' in m) {
    if (!statusValido(m.status)) throw new Recusa(422, 'status inválido');
    mudanca.status = m.status;
  }
  if ('corretor_id' in m) {
    if (perfil.papel !== 'admin') throw new Recusa(403, 'só o administrador troca o corretor da ficha');
    const c = exigirUuid(m.corretor_id, 'corretor');
    const [ok] = await sb(`acomp_usuario?select=user_id&user_id=eq.${c}&papel=in.(admin,corretor)`);
    if (!ok) throw new Recusa(422, 'corretor inválido');
    mudanca.corretor_id = c;
  }
  if (!Object.keys(mudanca).length) throw new Recusa(400, 'nada para salvar');

  mudanca.versao = versao + 1;
  mudanca.atualizado_em = agora();
  const linhas = await sb(`acomp_ficha?id=eq.${atual.id}&versao=eq.${versao}&select=versao,atualizado_em`, {
    method: 'PATCH', prefer: 'return=representation', body: mudanca,
  });
  if (!linhas.length) {
    throw new Recusa(409, 'Esta ficha foi alterada em outra tela. Recarregue para ver a versão atual — o que você digitou agora não foi salvo.');
  }
  return { versao: linhas[0].versao, atualizado_em: linhas[0].atualizado_em };
}

async function apagarFicha(perfil, b) {
  const f = await exigirFicha(perfil, b.id, 'id,nome');
  if (String(b.confirmacao || '').trim().toLowerCase() !== 'apagar') throw new Recusa(422, 'confirmação ausente');
  await sb(`acomp_ficha?id=eq.${f.id}`, { method: 'DELETE' });
  console.log('[painel] ficha de crédito apagada', { id: f.id, por: perfil.usuario });
  return { ok: true };
}

async function salvarBancos(perfil, b) {
  const semTabela = (e) => { if (tabelaAusente(e)) throw new Recusa(409, SQL_CREDITO); throw e; };
  if (b.operacao === 'restaurar') {
    await sb('acomp_config?chave=eq.bancos_credito', { method: 'DELETE' }).catch(semTabela);
    return bancosCredito();
  }
  let valor;
  try { valor = limparBancos(b.bancos); } catch (e) { throw new Recusa(422, e.message); }
  await sb('acomp_config?on_conflict=chave', {
    method: 'POST', prefer: 'resolution=merge-duplicates',
    body: { chave: 'bancos_credito', valor, atualizado_em: agora(), atualizado_por: perfil.nome },
  }).catch(semTabela);
  return bancosCredito();
}

/**
 * Ponte ficha → processo: a pré-avaliação passou, o cliente vira processo
 * com o nome, o corretor e a casa do 資金計画書 já preenchidos. O processo
 * segue a regra dele (a equipe inteira vê); a ficha continua só do corretor.
 */
async function fichaParaProcesso(perfil, b) {
  const f = await exigirFicha(perfil, b.ficha_id, 'id,nome,corretor_id,processo_id,simulacao');
  if (f.processo_id) throw new Recusa(409, 'esta ficha já tem um processo');
  if (!txt(f.nome, 120)) throw new Recusa(422, 'preencha o nome do cliente na Ficha antes de criar o processo');

  const { id } = await criarProcesso(perfil, {
    cliente_nome: f.nome, banco: b.banco, corretor_id: f.corretor_id || perfil.user_id,
  });
  const s = f.simulacao || {};
  const casa = {};
  if (txt(s.imovel, 160)) casa.casa_titulo = txt(s.imovel, 160);
  if (Number(s.preco) >= 1_000_000 && Number(s.preco) <= 10_000_000_000) casa.casa_preco_yen = Math.round(Number(s.preco));
  await Promise.all([
    Object.keys(casa).length ? sb(`acomp_processo?id=eq.${id}`, { method: 'PATCH', body: casa }) : null,
    sb(`acomp_ficha?id=eq.${f.id}`, { method: 'PATCH', body: { processo_id: id } }),
  ]);
  return { id };
}

// ── documentos do cliente (Drive + leitura por IA) ──────────────────────────

/**
 * Aba "Documentos 書類" da ficha. O corretor manda uma foto/PDF; a IA
 * classifica e lê (lib/documentos-ia.mjs); o arquivo vai com nome padrão
 * (01_REQ_ZairyuCard_Frente.jpg) para a pasta do cliente em "Processos" no
 * Drive (lib/google-drive.mjs); o que foi lido fica em acomp_ficha_arquivo
 * como PROPOSTA — nada entra na ficha sem o corretor aplicar.
 *
 * O arquivo não fica no Supabase. マイナンバー no arquivo → descartado,
 * nunca vai para o Drive. Log: só id, status e tokens.
 */
const SQL_DOCUMENTOS = 'falta rodar sql/acompanhamento-documentos.sql no Supabase';
const LIMITE_POR_DIA = 60;
// Base64 infla 4/3 e a Vercel corta o corpo em 4,5 MB: 3 MB de arquivo cabem.
const MAX_BYTES = 3_000_000;
const CAMPOS_ARQUIVO = 'id,ficha_id,pessoa,codigo,detalhe,nome_arquivo,drive_file_id,mime,tamanho,status,extracao,modelo,'
  + 'tokens_entrada,tokens_cache_leitura,tokens_cache_escrita,tokens_saida,erro,enviado_por,criado_em,atualizado_em';
const AVISO_MY_NUMBER = 'A マイナンバー aparece neste arquivo: ele foi descartado e NÃO foi salvo no Drive. '
  + 'Peça ao cliente uma versão sem o número (coberto ou cortado).';

const semTabelaDocs = (e) => { if (tabelaAusente(e)) throw new Recusa(409, SQL_DOCUMENTOS); throw e; };
const comLink = (a) => (a ? { ...a, link: a.drive_file_id ? linkDoArquivo(a.drive_file_id) : null } : a);
const resumoPasta = (p) => (p ? { id: p.id, nome: p.nome, link: linkDaPasta(p.id), criada: !!p.criada } : null);
const tokensDe = (uso) => (uso ? {
  tokens_entrada: uso.entrada, tokens_cache_leitura: uso.cache_leitura,
  tokens_cache_escrita: uso.cache_escrita, tokens_saida: uso.saida,
} : {});

function driveDaRequisicao(req) {
  const cred = credenciais({ oidc: tokenOidcDe(req) });
  const raizId = String(process.env.GDRIVE_ROOT_FOLDER_ID || '').trim();
  if (!cred || !raizId) throw new Recusa(503, 'o Google Drive não está configurado — o administrador confere em "verificar_drive"');
  return { cred, raizId };
}

/** Meia-noite de hoje no Japão, em ISO (UTC). */
export function inicioDoDiaJST(agoraMs = Date.now()) {
  const h9 = 9 * 3_600_000;
  return new Date(Math.floor((agoraMs + h9) / 86_400_000) * 86_400_000 - h9).toISOString();
}

async function registrarConsentimento(perfil, b) {
  const f = await exigirFicha(perfil, b.ficha_id, 'id,consentimento_por,consentimento_em');
  if (b.aceito !== true) throw new Recusa(422, 'marque a caixa de consentimento');
  if (f.consentimento_em) return { consentimento: { em: f.consentimento_em, por: f.consentimento_por } };
  const em = agora();
  await sb(`acomp_ficha?id=eq.${f.id}`, { method: 'PATCH', body: { consentimento_por: perfil.user_id, consentimento_em: em } });
  console.log('[documentos] consentimento', { ficha: f.id, por: perfil.usuario });
  return { consentimento: { em, por: perfil.user_id } };
}

async function listarDocumentos(perfil, b) {
  const f = await exigirFicha(perfil, b.ficha_id, 'id,drive_pasta_id,drive_pasta_nome,consentimento_por,consentimento_em');
  const arquivos = await sb(`acomp_ficha_arquivo?select=${CAMPOS_ARQUIVO}&ficha_id=eq.${f.id}&order=criado_em`).catch(semTabelaDocs);
  return {
    arquivos: arquivos.map(comLink),
    pasta: f.drive_pasta_id ? resumoPasta({ id: f.drive_pasta_id, nome: f.drive_pasta_nome }) : null,
    consentimento: f.consentimento_em ? { em: f.consentimento_em, por: f.consentimento_por } : null,
  };
}

/**
 * A pasta do cliente em "Processos".
 *   - Já tem e ela não foi para a lixeira → usa.
 *   - Não tem → cria com o nome da ficha em MAIÚSCULAS; ficha sem nome →
 *     "NOVO – {id curto}" (ganha o nome em marcar_aplicados, quando a leitura
 *     preenche a ficha).
 *   - Já existe pasta com esse nome em Processos ou numa pasta de status →
 *     409 com as pastas, e o corretor responde em b.pasta:
 *     { acao: 'vincular', id } (é o mesmo cliente) ou { acao: 'nova' } ("NOME (2)").
 * Duas abas criando ao mesmo tempo: o PATCH só grava se a ficha ainda não
 * tiver pasta; quem perde manda a sua para a lixeira e usa a da outra.
 */
async function pastaDoCliente(f, decisao, { cred, raizId }) {
  if (f.drive_pasta_id) {
    const viva = await pastaViva(cred, f.drive_pasta_id);
    if (viva) return { id: viva.id, nome: viva.nome, criada: false };
  }
  const base = nomeDaPasta(f.nome);
  let nome = base || `NOVO – ${f.id.slice(0, 8)}`;
  let vinculada = null;
  if (base) {
    const iguais = await pastasComNome(cred, base, { raizId });
    if (iguais.length && decisao?.acao === 'vincular') {
      vinculada = iguais.find((p) => p.id === decisao.id);
      if (!vinculada) throw new Recusa(422, 'a pasta escolhida não está mais lá — recarregue');
    } else if (iguais.length && decisao?.acao === 'nova') {
      nome = null;
      for (let n = 2; n <= 9 && !nome; n += 1) {
        if (!(await pastasComNome(cred, `${base} (${n})`, { raizId })).length) nome = `${base} (${n})`;
      }
      if (!nome) throw new Recusa(409, `já existem pastas "${base} (2)" a "(9)" — organize o Drive antes`);
    } else if (iguais.length) {
      throw new Recusa(409, `Já existe uma pasta "${base}" no Drive. É o mesmo cliente?`, {
        pasta_existente: iguais.map((p) => ({ id: p.id, nome: p.nome, onde: p.onde, link: linkDaPasta(p.id) })),
      });
    }
  }
  const pasta = vinculada || await criarPasta(cred, nome, raizId);
  const antes = f.drive_pasta_id ? `drive_pasta_id=eq.${encodeURIComponent(f.drive_pasta_id)}` : 'drive_pasta_id=is.null';
  const gravou = await sb(`acomp_ficha?id=eq.${f.id}&${antes}&select=id`, {
    method: 'PATCH', prefer: 'return=representation', body: { drive_pasta_id: pasta.id, drive_pasta_nome: pasta.nome },
  });
  if (!gravou.length) {
    if (!vinculada) await mandarParaLixeira(cred, pasta.id).catch(() => {});
    const [atual] = await sb(`acomp_ficha?select=drive_pasta_id,drive_pasta_nome&id=eq.${f.id}`);
    if (!atual?.drive_pasta_id) throw new Recusa(409, 'a pasta do cliente mudou no meio do envio — tente de novo');
    return { id: atual.drive_pasta_id, nome: atual.drive_pasta_nome, criada: false };
  }
  console.log('[documentos] pasta', { ficha: f.id, pasta: pasta.id, criada: !vinculada });
  return { ...pasta, criada: !vinculada };
}

/**
 * Grava o arquivo com o primeiro nome livre na ficha: 01_REQ_X_Frente.jpg,
 * depois _2, _3. O índice único (ficha_id, nome_arquivo) segura dois envios
 * ao mesmo tempo — quem perde tenta o próximo número.
 * `gravar(nome)` faz o PATCH; devolve a linha gravada, ou null se não achou nome.
 */
async function comNomeUnico(fichaId, partes, gravar, { atual = '' } = {}) {
  const usados = new Set((await sb(`acomp_ficha_arquivo?select=nome_arquivo&ficha_id=eq.${fichaId}&nome_arquivo=neq.`))
    .map((x) => x.nome_arquivo).filter((n) => n !== atual));
  for (let n = 1; n <= 30; n += 1) {
    const nome = nomeArquivo({ ...partes, n });
    if (usados.has(nome)) continue;
    try {
      return await gravar(nome);
    } catch (e) {
      if (!/23505/.test(e.message)) throw e;
      usados.add(nome);
    }
  }
  return null;
}

async function documentoDoPerfil(perfil, id) {
  exigirUuid(id, 'documento');
  const [arq] = await sb(`acomp_ficha_arquivo?select=${CAMPOS_ARQUIVO}&id=eq.${id}`).catch(semTabelaDocs);
  if (!arq) throw new Recusa(404, 'documento não encontrado');
  await exigirFicha(perfil, arq.ficha_id, 'id');   // 404 também para quem não é dono
  return arq;
}

const gravarDocumento = async (id, mudanca) => (await sb(`acomp_ficha_arquivo?id=eq.${id}&select=${CAMPOS_ARQUIVO}`, {
  method: 'PATCH', prefer: 'return=representation', body: { ...mudanca, atualizado_em: agora() },
}))[0];

/**
 * Um arquivo: confere, lê com a IA, dá o nome, salva no Drive e grava a
 * proposta. Corpo: { ficha_id, pessoa: 'REQ'|'CO', arquivo: { mime, base64 },
 * pasta?: { acao, id } }. Responde { arquivo, pasta } — o arquivo pode voltar
 * com status 'erro' (dá para mandar de novo) ou 'bloqueado' (マイナンバー).
 */
async function enviarDocumento(perfil, b, req) {
  const f = await exigirFicha(perfil, b.ficha_id, 'id,nome,drive_pasta_id,drive_pasta_nome,consentimento_em');
  if (!f.consentimento_em) throw new Recusa(409, 'marque antes o consentimento do cliente');
  const pessoa = ['REQ', 'CO'].includes(b.pessoa) ? b.pessoa : null;
  if (!pessoa) throw new Recusa(422, 'de quem é o documento? (requerente ou co-devedor)');

  const a = b.arquivo && typeof b.arquivo === 'object' ? b.arquivo : {};
  const mime = String(a.mime || '').toLowerCase();
  if (!MIMES[mime]) throw new Recusa(415, 'mande foto (JPEG, PNG ou WEBP) ou PDF');
  const b64 = String(a.base64 || '').replace(/^data:[^,]*,/, '');
  if (b64.length > Math.ceil(MAX_BYTES / 3) * 4 + 8) throw new Recusa(413, 'arquivo grande demais (máximo 3 MB) — reduza a foto ou divida o PDF');
  const bytes = Buffer.from(b64, 'base64');
  if (!bytes.length) throw new Recusa(422, 'arquivo vazio');
  if (bytes.length > MAX_BYTES) throw new Recusa(413, 'arquivo grande demais (máximo 3 MB) — reduza a foto ou divida o PDF');
  if (!conteudoBate(bytes, mime)) throw new Recusa(415, 'o arquivo não abre como foto ou PDF — mande de novo');

  if (!iaConfigurada()) throw new Recusa(503, 'a leitura por IA não está configurada (ANTHROPIC_API_KEY na Vercel)');
  const drv = driveDaRequisicao(req);

  const hoje = await sb(`acomp_ficha_arquivo?select=id&enviado_por=eq.${perfil.user_id}&criado_em=gte.${inicioDoDiaJST()}&limit=${LIMITE_POR_DIA}`)
    .catch(semTabelaDocs);
  if (hoje.length >= LIMITE_POR_DIA) throw new Recusa(429, `limite de ${LIMITE_POR_DIA} documentos por dia atingido — continue amanhã`);

  const pasta = await pastaDoCliente(f, b.pasta, drv);

  const [linha] = await sb('acomp_ficha_arquivo?select=id', {
    method: 'POST', prefer: 'return=representation',
    body: { ficha_id: f.id, pessoa, mime, tamanho: bytes.length, status: 'processando', enviado_por: perfil.user_id },
  });
  const id = linha.id;
  const gravar = (mudanca) => gravarDocumento(id, mudanca);
  const responder = (arq) => ({ arquivo: comLink(arq), pasta: resumoPasta(pasta) });

  // 1. leitura
  let lido;
  try {
    lido = await lerDocumento({ bytes, mime, pessoa });
  } catch (e) {
    const conhecido = e instanceof ErroLeitura;
    console.log('[documentos] erro na leitura', { id, motivo: conhecido ? e.motivo : 'inesperado', status: e?.status, ...tokensDe(e.uso) });
    return responder(await gravar({
      status: 'erro', erro: conhecido ? e.message : 'falha na leitura por IA', modelo: e.modelo || null, ...tokensDe(e.uso),
    }));
  }
  const ex = lido.extracao;
  const uso = { modelo: lido.modelo, ...tokensDe(lido.uso) };

  // 2. マイナンバー: o arquivo para aqui — não vai para o Drive.
  if (ex.tem_my_number) {
    console.log('[documentos] bloqueado', { id, ...uso });
    return responder(await gravar({
      status: 'bloqueado', codigo: ex.codigo, extracao: { codigo: ex.codigo, lado: ex.lado, bloqueio: 'my_number' },
      erro: AVISO_MY_NUMBER, ...uso,
    }));
  }

  // 3. nome único na ficha
  const arq = await comNomeUnico(f.id, { codigo: ex.codigo, pessoa, detalhe: ex.detalhe, mime },
    (nome) => gravar({ codigo: ex.codigo, detalhe: ex.detalhe, nome_arquivo: nome, extracao: ex, ...uso }));
  if (!arq) return responder(await gravar({ status: 'erro', erro: 'nomes demais iguais nesta ficha', extracao: ex, ...uso }));

  // 4. Drive
  let enviado;
  try {
    enviado = await enviarArquivo(drv.cred, { nome: arq.nome_arquivo, mime, bytes, paiId: pasta.id });
  } catch (e) {
    console.log('[documentos] erro no Drive', { id, status: e.status, motivo: e.motivo });
    return responder(await gravar({ status: 'erro', erro: 'a leitura deu certo, mas o Drive não salvou o arquivo — mande de novo', nome_arquivo: '' }));
  }
  console.log('[documentos] lido', { id, status: 'extraido', ...uso });
  return responder(await gravar({ status: 'extraido', drive_file_id: enviado.id, erro: null }));
}

/** Exclui o documento: o arquivo vai para a lixeira do Drive (30 dias) e o registro sai. */
async function apagarDocumento(perfil, b, req) {
  const arq = await documentoDoPerfil(perfil, b.id);
  if (String(b.confirmacao || '').trim().toLowerCase() !== 'apagar') throw new Recusa(422, 'confirmação ausente');
  if (arq.drive_file_id) {
    const { cred } = driveDaRequisicao(req);
    await mandarParaLixeira(cred, arq.drive_file_id).catch((e) => { if (e.status !== 404) throw e; });
  }
  await sb(`acomp_ficha_arquivo?id=eq.${arq.id}`, { method: 'DELETE' });
  console.log('[documentos] apagado', { id: arq.id, por: perfil.usuario });
  return { ok: true };
}

/**
 * O corretor corrige de quem é, o tipo ou o detalhe (Frente/Verso, ano, mês,
 * credor). O arquivo é renomeado no Drive e a leitura passa a usar o que ele
 * digitou. Corpo: { id, pessoa?, codigo?, detalhe? }.
 */
async function corrigirDocumento(perfil, b, req) {
  const arq = await documentoDoPerfil(perfil, b.id);
  if (!arq.drive_file_id) throw new Recusa(409, 'este documento não está no Drive — mande o arquivo de novo');
  const pessoa = b.pessoa === undefined ? arq.pessoa : b.pessoa;
  if (!['REQ', 'CO'].includes(pessoa)) throw new Recusa(422, 'pessoa inválida');
  const codigo = b.codigo === undefined ? arq.codigo : b.codigo;
  if (!CODIGOS[codigo]) throw new Recusa(422, 'tipo de documento inválido');
  const detalhe = b.detalhe === undefined ? arq.detalhe : String(b.detalhe ?? '').trim();
  if (!detalheValido(codigo, detalhe)) {
    throw new Recusa(422, `detalhe inválido para ${codigo} — use ${DICA_DETALHE[codigo]}`);
  }
  if (pessoa === arq.pessoa && codigo === arq.codigo && detalhe === arq.detalhe) return { arquivo: comLink(arq) };

  const { cred } = driveDaRequisicao(req);
  // só mudar de pessoa não mexe na leitura; tipo/detalhe passam a valer o que o corretor disse
  const extracao = codigo === arq.codigo && detalhe === arq.detalhe ? arq.extracao : extracaoCorrigida(arq.extracao, { codigo, detalhe });
  // já aplicado volta a "lido": a aba Documentos põe na ficha de novo, como o corretor corrigiu
  const status = arq.status === 'aplicado' ? 'extraido' : arq.status;
  const novo = await comNomeUnico(arq.ficha_id, { codigo, pessoa, detalhe, mime: arq.mime },
    (nome) => gravarDocumento(arq.id, { pessoa, codigo, detalhe, nome_arquivo: nome, extracao, status }), { atual: arq.nome_arquivo });
  if (!novo) throw new Recusa(409, 'nomes demais iguais nesta ficha');
  if (novo.nome_arquivo !== arq.nome_arquivo) {
    try {
      await renomear(cred, arq.drive_file_id, novo.nome_arquivo);
    } catch (e) {
      // o Drive não renomeou: volta o registro como estava, para os dois não divergirem
      await gravarDocumento(arq.id, {
        pessoa: arq.pessoa, codigo: arq.codigo, detalhe: arq.detalhe, nome_arquivo: arq.nome_arquivo, extracao: arq.extracao, status: arq.status,
      });
      console.log('[documentos] erro ao renomear', { id: arq.id, status: e.status, motivo: e.motivo });
      throw new Recusa(502, 'o Drive não renomeou o arquivo — nada mudou; tente de novo');
    }
  }
  console.log('[documentos] corrigido', { id: arq.id, por: perfil.usuario });
  return { arquivo: comLink(novo) };
}

/**
 * Lê de novo com a IA, baixando o arquivo do Drive. Se o corretor tinha
 * corrigido o tipo, ele vai como dica. O consumo soma ao da primeira leitura.
 */
async function reprocessarDocumento(perfil, b, req) {
  const arq = await documentoDoPerfil(perfil, b.id);
  if (!arq.drive_file_id) throw new Recusa(409, 'este arquivo não está no Drive — mande de novo');
  if (!iaConfigurada()) throw new Recusa(503, 'a leitura por IA não está configurada (ANTHROPIC_API_KEY na Vercel)');
  const { cred } = driveDaRequisicao(req);

  let bytes;
  try {
    bytes = await baixarArquivo(cred, arq.drive_file_id, { max: MAX_BYTES });
  } catch (e) {
    if (e.status === 404) throw new Recusa(409, 'o arquivo não está mais no Drive (apagado ou movido para fora de Processos) — exclua e mande de novo');
    if (e.status === 413) throw new Recusa(413, 'o arquivo no Drive passou de 3 MB — mande uma versão menor');
    throw e;
  }
  const soma = (uso) => ({
    tokens_entrada: arq.tokens_entrada + (uso?.entrada || 0),
    tokens_cache_leitura: arq.tokens_cache_leitura + (uso?.cache_leitura || 0),
    tokens_cache_escrita: arq.tokens_cache_escrita + (uso?.cache_escrita || 0),
    tokens_saida: arq.tokens_saida + (uso?.saida || 0),
  });
  const dica = arq.extracao?.corrigido ? { codigo: arq.codigo, lado: arq.extracao.lado } : null;

  let lido;
  try {
    lido = await lerDocumento({ bytes, mime: arq.mime, pessoa: arq.pessoa, dica });
  } catch (e) {
    const conhecido = e instanceof ErroLeitura;
    console.log('[documentos] erro na releitura', { id: arq.id, motivo: conhecido ? e.motivo : 'inesperado', status: e?.status });
    return { arquivo: comLink(await gravarDocumento(arq.id, {
      status: 'erro', erro: conhecido ? e.message : 'falha na leitura por IA', ...soma(e.uso),
    })) };
  }
  let ex = lido.extracao;
  if (dica && !ex.tem_my_number) {
    // o que o corretor corrigiu vale mais que a releitura; a IA só completa os campos
    const discorda = ex.codigo !== arq.codigo || (ex.detalhe && ex.detalhe !== arq.detalhe);
    ex = extracaoCorrigida(ex, { codigo: arq.codigo, detalhe: arq.detalhe });
    if (discorda) ex.avisos = [...(ex.avisos || []), 'A releitura sugeriu outro tipo ou detalhe; ficou o que o corretor corrigiu.'].slice(0, 10);
  }

  if (ex.tem_my_number) {
    await mandarParaLixeira(cred, arq.drive_file_id).catch((e) => { if (e.status !== 404) throw e; });
    console.log('[documentos] bloqueado na releitura', { id: arq.id });
    return { arquivo: comLink(await gravarDocumento(arq.id, {
      status: 'bloqueado', drive_file_id: null, nome_arquivo: '', codigo: ex.codigo,
      extracao: { codigo: ex.codigo, lado: ex.lado, bloqueio: 'my_number' }, erro: AVISO_MY_NUMBER,
      modelo: lido.modelo, ...soma(lido.uso),
    })) };
  }

  const mudanca = { status: 'extraido', erro: null, modelo: lido.modelo, ...soma(lido.uso) };
  const novo = await comNomeUnico(arq.ficha_id, { codigo: ex.codigo, pessoa: arq.pessoa, detalhe: ex.detalhe, mime: arq.mime },
    (nome) => gravarDocumento(arq.id, { ...mudanca, codigo: ex.codigo, detalhe: ex.detalhe, nome_arquivo: nome, extracao: ex }),
    { atual: arq.nome_arquivo });
  if (!novo) throw new Recusa(409, 'nomes demais iguais nesta ficha');
  if (novo.nome_arquivo !== arq.nome_arquivo) {
    await renomear(cred, arq.drive_file_id, novo.nome_arquivo).catch(async (e) => {
      await gravarDocumento(arq.id, { nome_arquivo: arq.nome_arquivo, codigo: arq.codigo, detalhe: arq.detalhe });
      console.log('[documentos] erro ao renomear na releitura', { id: arq.id, status: e.status });
      throw new Recusa(502, 'a leitura nova foi gravada, mas o Drive não renomeou o arquivo — use "Corrigir"');
    });
  }
  console.log('[documentos] relido', { id: arq.id, status: 'extraido', modelo: lido.modelo, ...tokensDe(lido.uso) });
  return { arquivo: comLink(novo) };
}

/**
 * Depois que a ficha gravou a leitura (a aba Documentos aplica sozinha), os
 * documentos passam a "aplicado". Corpo: { ficha_id, ids, nome_lido }. Só
 * muda o status — os valores entram na ficha pelo salvar_ficha de sempre.
 * A pasta do cliente ganha aqui o nome que a leitura pôs na ficha.
 */
async function marcarAplicados(perfil, b, req) {
  const f = await exigirFicha(perfil, b.ficha_id, 'id,nome,drive_pasta_id,drive_pasta_nome');
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids)] : [];
  if (!ids.length || ids.length > 100) throw new Recusa(422, 'lista de documentos inválida');
  ids.forEach((id) => exigirUuid(id, 'documento'));
  const linhas = await sb(`acomp_ficha_arquivo?ficha_id=eq.${f.id}&id=in.(${ids.join(',')})&status=in.(extraido,aplicado)&select=id`, {
    method: 'PATCH', prefer: 'return=representation', body: { status: 'aplicado', atualizado_em: agora() },
  }).catch(semTabelaDocs);
  console.log('[documentos] aplicados', { ficha: f.id, n: linhas.length, por: perfil.usuario });
  const pasta = await nomearPasta(f, req, { nomeLido: b.nome_lido === true }).catch((e) => {
    console.log('[documentos] pasta sem nome novo', { ficha: f.id, status: e.status });
    return null;
  });
  return { aplicados: linhas.map((l) => l.id), ...(pasta ? { pasta: resumoPasta(pasta) } : {}) };
}

/**
 * A pasta nasce com o nome que a ficha tinha no primeiro envio: "NOVO – {id
 * curto}" (sem nome) ou o que o corretor digitou no lead ("joão"). Quando a
 * leitura põe o nome do documento na ficha (nomeLido), ou a pasta ainda é
 * "NOVO – …", ela passa a se chamar como o cliente. Já existe pasta com esse
 * nome → "NOME (2)": nunca junta com outra sozinha.
 */
async function nomearPasta(f, req, { nomeLido = false } = {}) {
  const base = nomeDaPasta(f.nome);
  const atual = String(f.drive_pasta_nome || '');
  if (!f.drive_pasta_id || !base || (!nomeLido && !atual.startsWith('NOVO – '))) return null;
  if (atual === base || (atual.startsWith(base) && /^ \(\d\)$/.test(atual.slice(base.length)))) return null;   // já é o nome do cliente
  const { cred, raizId } = driveDaRequisicao(req);
  let nome = null;
  for (let n = 1; n <= 9 && !nome; n += 1) {
    const tentativa = n === 1 ? base : `${base} (${n})`;
    if (!(await pastasComNome(cred, tentativa, { raizId })).length) nome = tentativa;
  }
  if (!nome) return null;
  await renomear(cred, f.drive_pasta_id, nome);
  await sb(`acomp_ficha?id=eq.${f.id}`, { method: 'PATCH', body: { drive_pasta_nome: nome } });
  console.log('[documentos] pasta nomeada', { ficha: f.id, pasta: f.drive_pasta_id });
  return { id: f.drive_pasta_id, nome };
}

/** Miniaturas dos arquivos da ficha, pelo servidor (o navegador não acessa o Drive). */
async function miniaturasDaFicha(perfil, b, req) {
  const f = await exigirFicha(perfil, b.ficha_id, 'id');
  const linhas = (await sb(`acomp_ficha_arquivo?select=id,drive_file_id&ficha_id=eq.${f.id}&order=criado_em`).catch(semTabelaDocs))
    .filter((l) => l.drive_file_id).slice(0, 60);
  if (!linhas.length) return { miniaturas: {} };
  const { cred } = driveDaRequisicao(req);
  await tokenDeAcesso(cred);   // uma troca de token só, antes das chamadas em paralelo
  const miniaturas = {};
  const fila = [...linhas];
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (fila.length) {
      const l = fila.shift();
      miniaturas[l.id] = await miniatura(cred, l.drive_file_id).catch(() => null);
    }
  }));
  return { miniaturas };
}

// ── PDFs para o banco (aba Documentos) ──────────────────────────────────────
//
// Os dois vão para a pasta do cliente no Drive, montados aqui (lib/documentos-pdf.mjs):
//   gerar_kojin_shorui — o 個人書類.pdf: os documentos lidos, na ordem do banco
//     (kojinShorui em lib/documentos-checklist.mjs);
//   salvar_impresso    — a ローン審査用シート ou o 資金計画書, o mesmo modelo
//     que a página imprime (lib/acompanhamento-impressos.mjs).
// Já existe arquivo com o mesmo nome na pasta → versão nova dele (o link não
// muda; o Drive guarda a anterior). Log: ficha, páginas e tamanho, nada do conteúdo.

const NOMES_PDF = { kojin: '個人書類.pdf', ficha: 'ローン審査用シート.pdf', sim: '資金計画書.pdf' };
const MAX_ORIGINAL = 10_000_000;   // por arquivo baixado do Drive para juntar
const arquivoSalvo = (s) => ({ id: s.id, nome: s.nome, link: linkDoArquivo(s.id), substituiu: !!s.substituiu });

/** 融資担当 das folhas: o corretor da ficha, não quem clicou (igual à impressão). */
async function responsavelDa(f) {
  if (!f.corretor_id) return null;
  const [r] = await sb(`acomp_usuario?select=nome,whatsapp&user_id=eq.${f.corretor_id}`);
  return r || null;
}

/** Corpo: { ficha_id, pasta? }. Responde o link, as páginas e o que ficou de fora (e por quê). */
async function gerarKojinShorui(perfil, b, req) {
  const f = await exigirFicha(perfil, b.ficha_id, 'id,nome,ficha,codevedor,drive_pasta_id,drive_pasta_nome,consentimento_em');
  if (!f.consentimento_em) throw new Recusa(409, 'marque antes o consentimento do cliente');
  const arquivos = await sb(`acomp_ficha_arquivo?select=id,pessoa,codigo,detalhe,nome_arquivo,drive_file_id,mime,status,extracao,criado_em&ficha_id=eq.${f.id}&order=criado_em`)
    .catch(semTabelaDocs);
  const plano = kojinShorui(arquivos, f);
  if (!plano.folhas.length) throw new Recusa(422, 'nenhum documento lido para juntar — envie os documentos antes');
  const drv = driveDaRequisicao(req);
  const pasta = await pastaDoCliente(f, b.pasta, drv);

  const porId = new Map(arquivos.map((a) => [a.id, a]));
  const ids = plano.folhas.flatMap((x) => x.ids);
  await tokenDeAcesso(drv.cred);   // uma troca de token só, antes das chamadas em paralelo
  const baixados = new Map();
  const problemas = [];
  const fila = [...ids];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (fila.length) {
      const id = fila.shift();
      const a = porId.get(id);
      try {
        baixados.set(id, { bytes: await baixarArquivo(drv.cred, a.drive_file_id, { max: MAX_ORIGINAL }), mime: a.mime });
      } catch (e) {
        problemas.push({ id, motivo: e.status === 404 ? 'não está mais no Drive (apagado ou movido)'
          : e.status === 413 ? 'arquivo grande demais no Drive' : 'o Drive não entregou o arquivo — tente de novo' });
      }
    }
  }));
  const r = await montarKojinShorui(plano.folhas, baixados);
  problemas.push(...r.problemas);
  // fora: o que a regra deixa de fora (a página já mostra); problemas: o que não abriu agora
  const fora = plano.fora.map((x) => ({ nome: x.nome, motivo: x.motivo }));
  const comNome = problemas.map((p) => ({ nome: porId.get(p.id)?.nome_arquivo || 'arquivo', motivo: p.motivo }));
  if (!r.paginas) throw new Recusa(422, 'nenhum arquivo abriu — confira os documentos no Drive', { fora, problemas: comNome });

  const salvo = await gravarArquivoNaPasta(drv.cred, { nome: NOMES_PDF.kojin, mime: 'application/pdf', bytes: r.bytes, paiId: pasta.id });
  const incluidos = ids.length - problemas.length;
  console.log('[documentos] 個人書類', { ficha: f.id, paginas: r.paginas, incluidos, bytes: r.bytes.length, por: perfil.usuario });
  return { arquivo: arquivoSalvo(salvo), paginas: r.paginas, incluidos, fora, problemas: comNome, pasta: resumoPasta(pasta) };
}

/** Corpo: { ficha_id, tipo: 'ficha' (ローン審査用シート) | 'sim' (資金計画書), pasta? }. */
async function salvarImpresso(perfil, b, req) {
  const tipo = ['ficha', 'sim'].includes(b.tipo) ? b.tipo : null;
  if (!tipo) throw new Recusa(422, 'tipo inválido — ficha ou sim');
  // Sem exigir o consentimento da aba Documentos: a ficha e o plano já são
  // combinados com o cliente (decisão da Easy House, 28/11/2026). O
  // consentimento é para a leitura dos documentos dele pela IA.
  const f = await exigirFicha(perfil, b.ficha_id);
  const drv = driveDaRequisicao(req);
  const pasta = await pastaDoCliente(f, b.pasta, drv);
  const responsavel = await responsavelDa(f);
  const bytes = await pdfDasFolhas(tipo === 'sim' ? [folhaSimulacao(f, responsavel)] : folhasFicha(f, responsavel));
  const salvo = await gravarArquivoNaPasta(drv.cred, { nome: NOMES_PDF[tipo], mime: 'application/pdf', bytes, paiId: pasta.id });
  console.log('[documentos] impresso no Drive', { ficha: f.id, tipo, bytes: bytes.length, por: perfil.usuario });
  return { arquivo: arquivoSalvo(salvo), pasta: resumoPasta(pasta) };
}

// ── usuários ────────────────────────────────────────────────────────────────

/**
 * Cria a conta e o perfil. Se o perfil falhar depois da conta criada, apaga a
 * conta — senão sobraria um login com senha válida e sem dono no painel.
 */
async function criarPessoa({ usuario, nome, papel, whatsapp }) {
  const u = normalizarUsuario(usuario);
  if (!u) throw new Recusa(422, 'usuário: 3 a 40 caracteres, só letras, números, ponto, hífen ou _');
  if (!txt(nome, 120)) throw new Recusa(422, 'informe o nome');

  const [ja] = await sb(`acomp_usuario?select=user_id&usuario=eq.${u}`);
  if (ja) throw new Recusa(409, 'esse usuário já existe — escolha outro');

  const senha = gerarSenha();
  let userId;
  try {
    userId = await criarContaAuth(u, senha);
  } catch (e) {
    if (e.message === 'usuario_existe') throw new Recusa(409, 'esse usuário já existe — escolha outro');
    throw e;
  }
  try {
    await sb('acomp_usuario', {
      method: 'POST',
      body: { user_id: userId, usuario: u, nome: txt(nome, 120), papel, whatsapp: txt(whatsapp, 30) },
    });
  } catch (e) {
    await apagarContaAuth(userId);
    throw e;
  }
  return { userId, usuario: u, senha };
}

async function criarAcessoCliente(perfil, b) {
  await exigirProcesso(perfil, b.processo_id);
  const [p] = await sb(`acomp_processo?select=cliente_nome&id=eq.${b.processo_id}`);
  const r = await criarPessoa({ usuario: b.usuario, nome: txt(b.nome, 120) || p.cliente_nome, papel: 'cliente' });
  try {
    await sb('acomp_processo_cliente', { method: 'POST', body: { processo_id: b.processo_id, user_id: r.userId } });
  } catch (e) {
    await sb(`acomp_usuario?user_id=eq.${r.userId}`, { method: 'DELETE' });
    await apagarContaAuth(r.userId);
    throw e;
  }
  // A senha sai daqui uma única vez. Não fica gravada em lugar nenhum além do
  // hash no Supabase Auth.
  return { usuario: r.usuario, senha: r.senha };
}

async function criarMembroEquipe(perfil, b) {
  const papel = b.papel === 'admin' ? 'admin' : 'corretor';
  const r = await criarPessoa({ usuario: b.usuario, nome: b.nome, papel, whatsapp: b.whatsapp });
  return { usuario: r.usuario, senha: r.senha };
}

/** Equipe redefine/desativa cliente; só admin mexe em outro membro da equipe. */
async function alvoGerenciavel(perfil, userId) {
  exigirUuid(userId, 'usuário');
  const [alvo] = await sb(`acomp_usuario?select=*&user_id=eq.${userId}`);
  if (!alvo) throw new Recusa(404, 'usuário não encontrado');
  if (alvo.papel !== 'cliente' && perfil.papel !== 'admin') throw new Recusa(403, 'só o administrador gerencia a equipe');
  if (alvo.user_id === perfil.user_id) throw new Recusa(409, 'para a sua própria conta, use "Trocar senha"');
  return alvo;
}

async function redefinirSenha(perfil, b) {
  const alvo = await alvoGerenciavel(perfil, b.user_id);
  const senha = gerarSenha();
  await trocarSenhaAuth(alvo.user_id, senha);
  return { usuario: alvo.usuario, senha };
}

async function definirAtivo(perfil, b) {
  const alvo = await alvoGerenciavel(perfil, b.user_id);
  await sb(`acomp_usuario?user_id=eq.${alvo.user_id}`, { method: 'PATCH', body: { ativo: !!b.ativo } });
  return { ok: true };
}

async function trocarPropriaSenha(perfil, b) {
  const nova = String(b.nova || '');
  if (nova.length < 8) throw new Recusa(422, 'a senha nova precisa ter pelo menos 8 caracteres');
  if (nova.length > 72) throw new Recusa(422, 'senha longa demais');
  // Confere a atual pelo mesmo caminho do login (com a trava de tentativas).
  const r = await entrar(perfil.usuario, b.atual);
  if (!r.ok) throw new Recusa(r.motivo === 'travado' ? 429 : 403, r.motivo === 'travado'
    ? 'muitas tentativas — aguarde 15 minutos' : 'a senha atual não confere');
  await trocarSenhaAuth(perfil.user_id, nova);
  return { ok: true };
}

async function listarEquipe() {
  return sb('acomp_usuario?select=user_id,usuario,nome,papel,whatsapp,ativo,ultimo_acesso&papel=in.(admin,corretor)&order=nome');
}

// ── agenda no Google (lib/agenda-sync.mjs) ─────────────────────────────────

/**
 * Só o administrador conecta, vê a prévia, liga/pausa e desconecta. A conta
 * Google aceita é uma só (AGENDA_CONTA_GOOGLE, padrão yamanaka@): outra conta
 * é recusada no retorno, para os calendários não irem parar no lugar errado.
 */
const contaAgenda = () => String(process.env.AGENDA_CONTA_GOOGLE || 'yamanaka@easyhouse.homes').trim().toLowerCase();

async function auditar(registro) {
  await sb('acomp_auditoria', { method: 'POST', body: registro }).catch(() => {});   // auditoria não derruba a ação
}

function exigirAgendaConfigurada() {
  if (!agendaConfigurada()) throw new Recusa(503, 'faltam GOOGLE_AGENDA_CLIENT_ID e GOOGLE_AGENDA_CLIENT_SECRET na Vercel');
}

async function agendaConectar(perfil, _b, req) {
  exigirAgendaConfigurada();
  const c = await lerConexao(sb, destinoAtual());
  if (c?.ausente) throw new Recusa(503, SQL_AGENDA);
  const state = criarState(perfil.user_id, destinoAtual());
  return { url: urlAutorizacao({ state, redirectUri: uriRetorno(req), contaSugerida: contaAgenda() }) };
}

/** Volta do Google (GET no navegador do admin, com o cookie do painel). */
async function agendaRetorno(perfil, q, req) {
  const voltar = (msg, ok = false) => `/acompanhamento#/equipe?agenda=${ok ? 'ok' : 'erro'}${msg ? `&msg=${encodeURIComponent(msg)}` : ''}`;
  if (q.error) return voltar(q.error === 'access_denied' ? 'autorização cancelada' : 'o Google recusou');
  const st = lerState(q.state, perfil.user_id);
  if (!st || st.destino !== destinoAtual()) return voltar('link de conexão vencido — tente de novo');
  try {
    const t = await trocarCodigo({ code: q.code, redirectUri: uriRetorno(req) });
    if (t.email !== contaAgenda()) {
      await revogar(t.refresh);
      return voltar(`entre com ${contaAgenda()} (você entrou com ${t.email || 'outra conta'})`);
    }
    const destino = destinoAtual();
    const atual = await lerConexao(sb, destino);
    let calendarioId = atual?.calendario_id || null;
    if (calendarioId && !(await calendarioVivo(t.acesso, calendarioId))) calendarioId = null;
    const nome = nomeCalendario();
    if (!calendarioId) calendarioId = await criarCalendario(t.acesso, nome);
    // O token antigo NÃO é revogado: no Google, revogar derruba a autorização
    // inteira do app nessa conta — inclusive o token novo que acabou de chegar.
    // Ele só deixa de existir aqui (é sobrescrito abaixo).
    await sb('acomp_google_conexao?on_conflict=destino', {
      method: 'POST', prefer: 'resolution=merge-duplicates',
      body: {
        destino, conta_email: t.email, refresh_cifrado: cifrar(t.refresh), calendario_id: calendarioId, calendario_nome: nome,
        // Primeira conexão fica desligada até a prévia; reconexão volta como estava.
        ativo: atual?.status === 'reconectar' || !!atual?.ativo,
        status: 'conectado', ultimo_erro: null, conectado_por: perfil.nome, conectado_em: agora(), atualizado_em: agora(),
      },
    });
    await auditar({ canal: 'painel', ator: perfil.usuario, operacao: 'agenda_conectar', alvo: destino, resultado: 'ok' });
    return voltar('', true);
  } catch (e) {
    console.error('[painel] agenda retorno', e.message);
    return voltar(e instanceof ErroAgenda ? e.message : 'não deu para conectar — tente de novo');
  }
}

async function agendaAtivar(perfil, b) {
  const destino = destinoAtual();
  const c = await lerConexao(sb, destino);
  if (!c || c.ausente || !c.refresh_cifrado) throw new Recusa(409, 'conecte a conta Google primeiro');
  const ativo = !!b.ativo;
  await sb(`acomp_google_conexao?destino=eq.${encodeURIComponent(destino)}`, { method: 'PATCH', body: { ativo, atualizado_em: agora() } });
  await auditar({ canal: 'painel', ator: perfil.usuario, operacao: ativo ? 'agenda_ativar' : 'agenda_pausar', alvo: destino, resultado: 'ok' });
  return { ok: true, agenda: ativo ? await sincronizar({ sb, tempoMaxMs: 7000 }) : null };
}

async function agendaSincronizar(perfil) {
  const r = await sincronizar({ sb, tempoMaxMs: 7000 });
  return { ok: true, agenda: r };
}

/** Para de sincronizar e revoga o acesso. NÃO apaga o que já está no Google. */
async function agendaDesconectar(perfil) {
  const destino = destinoAtual();
  const c = await lerConexao(sb, destino);
  if (c?.refresh_cifrado) {
    try { await revogar(decifrar(c.refresh_cifrado)); } catch { /* já ilegível */ }
  }
  if (c && !c.ausente) {
    await sb(`acomp_google_conexao?destino=eq.${encodeURIComponent(destino)}`, {
      method: 'PATCH', body: { refresh_cifrado: null, ativo: false, status: 'desconectado', atualizado_em: agora() },
    });
  }
  await auditar({ canal: 'painel', ator: perfil.usuario, operacao: 'agenda_desconectar', alvo: destino, resultado: 'ok' });
  return { ok: true };
}

/** Cron diário da Vercel (plano Hobby: 1x por dia). Reconcilia tudo. */
function cronAutorizado(req) {
  const segredo = String(process.env.CRON_SECRET || '');
  if (segredo.length < 16) return false;
  const a = Buffer.from(String(req.headers?.authorization || ''));
  const b = Buffer.from(`Bearer ${segredo}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── despachante ─────────────────────────────────────────────────────────────

const ACOES = {
  // método, nível exigido, função
  eu:               ['GET',  'logado', (p) => ({ usuario: p.usuario, nome: p.nome, papel: p.papel })],
  processos:        ['GET',  'equipe', () => listarProcessos()],
  meus_processos:   ['GET',  'logado', meusProcessos],
  processo:         ['GET',  'logado', (p, b) => carregarProcesso(p, b.id)],
  equipe:           ['GET',  'equipe', () => listarEquipe()],
  modelos:          ['GET',  'equipe', () => ({ bancos: MODELOS.bancos, etapas: MODELOS.etapas })],
  agenda_equipe:    ['GET',  'equipe', () => agendaEquipe()],

  // agenda no Google (só administrador)
  agenda_google:              ['GET',  'admin', () => estadoAgenda({ sb })],
  agenda_google_previa:       ['GET',  'admin', () => previaAgenda({ sb }).then((eventos) => ({ eventos }))],
  agenda_google_conectar:     ['POST', 'admin', agendaConectar],
  agenda_google_ativar:       ['POST', 'admin', agendaAtivar],
  agenda_google_sincronizar:  ['POST', 'admin', agendaSincronizar],
  agenda_google_desconectar:  ['POST', 'admin', agendaDesconectar],

  // ficha de crédito: nível 'equipe', e o dono é conferido em exigirFicha()
  fichas:           ['GET',  'equipe', listarFichas],
  ficha:            ['GET',  'equipe', carregarFicha],
  bancos_credito:   ['GET',  'equipe', () => bancosCredito()],
  criar_ficha:      ['POST', 'equipe', criarFicha],
  salvar_ficha:     ['POST', 'equipe', salvarFicha],
  apagar_ficha:     ['POST', 'admin',  apagarFicha],
  salvar_bancos:    ['POST', 'admin',  salvarBancos],
  ficha_processo:   ['POST', 'equipe', fichaParaProcesso],

  // documentos do cliente (Drive + leitura por IA)
  verificar_drive:  ['GET',  'admin',  (_p, _q, req) => verificarDrive({ oidc: tokenOidcDe(req) })],   // só lê; não muda nada no Drive
  documentos:       ['GET',  'equipe', listarDocumentos],          // dono conferido em exigirFicha()
  consentimento_documentos: ['POST', 'equipe', registrarConsentimento],
  enviar_documento: ['POST', 'equipe', enviarDocumento],
  apagar_documento: ['POST', 'equipe', apagarDocumento],
  corrigir_documento: ['POST', 'equipe', corrigirDocumento],
  reprocessar_documento: ['POST', 'equipe', reprocessarDocumento],
  miniaturas:       ['GET',  'equipe', miniaturasDaFicha],
  marcar_aplicados: ['POST', 'equipe', marcarAplicados],
  gerar_kojin_shorui: ['POST', 'equipe', gerarKojinShorui],
  salvar_impresso:  ['POST', 'equipe', salvarImpresso],

  criar_processo:   ['POST', 'equipe', criarProcesso],
  editar_processo:  ['POST', 'equipe', editarProcesso],
  etapa:            ['POST', 'equipe', mexerEtapa],
  documento:        ['POST', 'logado', mexerDocumento],   // cliente só alterna "já tenho"
  nota:             ['POST', 'equipe', mexerNota],
  foto:             ['POST', 'equipe', subirFoto],
  simulacao:        ['POST', 'equipe', salvarSimulacao],
  apagar_processo:  ['POST', 'admin',  apagarProcesso],
  evento:           ['POST', 'equipe', mexerEvento],
  evento_equipe:    ['POST', 'equipe', mexerEventoEquipe],
  criar_acesso:     ['POST', 'equipe', criarAcessoCliente],
  criar_membro:     ['POST', 'admin',  criarMembroEquipe],
  redefinir_senha:  ['POST', 'equipe', redefinirSenha],
  ativo:            ['POST', 'equipe', definirAtivo],
  trocar_senha:     ['POST', 'logado', trocarPropriaSenha],
};

async function meusProcessos(perfil) {
  if (ehEquipe(perfil)) return [];
  const vinc = await sb(`acomp_processo_cliente?select=processo_id&user_id=eq.${perfil.user_id}`);
  if (!vinc.length) return [];
  return sb(`acomp_processo?select=id,cliente_nome,banco,arquivado&id=in.(${vinc.map((v) => v.processo_id).join(',')})&arquivado=eq.false`);
}

const NIVEL_OK = {
  logado: (p) => !!p,
  equipe: (p) => ehEquipe(p),
  admin: (p) => p?.papel === 'admin',
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  const corpo = typeof req.body === 'object' && req.body ? req.body : {};
  const params = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  const acao = req.method === 'GET' ? params.acao : corpo.acao;

  try {
    // POST precisa vir da própria página: JSON + cabeçalho próprio. Um
    // formulário de outro site não consegue mandar nenhum dos dois sem que o
    // navegador peça permissão antes (CORS) — permissão que nunca damos.
    if (req.method === 'POST') {
      const tipo = String(req.headers['content-type'] || '');
      if (!tipo.includes('application/json') || req.headers['x-painel'] !== '1') {
        throw new Recusa(403, 'requisição recusada');
      }
    }

    if (acao === 'login' && req.method === 'POST') {
      const r = await entrar(corpo.usuario, corpo.senha);
      if (!r.ok) {
        const msg = {
          credenciais: 'Usuário ou senha incorretos.',
          travado: 'Muitas tentativas. Aguarde 15 minutos e tente de novo.',
          inativo: 'Este acesso foi desativado. Fale com a Easy House.',
        }[r.motivo];
        return res.status(r.motivo === 'travado' ? 429 : 401).json({ erro: msg });
      }
      res.setHeader('Set-Cookie', emitirCookie(req, r.perfil.user_id));
      return res.status(200).json({ ok: true, papel: r.perfil.papel, nome: r.perfil.nome });
    }

    if (acao === 'logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', cookieApagado(req));
      return res.status(200).json({ ok: true });
    }

    // Cron da Vercel: sem sessão, com o segredo no cabeçalho.
    if (acao === 'cron_agenda' && req.method === 'GET') {
      if (!cronAutorizado(req)) throw new Recusa(401, 'cron não autorizado');
      const r = await sincronizar({ sb, tempoMaxMs: 8000 });
      await auditar({ canal: 'cron', ator: 'cron', operacao: 'agenda_sincronizar', alvo: destinoAtual(), resultado: 'ok', detalhes: r });
      return res.status(200).json({ ok: true, ...r });
    }

    // Volta do Google: é navegação do navegador, responde com redirecionamento.
    if (acao === 'agenda_google_retorno' && req.method === 'GET') {
      const perfil = await quemEsta(req);
      if (perfil?.papel !== 'admin') {
        res.setHeader('Location', '/acompanhamento#/equipe?agenda=erro&msg=' + encodeURIComponent('entre no painel como administrador e conecte de novo'));
        return res.status(302).end();
      }
      res.setHeader('Location', await agendaRetorno(perfil, params, req));
      return res.status(302).end();
    }

    const def = ACOES[acao];
    if (!def) throw new Recusa(404, 'ação desconhecida');
    const [metodo, nivel, fn] = def;
    if (req.method !== metodo) throw new Recusa(405, 'método não permitido');

    const perfil = await quemEsta(req);
    if (!perfil) {
      // sessão vencida ou conta desativada: limpa o cookie para a página voltar ao login
      res.setHeader('Set-Cookie', cookieApagado(req));
      throw new Recusa(401, 'sessão expirada — entre de novo');
    }
    if (!NIVEL_OK[nivel](perfil)) throw new Recusa(403, 'sem permissão');

    // req vai junto só para quem precisa do token OIDC da Vercel (Google Drive)
    const dados = await fn(perfil, req.method === 'GET' ? params : corpo, req);
    return res.status(200).json(dados ?? { ok: true });
  } catch (e) {
    if (e instanceof Recusa) return res.status(e.status).json({ erro: e.message, ...(e.extra || {}) });
    console.error('[painel]', acao, e);
    return res.status(500).json({ erro: 'Algo deu errado. Tente de novo em instantes.' });
  }
}
