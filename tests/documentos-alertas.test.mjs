/**
 * lib/documentos-alertas.mjs — alertas da leitura e mensagem de cobrança.
 * Dados inventados.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { alertasDaPessoa, alertasDaFicha, mensagemCobranca, dataBR } from '../lib/documentos-alertas.mjs';

let seq = 0;
/** campos: { k: valor } ou { k: [valor, confianca] } */
function doc(codigo, campos = {}, { pessoa = 'REQ', lado = null, status = 'extraido', detalhe = null } = {}) {
  seq += 1;
  const cs = {};
  for (const [k, v] of Object.entries(campos)) {
    const [valor, confianca] = Array.isArray(v) ? v : [v, 'alta'];
    cs[k] = { valor, confianca, trecho_origem: null };
  }
  return {
    id: `d${seq}`, pessoa, codigo, status, detalhe, nome_arquivo: `${codigo}_${seq}.jpg`,
    criado_em: `2026-11-27T00:00:${String(seq).padStart(2, '0')}Z`, extracao: { codigo, lado, campos: cs },
  };
}
const HOJE = '2026-11-27';
const ks = (alertas) => alertas.map((a) => a.k);
const achar = (alertas, k) => alertas.find((a) => a.k === k);
const hol = (mes, extra = {}) => doc('Holerite', { ano_mes: mes, tipo_pagamento: 'salario', total_bruto: 300000, transporte: 10000, empresa: '株式会社見本', ...extra });

describe('alertas da leitura', () => {
  test('documentos em ordem: nenhum alerta', () => {
    const a = alertasDaPessoa([
      doc('ZairyuCard', { permanente: 'sim', zairyu_shikaku: '永住者', zairyu_validade: '2030-01-01' }, { lado: 'Frente' }),
      doc('Gensen', { ano: 2025, renda_gensen: 4000000, empresa: '株式会社見本' }),
      doc('ShakaiHoken', { tipo_seguro: 'kyokai', empresa: '株式会社見本' }),
    ], { admissao: '2018-04-01' }, { hoje: HOJE });
    assert.deepEqual(a, []);
  });

  test('在留カード: vencido é erro; menos de 6 meses é aviso; 6 meses ou mais, nada', () => {
    const z = (validade) => alertasDaPessoa([doc('ZairyuCard', { permanente: 'sim', zairyu_validade: validade })], {}, { hoje: HOJE });
    const vencido = achar(z('2026-11-26'), 'zairyu_vencido');
    assert.equal(vencido.tipo, 'erro');
    assert.match(vencido.texto, /26\/11\/2026/);
    assert.match(achar(z('2027-05-26'), 'zairyu_vence').texto, /daqui a 5 meses/);
    assert.match(achar(z('2026-12-10'), 'zairyu_vence').texto, /menos de 1 mês/);
    assert.equal(achar(z('2027-05-27'), 'zairyu_vence'), undefined);
    assert.equal(achar(z('2026-11-27'), 'zairyu_vencido'), undefined, 'vence hoje: ainda vale');
  });

  test('在留カード novo junto com o velho: vale o novo', () => {
    const a = alertasDaPessoa([
      doc('ZairyuCard', { permanente: 'sim', zairyu_validade: '2026-01-01' }),
      doc('ZairyuCard', { permanente: 'sim', zairyu_validade: '2033-01-01' }),
    ], {}, { hoje: HOJE });
    assert.deepEqual(ks(a), []);
  });

  test('在留資格: 永住者 e 特別永住者 passam; o resto é erro (FLAT35)', () => {
    const v = (campos) => achar(alertasDaPessoa([doc('ZairyuCard', campos)], {}, { hoje: HOJE }), 'visto');
    assert.equal(v({ permanente: 'sim' }), undefined);
    assert.equal(v({ permanente: 'tokubetsu' }), undefined);
    assert.equal(v({ zairyu_shikaku: '特別永住者' }), undefined, 'sem o campo permanente, pelo impresso');
    const t = v({ permanente: 'teiju', zairyu_shikaku: '定住者' });
    assert.equal(t.tipo, 'erro');
    assert.match(t.texto, /定住者/);
    assert.match(t.texto, /FLAT35/);
    assert.match(v({ zairyu_shikaku: '技術・人文知識・国際業務' }).texto, /技術・人文知識・国際業務/);
    assert.equal(v({}), undefined, 'nada lido, nada a dizer');
  });

  test('源泉徴収票: mais recente de 2 anos atrás pede o do ano passado', () => {
    const a = alertasDaPessoa([doc('Gensen', { ano: 2024 }), doc('Gensen', { ano: 2023 })], {}, { hoje: HOJE });
    const g = achar(a, 'gensen_velho');
    assert.match(g.texto, /de 2024: peça o de 2025/);
    assert.deepEqual(g.dados, { ano: 2024, pedir: 2025 });
    assert.equal(achar(alertasDaPessoa([doc('Gensen', { ano: 2024 }), doc('Gensen', { ano: 2025 })], {}, { hoje: HOJE }), 'gensen_velho'), undefined);
    assert.match(achar(alertasDaPessoa([doc('Gensen', { ano: 2024 })], {}, { hoje: '2027-01-15' }), 'gensen_velho').texto, /fim de janeiro/);
  });

  test('menos de 1 ano de casa: pela ficha ou pelos documentos', () => {
    assert.match(achar(alertasDaPessoa([], { admissao: '2026-04-01' }, { hoje: HOJE }), 'pouco_tempo').texto, /01\/04\/2026, há 7 meses\./);
    assert.equal(achar(alertasDaPessoa([], { admissao: '2025-11-27' }, { hoje: HOJE }), 'pouco_tempo'), undefined, '12 meses');
    const c = doc('ContratoTrabalho', { admissao: '2026-06-01' });
    const a = achar(alertasDaPessoa([c], {}, { hoje: HOJE }), 'pouco_tempo');
    assert.match(a.texto, /— data do contrato de trabalho \(入社日\)\./);
    assert.deepEqual(a.origens.map((o) => o.id), [c.id]);
    assert.equal(achar(alertasDaPessoa([], {}, { hoje: HOJE }), 'pouco_tempo'), undefined, 'sem data, a checklist já pede');
  });

  test('国民健康保険: aviso; junto com 社会保険, só informação', () => {
    assert.equal(achar(alertasDaPessoa([doc('ShakaiHoken', { tipo_seguro: 'kokuho' })], {}, { hoje: HOJE }), 'kokuho').tipo, 'aviso');
    const ambos = alertasDaPessoa([doc('ShakaiHoken', { tipo_seguro: 'kokuho' }), doc('ShakaiHoken', { tipo_seguro: 'kumiai' })], {}, { hoje: HOJE });
    assert.equal(achar(ambos, 'kokuho').tipo, 'info');
  });

  test('renda pelos holerites com menos de 3 meses; com 3, nada; bônus não conta', () => {
    const adm = { admissao: '2026-07-01' };
    const dois = alertasDaPessoa([hol('2026-09'), hol('2026-10'), hol('2026-08', { tipo_pagamento: 'bonus' })], adm,
      { hoje: HOJE, incluirBonus: ['2026-08'] });
    const p = achar(dois, 'poucos_holerites');
    assert.match(p.texto, /2 holerites/);
    assert.equal(p.origens.length, 2);
    assert.equal(achar(alertasDaPessoa([hol('2026-08'), hol('2026-09'), hol('2026-10')], adm, { hoje: HOJE }), 'poucos_holerites'), undefined);
    // o corretor tirou um mês na revisão: o alerta acompanha
    assert.match(achar(alertasDaPessoa([hol('2026-08'), hol('2026-09'), hol('2026-10')], adm, { hoje: HOJE, descartar: ['2026-08'] }), 'poucos_holerites').texto, /2 holerites/);
  });

  test('erros primeiro; documento com erro de leitura não entra', () => {
    const a = alertasDaPessoa([
      doc('ShakaiHoken', { tipo_seguro: 'kokuho' }),
      doc('ZairyuCard', { permanente: 'teiju', zairyu_validade: '2020-01-01' }),
      doc('Gensen', { ano: 2020 }, { status: 'erro' }),
    ], {}, { hoje: HOJE });
    assert.deepEqual(a.map((x) => x.tipo), ['erro', 'erro', 'aviso']);
    assert.equal(achar(a, 'gensen_velho'), undefined);
  });

  test('ficha: co-devedor só quando ativo', () => {
    const arquivos = [doc('ShakaiHoken', { tipo_seguro: 'kokuho' }, { pessoa: 'CO' })];
    assert.deepEqual(alertasDaFicha(arquivos, { ficha: {}, codevedor: { ativo: false } }, { hoje: HOJE }).map((p) => p.pessoa), ['REQ']);
    const [req, co] = alertasDaFicha(arquivos, { ficha: {}, codevedor: { ativo: true, nome: 'B' } }, { hoje: HOJE });
    assert.deepEqual(req.alertas, []);
    assert.deepEqual(ks(co.alertas), ['kokuho']);
    assert.equal(co.nome, 'B');
  });

  test('dataBR', () => {
    assert.equal(dataBR('2027-03-31'), '31/03/2027');
    assert.equal(dataBR(''), '');
  });
});

describe('mensagem de cobrança', () => {
  test('ficha vazia: pede a lista oficial, sem título de pessoa', () => {
    const m = mensagemCobranca([], { ficha: { nome: 'TESTE MIHON' } }, { hoje: HOJE, assinatura: 'Ana — EASY HOUSE' });
    assert.match(m, /^Olá, tudo bem\?/);
    assert.match(m, /• 在留カード \(cartão de residente\) — frente e verso/);
    assert.match(m, /• 運転免許証 \(carteira de motorista\) — frente e verso \(se não tiver carteira, é só avisar\)/);
    assert.match(m, /• Carta ou cartão do seguro saúde/);
    assert.match(m, /• 源泉徴収票 de 2025/);
    assert.match(m, /• Data em que entrou na empresa atual/, 'sem admissão, pergunta');
    assert.match(m, /マイナンバー/);
    assert.match(m, /Ana — EASY HOUSE$/);
    assert.doesNotMatch(m, /\*TESTE MIHON\*/);
    assert.doesNotMatch(m, /Empréstimo|雇用契約書/, 'opcionais não são cobrados');
  });

  test('só o que falta; troca de 在留カード e de 源泉徴収票 velho; holerites contados', () => {
    const arquivos = [
      doc('ZairyuCard', { permanente: 'sim', zairyu_validade: '2027-02-01' }, { lado: 'Frente' }),
      doc('ZairyuCard', {}, { lado: 'Verso' }),
      doc('Menkyo', {}, { lado: 'Frente' }),
      doc('ShakaiHoken', { tipo_seguro: 'kyokai' }),
      doc('Gensen', { ano: 2024 }),
      hol('2026-09'),
    ];
    const m = mensagemCobranca(arquivos, { ficha: { admissao: '2026-05-01', carteira: 'sim' } }, { hoje: HOJE });
    assert.match(m, /• 在留カード renovado, frente e verso \(o atual vence em 01\/02\/2027\)/);
    assert.match(m, /• 運転免許証 \(carteira de motorista\) — verso\n/, 'carteira = sim: sem o "se não tiver"');
    assert.doesNotMatch(m, /seguro saúde/);
    assert.match(m, /• 源泉徴収票 de 2025 \(o que temos é de 2024\)/);
    assert.match(m, /• Holerites \(給与明細\) dos últimos 3 meses — já temos 1, faltam 2/);
  });

  test('com co-devedor: um bloco por pessoa, quem não deve nada fica de fora; nada faltando → null', () => {
    const tudo = (pessoa) => [
      doc('ZairyuCard', { permanente: 'sim', zairyu_validade: '2031-01-01' }, { pessoa, lado: 'Frente' }),
      doc('ZairyuCard', {}, { pessoa, lado: 'Verso' }),
      doc('ShakaiHoken', { tipo_seguro: 'kyokai' }, { pessoa }),
      doc('Gensen', { ano: 2025 }, { pessoa }),
    ];
    const conteudo = { ficha: { nome: 'TESTE MIHON', carteira: 'nao', admissao: '2015-01-01' }, codevedor: { ativo: true, nome: 'MARIA MIHON', carteira: 'nao', admissao: '2015-01-01' } };
    const m = mensagemCobranca(tudo('REQ'), conteudo, { hoje: HOJE });
    assert.match(m, /\*MARIA MIHON\*\n• 在留カード/);
    assert.doesNotMatch(m, /\*TESTE MIHON\*/);
    assert.equal(mensagemCobranca([...tudo('REQ'), ...tudo('CO')], conteudo, { hoje: HOJE }), null);
  });
});
