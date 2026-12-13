import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { htmlParaMarkdown } from '../lib/html-para-md.mjs';

const md = (corpo) => htmlParaMarkdown(`<html><body><nav>menu</nav><main>${corpo}</main><footer>rodapé</footer></body></html>`);

test('só o <main>: menu e rodapé ficam de fora', () => {
  const r = md('<h1>Título</h1><p>Texto.</p>');
  assert.equal(r, '# Título\n\nTexto.\n');
});

test('links viram endereço absoluto; âncoras ficam só com o texto', () => {
  const r = md('<p>Veja <a href="/duvidas">as dúvidas</a>, <a href="#topo">o topo</a> e <a href="https://laws.e-gov.go.jp/x">a lei</a>.</p>');
  assert.equal(r, 'Veja [as dúvidas](https://easyhouse.homes/duvidas), o topo e [a lei](https://laws.e-gov.go.jp/x).\n');
});

test('interface some: botões, formulário, ícones, caixa de chamada, rótulo decorativo', () => {
  const r = md(`<p class="eyebrow">Guia</p><h2>Seção</h2><svg><path d="M0"/></svg>
    <label for="b">Buscar</label><input id="b" type="search"/>
    <section class="simular"><h3>Fale conosco</h3><p class="btn-row"><a class="btn" href="https://wa.me/1">WhatsApp</a></p></section>
    <span aria-hidden="true">→</span><p>Conteúdo.</p>`);
  assert.equal(r, '## Seção\n\nConteúdo.\n');
});

test('listas, aninhadas e numeradas', () => {
  const r = md('<ol><li>Um<ul><li>a</li><li>b</li></ul></li><li><strong>Dois</strong></li></ol>');
  assert.equal(r, '1. Um\n  - a\n  - b\n2. **Dois**\n');
});

test('tabela com cabeçalho; barra vertical escapada', () => {
  const r = md('<table><thead><tr><th>Faixa</th><th>Casas</th></tr></thead><tbody><tr><td>A | B</td><td>13</td></tr></tbody></table>');
  assert.equal(r, '| Faixa | Casas |\n| --- | --- |\n| A \\| B | 13 |\n');
});

test('definições e pergunta de FAQ', () => {
  const r = md('<dl><dt>Leitura</dt><dd>てつけきん</dd></dl><div class="faq__item"><p class="faq__q">Pode?</p><div class="faq__a">Pode.</div></div>');
  assert.equal(r, '- **Leitura:** てつけきん\n\n### Pode?\n\nPode.\n');
});

test('grade de cartões vira lista com título, rótulo e resumo', () => {
  const r = md('<div class="cartoes"><a class="cartao" href="/blog/x"><em>02/11/2026</em><strong>Artigo</strong><span>Resumo.</span></a></div>');
  assert.equal(r, '- [Artigo](https://easyhouse.homes/blog/x) (02/11/2026) — Resumo.\n');
});

test('entidades e ênfase em título', () => {
  const r = md('<h1>Casa &amp; terreno <em>no Japão</em></h1><p>¥1&nbsp;000 &mdash; ok</p>');
  assert.equal(r, '# Casa & terreno no Japão\n\n¥1 000 — ok\n');
});

test('página real: verbete do dicionário mantém fontes e tira a chamada de WhatsApp', () => {
  const r = htmlParaMarkdown(readFileSync(new URL('../dicionario-imobiliario/tetsukekin.html', import.meta.url), 'utf8'));
  assert.match(r, /^# 手付金/m);
  assert.match(r, /## Fontes\n\n- \[宅地建物取引業法/);
  assert.doesNotMatch(r, /wa\.me|<|Simular minha parcela/);
});

test('regra de produto marcada (data-fato-produto) fica só no HTML', () => {
  const r = md('<table><tr><th>Item</th><th>Flat 35</th></tr><tr data-fato-produto="flat35"><td>Estrangeiros</td><td>regra</td></tr><tr><td>Prazo</td><td>35 anos</td></tr></table>');
  assert.equal(r, '| Item | Flat 35 |\n| --- | --- |\n| Prazo | 35 anos |\n');
});
