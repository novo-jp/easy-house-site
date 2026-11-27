/**
 * lib/documentos-checklist.mjs — checklist da lista oficial por pessoa e a
 * sugestão de quem é o documento. Dados inventados.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  checklistDaPessoa, checklistDaFicha, pessoaSugerida, palavrasDoNome, mesesEntre, ITENS, TIPOS, ROTULOS,
  CODIGOS, CAMPOS_DO_CODIGO, kojinShorui, ORDEM_KOJIN,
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

describe('個人書類.pdf: o que entra e em que ordem', () => {
  let t = 0;
  // no Drive, com data de envio crescente (a ordem em que o corretor mandou)
  const noDrive = (codigo, extra = {}) => {
    const d = doc(codigo, extra);
    d.drive_file_id = `drv-${d.id}`;
    d.nome_arquivo = `${CODIGOS[codigo]}_${d.pessoa}_${codigo}.jpg`;
    d.criado_em = `2026-11-27T10:${String((t += 1)).padStart(2, '0')}:00Z`;
    return d;
  };
  const rotulos = (r) => r.folhas.map((f) => `${f.pessoa}:${f.rotulo}`);

  test('ordem do banco por pessoa; frente e verso do cartão juntos; holerites do mais antigo ao mais novo', () => {
    const arquivos = [
      noDrive('Holerite', { detalhe: '2026-10', campos: { ano_mes: '2026-10' } }),
      noDrive('Gensen', { detalhe: '2024', campos: { ano: 2024 } }),
      noDrive('ZairyuCard', { lado: 'Verso', detalhe: 'Verso' }),
      noDrive('Holerite', { detalhe: '2026-08', campos: { ano_mes: '2026-08' } }),
      noDrive('Emprestimo', { detalhe: 'ToyotaFinance', campos: { credor: 'トヨタファイナンス' } }),
      noDrive('ZairyuCard', { lado: 'Frente', detalhe: 'Frente' }),
      noDrive('Gensen', { detalhe: '2025', campos: { ano: 2025 } }),
      noDrive('Holerite', { detalhe: '2026-07-Bonus', campos: { ano_mes: '2026-07', tipo_pagamento: 'bonus' } }),
      noDrive('Holerite', { detalhe: '2026-07', campos: { ano_mes: '2026-07' } }),
      noDrive('Menkyo', { lado: 'Frente', detalhe: 'Frente' }),
      noDrive('ShakaiHoken', { detalhe: 'p1' }),
      noDrive('ZairyuCard', { pessoa: 'CO', lado: 'Frente', detalhe: 'Frente' }),
    ];
    const r = kojinShorui(arquivos, { ficha: {}, codevedor: { ativo: true } });
    assert.deepEqual(rotulos(r), [
      'REQ:在留カード (frente + verso)', 'REQ:運転免許証 (frente)', 'REQ:健康保険証',
      'REQ:源泉徴収票 2025', 'REQ:源泉徴収票 2024',
      'REQ:給与明細 2026-07', 'REQ:給与明細 2026-07 (賞与)', 'REQ:給与明細 2026-08', 'REQ:給与明細 2026-10',
      'REQ:Empréstimo — トヨタファイナンス',
      'CO:在留カード (frente)',
    ]);
    const zairyu = r.folhas[0];
    assert.equal(zairyu.tipo, 'cartao');
    assert.deepEqual(zairyu.ids, [arquivos[5].id, arquivos[2].id], 'frente primeiro, depois o verso');
    assert.equal(r.folhas.find((f) => f.codigo === 'ShakaiHoken').tipo, 'documento', '保険証 sem lado pode ser carta A4');
    assert.deepEqual(r.fora, []);
    assert.deepEqual(ORDEM_KOJIN, ['ZairyuCard', 'Menkyo', 'ShakaiHoken', 'Gensen', 'Holerite', 'Emprestimo']);
  });

  test('fica de fora, com o motivo: não lido, erro, マイナンバー, contrato, co-devedor desativado, foto repetida', () => {
    const velho = noDrive('ZairyuCard', { lado: 'Frente', detalhe: 'Frente' });
    const novo = noDrive('ZairyuCard', { lado: 'Frente', detalhe: 'Frente' });
    const bloqueado = doc('ZairyuCard', { status: 'bloqueado' });
    const lendo = doc('Gensen', { status: 'processando' });
    const erro = doc('Holerite', { status: 'erro' });
    const contrato = noDrive('ContratoTrabalho', { detalhe: 'p1' });
    const outro = noDrive('Outro', { detalhe: 'p1' });
    const doCo = noDrive('Gensen', { pessoa: 'CO', detalhe: '2025' });
    const semDrive = doc('Gensen', { status: 'extraido' });
    const r = kojinShorui([velho, novo, bloqueado, lendo, erro, contrato, outro, doCo, semDrive], { codevedor: { ativo: false } });
    assert.deepEqual(r.folhas.map((f) => f.ids), [[novo.id]], 'só a foto mais recente da frente');
    const motivo = Object.fromEntries(r.fora.map((x) => [x.id, x.motivo]));
    assert.match(motivo[velho.id], /outra foto da frente — vai a mais recente/);
    assert.match(motivo[bloqueado.id], /マイナンバー/);
    assert.match(motivo[lendo.id], /em leitura/);
    assert.match(motivo[erro.id], /erro/);
    assert.match(motivo[contrato.id], /não faz parte/);
    assert.match(motivo[outro.id], /não faz parte/);
    assert.match(motivo[doCo.id], /co-devedor desativado/);
    assert.match(motivo[semDrive.id], /não está no Drive/);
  });

  test('cartão sem lado vai sozinho, no formato de cartão; aplicado também entra', () => {
    const d = noDrive('Menkyo', { detalhe: 'p1', status: 'aplicado' });
    const r = kojinShorui([d], {});
    assert.deepEqual(r.folhas.map((f) => [f.tipo, f.ids]), [['cartao', [d.id]]]);
  });

  test('nada lido: nenhuma folha', () => {
    assert.deepEqual(kojinShorui([], {}), { folhas: [], fora: [] });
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
