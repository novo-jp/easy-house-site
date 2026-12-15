/**
 * Os dois botões do topo — imóveis à venda e simular — em todas as páginas.
 *
 * Pedido da Easy House (15/12/2026). O menu vive em lib/casas-layout.json, mas
 * está copiado em cada HTML estático: uma página nova com menu antigo passaria
 * despercebida. Ficam de fora o simulador, que é funil e já é um dos destinos,
 * e o painel de acompanhamento, que é área de cliente.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { navAtual } from '../lib/casas-html.mjs';
import { navEs } from '../lib/layout-es.mjs';

const RAIZ = new URL('../', import.meta.url);
// index-v1 e index-v2 são rascunhos locais (.gitignore), fora do ar.
const SEM_BOTOES = new Set(['index-v1.html', 'index-v2.html', 'simular.html', 'simular-es.html', 'acompanhamento.html', 'admin-taxas.html']);
const paginas = ['', 'blog/', 'respostas/', 'dicionario-imobiliario/', 'es/'].flatMap((d) =>
  readdirSync(new URL(d || '.', RAIZ)).filter((f) => f.endsWith('.html')).map((f) => d + f));

const temPar = (html) =>
  (/href="\/comprar\/imoveis"/.test(html) && /href="\/simular"/.test(html)) ||
  (/href="\/es\/casas-en-venta"/.test(html) && /href="\/simular-es"/.test(html));

describe('botões do topo', () => {
  test('toda página estática traz os dois no cabeçalho', () => {
    assert.ok(paginas.length > 150, `só ${paginas.length} páginas encontradas`);
    for (const p of paginas) {
      if (SEM_BOTOES.has(p)) continue;
      const html = readFileSync(new URL(p, RAIZ), 'utf8');
      const topo = html.match(/<div class="nav__portas">[\s\S]*?<\/div>|<nav class="portas"[\s\S]*?<\/nav>|<nav aria-label="Seções"[\s\S]*?<\/nav>/);
      assert.ok(topo, `${p}: sem os botões do topo`);
      assert.ok(temPar(topo[0]), `${p}: falta um dos dois destinos`);
    }
  });

  test('na lista de imóveis o botão vira o item atual, com um só atributo class', () => {
    const atual = navAtual('/comprar/imoveis').match(/<a [^>]*aria-current="page"[^>]*>/g);
    assert.equal(atual.length, 1);
    assert.match(atual[0], /class="active porta porta--casas"/);
    assert.equal(atual[0].match(/class=/g).length, 1);
  });

  test('o menu em espanhol aponta para as páginas em espanhol', () => {
    const portas = navEs.match(/<div class="nav__portas">[\s\S]*?<\/div>/)[0];
    assert.match(portas, /href="\/es\/casas-en-venta"/);
    assert.match(portas, /href="\/simular-es"/);
    assert.doesNotMatch(portas, /Imóveis|parcela|leva/);
  });

  // O botão do resultado apontou para /imoveis (aluguel) até 15/12/2026.
  test('o resultado do simulador leva às casas à venda, nunca ao aluguel', () => {
    for (const p of ['simular.html', 'simular-es.html']) {
      const html = readFileSync(new URL(p, RAIZ), 'utf8');
      assert.doesNotMatch(html, /href="\/imoveis"/, p);
      assert.equal(html.match(/js-verCasas"[^>]*href="\/comprar\/imoveis"/g)?.length, 2, p);
    }
  });
});
