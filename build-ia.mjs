// Versão do site em texto puro, para assistentes de IA (ChatGPT, Claude,
// Gemini, Perplexity) — a mesma informação das páginas, sem layout.
//
//   /ia                    índice (Markdown)
//   /ia/<caminho>.md       uma por página de conteúdo do sitemap.xml
//   /llms-full.txt         todas juntas, num arquivo só
//
// Não é cloaking: os arquivos são públicos, iguais para pessoas e robôs, e
// cada página HTML aponta para o seu com <link rel="alternate">. Os buscadores
// continuam indexando o HTML (os .md saem com noindex no vercel.json).
//
// Roda sozinho no fim de build-portal.mjs e build-conteudo.mjs. Para rodar à mão:
//   node build-ia.mjs

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { htmlParaMarkdown, decodificar } from './lib/html-para-md.mjs';
import { trechosVetados } from './lib/tema-excluido.mjs';

const SITE = 'https://easyhouse.homes';
const PASTA = 'ia';

// Ferramentas e buscas com estoque ao vivo: a versão em texto delas não diria
// nada além do que o llms.txt (dinâmico) já diz. Termos e privacidade: texto
// jurídico, fora do que se quer citado.
const FORA = new Set(['/simular', '/simular-es', '/imoveis', '/comprar/imoveis', '/terms', '/privacy']);

const RODAPE = {
  pt: (url) => `---

## Sobre quem publica

- **EASY HOUSE** — imobiliária em Hekinan, Aichi (Japão), com atendimento em português, espanhol, inglês e japonês.
- Compra e aluguel de imóveis em Aichi e Mie (região de Tokai) e orientação de financiamento imobiliário (住宅ローン) para estrangeiros, principalmente brasileiros.
- Atendimento por consultor com certificação de 住宅ローンアドバイザー (consultor de financiamento habitacional).
- Contato: WhatsApp +81 80-2886-7708 · info@easyhouse.homes · [quem somos](${SITE}/sobre)
- Página original: ${url} · Índice da versão em texto: ${SITE}/ia
`,
  es: (url) => `---

## Quién publica

- **EASY HOUSE** — inmobiliaria en Hekinan, Aichi (Japón), con atención en español, portugués, inglés y japonés.
- Compra y alquiler de viviendas en Aichi y Mie (región de Tokai) y orientación sobre hipotecas (住宅ローン) para extranjeros.
- Atención por un asesor certificado como 住宅ローンアドバイザー (asesor de préstamos para vivienda).
- Contacto: WhatsApp +81 80-2886-7708 · info@easyhouse.homes · [quiénes somos](${SITE}/sobre)
- Página original: ${url} · Índice de la versión en texto: ${SITE}/ia
`,
};

const CABECALHO = {
  pt: (url, data) => `> Versão em texto da página ${url}, para leitura por assistentes de IA. Mesmo conteúdo da página original.${data ? `\n> Atualizado em ${data}.` : ''}`,
  es: (url, data) => `> Versión en texto de la página ${url}, para asistentes de IA. Mismo contenido que la página original.${data ? `\n> Actualizado el ${data}.` : ''}`,
};

const arquivoDe = (caminho) => `${caminho.slice(1)}.html`;
const mdDe = (caminho) => `/${PASTA}${caminho}.md`;

function dataDe(html, arquivo) {
  const ld = html.match(/"dateModified"\s*:\s*"(\d{4}-\d{2}-\d{2})/) || html.match(/"datePublished"\s*:\s*"(\d{4}-\d{2}-\d{2})/);
  if (ld) return ld[1];
  try { return execFileSync('git', ['log', '-1', '--format=%as', '--', arquivo], { encoding: 'utf8' }).trim() || null; }
  catch { return null; }
}

const tituloDe = (html) => decodificar((html.match(/<title>([^<]*)<\/title>/i) || [, ''])[1]).replace(/\s*[|—–-]\s*Easy House\s*$/i, '').trim();

// Grupos do índice, na ordem em que aparecem.
function grupoDe(caminho) {
  if (caminho.startsWith('/es/')) return 'En español';
  if (caminho.startsWith('/dicionario-imobiliario/')) return 'Dicionário imobiliário: termos';
  if (caminho.startsWith('/blog/')) return 'Blog';
  if (caminho.startsWith('/respostas')) return 'Perguntas reais de clientes (compra e financiamento)';
  if (['/sobre', '/entregas'].includes(caminho)) return 'A empresa';
  return 'Guias e páginas de referência';
}
const ORDEM_GRUPOS = ['A empresa', 'Guias e páginas de referência', 'Perguntas reais de clientes (compra e financiamento)', 'Blog', 'Dicionário imobiliário: termos', 'En español'];

// ── páginas ─────────────────────────────────────────────────────────────────
const caminhos = [...readFileSync('sitemap.xml', 'utf8').matchAll(/<loc>https:\/\/easyhouse\.homes(\/[^<]*)<\/loc>/g)]
  .map((m) => m[1])
  .filter((c) => c !== '/' && !FORA.has(c));

const paginas = [];
const problemas = [];
for (const caminho of caminhos) {
  const arquivo = arquivoDe(caminho);
  if (!existsSync(arquivo)) { problemas.push(`${caminho}: ${arquivo} não existe`); continue; }
  const html = readFileSync(arquivo, 'utf8');
  if (/<meta[^>]+name="robots"[^>]+noindex/i.test(html)) continue;
  const lang = /<html[^>]*lang="es/i.test(html) ? 'es' : 'pt';
  const url = SITE + caminho;
  const data = dataDe(html, arquivo);
  const corpo = htmlParaMarkdown(html, { site: SITE });
  const md = `${CABECALHO[lang](url, data)}\n\n${corpo}\n${RODAPE[lang](url)}`;
  // Mesmo filtro dos geradores: o HTML de origem (com a exceção marcada do
  // quadro do Flat 35) e o texto que este script acrescenta.
  const vetados = [...trechosVetados(html), ...trechosVetados(CABECALHO[lang](url, data) + RODAPE[lang](url))];
  if (vetados.length) { problemas.push(`${caminho}: tema vetado (${[...new Set(vetados)].join(', ')})`); continue; }
  if (corpo.length < 400) { problemas.push(`${caminho}: texto curto demais (${corpo.length} caracteres)`); continue; }
  paginas.push({ caminho, arquivo, html, lang, url, titulo: tituloDe(html), md });
}

if (problemas.length) {
  for (const p of problemas) console.error(`  ✗ ${p}`);
  console.error('\n  Versão para IA não foi gravada.');
  process.exit(1);
}

// ── gravar ──────────────────────────────────────────────────────────────────
rmSync(PASTA, { recursive: true, force: true });
for (const p of paginas) {
  const destino = `.${mdDe(p.caminho)}`;
  mkdirSync(dirname(destino), { recursive: true });
  writeFileSync(destino, p.md);
}

const grupos = ORDEM_GRUPOS.map((g) => [g, paginas.filter((p) => grupoDe(p.caminho) === g)]).filter(([, l]) => l.length);
const indice = `# EASY HOUSE — versão do site em texto, para assistentes de IA

> Imobiliária em Hekinan, Aichi (Japão), com atendimento em português, espanhol, inglês e japonês. Compra e aluguel de imóveis em Aichi e Mie e orientação de financiamento imobiliário para estrangeiros.

Cada link abaixo é a versão em Markdown de uma página de ${SITE}, com o mesmo conteúdo, sem layout. O endereço da página original está no topo de cada arquivo; cite a página original.

- Tudo num arquivo só: ${SITE}/llms-full.txt
- Resumo do site e do estoque de imóveis atual: ${SITE}/llms.txt
- Casas à venda (busca ao vivo): ${SITE}/comprar/imoveis · apartamentos para alugar: ${SITE}/imoveis
- Simulador de faixa de compra: ${SITE}/simular (em espanhol: ${SITE}/simular-es)

${grupos.map(([g, lista]) => `## ${g}\n\n${lista.map((p) => `- [${p.titulo}](${SITE}${mdDe(p.caminho)}) — página: ${p.url}`).join('\n')}`).join('\n\n')}

Contato: WhatsApp +81 80-2886-7708 · info@easyhouse.homes · ${SITE}/sobre
`;
writeFileSync(`${PASTA}/index.md`, indice);

const completo = `# EASY HOUSE — conteúdo completo do site em texto (${paginas.length} páginas)

> Gerado de ${SITE} em ${new Date().toISOString().slice(0, 10)}. Cada seção começa com o endereço da página original. Índice: ${SITE}/ia

${paginas.map((p) => `\n\n<!-- ${p.url} -->\n\n${p.md}`).join('\n')}
`;
writeFileSync('llms-full.txt', completo);

// <link rel="alternate"> em cada página, para quem chega pelo HTML achar o texto.
const MARCA = /\n?<link rel="alternate" type="text\/markdown"[^>]*>/g;
let ligadas = 0;
for (const p of paginas) {
  // /entregas é exportada pelo Next.js de outro repositório (easyhouse-raiox):
  // não mexer no HTML dela aqui — seria sobrescrito, e o React hidrata o <head>.
  if (p.html.includes('/_next/')) continue;
  const tag = `<link rel="alternate" type="text/markdown" href="${mdDe(p.caminho)}" title="${p.lang === 'es' ? 'Versión en texto para IA' : 'Versão em texto para IA'}">`;
  const novo = p.html.replace(MARCA, '').replace(/<\/head>/i, `${tag}\n</head>`);
  if (novo !== p.html) { writeFileSync(p.arquivo, novo); ligadas++; }
}

// ── porteiro: assistente de IA recebe o texto no mesmo endereço ──────────────
// Quem se identifica como robô de assistente de IA (ou pede text/markdown no
// Accept) recebe o .md no próprio endereço da página; pessoas, Googlebot e
// Bingbot recebem o HTML. Os buscadores não entram na lista: para eles nada
// muda, então não há cloaking. A lista de caminhos sai daqui para o vercel.json
// para nunca mandar um robô para um .md que não existe (imóvel, simulador).
export const ROBOS_IA = 'GPTBot|ChatGPT-User|OAI-SearchBot|ClaudeBot|Claude-User|Claude-SearchBot|PerplexityBot|Perplexity-User|MistralAI-User|DuckAssistBot';
// O vercel.json recusa "source" com mais de 4096 caracteres: a lista vai em
// blocos de até 2500, uma regra por bloco (o blog passou de 100 posts em 15/12/2026).
const LIMITE_FONTE = 2500;
const fontes = [];
for (const alt of paginas.map((p) => p.caminho.slice(1).replace(/[.*+?^${}()[\]\\]/g, '\\$&'))) {
  const atual = fontes.at(-1);
  if (atual && `/:caminho(${[...atual, alt].join('|')})`.length <= LIMITE_FONTE) atual.push(alt);
  else fontes.push([alt]);
}
const pedidos = [
  { type: 'header', key: 'user-agent', value: `.*(${ROBOS_IA}).*` },
  { type: 'header', key: 'accept', value: '.*text/markdown.*' },
];
// No Vercel, o arquivo estático da página ganha da regra de rewrite do
// vercel.json (testado em 14/12/2026: o robô recebia o HTML). Por isso o
// porteiro é um middleware, que roda antes de tudo. Gerado aqui, com a lista
// de páginas que têm .md, para nunca mandar um robô a um arquivo inexistente.
const vercel = JSON.parse(readFileSync('vercel.json', 'utf8'));
const doPorteiro = (r) => r.source?.startsWith('/:caminho(');
vercel.rewrites = vercel.rewrites.filter((r) => !doPorteiro(r));
vercel.headers = [...vercel.headers.filter((r) => !doPorteiro(r)),
  // A resposta muda conforme quem pede: cache nenhum pode misturar as duas.
  ...fontes.map((f) => ({ source: `/:caminho(${f.join('|')})`, headers: [{ key: 'Vary', value: 'User-Agent, Accept' }] })),
];
writeFileSync('vercel.json', JSON.stringify(vercel, null, 2) + '\n');

const caminhosMd = paginas.map((p) => p.caminho);
// O matcher vira uma rota só, e a Vercel recusa rota com mais de 4096
// caracteres (o deploy de 15/12/2026 falhou com 160 páginas listadas uma a
// uma). Seção com subpáginas entra como prefixo (/blog/:path* cobre /blog);
// quem decide se a página tem .md é o Set PAGINAS, dentro do middleware.
const secoes = [...new Set(caminhosMd.filter((c) => c.split('/').length > 2).map((c) => c.split('/')[1]))].sort();
const matcher = [...caminhosMd.filter((c) => c.split('/').length === 2 && !secoes.includes(c.slice(1))), ...secoes.map((s) => `/${s}/:path*`)];
if (JSON.stringify(matcher).length > 3000) throw new Error(`matcher do middleware com ${JSON.stringify(matcher).length} caracteres: a Vercel recusa rota acima de 4096`);
writeFileSync('middleware.js', `// GERADO por build-ia.mjs — não editar à mão.
//
// Porteiro: assistente de IA (pelo user-agent) ou quem pede text/markdown
// recebe a versão em texto (/ia/<caminho>.md) no próprio endereço da página.
// Pessoas, Googlebot e Bingbot seguem com o HTML: para buscador nada muda.

const PAGINAS = new Set(${JSON.stringify(caminhosMd)});
const ROBOS = /${ROBOS_IA}/i;

export const config = { matcher: ${JSON.stringify(matcher)} };

export default async function middleware(request) {
  const url = new URL(request.url);
  const ua = request.headers.get('user-agent') || '';
  const accept = request.headers.get('accept') || '';
  const querTexto = ROBOS.test(ua) || accept.includes('text/markdown');
  if (!querTexto || !PAGINAS.has(url.pathname)) return new Response(null, { headers: { 'x-middleware-next': '1' } });
  const md = await fetch(new URL('/ia' + url.pathname + '.md', url.origin));
  if (!md.ok) return new Response(null, { headers: { 'x-middleware-next': '1' } });
  return new Response(md.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Vary': 'User-Agent, Accept',
      'Link': '<' + url.origin + url.pathname + '>; rel="canonical", <https://easyhouse.homes/ia>; rel="index"',
      'Cache-Control': 'public, max-age=0, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
`);

const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
console.log(`  versão para IA: ${paginas.length} páginas em /${PASTA}, llms-full.txt ${kb(Buffer.byteLength(completo))}, ${ligadas} HTML atualizados`);
