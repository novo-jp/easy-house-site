// GERADO por build-ia.mjs — não editar à mão.
//
// Porteiro: assistente de IA (pelo user-agent) ou quem pede text/markdown
// recebe a versão em texto (/ia/<caminho>.md) no próprio endereço da página.
// Pessoas, Googlebot e Bingbot seguem com o HTML: para buscador nada muda.

const PAGINAS = new Set(["/sobre","/entregas","/quanto-custa-casa-japao","/custo-inicial-aluguel-japao","/financiamento-imovel-japao","/guia-comprar-casa-japao","/financiamento-trabalho-haken","/financiamento-autonomo","/renda-minima-financiamento","/documentos-financiamento","/es/gastos-comprar-vivienda","/es/financiamiento-hipotecario-tokai","/es/guia-comprar-casa-japon","/es/hipoteca-trabajo-haken","/es/hipoteca-trabajador-independiente","/es/ingresos-para-hipoteca","/es/documentos-hipoteca","/guias","/dicionario-imobiliario","/duvidas","/blog","/respostas","/dicionario-imobiliario/baibai-keiyaku","/dicionario-imobiliario/chukai-tesuryo","/dicionario-imobiliario/hikiwatashi","/dicionario-imobiliario/hon-shinsa","/dicionario-imobiliario/jitsuin","/dicionario-imobiliario/jizen-shinsa","/dicionario-imobiliario/juuyo-jiko-setsumei","/dicionario-imobiliario/kaitsuke-shomeisho","/dicionario-imobiliario/keiyaku-futekigo-sekinin","/dicionario-imobiliario/kenpeiritsu","/dicionario-imobiliario/kensazumisho","/dicionario-imobiliario/kessai","/dicionario-imobiliario/loan-tokuyaku","/dicionario-imobiliario/naiken","/dicionario-imobiliario/setback","/dicionario-imobiliario/setsudo-gimu","/dicionario-imobiliario/shakuchiken","/dicionario-imobiliario/shigaika-chosei-kuiki","/dicionario-imobiliario/shihoshoshi","/dicionario-imobiliario/shin-taishin","/dicionario-imobiliario/shoyuken","/dicionario-imobiliario/teitoken","/dicionario-imobiliario/tetsukekin","/dicionario-imobiliario/toki","/dicionario-imobiliario/tsubo","/dicionario-imobiliario/yosekiritsu","/dicionario-imobiliario/yoto-chiiki","/blog/casa-usada-antiga-e-terremoto","/blog/checklist-primeira-visita-casa","/blog/como-ler-anuncio-imobiliario-japones","/blog/hazard-map-antes-de-comprar","/blog/o-que-significa-3ldk","/blog/perguntas-para-imobiliaria-antes-contrato","/casa-nova-usada-ou-sob-encomenda","/contrato-compra-imovel-japao","/terreno-e-direitos-imovel-japao","/respostas/dividas-no-cartao-financiamento-casa","/respostas/idade-limite-financiamento-casa","/respostas/nome-sujo-cartao-quanto-tempo-financiamento","/respostas/tempo-de-trabalho-para-financiar-casa"]);
const ROBOS = /GPTBot|ChatGPT-User|OAI-SearchBot|ClaudeBot|Claude-User|Claude-SearchBot|PerplexityBot|Perplexity-User|MistralAI-User|DuckAssistBot/i;

export const config = { matcher: ["/sobre","/entregas","/quanto-custa-casa-japao","/custo-inicial-aluguel-japao","/financiamento-imovel-japao","/guia-comprar-casa-japao","/financiamento-trabalho-haken","/financiamento-autonomo","/renda-minima-financiamento","/documentos-financiamento","/es/gastos-comprar-vivienda","/es/financiamiento-hipotecario-tokai","/es/guia-comprar-casa-japon","/es/hipoteca-trabajo-haken","/es/hipoteca-trabajador-independiente","/es/ingresos-para-hipoteca","/es/documentos-hipoteca","/guias","/dicionario-imobiliario","/duvidas","/blog","/respostas","/dicionario-imobiliario/baibai-keiyaku","/dicionario-imobiliario/chukai-tesuryo","/dicionario-imobiliario/hikiwatashi","/dicionario-imobiliario/hon-shinsa","/dicionario-imobiliario/jitsuin","/dicionario-imobiliario/jizen-shinsa","/dicionario-imobiliario/juuyo-jiko-setsumei","/dicionario-imobiliario/kaitsuke-shomeisho","/dicionario-imobiliario/keiyaku-futekigo-sekinin","/dicionario-imobiliario/kenpeiritsu","/dicionario-imobiliario/kensazumisho","/dicionario-imobiliario/kessai","/dicionario-imobiliario/loan-tokuyaku","/dicionario-imobiliario/naiken","/dicionario-imobiliario/setback","/dicionario-imobiliario/setsudo-gimu","/dicionario-imobiliario/shakuchiken","/dicionario-imobiliario/shigaika-chosei-kuiki","/dicionario-imobiliario/shihoshoshi","/dicionario-imobiliario/shin-taishin","/dicionario-imobiliario/shoyuken","/dicionario-imobiliario/teitoken","/dicionario-imobiliario/tetsukekin","/dicionario-imobiliario/toki","/dicionario-imobiliario/tsubo","/dicionario-imobiliario/yosekiritsu","/dicionario-imobiliario/yoto-chiiki","/blog/casa-usada-antiga-e-terremoto","/blog/checklist-primeira-visita-casa","/blog/como-ler-anuncio-imobiliario-japones","/blog/hazard-map-antes-de-comprar","/blog/o-que-significa-3ldk","/blog/perguntas-para-imobiliaria-antes-contrato","/casa-nova-usada-ou-sob-encomenda","/contrato-compra-imovel-japao","/terreno-e-direitos-imovel-japao","/respostas/dividas-no-cartao-financiamento-casa","/respostas/idade-limite-financiamento-casa","/respostas/nome-sujo-cartao-quanto-tempo-financiamento","/respostas/tempo-de-trabalho-para-financiar-casa"] };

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
