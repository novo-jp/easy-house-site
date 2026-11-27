/**
 * lib/documentos-renda.mjs — a regra de renda da EASY HOUSE.
 * Documentos daqui são extrações inventadas (o formato que a IA grava em
 * acomp_ficha_arquivo.extracao), nada de documento real.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { calcularRendaAnual, mesmaEmpresa, admissaoDosDocumentos } from '../lib/documentos-renda.mjs';

const HOJE = '2026-11-27';
const EMPRESA = '株式会社テスト見本工業';

/** { campo: valor } → campos como a IA grava ({ valor, confianca, trecho_origem }). */
const campos = (o) => Object.fromEntries(Object.entries(o)
  .filter(([, v]) => v !== undefined)
  .map(([k, v]) => [k, { valor: v, confianca: 'alta', trecho_origem: null }]));
let seq = 0;
const doc = (codigo, nome, c, extra = {}) => ({
  id: `d${(seq += 1)}`, codigo, nome_arquivo: nome, status: 'extraido', extracao: { codigo, campos: campos(c) }, ...extra,
});
const gensen = (ano, valor, empresa = EMPRESA, extra = {}) =>
  doc('Gensen', `05_REQ_Gensen_${ano}.pdf`, { ano, renda_gensen: valor, empresa, ...extra });
const holerite = (mes, bruto, transporte = 12000, extra = {}) =>
  doc('Holerite', `06_REQ_Holerite_${mes}.jpg`, {
    ano_mes: mes, tipo_pagamento: 'salario', total_bruto: bruto, transporte: transporte ?? undefined, empresa: EMPRESA, ...extra,
  });
const textos = (r) => r.alertas.map(([, t]) => t).join('\n');
const calc = (docs, adm, op = {}) => calcularRendaAnual(docs, adm, { hoje: HOJE, ...op });

describe('regra 1 — 源泉徴収票 de ano inteiro no emprego atual', () => {
  test('só o 源泉徴収票: renda = 支払金額, base gensen', () => {
    const r = calc([gensen(2025, 4850000)], '2020-04-01');
    assert.equal(r.renda_anual, 4850000);
    assert.equal(r.renda_obs, 'gensen');
    assert.equal(r.regra, 'gensen');
    assert.equal(r.calculo, null);
    assert.deepEqual(r.alertas, []);
    assert.match(r.explicacao.join('\n'), /支払金額 ¥4,850,000/);
    assert.match(r.explicacao.join('\n'), /admissão em 2020-04-01, antes de 1º de janeiro de 2025/);
  });

  test('tem holerites do mesmo emprego também: vale o 源泉徴収票', () => {
    const r = calc([gensen(2025, 4850000), holerite('2026-09', 330000), holerite('2026-10', 330000), holerite('2026-11', 330000)], '2019-01-10');
    assert.equal(r.renda_obs, 'gensen');
    assert.equal(r.renda_anual, 4850000);
  });

  test('admissão em 2 de janeiro do próprio ano: ano incompleto, não vale', () => {
    const r = calc([gensen(2025, 4850000)], '2025-01-02');
    assert.equal(r.renda_obs, null);
    assert.equal(r.referencia.ano, 2025);
    assert.match(r.referencia.motivo, /ano incompleto/);
    assert.match(textos(r), /faltam holerites/);
  });

  test('中途就職 no próprio 源泉徴収票 também marca ano incompleto', () => {
    const r = calc([gensen(2025, 3100000, EMPRESA, { gensen_nyusha: '2025-05-07' })], null);
    assert.equal(r.renda_obs, null);
    assert.match(r.referencia.motivo, /entrou em 2025-05-07/);
  });

  test('sem data de admissão: usa, mas pede para confirmar', () => {
    const r = calc([gensen(2025, 4850000)], null);
    assert.equal(r.renda_anual, 4850000);
    assert.match(textos(r), /Sem data de admissão: confirme/);
  });

  test('源泉徴収票 velho: usa, com alerta para pedir o do ano passado', () => {
    const r = calc([gensen(2024, 4500000)], '2018-03-01');
    assert.equal(r.renda_anual, 4500000);
    assert.match(textos(r), /源泉徴収票 de 2024: peça o de 2025/);
  });

  test('dois 源泉徴収票: o mais recente', () => {
    const r = calc([gensen(2024, 4500000), gensen(2025, 4850000)], '2018-03-01');
    assert.equal(r.renda_anual, 4850000);
  });

  test('admissão tirada do 社会保険 quando a ficha não tem', () => {
    const docs = [gensen(2025, 4850000), doc('ShakaiHoken', '03_REQ_ShakaiHoken_p1.jpg', { empresa: EMPRESA, shikaku_shutoku: '2016-08-01' })];
    const r = calc(docs, null);
    assert.equal(r.renda_obs, 'gensen');
    assert.deepEqual(r.admissao, { data: '2016-08-01', origem: '社会保険 (資格取得日)' });
    assert.deepEqual(r.alertas, []);
    // e o 入社日 do contrato vence o 資格取得日
    const comContrato = [...docs, doc('ContratoTrabalho', '04_REQ_ContratoTrabalho_p1.pdf', { admissao: '2016-07-20' })];
    assert.equal(admissaoDosDocumentos(comContrato).data, '2016-07-20');
  });
});

describe('regra 2 — estimativa pelos holerites', () => {
  test('só 4 holerites: (総支給額 − 通勤手当) médio × 12, base mikomi', () => {
    const docs = [holerite('2026-07', 310500), holerite('2026-08', 313200), holerite('2026-09', 307800), holerite('2026-10', 300000)];
    const r = calc(docs, '2026-06-01');
    // 298.500 + 301.200 + 295.800 + 288.000 = 1.183.500 → média 295.875 → × 12
    assert.equal(r.calculo.media, 295875);
    assert.equal(r.renda_anual, 3550500);
    assert.equal(r.renda_obs, 'mikomi');
    assert.equal(r.regra, 'holerites');
    assert.equal(r.calculo.meses_usados, 4);
    assert.deepEqual(r.calculo.meses.map((m) => [m.ano_mes, m.base]),
      [['2026-07', 298500], ['2026-08', 301200], ['2026-09', 295800], ['2026-10', 288000]]);
    assert.deepEqual(r.calculo.descartados, []);
    assert.match(textos(r), /Menos de 1 ano no emprego atual/);
    assert.doesNotMatch(textos(r), /poucos meses/);
    const exp = r.explicacao.join('\n');
    assert.match(exp, /2026-07: ¥310,500 − 通勤手当 ¥12,000 = ¥298,500/);
    assert.match(exp, /Média de 4 meses: ¥295,875 × 12 = ¥3,550,500/);
  });

  test('holerites com 通勤手当: o transporte sai de cada mês; sem 通勤手当 lido, alerta', () => {
    const r = calc([holerite('2026-08', 300000, 18500), holerite('2026-09', 300000, 0), holerite('2026-10', 300000, null)], '2026-07-01');
    assert.deepEqual(r.calculo.meses.map((m) => m.base), [281500, 300000, 300000]);
    assert.equal(r.calculo.media, 293833);   // 881.500 / 3, arredondado
    assert.equal(r.renda_anual, 293833 * 12);
    assert.match(textos(r), /通勤手当 não lido em 2026-10/);
  });

  test('primeiro mês incompleto pela admissão no meio do mês: descartado', () => {
    const r = calc([holerite('2026-06', 150000), holerite('2026-07', 312000), holerite('2026-08', 312000), holerite('2026-09', 312000)], '2026-06-16');
    assert.deepEqual(r.calculo.meses.map((m) => m.ano_mes), ['2026-07', '2026-08', '2026-09']);
    assert.equal(r.calculo.descartados[0].ano_mes, '2026-06');
    assert.match(r.calculo.descartados[0].motivo, /admissão no dia 16/);
    assert.equal(r.renda_anual, 300000 * 12);
    assert.doesNotMatch(textos(r), /poucos meses/, '3 meses completos bastam');
  });

  test('primeiro mês incompleto pelos dias trabalhados (sem data de admissão)', () => {
    const r = calc([
      holerite('2026-06', 160000, 6000, { dias_trabalhados: 9 }), holerite('2026-07', 312000, 12000, { dias_trabalhados: 21 }),
      holerite('2026-08', 312000, 12000, { dias_trabalhados: 20 }), holerite('2026-09', 312000, 12000, { dias_trabalhados: 22 }),
    ], null);
    assert.equal(r.calculo.descartados.length, 1);
    assert.match(r.calculo.descartados[0].motivo, /9 dias trabalhados, contra 21/);
    assert.equal(r.renda_anual, 300000 * 12);
  });

  test('pagamento no mês seguinte: holerite de julho com valor baixo e admissão em 16/06 é o mês incompleto', () => {
    const r = calc([holerite('2026-07', 140000), holerite('2026-08', 312000), holerite('2026-09', 312000), holerite('2026-10', 312000)], '2026-06-16');
    assert.deepEqual(r.calculo.descartados.map((d) => d.ano_mes), ['2026-07']);
    assert.equal(r.renda_anual, 300000 * 12);
  });

  test('primeiro mês cheio não é descartado', () => {
    const r1 = calc([holerite('2026-07', 312000), holerite('2026-08', 312000), holerite('2026-09', 312000)], '2026-06-16');
    assert.deepEqual(r1.calculo.descartados, [], 'julho no valor normal');
    const r2 = calc([holerite('2026-07', 312000, 12000, { dias_trabalhados: 20 }), holerite('2026-08', 312000, 12000, { dias_trabalhados: 22 })], '2026-07-01');
    assert.deepEqual(r2.calculo.descartados, []);
  });

  test('menos de 3 holerites completos: alerta de poucos meses', () => {
    const r = calc([holerite('2026-06', 150000), holerite('2026-07', 312000), holerite('2026-08', 312000)], '2026-06-16');
    assert.equal(r.calculo.meses_usados, 2);
    assert.equal(r.renda_anual, 300000 * 12);
    assert.match(textos(r), /Renda estimada com poucos meses — banco pode recusar/);
  });

  test('bônus (賞与) fica fora, a não ser que o corretor marque', () => {
    const bonus = holerite('2026-07', 400000, 0, { tipo_pagamento: 'bonus' });
    const docs = [holerite('2026-07', 312000), holerite('2026-08', 312000), holerite('2026-09', 312000), bonus];
    const sem = calc(docs, '2026-03-01');
    assert.equal(sem.renda_anual, 300000 * 12);
    assert.match(sem.calculo.descartados[0].motivo, /bônus/);
    const com = calc(docs, '2026-03-01', { incluirBonus: [bonus.id] });
    assert.equal(com.renda_anual, 300000 * 12 + 400000);
    assert.equal(com.calculo.media, 300000, 'o bônus não entra na média mensal');
    assert.match(com.explicacao.join('\n'), /Bônus marcados pelo corretor: 2026-07 ¥400,000/);
    assert.equal(calc(docs, '2026-03-01', { incluirBonus: ['2026-07'] }).renda_anual, 300000 * 12 + 400000);
  });

  test('mês repetido conta uma vez; mês tirado pelo corretor sai da conta', () => {
    const docs = [holerite('2026-07', 312000), holerite('2026-07', 312000), holerite('2026-08', 312000), holerite('2026-09', 412000)];
    const r = calc(docs, '2026-03-01');
    assert.equal(r.calculo.meses_usados, 3);
    assert.ok(r.calculo.descartados.some((d) => d.motivo === 'mês repetido'));
    const t = calc(docs, '2026-03-01', { descartar: ['2026-09'] });
    assert.equal(t.renda_anual, 300000 * 12);
    assert.ok(t.calculo.descartados.some((d) => d.ano_mes === '2026-09' && /corretor/.test(d.motivo)));
  });

  test('documento com erro, bloqueado ou sem valor lido não entra', () => {
    const docs = [
      holerite('2026-07', 312000), holerite('2026-08', 312000), holerite('2026-09', 312000),
      { ...holerite('2026-10', 999999), status: 'bloqueado' }, { codigo: 'Holerite', status: 'erro', extracao: null },
      doc('Holerite', 'x.jpg', { ano_mes: '2026-11' }),
    ];
    const r = calc(docs, '2026-03-01');
    assert.equal(r.renda_anual, 300000 * 12);
    assert.ok(r.calculo.descartados.some((d) => d.ano_mes === '2026-11' && /総支給額 não lido/.test(d.motivo)));
  });
});

describe('regra 3 — troca de emprego', () => {
  test('源泉徴収票 do emprego antigo + holerites do novo: vale o emprego atual, 源泉徴収票 como referência', () => {
    const NOVO = '新工業株式会社';
    const docs = [
      gensen(2025, 5200000, '株式会社旧ファクトリー'),
      holerite('2026-02', 420000, 15000, { empresa: '株式会社旧ファクトリー' }),   // último do emprego antigo
      holerite('2026-05', 290000, 10000, { empresa: NOVO }), holerite('2026-06', 290000, 10000, { empresa: NOVO }),
      holerite('2026-07', 290000, 10000, { empresa: NOVO }), holerite('2026-08', 290000, 10000, { empresa: NOVO }),
    ];
    const r = calc(docs, '2026-04-01');
    assert.equal(r.renda_obs, 'mikomi');
    assert.equal(r.renda_anual, 280000 * 12);
    assert.deepEqual(r.referencia, {
      ano: 2025, valor: 5200000, empresa: '株式会社旧ファクトリー', documento: '05_REQ_Gensen_2025.pdf',
      motivo: 'é de outro empregador (株式会社旧ファクトリー)',
    });
    assert.ok(r.calculo.descartados.some((d) => d.ano_mes === '2026-02' && /outra empresa/.test(d.motivo)));
    assert.match(r.explicacao.join('\n'), /源泉徴収票 de 2025 \(¥5,200,000\) fica só como referência/);
  });

  test('mesmo empregador, ano incompleto + holerites deste ano: estimativa, 源泉徴収票 como referência', () => {
    const docs = [gensen(2025, 3100000), holerite('2026-08', 312000), holerite('2026-09', 312000), holerite('2026-10', 312000)];
    const r = calc(docs, '2025-05-07');
    assert.equal(r.renda_obs, 'mikomi');
    assert.equal(r.renda_anual, 300000 * 12);
    assert.match(r.referencia.motivo, /ano incompleto no emprego atual \(admissão 2025-05-07\)/);
  });

  test('holerite de antes da admissão não entra, mesmo sem nome de empresa', () => {
    const r = calc([holerite('2026-03', 500000, 0, { empresa: undefined }), holerite('2026-05', 312000), holerite('2026-06', 312000), holerite('2026-07', 312000)], '2026-05-01');
    assert.ok(r.calculo.descartados.some((d) => d.ano_mes === '2026-03' && /antes da admissão/.test(d.motivo)));
    assert.equal(r.renda_anual, 300000 * 12);
  });

  test('empresa da ficha manda, quando informada', () => {
    const docs = [gensen(2025, 4850000, 'ABC派遣株式会社'), holerite('2026-09', 312000)];
    assert.equal(calc(docs, '2019-04-01', { empresa: 'ABC派遣' }).renda_obs, 'gensen');
    assert.equal(calc(docs, '2019-04-01', { empresa: 'Outra Empresa' }).renda_obs, null, 'holerite de outra empresa também sai');
  });
});

describe('sem dados', () => {
  test('nada para calcular', () => {
    const r = calc([], null);
    assert.equal(r.renda_anual, null);
    assert.equal(r.renda_obs, null);
    assert.deepEqual(r.alertas, [['erro', 'Sem 源泉徴収票 nem holerites: não dá para calcular a renda.']]);
    assert.equal(calcularRendaAnual(null).renda_anual, null);
  });

  test('só bônus, sem marcar: nenhum holerite usado', () => {
    const r = calc([holerite('2026-07', 400000, 0, { tipo_pagamento: 'bonus' })], '2026-01-05');
    assert.equal(r.renda_anual, null);
    assert.match(textos(r), /Nenhum holerite do emprego atual/);
  });
});

describe('mesma empresa', () => {
  test('ignora 株式会社, (株), largura e espaços', () => {
    assert.equal(mesmaEmpresa('株式会社テスト見本工業', 'テスト見本工業'), true);
    assert.equal(mesmaEmpresa('㈱テスト見本工業', 'テスト見本工業 株式会社'), true);
    assert.equal(mesmaEmpresa('ＡＢＣ派遣（株）', 'abc派遣'), true);
    assert.equal(mesmaEmpresa('テスト見本工業', '別の会社'), false);
    assert.equal(mesmaEmpresa('', 'テスト'), null);
    assert.equal(mesmaEmpresa(null, null), null);
  });
});

describe('os 6 documentos do teste em produção (27/11/2026)', () => {
  test('源泉徴収票 de 2025 + 3 holerites da mesma empresa, sem data de admissão: vale o 源泉徴収票', () => {
    const docs = [
      gensen(2025, 4850000),
      holerite('2026-08', 310500), holerite('2026-09', 313200), holerite('2026-10', 307800),
      doc('Emprestimo', '07_REQ_Emprestimo_TesteMihonFinance.jpg', { parcela: 42000, saldo: 1512000 }),
    ];
    const r = calc(docs, null);
    assert.equal(r.renda_anual, 4850000);
    assert.equal(r.renda_obs, 'gensen');
    assert.match(textos(r), /Sem data de admissão/);
    // com a ficha dizendo que entrou em 2026-07-01, a regra muda para os holerites
    const novo = calc(docs, '2026-07-01');
    assert.equal(novo.renda_obs, 'mikomi');
    assert.equal(novo.calculo.media, Math.round((298500 + 301200 + 295800) / 3));
  });
});
