/**
 * Texto abaixo das casas em /comprar/imoveis (17/12/2026): quem é a Easy House,
 * cidades, financiamento e endereço. Os números e as cidades saem do acervo.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textoSobreACompra } from '../api/casas-lista.mjs';
import { trechosVetados } from '../lib/tema-excluido.mjs';

const casas = (n, cidade, prefeitura) => Array.from({ length: n }, (_, i) => ({ codigo: `${cidade}${i}`, cidade, cidadeJp: '', prefeitura, preco: 3e7 }));
const visivel = (h) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('cita o que o público procura, com links para as páginas certas', () => {
  const html = textoSobreACompra([...casas(6, 'Toyota', 'Aichi'), ...casas(7, 'Suzuka', 'Mie')]);
  const txt = visivel(html).toLowerCase();
  for (const k of ['casas à venda', 'financiamento imobiliário', 'estrangeiros', 'brasileiros', 'português', 'aichi', 'mie', 'hekinan']) assert.ok(txt.includes(k), k);
  for (const h of ['/simular', '/financiamento-imovel-japao', '/sobre', '/casas-a-venda/aichi', '/casas-a-venda/mie']) assert.ok(html.includes(`href="${h}"`), h);
  assert.deepEqual(trechosVetados(html), []);
});

test('números do acervo; cidade com poucas casas e província vazia não são citadas', () => {
  const txt = visivel(textoSobreACompra([...casas(6, 'Toyota', 'Aichi'), ...casas(2, 'Kariya', 'Aichi')]));
  assert.match(txt, /8 casas à venda em Aichi/);
  assert.match(txt, /em cidades como Toyota\s*\./);
  assert.ok(!txt.includes('Kariya') && !txt.includes('Mie'));
});
