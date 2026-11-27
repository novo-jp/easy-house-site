/* acompanhamento-documentos.js — aba "Documentos 書類" da ficha de crédito.
 *
 * Carregado pelo acompanhamento-credito.js na primeira vez que alguém abre a
 * aba (só a equipe). O corretor manda fotos/PDFs do cliente; o servidor lê
 * com a IA, dá o nome padrão e salva na pasta do cliente no Drive. Aqui:
 *   - checklist da lista oficial por pessoa (lib/documentos-checklist.mjs);
 *   - consentimento antes do primeiro envio;
 *   - preparo no navegador: foto até 1600 px, JPEG 0,85 (o que o navegador
 *     não abrir, como HEIC no Chrome, volta com explicação);
 *   - fila com até 3 envios ao mesmo tempo (o primeiro sozinho enquanto a
 *     pasta do cliente não existe, para perguntar uma vez só se já houver
 *     pasta com o mesmo nome);
 *   - lista com miniatura, nome no Drive, o que foi lido e as ações
 *     (corrigir, reprocessar, excluir).
 *
 * O que vem do banco entra por textContent (o h() do acompanhamento.js).
 * Nada daqui aplica dado na ficha — isso é a tela de revisão (etapa 5).
 */

import * as K from '/lib/documentos-checklist.mjs';
import * as R from '/lib/documentos-revisao.mjs';
import * as A from '/lib/documentos-alertas.mjs';
import * as L from '/lib/acompanhamento-credito.mjs?v=2';

let h, get, post, avisar, acao, abrirDialogo, dlg, fmtDataHora, aplicarNaFicha, quemSou, gravarAntes;

const CONSENTIMENTO = 'O cliente autorizou o uso dos documentos para análise de financiamento, incluindo leitura por IA da '
  + 'Anthropic nos Estados Unidos e armazenamento no Google Drive da EASY HOUSE.';

const MAX_ENTRADA = 10 * 1024 * 1024;   // o que o corretor pode escolher
const MAX_ENVIO = 3_000_000;            // o que o servidor aceita (já preparado)
const TENTATIVAS_FOTO = [[1600, 0.85], [1600, 0.7], [1280, 0.7], [1024, 0.65]];
const PARALELO = 3;

const ROTULO_STATUS = {
  processando: ['Processando…', 'proc'], extraido: ['Lido', 'ok'], aplicado: ['Aplicado na ficha', 'ok'],
  erro: ['Erro', 'erro'], bloqueado: ['Descartado — マイナンバー', 'erro'],
};
const ICONE_CK = { ok: '✅', falta: '⚠️', na: '—', opcional: '—', indefinido: '❓' };
const TEXTO_CK = { ok: 'recebido', falta: 'faltando', na: 'não se aplica', opcional: 'opcional', indefinido: 'depende da admissão' };
const IENES = new Set(['salario_base', 'salario_hora', 'renda_gensen', 'total_bruto', 'transporte', 'descontos', 'liquido',
  'valor_original', 'parcela', 'saldo']);
const SEGURO = { kyokai: '協会けんぽ', kumiai: '組合健保', kokuho: '国民健康保険', outro: 'Outro' };
const CONFIANCA = { alta: 'alta', media: 'média', baixa: 'baixa' };
const nomePessoa = (sigla, f) => (sigla === 'CO'
  ? `Co-devedor${f?.codevedor?.nome ? ` — ${f.codevedor.nome}` : ''}`
  : `Requerente${f?.ficha?.nome ? ` — ${f.ficha.nome}` : ''}`);

/** Recebe do acompanhamento-credito.js o que o painel já tem. */
export function iniciar(ctx) {
  ({ h, get, post, avisar, acao, abrirDialogo, dlg, fmtDataHora, aplicarNaFicha, quemSou, gravarAntes } = ctx);
}

// ── estado por ficha ─────────────────────────────────────────────────────────
//
// Cada ficha aberta guarda o seu estado aqui, inclusive a fila: trocar de aba
// (ou de ficha) no meio de um envio não perde nada, e o envio de uma ficha
// nunca escreve na tela de outra.

const fichas = new Map();

function estadoDa(id) {
  let E = fichas.get(id);
  if (!E) {
    E = {
      id, ficha: () => null, raiz: null, dados: null, erroCarga: null, carregando: null,
      minis: {}, previas: new Map(), locais: new Map(), abertos: new Set(),
      fila: [], ativos: 0, pausada: false, decisaoPasta: null, preparo: Promise.resolve(),
      pessoa: 'REQ', seq: 0, mudou: 0, modo: 'lista', rev: null,
      pdfs: {},   // PDFs gerados nesta sessão: { kojin, ficha, sim } → { link, nome, em, paginas, fora }
      // bônus e meses escolhidos na revisão: valem até fechar a página
      opcRenda: { REQ: { incluirBonus: [], descartar: [] }, CO: { incluirBonus: [], descartar: [] } },
    };
    fichas.set(id, E);
    // memória: guarda só as últimas fichas abertas (as fotos preparadas pesam)
    for (const [k, v] of fichas) {
      if (fichas.size <= 6) break;
      if (k !== id && !v.fila.length) { liberarPrevias(v); fichas.delete(k); }
    }
  }
  return E;
}

function liberarPrevias(E) {
  for (const url of E.previas.values()) URL.revokeObjectURL(url);
  for (const j of E.fila) if (j.previa) URL.revokeObjectURL(j.previa);
  E.previas.clear();
}

/**
 * O corpo da aba. `f` é a ficha aberta (S.f do acompanhamento-credito.js):
 * a checklist lê dela carteira, admissão e o co-devedor ativo.
 */
export function aba(f) {
  const E = estadoDa(f.id);
  E.ficha = () => f;
  E.raiz ||= h('div', { class: 'pilha doc-aba' });
  if (!E.dados && !E.carregando) carregar(E);
  else if (E.dados && !E.fila.length && !E.carregando) carregar(E, { silencioso: true });   // vê o que outro mandou
  pintar(E);
  return E.raiz;
}

async function carregar(E, { silencioso = false } = {}) {
  const antes = E.mudou;
  E.carregando = (async () => {
    try {
      const d = await get('documentos', { ficha_id: E.id });
      // algo mudou aqui enquanto a lista vinha (envio, exclusão): fica o daqui
      if (!E.dados || E.mudou === antes) { E.dados = d; E.erroCarga = null; }
    } catch (e) {
      if (!silencioso || !E.dados) E.erroCarga = e.message;
    } finally {
      E.carregando = null;
      pintar(E);
    }
    if (E.dados && E.dados.arquivos.some((a) => a.drive_file_id && !(a.id in E.minis))) carregarMiniaturas(E);
  })();
  return E.carregando;
}

async function carregarMiniaturas(E) {
  try {
    const r = await get('miniaturas', { ficha_id: E.id });
    Object.assign(E.minis, r.miniaturas || {});
    pintar(E);
  } catch { /* sem miniatura: fica o ícone */ }
}

// ── desenho ──────────────────────────────────────────────────────────────────

function pintar(E) {
  if (!E.raiz) return;
  const f = E.ficha();
  if (!f) return;
  if (E.erroCarga && !E.dados) {
    E.raiz.replaceChildren(h('section', { class: 'cartao' },
      h('h2', { class: 'cred-h' }, 'Documentos', h('small', { class: 'cred-jp' }, '書類')),
      h('p', { class: 'cred-alerta cred-alerta--erro' }, E.erroCarga),
      h('button', { class: 'btn btn--mini', type: 'button', onclick: () => { E.erroCarga = null; carregar(E); pintar(E); } }, 'Tentar de novo')));
    return;
  }
  if (!E.dados) {
    E.raiz.replaceChildren(h('section', { class: 'cartao' }, h('p', { class: 'mudo' }, 'Carregando os documentos…')));
    return;
  }
  if (E.modo === 'revisao') { E.raiz.replaceChildren(...telaRevisao(E, f)); return; }
  // replaceChildren escreve null como o texto "null": cartão vazio sai da lista.
  E.raiz.replaceChildren(...[cartaoChecklist(E, f), cartaoAlertas(E, f), cartaoPropostas(E, f), cartaoEnvio(E, f), cartaoArquivos(E, f),
    cartaoPdfs(E, f)].filter(Boolean));
}

function cartaoChecklist(E, f) {
  const pessoas = K.checklistDaFicha(E.dados.arquivos, f);
  const pasta = E.dados.pasta;
  return h('section', { class: 'cartao' },
    h('div', { class: 'doc-topo' },
      h('h2', { class: 'cred-h', style: 'margin:0' }, 'Lista oficial', h('small', { class: 'cred-jp' }, '必要書類')),
      pasta
        ? h('a', { class: 'btn btn--mini', href: pasta.link, target: '_blank', rel: 'noopener' }, `Abrir pasta no Drive ↗`)
        : h('span', { class: 'mudo pequeno' }, 'A pasta do cliente no Drive nasce no primeiro envio.')),
    pasta ? h('p', { class: 'mudo pequeno', style: 'margin:6px 0 0' }, `Pasta: ${pasta.nome}`) : null,
    h('div', { class: 'doc-ck-grade' }, pessoas.map((p) => h('div', {},
      h('h3', { class: 'doc-ck-pessoa' }, nomePessoa(p.pessoa, f),
        h('small', {}, p.faltam ? `${p.faltam} faltando` : 'nada faltando')),
      h('ul', { class: 'doc-ck-lista' }, p.itens.map((i) => h('li', { class: `doc-ck doc-ck--${i.status}` },
        h('span', { class: 'doc-ck__ic', 'aria-hidden': 'true' }, ICONE_CK[i.status]),
        h('span', { class: 'doc-ck__rot' }, i.rotulo, h('span', { class: 'doc-sr' }, ` — ${TEXTO_CK[i.status]}`)),
        i.nota ? h('span', { class: 'doc-ck__nota' }, i.nota) : null)))))),
    f.codevedor?.ativo ? null
      : h('p', { class: 'mudo pequeno', style: 'margin:12px 0 0' }, 'Co-devedor: ative na aba Co-devedor para ver a lista dele.'),
    h('div', { class: 'doc-cobranca' }, botaoCobranca(E, f)));
}

// ── alertas e cobrança ───────────────────────────────────────────────────────
//
// Os dois saem de lib/documentos-alertas.mjs. Alertas: o que a leitura
// mostrou e o banco vai olhar. Cobrança: texto para o WhatsApp do cliente
// com o que falta; o corretor confere e ajusta antes de mandar.

function cartaoAlertas(E, f) {
  const pessoas = A.alertasDaFicha(E.dados.arquivos, f, { opcoesPorPessoa: E.opcRenda }).filter((p) => p.alertas.length);
  if (!pessoas.length) return null;
  const comCo = !!f.codevedor?.ativo;
  return h('section', { class: 'cartao' },
    h('h2', { class: 'cred-h' }, 'Alertas da leitura', h('small', { class: 'cred-jp' }, '注意事項')),
    pessoas.map((p) => h('div', { class: 'doc-alertas' },
      comCo ? h('h3', { class: 'doc-ck-pessoa', style: 'margin:0' }, nomePessoa(p.pessoa, f)) : null,
      p.alertas.map((a) => h('div', { class: `cred-alerta cred-alerta--${a.tipo}` },
        h('span', {}, a.texto),
        a.origens.length ? h('span', { class: 'doc-alerta__docs' }, a.origens.map((o) => linkDoc(E, o))) : null)))));
}

function botaoCobranca(E, f) {
  const eu = quemSou?.();
  const texto = A.mensagemCobranca(E.dados.arquivos, f, { assinatura: eu?.nome ? `${eu.nome} — EASY HOUSE` : 'EASY HOUSE' });
  const b = h('button', { class: 'btn btn--mini', type: 'button', disabled: !texto }, 'Copiar mensagem de cobrança');
  b.onclick = () => dialogoCobranca(texto);
  return [b, h('span', { class: 'mudo pequeno' }, texto
    ? 'Texto para o WhatsApp do cliente com o que falta. Você confere antes de mandar.'
    : 'Nada faltando da lista oficial.')];
}

/** Copia já no clique e mostra o texto para conferir; editou, copia de novo. */
function dialogoCobranca(texto) {
  const area = h('textarea', { class: 'doc-cobranca__texto', rows: 14, 'aria-label': 'Mensagem de cobrança', spellcheck: 'false' });
  area.value = texto;
  const situacao = h('p', { class: 'mudo pequeno', role: 'status', style: 'margin:8px 0 0' });
  const copiar = h('button', { class: 'btn btn--ouro', type: 'button' }, 'Copiar');
  const fazer = async () => {
    let ok = false;
    try { await navigator.clipboard.writeText(area.value); ok = true; } catch { /* sem permissão: tenta o jeito antigo */ }
    area.focus();
    area.select();
    if (!ok) { try { ok = document.execCommand('copy'); } catch { ok = false; } }
    if (ok) {
      area.setSelectionRange(0, 0);
      area.scrollTop = 0;
      situacao.textContent = 'Copiada ✓ — cole no WhatsApp do cliente.';
      copiar.textContent = 'Copiar de novo';
    } else {
      situacao.textContent = 'Não consegui copiar sozinho: o texto está selecionado — use Copiar do sistema (ou Ctrl+C).';
    }
  };
  copiar.onclick = fazer;
  abrirDialogo(h('div', { class: 'doc-cobranca__dlg' },
    h('h2', {}, 'Mensagem de cobrança'),
    h('p', { class: 'mudo pequeno', style: 'margin:0 0 10px' },
      'Vai só o que falta da lista oficial e o que precisa ser trocado (在留カード vencendo, 源泉徴収票 velho). Ajuste o que quiser.'),
    area, situacao,
    h('div', { class: 'dlg__btns' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Fechar'), copiar)));
  fazer();
}

function cartaoEnvio(E, f) {
  const consentiu = !!E.dados.consentimento;
  const partes = [h('h2', { class: 'cred-h' }, 'Enviar documentos', h('small', { class: 'cred-jp' }, 'アップロード'))];

  if (!consentiu) {
    const marca = h('input', { type: 'checkbox' });
    const registrar = h('button', { class: 'btn btn--ouro btn--mini', type: 'button', disabled: true }, 'Registrar e liberar o envio');
    marca.onchange = () => { registrar.disabled = !marca.checked; };
    registrar.onclick = () => acao(registrar, async () => {
      const r = await post('consentimento_documentos', { ficha_id: E.id, aceito: true });
      E.dados.consentimento = r.consentimento;
      pintar(E);
    });
    partes.push(h('div', { class: 'doc-consent' },
      h('label', { class: 'doc-consent__linha' }, marca, h('span', {}, CONSENTIMENTO)),
      h('p', { class: 'mudo pequeno', style: 'margin:0' }, 'Fica registrado quem marcou e quando. Sem isso, nada é enviado.'),
      registrar));
  } else {
    partes.push(h('p', { class: 'mudo pequeno', style: 'margin:0 0 12px' },
      `Consentimento do cliente registrado em ${fmtDataHora(E.dados.consentimento.em)}.`));
  }

  // de quem são os arquivos que vão agora
  const temCo = !!f.codevedor?.ativo;
  if (!temCo) E.pessoa = 'REQ';
  const escolha = (sigla) => h('label', { class: 'doc-pessoa__op' },
    h('input', { type: 'radio', name: `doc-pessoa-${E.id}`, value: sigla, checked: E.pessoa === sigla,
      onchange: () => { E.pessoa = sigla; } }),
    h('span', {}, nomePessoa(sigla, f)));
  partes.push(h('fieldset', { class: 'doc-pessoa', disabled: !consentiu },
    h('legend', {}, 'Os próximos arquivos são de'),
    escolha('REQ'), temCo ? escolha('CO') : null));

  const escolher = h('input', { type: 'file', accept: 'image/*,application/pdf', multiple: true, hidden: true });
  const camera = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  for (const inp of [escolher, camera]) {
    inp.onchange = () => { adicionar(E, [...inp.files]); inp.value = ''; };
  }
  const zona = h('div', { class: 'doc-zona', 'aria-disabled': consentiu ? 'false' : 'true' },
    h('p', { style: 'margin:0' }, h('strong', {}, 'Arraste fotos ou PDFs para cá'), h('br', {}),
      h('span', { class: 'mudo pequeno' }, 'ou escolha abaixo — vários de uma vez; até 10 MB cada (PDF até 3 MB)')),
    h('div', { class: 'doc-zona__btns' },
      h('button', { class: 'btn btn--ouro', type: 'button', disabled: !consentiu, onclick: () => escolher.click() }, 'Escolher arquivos'),
      h('button', { class: 'btn doc-so-celular', type: 'button', disabled: !consentiu, onclick: () => camera.click() }, '📷 Tirar foto')),
    escolher, camera);
  if (consentiu) {
    zona.ondragover = (ev) => { ev.preventDefault(); zona.classList.add('sobre'); };
    zona.ondragleave = () => zona.classList.remove('sobre');
    zona.ondrop = (ev) => { ev.preventDefault(); zona.classList.remove('sobre'); adicionar(E, [...(ev.dataTransfer?.files || [])]); };
  }
  partes.push(zona);
  partes.push(h('p', { class: 'mudo pequeno', style: 'margin:10px 0 0' },
    'マイナンバー: se aparecer no arquivo, ele é descartado e não vai para o Drive — peça ao cliente para cobrir o número.'));

  if (E.fila.length) partes.push(listaFila(E));
  return h('section', { class: 'cartao' }, partes);
}

function listaFila(E) {
  const feitos = E.fila.filter((j) => j.estado === 'erro').length;
  const andando = E.fila.length - feitos;
  const ESTADO = {
    preparando: 'Preparando a imagem…', fila: 'Na fila', enviando: 'Enviando e lendo com IA (10–20 s)…',
    pasta: 'Aguardando a decisão sobre a pasta', erro: '',
  };
  return h('div', { class: 'doc-fila-caixa' },
    h('p', { class: 'pequeno', role: 'status', style: 'margin:14px 0 6px;font-weight:600' },
      andando ? `Enviando: ${andando} arquivo${andando > 1 ? 's' : ''} em andamento` : 'Envios com problema'),
    h('ul', { class: 'doc-fila' }, E.fila.map((j) => h('li', { class: `doc-fila__item${j.estado === 'erro' ? ' erro' : ''}` },
      miniatura(j.previa, j.mime),
      h('div', {},
        h('div', { class: 'doc-arq__nome' }, j.nome),
        h('div', { class: 'mudo pequeno' }, `${j.pessoa === 'CO' ? 'Co-devedor' : 'Requerente'} · `,
          j.estado === 'erro' ? h('span', { class: 'doc-erro' }, j.msg) : ESTADO[j.estado])),
      j.estado === 'erro'
        ? h('div', { class: 'doc-arq__acoes', style: 'margin:0' },
          j.base64 ? h('button', { class: 'btn btn--mini', type: 'button', onclick: () => { j.estado = 'fila'; j.msg = ''; bombear(E); pintar(E); } }, 'Tentar de novo') : null,
          h('button', { class: 'btn btn--mini', type: 'button', onclick: () => tirarDaFila(E, j) }, 'Remover'))
        : h('span', { class: 'doc-giro', 'aria-hidden': 'true' })))));
}

function miniatura(src, mime) {
  const icone = () => h('span', { class: 'doc-mini doc-mini--icone', 'aria-hidden': 'true' }, mime === 'application/pdf' ? 'PDF' : '🖼');
  if (!src) return icone();
  // miniatura que não abre (o Drive ainda gerando, por exemplo): fica o ícone
  return h('img', { class: 'doc-mini', src, alt: '', loading: 'lazy', onerror: (ev) => ev.target.replaceWith(icone()) });
}

function cartaoArquivos(E, f) {
  const arquivos = [...E.dados.arquivos].sort((a, b) =>
    (a.pessoa === b.pessoa ? 0 : a.pessoa === 'REQ' ? -1 : 1)
    || String(K.CODIGOS[a.codigo] || '98').localeCompare(String(K.CODIGOS[b.codigo] || '98'))
    || String(a.detalhe || '').localeCompare(String(b.detalhe || ''))
    || String(a.criado_em).localeCompare(String(b.criado_em)));
  const grupos = ['REQ', 'CO'].map((p) => [p, arquivos.filter((a) => a.pessoa === p)]).filter(([, l]) => l.length);
  return h('section', { class: 'cartao' },
    h('h2', { class: 'cred-h' }, 'Arquivos', h('small', { class: 'cred-jp' }, `${arquivos.length} no total`)),
    grupos.length ? grupos.map(([p, lista]) => h('div', { class: 'doc-grupo' },
      h('h3', { class: 'doc-ck-pessoa' }, nomePessoa(p, f)),
      lista.map((a) => linhaArquivo(E, f, a))))
      : h('p', { class: 'mudo', style: 'margin:0' }, 'Nenhum arquivo ainda.'));
}

function valorLido(campo, valor) {
  if (valor === null || valor === undefined || valor === '') return '—';
  if (IENES.has(campo) && typeof valor === 'number') return `¥${valor.toLocaleString('ja-JP')}`;
  if (campo === 'tipo_seguro') return SEGURO[valor] || valor;
  if (campo === 'contrato_tipo') return (L.CONTRATOS.find((c) => c[0] === valor) || [valor, valor])[1];
  if (campo === 'permanente') return (L.PERMANENTE.find((c) => c[0] === valor) || [valor, valor])[1];
  if (campo === 'tipo_pagamento') return valor === 'bonus' ? 'Bônus (賞与)' : 'Salário';
  if (campo === 'carteira') return valor === 'sim' ? 'Sim' : 'Não';
  if (campo === 'gensen_nyusha') return valor ? `Sim — ${valor}` : '—';
  return String(valor);
}

function linhaArquivo(E, f, a) {
  const [rotulo, tom] = ROTULO_STATUS[a.status] || [a.status, 'proc'];
  const ex = a.extracao || {};
  const campos = Object.entries(ex.campos || {});
  const parado = a.status === 'processando' && Date.now() - Date.parse(a.atualizado_em || a.criado_em) > 5 * 60_000;
  const previa = E.minis[a.id] || E.previas.get(a.id) || null;

  // sugestão de pessoa: o nome lido bate com a outra pessoa da ficha
  const sugerida = a.drive_file_id ? K.pessoaSugerida(ex.pessoa_nome_lido, f.ficha, f.codevedor) : null;
  let sugestao = null;
  if (sugerida && sugerida !== a.pessoa) {
    const mover = h('button', { class: 'btn btn--mini', type: 'button' }, `Mover para ${sugerida === 'CO' ? 'o co-devedor' : 'o requerente'}`);
    mover.onclick = () => acao(mover, async () => {
      const r = await post('corrigir_documento', { id: a.id, pessoa: sugerida });
      trocarLinha(E, r.arquivo); pintar(E);
    });
    sugestao = h('div', { class: 'cred-alerta cred-alerta--aviso doc-sugestao' },
      h('span', {}, `O nome lido (${ex.pessoa_nome_lido}) parece ser ${sugerida === 'CO' ? 'do co-devedor' : 'do requerente'}.`), mover);
  }

  const acoes = [];
  if (a.link) acoes.push(h('a', { class: 'btn btn--mini', href: a.link, target: '_blank', rel: 'noopener' }, 'Abrir no Drive ↗'));
  if (a.drive_file_id) {
    acoes.push(h('button', { class: 'btn btn--mini', type: 'button', onclick: () => dialogoCorrigir(E, f, a) }, 'Corrigir'));
    const reler = h('button', { class: 'btn btn--mini', type: 'button' }, 'Reprocessar');
    reler.onclick = () => acao(reler, async () => {
      reler.textContent = 'Lendo de novo…';
      const r = await post('reprocessar_documento', { id: a.id });
      trocarLinha(E, r.arquivo);
      if (r.arquivo.status === 'bloqueado') avisar('A マイナンバー apareceu na releitura: o arquivo foi para a lixeira do Drive.');
      pintar(E);
    });
    acoes.push(reler);
  } else if (E.locais.has(a.id) && a.status !== 'bloqueado') {
    acoes.push(h('button', { class: 'btn btn--mini', type: 'button', onclick: () => reenviar(E, a) }, 'Enviar de novo'));
  }
  acoes.push(h('button', { class: 'btn btn--mini btn--perigo', type: 'button', onclick: () => dialogoExcluir(E, a) }, 'Excluir'));

  const detalhes = campos.length ? h('details', {
    class: 'doc-lido', open: E.abertos.has(a.id),
    ontoggle: (ev) => { if (ev.target.open) E.abertos.add(a.id); else E.abertos.delete(a.id); },
  },
  h('summary', {}, `O que foi lido (${campos.length})`),
  h('div', { class: 'cred-rolagem' }, h('table', { class: 'cred-tabela doc-lido__tabela' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Campo'), h('th', {}, 'Valor'), h('th', {}, 'Confiança'))),
    h('tbody', {}, campos.map(([k, c]) => h('tr', {},
      h('td', {}, K.ROTULOS[k] || k),
      h('td', { class: 'doc-lido__valor' }, valorLido(k, c?.valor),
        c?.trecho_origem ? h('small', { class: 'cred-pt' }, c.trecho_origem) : null),
      h('td', {}, h('span', { class: `doc-conf doc-conf--${c?.confianca || 'baixa'}` }, CONFIANCA[c?.confianca] || 'baixa')))))))) : null;

  let semNome = 'não salvo no Drive';
  if (a.status === 'processando') semNome = 'em leitura';
  return h('article', { class: 'doc-arq' },
    miniatura(previa, a.mime),
    h('div', { class: 'doc-arq__corpo' },
      h('div', { class: 'doc-arq__linha' },
        h('span', { class: 'doc-arq__nome' }, a.nome_arquivo || `(${semNome})`),
        h('span', { class: `doc-selo doc-selo--${parado ? 'erro' : tom}` }, parado ? 'Parado — exclua e mande de novo' : rotulo)),
      h('div', { class: 'mudo pequeno' }, `${K.TIPOS[a.codigo] || a.codigo || '—'}${a.detalhe ? ` · ${a.detalhe}` : ''}`,
        ex.corrigido ? ' · corrigido pelo corretor' : '', ` · ${fmtDataHora(a.criado_em)}`),
      ex.resumo ? h('p', { class: 'doc-arq__resumo' }, ex.resumo) : null,
      a.erro ? h('p', { class: 'cred-alerta cred-alerta--erro doc-arq__aviso' }, a.erro) : null,
      (ex.avisos || []).length ? h('ul', { class: 'doc-avisos' }, ex.avisos.map((t) => h('li', {}, t))) : null,
      sugestao,
      detalhes,
      h('div', { class: 'doc-arq__acoes' }, acoes)));
}

function trocarLinha(E, linha) {
  E.mudou += 1;
  const i = E.dados.arquivos.findIndex((x) => x.id === linha.id);
  if (i >= 0) E.dados.arquivos[i] = linha; else E.dados.arquivos.push(linha);
}

// ── revisão e aplicação na ficha ─────────────────────────────────────────────
//
// A proposta sai de lib/documentos-revisao.mjs. Aqui: a tabela campo | na
// ficha | proposto | confiança | documento, as escolhas do corretor, o
// cálculo da renda aberto e o botão que aplica pelo salvamento da ficha.

/** Chamada no alto da aba: quantas propostas há e o botão para revisar. */
function cartaoPropostas(E, f) {
  const lidos = E.dados.arquivos.filter((a) => ['extraido', 'aplicado'].includes(a.status));
  if (!lidos.length) return null;
  const n = R.contarPropostas(R.propostasDaFicha(E.dados.arquivos, f, { opcoesPorPessoa: E.opcRenda }));
  const coInativo = !f.codevedor?.ativo && lidos.some((a) => a.pessoa === 'CO');
  let texto = 'Nada novo para a ficha: o que foi lido já está nela.';
  if (n.total) {
    texto = [n.novas ? `${n.novas} pronta${n.novas > 1 ? 's' : ''} para aplicar` : null,
      n.revisar ? `${n.revisar} para conferir` : null].filter(Boolean).join(' · ');
  }
  return h('section', { class: 'cartao doc-chamada' },
    h('div', {},
      h('h2', { class: 'cred-h', style: 'margin:0 0 4px' }, 'Propostas para a ficha', h('small', { class: 'cred-jp' }, '読み取り結果の反映')),
      h('p', { class: 'mudo pequeno', style: 'margin:0' }, texto),
      coInativo ? h('p', { class: 'cred-alerta cred-alerta--aviso', style: 'margin-top:8px' },
        'Há documentos do co-devedor, mas ele não está ativo na aba Co-devedor: ative para revisar os dados dele.') : null),
    h('button', { class: `btn ${n.total ? 'btn--ouro' : ''}`, type: 'button', onclick: () => abrirRevisao(E) }, 'Revisar e aplicar'));
}

function abrirRevisao(E) {
  E.modo = 'revisao';
  E.rev = { opc: E.opcRenda, escolhas: new Map(), propostas: [] };
  recalcular(E);
  pintar(E);
  E.raiz.scrollIntoView({ block: 'start' });
}

function fecharRevisao(E) {
  E.modo = 'lista';
  E.rev = null;
  pintar(E);
}

/** Refaz a proposta (bônus/mês mudaram) e devolve as escolhas já feitas. */
function recalcular(E) {
  const f = E.ficha();
  E.rev.propostas = R.propostasDaFicha(E.dados.arquivos, f, { opcoesPorPessoa: E.rev.opc });
  for (const p of E.rev.propostas) {
    for (const l of [...p.linhas, ...(p.renda.linha ? [p.renda.linha] : []), ...p.emprestimos]) {
      const salvo = E.rev.escolhas.get(`${p.pessoa}:${l.k}`);
      if (!salvo) continue;
      l.marcado = salvo.marcado;
      if ('escolha' in salvo && salvo.escolha !== undefined && l.opcoes?.[salvo.escolha]) l.escolha = salvo.escolha;
    }
  }
}

const guardar = (E, p, l) => E.rev.escolhas.set(`${p.pessoa}:${l.k}`, { marcado: l.marcado, escolha: l.escolha });

function valorFicha(campo, v) {
  if (v === null || v === undefined || v === '') return '—';
  if (campo === 'renda_anual' && typeof v === 'object') {
    const base = (L.BASE_RENDA.find((b) => b[0] === v.renda_obs) || [null, ''])[1];
    return `¥${Number(v.renda_anual).toLocaleString('ja-JP')}${base && v.renda_obs ? ` · ${base}` : ''}`;
  }
  if (campo === 'permanente') return (L.PERMANENTE.find((c) => c[0] === v) || [v, v])[1];
  if (campo === 'contrato_tipo') return (L.CONTRATOS.find((c) => c[0] === v) || [v, v])[1];
  if (campo === 'carteira') return (L.SIM_NAO.find((c) => c[0] === v) || [v, v])[1];
  return String(v);
}

function linkDoc(E, o) {
  const a = E.dados.arquivos.find((x) => x.id === o.id);
  const nome = o.nome_arquivo || K.TIPOS[o.codigo] || 'documento';
  return a?.link ? h('a', { href: a.link, target: '_blank', rel: 'noopener', class: 'doc-rev__doc', title: nome }, nome)
    : h('span', { class: 'doc-rev__doc', title: nome }, nome);
}

const selo = (c) => h('span', { class: `doc-conf doc-conf--${c}` }, CONFIANCA[c] || c);

function contarMarcados(E) {
  let n = 0;
  for (const p of E.rev.propostas) {
    for (const l of p.linhas) if (l.marcado && l.escolha !== null && l.estado !== 'igual') n += 1;
    if (p.renda.linha?.marcado && p.renda.linha.estado !== 'igual') n += 1;
    for (const e of p.emprestimos) if (e.marcado) n += 1;
  }
  return n;
}

function telaRevisao(E, f) {
  const botao = h('button', { class: 'btn btn--ouro', type: 'button' });
  const atualizarBotao = () => {
    const n = contarMarcados(E);
    botao.textContent = n ? `Aplicar ${n} na ficha` : 'Nada marcado';
    botao.disabled = !n;
  };
  botao.onclick = () => aplicar(E, botao);
  const topo = h('section', { class: 'cartao' },
    h('button', { class: 'link doc-voltar', type: 'button', onclick: () => fecharRevisao(E) }, '← Voltar aos arquivos'),
    h('h2', { class: 'cred-h', style: 'margin:8px 0 6px' }, 'Revisar e aplicar na ficha', h('small', { class: 'cred-jp' }, '確認・反映')),
    h('p', { class: 'mudo pequeno', style: 'margin:0' },
      'Nada vai para a ficha sem você clicar em Aplicar. Já vem marcado só o campo vazio na ficha com leitura de confiança alta. ',
      h('span', { class: 'doc-rev__amostra' }, 'Amarelo'),
      ' = confira: a ficha já tem outro valor, a leitura é incerta ou os documentos discordam.'));

  const secoes = E.rev.propostas.map((p) => secaoPessoa(E, f, p, atualizarBotao));
  const rodape = h('div', { class: 'doc-rev__rodape' },
    h('button', { class: 'btn', type: 'button', onclick: () => fecharRevisao(E) }, 'Cancelar'), botao);
  atualizarBotao();
  return [topo, ...secoes, rodape];
}

function secaoPessoa(E, f, p, atualizarBotao) {
  const pendentes = p.linhas.filter((l) => l.estado !== 'igual');
  const iguais = p.linhas.filter((l) => l.estado === 'igual');
  const renda = p.renda.linha;
  if (renda && renda.estado === 'igual') iguais.push(renda);
  const linhasTabela = [...pendentes, ...(renda && renda.estado !== 'igual' ? [renda] : [])];

  const tabela = linhasTabela.length ? h('div', { class: 'doc-rev__rolagem' }, h('table', { class: 'doc-rev' },
    h('thead', {}, h('tr', {}, h('th', { class: 'doc-rev__ck' }, h('span', { class: 'doc-sr' }, 'Aplicar')),
      h('th', {}, 'Campo'), h('th', {}, 'Na ficha'), h('th', {}, 'Proposto'), h('th', {}, 'Confiança'), h('th', {}, 'Documento'))),
    h('tbody', {}, linhasTabela.map((l) => linhaRevisao(E, p, l, atualizarBotao)))))
    : h('p', { class: 'mudo pequeno', style: 'margin:0' }, 'Nenhum campo novo ou diferente para esta pessoa.');

  return h('section', { class: 'cartao' },
    h('h3', { class: 'doc-ck-pessoa', style: 'margin-top:0' }, nomePessoa(p.pessoa, f), p.haken ? h('small', {}, '派遣') : null),
    tabela,
    blocoRenda(E, p),
    blocoEmprestimos(E, p, atualizarBotao),
    iguais.length ? h('details', { class: 'doc-lido', style: 'margin-top:12px' },
      h('summary', {}, `Já iguais na ficha (${iguais.length})`),
      h('ul', { class: 'doc-rev__iguais' }, iguais.map((l) => h('li', {},
        h('span', {}, l.rotulo[0], l.nota ? h('small', { class: 'doc-rev__nota' }, l.nota) : null),
        h('strong', {}, valorFicha(l.campo, l.atual ?? l.opcoes[l.escolha ?? 0].valor)))))) : null);
}

function linhaRevisao(E, p, l, atualizarBotao) {
  const conflito = l.estado === 'conflito';
  const ck = h('input', { type: 'checkbox', checked: l.marcado, disabled: conflito && l.escolha === null,
    'aria-label': `Aplicar ${l.rotulo[0]}` });
  ck.onchange = () => { l.marcado = ck.checked; guardar(E, p, l); atualizarBotao(); };

  let proposto;
  if (conflito) {
    proposto = h('div', { class: 'doc-rev__opcoes' }, h('span', { class: 'doc-rev__nota' }, 'Os documentos discordam — escolha:'),
      l.opcoes.map((o, i) => h('label', { class: 'doc-rev__opcao' },
        h('input', { type: 'radio', name: `rev-${E.id}-${p.pessoa}-${l.k}`, checked: l.escolha === i,
          onchange: () => {
            l.escolha = i; l.marcado = true; ck.disabled = false; ck.checked = true; guardar(E, p, l);
            acoplarCep(E, p, l, o);
            atualizarBotao();
          } }),
        h('span', {}, h('strong', {}, valorFicha(l.campo, o.valor)), ' ', selo(o.confianca), h('br', {}),
          h('small', {}, o.origens.map((x) => K.TIPOS[x.codigo] || x.codigo).join(', '))))));
  } else {
    const o = l.opcoes[0];
    proposto = h('div', {}, h('strong', {}, valorFicha(l.campo, o.valor)),
      o.trecho ? h('small', { class: 'cred-pt' }, o.trecho) : null);
  }
  const origens = conflito ? l.opcoes.flatMap((o) => o.origens) : l.opcoes[0].origens;
  return h('tr', { class: `doc-rev__linha${l.destaque ? ' doc-rev--destaque' : ''}` },
    h('td', { class: 'doc-rev__ck' }, ck),
    h('td', { 'data-rotulo': 'Campo' }, h('span', { class: 'doc-rev__campo' }, l.rotulo[0]), h('small', { class: 'cred-jp' }, l.rotulo[1]),
      l.nota ? h('small', { class: 'doc-rev__nota' }, l.nota) : null),
    h('td', { 'data-rotulo': 'Na ficha', class: l.atual === null ? 'mudo' : '' },
      l.atual === null ? 'vazio' : valorFicha(l.campo, l.atual)),
    h('td', { 'data-rotulo': 'Proposto' }, proposto),
    h('td', { 'data-rotulo': 'Confiança' }, conflito ? '—' : selo(l.opcoes[0].confianca)),
    h('td', { 'data-rotulo': 'Documento' }, origens.map((o) => linkDoc(E, o))));
}

/** Escolheu o endereço de um documento: o CEP vem do mesmo, se ele tiver. */
function acoplarCep(E, p, l, opcao) {
  if (l.campo !== 'endereco') return;
  const cep = p.linhas.find((x) => x.campo === 'cep' && x.estado === 'conflito');
  if (!cep) return;
  const codigos = new Set(opcao.origens.map((o) => o.codigo));
  const i = cep.opcoes.findIndex((o) => o.origens.some((x) => codigos.has(x.codigo)));
  if (i < 0) return;
  cep.escolha = i; cep.marcado = true; guardar(E, p, cep);
  pintar(E);
}

function blocoRenda(E, p) {
  const r = p.renda.resultado;
  if (!r || (!r.regra && !r.calculo && !r.referencia && !r.alertas.length)) return null;
  const opc = E.rev.opc[p.pessoa];
  const docPorNome = (nome) => E.dados.arquivos.find((a) => a.nome_arquivo === nome);
  const yen = (v) => (v === null || v === undefined ? '—' : `¥${Number(v).toLocaleString('ja-JP')}`);
  const mudar = (fn) => { fn(); recalcular(E); pintar(E); };

  let meses = null;
  if (r.calculo) {
    const usados = r.calculo.meses.map((m) => {
      const d = docPorNome(m.documento);
      const ck = h('input', { type: 'checkbox', checked: true, 'aria-label': `Usar ${m.ano_mes}` });
      ck.onchange = () => mudar(() => {
        if (m.bonus) opc.incluirBonus = opc.incluirBonus.filter((x) => x !== d?.id);
        else opc.descartar = [...new Set([...opc.descartar, m.ano_mes])];
      });
      return h('tr', {}, h('td', {}, ck), h('td', {}, m.ano_mes, m.bonus ? ' (bônus)' : ''),
        h('td', { class: 'num' }, yen(m.total_bruto)), h('td', { class: 'num' }, m.bonus ? '—' : m.transporte === null ? 'não lido' : yen(m.transporte)),
        h('td', { class: 'num' }, h('strong', {}, yen(m.base))));
    });
    const fora = r.calculo.descartados.map((m) => {
      const d = docPorNome(m.documento);
      let ck = null;
      if (/^bônus/.test(m.motivo) && d) {
        ck = h('input', { type: 'checkbox', 'aria-label': `Somar o bônus de ${m.ano_mes}` });
        ck.onchange = () => mudar(() => { opc.incluirBonus = [...new Set([...opc.incluirBonus, d.id])]; });
      } else if (/tirado da conta/.test(m.motivo)) {
        ck = h('input', { type: 'checkbox', 'aria-label': `Voltar ${m.ano_mes} para a conta` });
        ck.onchange = () => mudar(() => { opc.descartar = opc.descartar.filter((x) => x !== m.ano_mes); });
      }
      return h('tr', { class: 'doc-rev__fora' }, h('td', {}, ck), h('td', {}, m.ano_mes || '—'),
        h('td', { colspan: 3 }, h('small', {}, `fora da conta: ${m.motivo}`)));
    });
    meses = h('div', { class: 'doc-rev__rolagem' }, h('table', { class: 'cred-tabela doc-rev__meses' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Usar'), h('th', {}, 'Mês'), h('th', { class: 'num' }, '総支給額'),
        h('th', { class: 'num' }, '通勤手当'), h('th', { class: 'num' }, 'Base'))),
      h('tbody', {}, usados, fora)));
  }

  return h('details', { class: 'doc-rev__renda', open: true },
    h('summary', {}, 'Cálculo da renda', r.renda_anual !== null ? h('strong', {}, ` — ${yen(r.renda_anual)}`) : ' — sem resultado'),
    r.alertas.map(([t, m]) => h('p', { class: `cred-alerta cred-alerta--${t === 'erro' ? 'erro' : 'aviso'}` }, m)),
    r.explicacao.length ? h('ul', { class: 'doc-rev__explica' }, r.explicacao.map((x) => h('li', {}, x))) : null,
    meses,
    r.calculo ? h('p', { class: 'mudo pequeno', style: 'margin:6px 0 0' },
      'Desmarque um mês para tirá-lo da média. Bônus (賞与) só entra se você marcar.') : null,
    r.referencia ? h('p', { class: 'mudo pequeno' },
      `源泉徴収票 de ${r.referencia.ano}: ${yen(r.referencia.valor)} — só referência (${r.referencia.motivo}).`) : null);
}

function blocoEmprestimos(E, p, atualizarBotao) {
  if (!p.emprestimos.length) return null;
  const yen = (v) => (v === '' || v === null || v === undefined ? '—' : `¥${Number(v).toLocaleString('ja-JP')}`);
  return h('div', { class: 'doc-rev__emp' },
    h('h4', {}, 'Empréstimos — linhas novas na ficha'),
    h('p', { class: 'mudo pequeno', style: 'margin:0 0 8px' }, '"Quitar?" fica vazio: decida com o cliente na aba da ficha.'),
    h('div', { class: 'doc-rev__rolagem' }, h('table', { class: 'doc-rev' },
      h('thead', {}, h('tr', {}, h('th', { class: 'doc-rev__ck' }, h('span', { class: 'doc-sr' }, 'Aplicar')),
        h('th', {}, 'Credor'), h('th', {}, 'Finalidade'), h('th', {}, 'Início'), h('th', { class: 'num' }, 'Valor'),
        h('th', { class: 'num' }, 'Parcela'), h('th', { class: 'num' }, 'Saldo'), h('th', {}, 'Documento'))),
      h('tbody', {}, p.emprestimos.map((e) => {
        const ck = h('input', { type: 'checkbox', checked: e.marcado, 'aria-label': `Aplicar ${e.linha.tipo}` });
        ck.onchange = () => { e.marcado = ck.checked; guardar(E, p, e); atualizarBotao(); };
        return h('tr', { class: `doc-rev__linha${e.destaque ? ' doc-rev--destaque' : ''}` },
          h('td', { class: 'doc-rev__ck' }, ck),
          h('td', { 'data-rotulo': 'Credor' }, h('strong', {}, e.linha.tipo), ' ', selo(e.confianca),
            e.avisos.map((a) => h('small', { class: 'doc-rev__nota' }, a))),
          h('td', { 'data-rotulo': 'Finalidade' }, e.linha.finalidade || '—'),
          h('td', { 'data-rotulo': 'Início' }, e.linha.data || '—'),
          h('td', { 'data-rotulo': 'Valor', class: 'num' }, yen(e.linha.valor)),
          h('td', { 'data-rotulo': 'Parcela', class: 'num' }, yen(e.linha.parcela)),
          h('td', { 'data-rotulo': 'Saldo', class: 'num' }, yen(e.linha.saldo)),
          h('td', { 'data-rotulo': 'Documento' }, e.origens.map((o) => linkDoc(E, o))));
      })))));
}

async function aplicar(E, botao) {
  const f = E.ficha();
  const ids = new Set();
  const itens = contarMarcados(E);
  let campos = 0;
  await acao(botao, async () => {
    const { salvo } = await aplicarNaFicha(f.id, (F) => {
      const partes = [];
      for (const p of E.rev.propostas) {
        const r = R.aplicarEscolhas(F[p.parte] || {}, p);
        if (!r.campos.length) continue;
        F[p.parte] = Object.assign(F[p.parte] || {}, r.pessoa);
        partes.push(p.parte);
        r.ids.forEach((id) => ids.add(id));
        campos += r.campos.length;
      }
      return partes;
    });
    if (!campos) { avisar('Nada marcado para aplicar.', 'ok'); return; }
    if (salvo && ids.size) {
      // o status é só informação: se falhar, a ficha já está gravada
      const r = await post('marcar_aplicados', { ficha_id: f.id, ids: [...ids] }).catch(() => null);
      for (const id of r?.aplicados || []) {
        const a = E.dados.arquivos.find((x) => x.id === id);
        if (a) a.status = 'aplicado';
      }
      E.mudou += 1;
    }
    avisar(salvo
      ? `Aplicado na ficha: ${itens} ${itens === 1 ? 'item' : 'itens'}.`
      : 'Aplicado na ficha. A gravação falhou agora e vai tentar de novo sozinha — confira o "Salvo" no alto.', salvo ? 'ok' : 'erro');
    fecharRevisao(E);
  });
}

// ── diálogos ─────────────────────────────────────────────────────────────────

const soAscii = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^A-Za-z0-9-]/g, '').replace(/^-+|-+$/g, '').slice(0, 40);

/** Um detalhe que sirva para o tipo novo, aproveitando o que já foi lido. */
function detalheSugerido(codigo, a) {
  const atual = a.detalhe || '';
  if (K.detalheValido(codigo, atual)) return atual;
  const c = a.extracao?.campos || {};
  const lado = a.extracao?.lado;
  if (['ZairyuCard', 'Menkyo', 'ShakaiHoken'].includes(codigo)) return lado || 'Frente';
  if (codigo === 'Gensen' && c.ano?.valor) return String(c.ano.valor);
  if (codigo === 'Holerite' && c.ano_mes?.valor) return `${c.ano_mes.valor}${c.tipo_pagamento?.valor === 'bonus' ? '-Bonus' : ''}`;
  if (codigo === 'Emprestimo') return soAscii(c.credor?.valor) || 'Credor';
  return 'p1';
}

function dialogoCorrigir(E, f, a) {
  const pessoa = h('select', {},
    h('option', { value: 'REQ', selected: a.pessoa === 'REQ' }, nomePessoa('REQ', f)),
    (f.codevedor?.ativo || a.pessoa === 'CO') ? h('option', { value: 'CO', selected: a.pessoa === 'CO' }, nomePessoa('CO', f)) : null);
  const tipo = h('select', {}, Object.keys(K.CODIGOS).map((c) =>
    h('option', { value: c, selected: c === a.codigo }, `${K.CODIGOS[c]} · ${K.TIPOS[c]}`)));
  const detalhe = h('input', { type: 'text', value: a.detalhe || '', autocomplete: 'off', spellcheck: 'false' });
  const dica = h('small', { class: 'mudo pequeno' });
  const erro = h('p', { class: 'cred-alerta cred-alerta--erro', hidden: true });
  const previa = h('p', { class: 'mudo pequeno', style: 'margin:0' });
  const atualizar = () => {
    dica.textContent = `Use ${K.DICA_DETALHE[tipo.value]}`;
    const ok = K.detalheValido(tipo.value, detalhe.value.trim());
    previa.textContent = ok ? `Nome no Drive: ${K.CODIGOS[tipo.value]}_${pessoa.value}_${tipo.value}_${detalhe.value.trim()}.${(a.nome_arquivo || '.jpg').split('.').pop()} (pode ganhar _2 se já existir)` : '';
  };
  tipo.onchange = () => { detalhe.value = detalheSugerido(tipo.value, a); erro.hidden = true; atualizar(); };
  detalhe.oninput = () => { erro.hidden = true; atualizar(); };
  pessoa.onchange = atualizar;
  atualizar();

  const ok = h('button', { class: 'btn btn--ouro', type: 'submit' }, 'Salvar e renomear');
  abrirDialogo(h('form', {
    onsubmit: (ev) => {
      ev.preventDefault();
      const d = detalhe.value.trim();
      if (!K.detalheValido(tipo.value, d)) {
        erro.textContent = `Detalhe inválido para ${K.TIPOS[tipo.value]} — use ${K.DICA_DETALHE[tipo.value]}.`;
        erro.hidden = false;
        return;
      }
      acao(ok, async () => {
        const r = await post('corrigir_documento', { id: a.id, pessoa: pessoa.value, codigo: tipo.value, detalhe: d });
        trocarLinha(E, r.arquivo);
        dlg.close();
        pintar(E);
      });
    },
  },
  h('h2', {}, 'Corrigir documento'),
  h('p', { class: 'mudo pequeno' }, 'O arquivo é renomeado no Drive. Ano do 源泉徴収票 e mês do holerite passam a valer o que você digitar.'),
  h('label', { class: 'campo' }, h('span', {}, 'De quem é'), pessoa),
  h('label', { class: 'campo' }, h('span', {}, 'Tipo'), tipo),
  h('label', { class: 'campo' }, h('span', {}, 'Detalhe'), detalhe, dica),
  previa, erro,
  h('div', { class: 'dlg__btns' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancelar'), ok)));
}

function dialogoExcluir(E, a) {
  const ok = h('button', { class: 'btn btn--perigo', type: 'submit' }, 'Excluir');
  const nome = a.nome_arquivo || `${K.TIPOS[a.codigo] || 'Documento'} — ${(ROTULO_STATUS[a.status] || [a.status])[0]}`;
  abrirDialogo(h('form', {
    onsubmit: (ev) => {
      ev.preventDefault();
      acao(ok, async () => {
        await post('apagar_documento', { id: a.id, confirmacao: 'apagar' });
        E.dados.arquivos = E.dados.arquivos.filter((x) => x.id !== a.id);
        E.locais.delete(a.id);
        E.mudou += 1;
        dlg.close();
        pintar(E);
      });
    },
  },
  h('h2', {}, 'Excluir documento?'),
  h('p', {}, nome),
  h('p', { class: 'mudo pequeno' }, a.drive_file_id
    ? 'O arquivo vai para a lixeira do Drive (dá para restaurar por 30 dias) e sai desta lista.'
    : 'O registro sai desta lista. Não há arquivo no Drive.'),
  h('div', { class: 'dlg__btns' }, h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancelar'), ok)));
}

/**
 * Já existe no Drive uma pasta com o nome deste cliente. Pergunta uma vez:
 * é o mesmo cliente (usa aquela) ou outro (cria "NOME (2)")?
 */
function dialogoPasta(E, existentes) {
  return new Promise((resolver) => {
    let respondeu = false;
    const responder = (v) => { respondeu = true; dlg.close(); resolver(v); };
    const opcoes = existentes.map((p) => h('div', { class: 'doc-pasta-op' },
      h('div', {}, h('strong', {}, p.nome), h('div', { class: 'mudo pequeno' }, `em ${p.onde}`)),
      h('button', { class: 'btn btn--ouro btn--mini', type: 'button', onclick: () => responder({ acao: 'vincular', id: p.id }) }, 'É o mesmo cliente — usar esta')));
    abrirDialogo(h('div', {},
      h('h2', {}, 'Já existe uma pasta com este nome'),
      h('p', { class: 'mudo pequeno' }, 'No Drive "Processos" já há pasta com o nome deste cliente. Se for a mesma pessoa, os arquivos vão para lá. Se for outra, crio uma pasta nova com (2) no nome.'),
      opcoes,
      h('div', { class: 'dlg__btns' },
        h('button', { class: 'btn', type: 'button', onclick: () => responder(null) }, 'Cancelar os envios'),
        h('button', { class: 'btn', type: 'button', onclick: () => responder({ acao: 'nova' }) }, 'É outro cliente — criar pasta nova'))));
    dlg.addEventListener('close', () => { if (!respondeu) resolver(null); }, { once: true });
  });
}

// ── PDFs para o banco ────────────────────────────────────────────────────────
//
// Montados no servidor e salvos na pasta do cliente no Drive (mesmo nome →
// versão nova do mesmo arquivo). O 個人書類.pdf junta os documentos lidos na
// ordem de K.kojinShorui — a mesma lista que aparece aqui antes de gerar. A
// ローン審査用シート e o 資金計画書 são as folhas de "Imprimir", em PDF.

const IMPRESSOS = [
  ['ficha', 'ローン審査用シート', 'A ficha do requerente (e a do co-devedor, se ativo), como em "Imprimir ficha".'],
  ['sim', '資金計画書', 'O plano da aba Simulação, como em "Imprimir 資金計画書".'],
];

function cartaoPdfs(E, f) {
  const consentiu = !!E.dados.consentimento;
  const plano = K.kojinShorui(E.dados.arquivos, f);
  const comCo = !!f.codevedor?.ativo;
  const porPessoa = ['REQ', 'CO'].map((p) => [p, plano.folhas.filter((x) => x.pessoa === p)]).filter(([, l]) => l.length);

  const gerar = h('button', { class: 'btn btn--ouro btn--mini', type: 'button', disabled: !consentiu || !plano.folhas.length }, 'Gerar 個人書類.pdf');
  gerar.onclick = () => acao(gerar, async () => {
    const r = await comPasta(E, (extra) => post('gerar_kojin_shorui', { ficha_id: E.id, ...extra }));
    if (!r) return;
    if (r.pasta) E.dados.pasta = r.pasta;
    E.pdfs.kojin = { ...r.arquivo, em: new Date().toISOString(), paginas: r.paginas, problemas: r.problemas || [] };
    avisar(`${r.arquivo.nome} ${r.arquivo.substituiu ? 'atualizado' : 'salvo'} no Drive — ${r.paginas} página${r.paginas > 1 ? 's' : ''}.`, 'ok');
    pintar(E);
  });

  const kojin = h('div', { class: 'doc-pdf' },
    h('div', { class: 'doc-pdf__cab' },
      h('div', {}, h('strong', {}, '個人書類.pdf'),
        h('div', { class: 'mudo pequeno' }, 'Os documentos lidos, na ordem do banco. Frente e verso de cada cartão na mesma página.')),
      gerar),
    plano.folhas.length
      ? h('ol', { class: 'doc-pdf__ordem' }, porPessoa.map(([p, folhas]) => [
        comCo ? h('li', { class: 'doc-pdf__pessoa' }, nomePessoa(p, f)) : null,
        folhas.map((x) => h('li', {}, x.rotulo)),
      ]))
      : h('p', { class: 'mudo pequeno', style: 'margin:8px 0 0' }, 'Nenhum documento lido ainda: envie os documentos acima.'),
    plano.fora.length ? h('details', { class: 'doc-pdf__fora' },
      h('summary', {}, `Fica de fora (${plano.fora.length})`),
      h('ul', {}, plano.fora.map((x) => h('li', {}, h('span', { class: 'doc-arq__nome' }, x.nome), ` — ${x.motivo}`)))) : null,
    resultadoPdf(E.pdfs.kojin));

  const impressos = IMPRESSOS.map(([tipo, titulo, explica]) => {
    const b = h('button', { class: 'btn btn--mini', type: 'button', disabled: !consentiu }, 'Salvar no Drive');
    b.onclick = () => acao(b, async () => {
      await gravarAntes(E.id);   // o que está na tela vai antes para o banco de dados
      const r = await comPasta(E, (extra) => post('salvar_impresso', { ficha_id: E.id, tipo, ...extra }));
      if (!r) return;
      if (r.pasta) E.dados.pasta = r.pasta;
      E.pdfs[tipo] = { ...r.arquivo, em: new Date().toISOString() };
      avisar(`${r.arquivo.nome} ${r.arquivo.substituiu ? 'atualizado' : 'salvo'} no Drive.`, 'ok');
      pintar(E);
    });
    return h('div', { class: 'doc-pdf' },
      h('div', { class: 'doc-pdf__cab' },
        h('div', {}, h('strong', {}, `${titulo}.pdf`), h('div', { class: 'mudo pequeno' }, explica)),
        b),
      resultadoPdf(E.pdfs[tipo]));
  });

  return h('section', { class: 'cartao' },
    h('h2', { class: 'cred-h' }, 'PDFs para o banco', h('small', { class: 'cred-jp' }, '提出用')),
    h('p', { class: 'mudo pequeno', style: 'margin:0 0 4px' }, consentiu
      ? 'Vão para a pasta do cliente no Drive. Gerar de novo atualiza o mesmo arquivo (o Drive guarda a versão anterior).'
      : 'Registre o consentimento do cliente (em "Enviar documentos") para salvar PDFs no Drive.'),
    kojin, impressos);
}

function resultadoPdf(r) {
  if (!r) return null;
  const hora = new Date(r.em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return h('div', { class: 'doc-pdf__feito', role: 'status' },
    h('a', { href: r.link, target: '_blank', rel: 'noopener' }, `Abrir ${r.nome} ↗`),
    h('span', { class: 'mudo pequeno' }, `${r.substituiu ? 'atualizado' : 'salvo'} às ${hora}${r.paginas ? ` · ${r.paginas} página${r.paginas > 1 ? 's' : ''}` : ''}`),
    r.problemas?.length ? h('span', { class: 'doc-erro pequeno' },
      `Não entraram (não abriram agora): ${r.problemas.map((x) => `${x.nome} — ${x.motivo}`).join('; ')}`) : null);
}

/**
 * Chama o servidor; se a pasta do cliente ainda não existe e já há outra com
 * o mesmo nome no Drive, pergunta (como no envio) e chama de novo com a resposta.
 */
async function comPasta(E, chamar) {
  try {
    return await chamar(E.decisaoPasta && !E.dados.pasta ? { pasta: E.decisaoPasta } : {});
  } catch (e) {
    if (e.status !== 409 || !Array.isArray(e.dados?.pasta_existente)) throw e;
    const decisao = await dialogoPasta(E, e.dados.pasta_existente);
    if (!decisao) return null;
    return chamar({ pasta: decisao });
  }
}

// ── fila de envio ────────────────────────────────────────────────────────────

function adicionar(E, arquivos) {
  if (!E.dados?.consentimento) { avisar('Registre o consentimento do cliente antes de enviar.'); return; }
  for (const arq of arquivos) {
    const job = { tmp: `t${(E.seq += 1)}`, nome: arq.name || 'arquivo', pessoa: E.pessoa, estado: 'preparando', msg: '', mime: null, base64: null, previa: null };
    E.fila.push(job);
    // um preparo por vez: fotos de 12 MP pesam na memória do celular
    E.preparo = E.preparo.then(async () => {
      try {
        const { blob, mime } = await preparar(arq);
        job.mime = mime;
        job.base64 = await paraBase64(blob);
        if (mime !== 'application/pdf') job.previa = URL.createObjectURL(blob);
        if (job.estado === 'preparando') job.estado = 'fila';
      } catch (e) {
        job.estado = 'erro'; job.msg = e.message;
      }
      bombear(E);
      pintar(E);
    });
  }
  pintar(E);
}

function tirarDaFila(E, job) {
  E.fila = E.fila.filter((j) => j !== job);
  if (job.previa) URL.revokeObjectURL(job.previa);
  pintar(E);
}

function bombear(E) {
  if (E.pausada) return;
  // Sem pasta ainda: um por vez, para a pergunta da pasta aparecer uma vez só.
  const limite = E.dados?.pasta ? PARALELO : 1;
  while (E.ativos < limite) {
    const job = E.fila.find((j) => j.estado === 'fila');
    if (!job) return;
    E.ativos += 1;
    job.estado = 'enviando';
    enviar(E, job).finally(() => { E.ativos -= 1; bombear(E); pintar(E); });
  }
}

async function enviar(E, job) {
  pintar(E);
  try {
    const r = await post('enviar_documento', {
      ficha_id: E.id, pessoa: job.pessoa, arquivo: { mime: job.mime, base64: job.base64 },
      ...(E.decisaoPasta && !E.dados.pasta ? { pasta: E.decisaoPasta } : {}),
    });
    if (r.pasta) E.dados.pasta = r.pasta;
    E.decisaoPasta = null;
    trocarLinha(E, r.arquivo);
    // マイナンバー: o arquivo foi descartado no servidor; a prévia também sai daqui
    if (r.arquivo.status === 'bloqueado') {
      if (job.previa && !job.substitui) URL.revokeObjectURL(job.previa);
    } else if (job.previa) {
      E.previas.set(r.arquivo.id, job.previa);
    }
    // leitura falhou e o arquivo não foi ao Drive: guarda para "Enviar de novo"
    if (!r.arquivo.drive_file_id && r.arquivo.status === 'erro') {
      E.locais.set(r.arquivo.id, { mime: job.mime, base64: job.base64, pessoa: job.pessoa, nome: job.nome });
    }
    if (job.substitui) {
      await post('apagar_documento', { id: job.substitui, confirmacao: 'apagar' }).catch(() => {});
      E.dados.arquivos = E.dados.arquivos.filter((x) => x.id !== job.substitui);
      E.locais.delete(job.substitui);
    }
    E.fila = E.fila.filter((j) => j !== job);
  } catch (e) {
    if (e.status === 409 && Array.isArray(e.dados?.pasta_existente)) {
      job.estado = 'pasta';
      E.pausada = true;
      pintar(E);
      const decisao = await dialogoPasta(E, e.dados.pasta_existente);
      E.pausada = false;
      if (!decisao) {
        const fica = (j) => j.estado === 'enviando' && j !== job;
        for (const j of E.fila) if (!fica(j) && j.previa) URL.revokeObjectURL(j.previa);
        E.fila = E.fila.filter(fica);
        avisar('Envios cancelados. Nada foi salvo no Drive.', 'ok');
        return;
      }
      E.decisaoPasta = decisao;
      job.estado = 'fila';
      return;
    }
    job.estado = 'erro';
    job.msg = e.message || 'falhou';
    if (e.status === 429) {
      for (const j of E.fila) if (j.estado === 'fila') { j.estado = 'erro'; j.msg = e.message; }
    }
  }
}

/** Linha com erro de leitura, sem arquivo no Drive: manda o mesmo arquivo de novo. */
function reenviar(E, a) {
  const local = E.locais.get(a.id);
  if (!local) return;
  E.fila.push({
    tmp: `t${(E.seq += 1)}`, nome: local.nome || a.codigo, pessoa: a.pessoa, estado: 'fila', msg: '',
    mime: local.mime, base64: local.base64, previa: E.previas.get(a.id) || null, substitui: a.id,
  });
  bombear(E);
  pintar(E);
}

// ── preparo do arquivo no navegador ──────────────────────────────────────────

const ehPdf = (arq) => arq.type === 'application/pdf' || /\.pdf$/i.test(arq.name || '');
const ehHeic = (arq) => /image\/hei[cf]/i.test(arq.type) || /\.hei[cf]$/i.test(arq.name || '');

async function preparar(arq) {
  if (arq.size > MAX_ENTRADA) throw new Error('Arquivo maior que 10 MB.');
  if (ehPdf(arq)) {
    if (arq.size > MAX_ENVIO) throw new Error('PDF maior que 3 MB — mande as páginas como foto, ou um PDF menor.');
    return { blob: arq, mime: 'application/pdf' };
  }
  if (arq.type && !arq.type.startsWith('image/') && !ehHeic(arq)) throw new Error('Só foto ou PDF.');
  const img = await decodificar(arq);
  try {
    for (const [lado, qualidade] of TENTATIVAS_FOTO) {
      const blob = await paraJpeg(img, lado, qualidade);
      if (blob.size <= MAX_ENVIO) return { blob, mime: 'image/jpeg' };
    }
    throw new Error('A foto ficou grande demais mesmo reduzida.');
  } finally {
    img.liberar();
  }
}

async function decodificar(arq) {
  if (typeof createImageBitmap === 'function') {
    try {
      const b = await createImageBitmap(arq, { imageOrientation: 'from-image' });
      return { fonte: b, w: b.width, h: b.height, liberar: () => b.close?.() };
    } catch { /* tenta pelo <img> */ }
  }
  const url = URL.createObjectURL(arq);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    URL.revokeObjectURL(url);
    throw new Error(ehHeic(arq)
      ? 'Este navegador não abre HEIC (foto do iPhone). Abra pelo Safari ou pelo iPhone (ele converte sozinho), ou mande em JPEG.'
      : 'Não consegui abrir esta imagem.');
  }
  return { fonte: img, w: img.naturalWidth, h: img.naturalHeight, liberar: () => URL.revokeObjectURL(url) };
}

function paraJpeg({ fonte, w, h: alt }, lado, qualidade) {
  const k = Math.min(1, lado / Math.max(w, alt));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(alt * k));
  const g = c.getContext('2d');
  g.fillStyle = '#fff';   // PNG transparente vira fundo branco, não preto
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(fonte, 0, 0, c.width, c.height);
  return new Promise((ok, falha) => c.toBlob((b) => (b ? ok(b) : falha(new Error('Não consegui converter a imagem.'))), 'image/jpeg', qualidade));
}

function paraBase64(blob) {
  return new Promise((ok, falha) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result));
    r.onerror = () => falha(new Error('Não consegui ler o arquivo.'));
    r.readAsDataURL(blob);
  });
}
