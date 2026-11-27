/**
 * lib/documentos-checklist.mjs — checklist da lista oficial por pessoa e a
 * sugestão de quem é o documento. Dados inventados.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  checklistDaPessoa, checklistDaFicha, pessoaSugerida, palavrasDoNome, mesesEntre, ITENS, TIPOS, ROTULOS,
  CODIGOS, CAMPOS_DO_CODIGO,
} from '../lib/documentos-checklist.mjs';

let seq = 0;
const doc = (codigo, { status = 'extraido', pessoa = 'REQ', lado = null, detalhe = null, campos = {} } = {}) => ({
  id: `d${(seq += 1)}`, pessoa, codigo, status, detalhe,
  extracao: { codigo, lado, detalhe, campos: Object.fromEntries(Object.entries(campos).map(([k, v]) => [k, { valor: v, confianca: 'alta' }])) },
});
const holerite = (mes, extra = {}) => doc('Holerite', { detalhe: mes, campos: { ano_mes: mes, tipo_pagamento: 'salario', total_bruto: 300000 }, ...extra });
const porK = (itens) => Object.fromEntries(itens.map((i) => [i.k, i]));
const HOJE = '2026-11-27';

describe('checklist de uma pessoa', () => {
  test('ficha vazia: tudo faltando, opcionais como opcionais, holerites dependem da admissão', () => {
    const c = porK(checklistDaPessoa([], {}, { hoje: HOJE }));
    assert.deepEqual(Object.keys(c), ITENS.map((i) => i.k));
    for (const k of ['zairyu_frente', 'zairyu_verso', 'menkyo_frente', 'menkyo_verso', 'shakai', 'gensen']) assert.equal(c[k].status, 'falta', k);
    assert.equal(c.holerites.status, 'indefinido');
    assert.match(c.holerites.nota, /admissão/);
    assert.equal(c.emprestimo.status, 'opcional');
    assert.equal(c.contrato.status, 'opcional');
    assert.match(c.menkyo_frente.nota, /carteira/);
  });

  test('frente e verso contam separados; arquivo sem lado é apontado', () => {
    const c = porK(checklistDaPessoa([
      doc('ZairyuCard', { lado: 'Frente', detalhe: 'Frente' }),
      doc('Menkyo', { detalhe: 'p1' }),
    ], {}, { hoje: HOJE }));
    assert.equal(c.zairyu_frente.status, 'ok');
    assert.equal(c.zairyu_verso.status, 'falta');
    assert.equal(c.menkyo_frente.status, 'falta');
    assert.match(c.menkyo_frente.nota, /sem frente\/verso/);
  });

  test('lado vindo só do detalhe (corrigido pelo corretor) também vale', () => {
    const d = doc('ZairyuCard', { detalhe: 'Verso' });
    d.extracao.lado = null;
    assert.equal(porK(checklistDaPessoa([d], {}, { hoje: HOJE })).zairyu_verso.status, 'ok');
  });

  test('sem carteira na ficha: 免許 não se aplica', () => {
    const c = porK(checklistDaPessoa([], { carteira: 'nao' }, { hoje: HOJE }));
    assert.equal(c.menkyo_frente.status, 'na');
    assert.equal(c.menkyo_verso.status, 'na');
  });

  test('erro, bloqueado e processando não contam como recebido', () => {
    const c = porK(checklistDaPessoa([
      doc('Gensen', { status: 'erro' }), doc('ShakaiHoken', { status: 'bloqueado' }), doc('Gensen', { status: 'processando' }),
      doc('ShakaiHoken', { status: 'aplicado' }),
    ], {}, { hoje: HOJE }));
    assert.equal(c.gensen.status, 'falta');
    assert.equal(c.shakai.status, 'ok');
  });

  test('holerites: exigidos com menos de 1 ano de casa, x de 3', () => {
    const recente = { admissao: '2026-03-01' };
    let c = porK(checklistDaPessoa([holerite('2026-09'), holerite('2026-10')], recente, { hoje: HOJE }));
    assert.equal(c.holerites.status, 'falta');
    assert.match(c.holerites.nota, /^2 de 3/);
    c = porK(checklistDaPessoa([holerite('2026-08'), holerite('2026-09'), holerite('2026-10'), holerite('2026-10')], recente, { hoje: HOJE }));
    assert.equal(c.holerites.status, 'ok', 'mês repetido conta uma vez só, mas são 3 meses');
    assert.equal(c.holerites.nota, '3 meses');
    c = porK(checklistDaPessoa([holerite('2026-08'), holerite('2026-09'), holerite('2026-07-Bonus', { campos: { ano_mes: '2026-07', tipo_pagamento: 'bonus' } })], recente, { hoje: HOJE }));
    assert.equal(c.holerites.status, 'falta', 'bônus não conta como mês');
  });

  test('holerites: com 1 ano ou mais de casa, não se aplica', () => {
    const c = porK(checklistDaPessoa([], { admissao: '2025-11-27' }, { hoje: HOJE }));
    assert.equal(c.holerites.status, 'na');
    assert.match(c.holerites.nota, /12 meses/);
    assert.equal(porK(checklistDaPessoa([], { admissao: '2025-11-28' }, { hoje: HOJE })).holerites.status, 'falta', '11 meses');
  });

  test('admissão sai dos documentos quando a ficha não tem', () => {
    const c = porK(checklistDaPessoa([doc('ShakaiHoken', { campos: { shikaku_shutoku: '2026-06-01' } })], {}, { hoje: HOJE }));
    assert.equal(c.holerites.status, 'falta');
    assert.match(c.holerites.nota, /5 meses/);
  });

  test('opcionais recebidos ficam ok, com a contagem', () => {
    const c = porK(checklistDaPessoa([doc('Emprestimo'), doc('Emprestimo')], {}, { hoje: HOJE }));
    assert.equal(c.emprestimo.status, 'ok');
    assert.equal(c.emprestimo.nota, '2 arquivos');
    assert.equal(c.emprestimo.arquivos.length, 2);
  });
});

describe('checklist da ficha', () => {
  test('co-devedor só quando ativo; cada um com os seus documentos', () => {
    const arquivos = [doc('Gensen'), doc('Gensen', { pessoa: 'CO' })];
    assert.deepEqual(checklistDaFicha(arquivos, { ficha: { nome: 'A' }, codevedor: { ativo: false } }).map((p) => p.pessoa), ['REQ']);
    const [req, co] = checklistDaFicha(arquivos, { ficha: { nome: 'A' }, codevedor: { ativo: true, nome: 'B', carteira: 'nao' } }, { hoje: HOJE });
    assert.equal(co.pessoa, 'CO');
    assert.equal(co.nome, 'B');
    assert.equal(porK(req.itens).gensen.arquivos.length, 1);
    assert.equal(porK(co.itens).gensen.status, 'ok');
    assert.equal(porK(co.itens).menkyo_frente.status, 'na');
    assert.equal(req.faltam, 5);   // 在留 ×2, 免許 ×2, 社保
    assert.equal(co.faltam, 3);    // 在留 ×2, 社保
  });
});

describe('de quem é o documento', () => {
  const req = { nome: 'João da Silva Teste', furigana: 'ジョアン ダ シルバ' };
  const co = { ativo: true, nome: 'Maria Souza Teste', alias: 'MARIA' };

  test('palavras sem acento, sem partícula, kana inteiro', () => {
    assert.deepEqual(palavrasDoNome('João da Silva'), ['JOAO', 'SILVA']);
    assert.deepEqual(palavrasDoNome('ＳＩＬＶＡ　ＪＯＡＯ'), ['SILVA', 'JOAO']);
    assert.deepEqual(palavrasDoNome('ジョアン・シルバ'), ['ジョアン', 'シルバ']);
  });

  test('sugere quem bate; ordem trocada vale; empate ou ninguém → null', () => {
    assert.equal(pessoaSugerida('SILVA TESTE JOAO', req, co), 'REQ');
    assert.equal(pessoaSugerida('SOUZA MARIA', req, co), 'CO');
    assert.equal(pessoaSugerida('ジョアン シルバ', req, co), 'REQ', 'pela furigana');
    assert.equal(pessoaSugerida('TESTE', req, co), null, 'sobrenome comum aos dois');
    assert.equal(pessoaSugerida('FULANO DE TAL', req, co), null);
    assert.equal(pessoaSugerida('', req, co), null);
    assert.equal(pessoaSugerida('SOUZA MARIA', req, { ...co, ativo: false }), null, 'co-devedor inativo não entra');
  });
});

describe('tabelas', () => {
  test('todo tipo tem nome, todo campo tem rótulo, a lista oficial usa só tipos conhecidos', () => {
    for (const c of Object.keys(CODIGOS)) assert.ok(TIPOS[c], c);
    for (const c of Object.values(CAMPOS_DO_CODIGO).flat()) assert.ok(ROTULOS[c], c);
    for (const i of ITENS) assert.ok(CODIGOS[i.codigo], i.k);
    assert.equal(mesesEntre('2026-03-31', '2026-04-30'), 0);
    assert.equal(mesesEntre('2026-03-31', '2026-05-01'), 1);
    assert.equal(mesesEntre('', '2026-05-01'), null);
  });
});
