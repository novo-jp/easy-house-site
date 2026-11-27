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

import * as K from '/lib/documentos-checklist.mjs?v=1';
import * as L from '/lib/acompanhamento-credito.mjs?v=2';

let h, get, post, avisar, acao, abrirDialogo, dlg, fmtDataHora;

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
  ({ h, get, post, avisar, acao, abrirDialogo, dlg, fmtDataHora } = ctx);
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
      pessoa: 'REQ', seq: 0, mudou: 0,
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
  E.raiz.replaceChildren(cartaoChecklist(E, f), cartaoEnvio(E, f), cartaoArquivos(E, f));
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
      : h('p', { class: 'mudo pequeno', style: 'margin:12px 0 0' }, 'Co-devedor: ative na aba Co-devedor para ver a lista dele.'));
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
        avisar('Envios cancelados. Nada foi salvo no Drive.', 'info');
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
