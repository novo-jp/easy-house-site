// Converte o <main> de uma página do site em Markdown limpo, para a versão em
// texto lida por assistentes de IA (/ia, /llms-full.txt — build-ia.mjs).
//
// Sem dependência: o HTML de entrada é o que os nossos geradores escrevem,
// bem formado. Tira o que só serve a quem enxerga a tela (menu, ícones, botões,
// formulários, caixas de chamada) e mantém títulos, texto, listas, tabelas,
// definições e links — os links viram endereço absoluto.

const VAZIOS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const DESCARTAR = new Set(['nav', 'script', 'style', 'svg', 'noscript', 'button', 'form', 'input', 'select', 'textarea', 'label', 'iframe', 'template', 'picture', 'img', 'video', 'audio', 'canvas', 'dialog']);
// Classes de elementos de interface: caixa "fale conosco", fileira de botões,
// atalhos de acessibilidade. O contato vai uma vez só, no rodapé do arquivo.
const CLASSES_DESCARTAR = ['simular', 'btn-row', 'btn', 'skip-link', 'sr-only', 'visually-hidden', 'whatsapp-float', 'cta'];
const BLOCOS = new Set(['address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul']);

const ENTIDADES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', mdash: '—', ndash: '–', hellip: '…', rarr: '→', larr: '←', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', times: '×', copy: '©', yen: '¥', bull: '•', deg: '°' };

export function decodificar(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, c) => {
    if (c[0] === '#') {
      const n = c[1] === 'x' || c[1] === 'X' ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTIDADES[c.toLowerCase()] ?? m;
  });
}

function atributos(s) {
  const out = {};
  for (const m of s.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    out[m[1].toLowerCase()] = decodificar(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

// Árvore mínima: { tag, attrs, filhos } e strings para texto.
export function parse(html) {
  const raiz = { tag: '#raiz', attrs: {}, filhos: [] };
  const pilha = [raiz];
  const limpo = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, '');
  for (const m of limpo.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+|<)/g)) {
    const topo = pilha[pilha.length - 1];
    if (m[4] !== undefined) { topo.filhos.push(decodificar(m[4])); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      const i = pilha.map(n => n.tag).lastIndexOf(tag);
      if (i > 0) pilha.length = i;
      continue;
    }
    const no = { tag, attrs: atributos(m[3]), filhos: [] };
    topo.filhos.push(no);
    if (!VAZIOS.has(tag) && !/\/\s*$/.test(m[3])) pilha.push(no);
  }
  return raiz;
}

function descartar(no) {
  if (DESCARTAR.has(no.tag)) return true;
  const a = no.attrs;
  if (a['aria-hidden'] === 'true' || 'hidden' in a) return true;
  // Regra de produto marcada (quadro do Flat 35, lib/tema-excluido.mjs): fica só
  // na página HTML. Sem o atributo, o texto não teria como provar a exceção.
  if ('data-fato-produto' in a) return true;
  const classes = (a.class || '').split(/\s+/);
  // "eyebrow": rótulo decorativo acima do título ("Sobre nós", "Dúvidas").
  return classes.some(c => CLASSES_DESCARTAR.includes(c) || /eyebrow/.test(c));
}

function temBloco(no) {
  return no.filhos.some(f => typeof f !== 'string' && !descartar(f) && (BLOCOS.has(f.tag) || temBloco(f)));
}

function absoluto(href, site) {
  if (!href || href.startsWith('#') || href.startsWith('javascript:')) return null;
  if (/^(https?:|mailto:|tel:)/i.test(href)) return href;
  if (href.startsWith('/')) return site + href;
  return null;
}

function inline(no, site) {
  if (typeof no === 'string') return no.replace(/\s+/g, ' ');
  if (descartar(no)) return '';
  const dentro = () => no.filhos.map(f => inline(f, site)).join('');
  switch (no.tag) {
    case 'br': return '\n';
    case 'strong': case 'b': { const t = dentro().trim(); return t ? `**${t}**` : ''; }
    case 'em': case 'i': { const t = dentro().trim(); return t ? `*${t}*` : ''; }
    case 'code': { const t = dentro().trim(); return t ? `\`${t}\`` : ''; }
    case 'a': {
      const t = dentro().replace(/\s+/g, ' ').trim();
      const url = absoluto(no.attrs.href, site);
      if (!t) return '';
      return url ? `[${t.replace(/[[\]]/g, '')}](${url})` : t;
    }
    default: return dentro();
  }
}

const limparLinha = (s) => s.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();

function celula(no, site) {
  return limparLinha(no.filhos.map(f => inline(f, site)).join('')).replace(/\n/g, ' ').replace(/\|/g, '\\|');
}

function tabela(no, site) {
  const linhas = [];
  const coletar = (n) => {
    for (const f of n.filhos) {
      if (typeof f === 'string' || descartar(f)) continue;
      if (f.tag === 'tr') linhas.push(f.filhos.filter(c => typeof c !== 'string' && (c.tag === 'td' || c.tag === 'th')).map(c => celula(c, site)));
      else if (['thead', 'tbody', 'tfoot'].includes(f.tag)) coletar(f);
    }
  };
  coletar(no);
  if (!linhas.length) return [];
  const largura = Math.max(...linhas.map(l => l.length));
  const pad = (l) => [...l, ...Array(largura - l.length).fill('')];
  const [cab, ...resto] = linhas.map(pad);
  const legenda = no.filhos.find(f => typeof f !== 'string' && f.tag === 'caption');
  const md = [`| ${cab.join(' | ')} |`, `|${' --- |'.repeat(largura)}`, ...resto.map(l => `| ${l.join(' | ')} |`)].join('\n');
  return legenda ? [`*${celula(legenda, site)}*`, md] : [md];
}

function lista(no, site, nivel) {
  const itens = [];
  let n = Number(no.attrs.start) || 1;
  for (const li of no.filhos) {
    if (typeof li === 'string' || li.tag !== 'li' || descartar(li)) continue;
    const marcador = no.tag === 'ol' ? `${n++}.` : '-';
    const recuo = '  '.repeat(nivel);
    const texto = [];
    const sub = [];
    for (const f of li.filhos) {
      if (typeof f !== 'string' && (f.tag === 'ul' || f.tag === 'ol') && !descartar(f)) sub.push(lista(f, site, nivel + 1));
      // Título dentro do item (cartões de lista) vira negrito no começo da linha.
      else if (typeof f !== 'string' && BLOCOS.has(f.tag)) texto.push(blocos(f, site).map(b => b.replace(/^#+ (.*)$/s, '**$1** —')).join(' '));
      else texto.push(inline(f, site));
    }
    const t = limparLinha(texto.join(' ').replace(/\n+/g, ' '));
    if (!t && !sub.length) continue;
    itens.push(`${recuo}${marcador} ${t}`, ...sub.filter(Boolean));
  }
  return itens.join('\n');
}

function definicoes(no, site) {
  const out = [];
  let termo = null;
  for (const f of no.filhos) {
    if (typeof f === 'string' || descartar(f)) continue;
    if (f.tag === 'div') { out.push(...definicoes(f, site)); continue; }
    const t = limparLinha(f.filhos.map(c => typeof c !== 'string' && BLOCOS.has(c.tag) ? blocos(c, site).join(' ') : inline(c, site)).join('')).replace(/\n/g, ' ');
    if (f.tag === 'dt') termo = t;
    else if (f.tag === 'dd') { out.push(termo ? `- **${termo}:** ${t}` : `- ${t}`); termo = null; }
  }
  return out;
}

function cartao(a, site) {
  const parte = (tag) => { const n = a.filhos.find(f => typeof f !== 'string' && f.tag === tag); return n ? limparLinha(n.filhos.map(f => inline(f, site)).join('')).replace(/\n/g, ' ') : ''; };
  const titulo = parte('strong') || limparLinha(inline(a, site));
  const url = absoluto(a.attrs.href, site);
  if (!titulo) return '';
  const rotulo = parte('em');
  const resumo = parte('span');
  return `- ${url ? `[${titulo.replace(/[[\]]/g, '')}](${url})` : titulo}${rotulo ? ` (${rotulo})` : ''}${resumo ? ` — ${resumo}` : ''}`;
}

// Devolve a lista de blocos Markdown do nó.
export function blocos(no, site) {
  if (typeof no === 'string') { const t = limparLinha(no); return t ? [t] : []; }
  if (descartar(no)) return [];
  const tag = no.tag;
  // Pergunta de FAQ escrita como <p class="faq__q">: vira subtítulo.
  const titulo = /^h[1-6]$/.test(tag) ? Number(tag[1]) : (no.attrs.class || '').split(/\s+/).includes('faq__q') ? 3 : 0;
  if (titulo) {
    // Ênfase dentro de título é só estilo; no texto, atrapalha.
    const t = limparLinha(no.filhos.map(f => inline(f, site)).join('')).replace(/\n/g, ' ').replace(/\*+([^*]+?)\*+/g, '$1');
    return t ? [`${'#'.repeat(titulo)} ${t}`] : [];
  }
  if (tag === 'ul' || tag === 'ol') { const l = lista(no, site, 0); return l ? [l] : []; }
  if (tag === 'table') return tabela(no, site);
  if (tag === 'dl') { const d = definicoes(no, site); return d.length ? [d.join('\n')] : []; }
  if (tag === 'hr') return ['---'];
  if (tag === 'pre') return ['```\n' + no.filhos.map(f => inline(f, site)).join('').trim() + '\n```'];
  if (tag === 'blockquote') return blocos({ ...no, tag: 'div' }, site).map(b => b.split('\n').map(l => `> ${l}`).join('\n'));
  if (tag === 'summary') { const t = limparLinha(no.filhos.map(f => inline(f, site)).join('')); return t ? [`**${t}**`] : []; }
  // Grade de cartões (<a class="cartao"><em>rótulo</em><strong>título</strong><span>resumo</span></a>): vira lista.
  const elementos = no.filhos.filter(f => typeof f !== 'string');
  if (elementos.length && elementos.every(f => f.tag === 'a' && (f.attrs.class || '').split(/\s+/).includes('cartao'))) {
    return [elementos.map(a => cartao(a, site)).filter(Boolean).join('\n')];
  }
  if (!temBloco(no)) {
    const t = limparLinha(no.filhos.map(f => inline(f, site)).join(''));
    return t ? [t] : [];
  }
  // Conteúdo misto: texto solto vira parágrafo, elemento de bloco segue sozinho.
  const out = [];
  let solto = [];
  const fechar = () => { const t = limparLinha(solto.join('')); if (t) out.push(t); solto = []; };
  for (const f of no.filhos) {
    if (typeof f !== 'string' && !descartar(f) && (BLOCOS.has(f.tag) || temBloco(f))) { fechar(); out.push(...blocos(f, site)); }
    else solto.push(inline(f, site));
  }
  fechar();
  return out;
}

// HTML da página inteira → Markdown só do conteúdo (<main>).
export function htmlParaMarkdown(html, { site = 'https://easyhouse.homes' } = {}) {
  const m = html.match(/<main\b[\s\S]*<\/main>/i);
  const arvore = parse(m ? m[0] : html);
  return blocos(arvore, site).join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
