/**
 * lib/documentos-revisao.mjs — o que os documentos lidos dizem para a ficha
 * e a aplicação automática (sem tela de revisão). Dados inventados.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  propostasDaPessoa, propostasDaFicha, aplicarLeitura, paraConferir, normEndereco,
} from '../lib/documentos-revisao.mjs';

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
const HOJE = { hoje: '2026-11-27' };
const L = (p, campo) => p.linhas.find((l) => l.campo === campo);

describe('campos pessoais', () => {
  test('ficha vazia: novo, com a confiança da leitura', () => {
    const p = propostasDaPessoa([
      doc('ZairyuCard', { nome: 'SILVA JOAO', nascimento: '1990-05-12', nacionalidade: 'ブラジル', permanente: ['teiju', 'media'] }, { lado: 'Frente' }),
    ], {}, HOJE);
    assert.equal(L(p, 'nome').estado, 'novo');
    assert.equal(L(p, 'nome').opcoes[0].confianca, 'alta');
    assert.equal(L(p, 'permanente').estado, 'novo');
    assert.equal(L(p, 'permanente').opcoes[0].confianca, 'media');
  });

  test('ficha preenchida: igual (mesmo com outra grafia) ou diferente', () => {
    const p = propostasDaPessoa([
      doc('ZairyuCard', { nome: 'SILVA JOAO', endereco: '愛知県碧南市見本町１丁目２番地３' }, { lado: 'Frente' }),
    ], { nome: 'joao  silva', endereco: '愛知県碧南市見本町1-2-3' }, HOJE);
    assert.equal(L(p, 'nome').estado, 'igual', 'ordem e caixa não importam');
    assert.equal(L(p, 'endereco').estado, 'igual', '丁目/番地 e largura não importam');
    const q = propostasDaPessoa([doc('ZairyuCard', { nascimento: '1990-05-12' })], { nascimento: '1990-05-21' }, HOJE);
    assert.equal(L(q, 'nascimento').estado, 'diferente');
    assert.equal(L(q, 'nascimento').atual, '1990-05-21');
  });

  test('endereço: verso vale mais que a frente; 在留カード ≠ 免許 vira conflito', () => {
    const docs = [
      doc('ZairyuCard', { endereco: '愛知県碧南市旧町1-1', cep: '447-0001' }, { lado: 'Frente' }),
      doc('ZairyuCard', { endereco: '愛知県碧南市新町2-2' }, { lado: 'Verso' }),
      doc('Menkyo', { endereco: '愛知県碧南市新町2-2', cep: '447-0002' }, { lado: 'Frente' }),
    ];
    const p = propostasDaPessoa(docs, {}, HOJE);
    const end = L(p, 'endereco');
    assert.equal(end.estado, 'novo', 'verso do 在留カード bate com o 免許: sem conflito');
    assert.equal(end.opcoes[0].valor, '愛知県碧南市新町2-2');
    assert.deepEqual(end.opcoes[0].origens.map((o) => o.codigo).sort(), ['Menkyo', 'ZairyuCard']);

    docs[2].extracao.campos.endereco.valor = '岐阜県見本市3-3';
    const q = propostasDaPessoa(docs, {}, HOJE);
    const c = L(q, 'endereco');
    assert.equal(c.estado, 'conflito');
    assert.equal(c.opcoes.length, 2);
    assert.equal(c.escolha, null, 'sem valor na ficha: a aplicação fica com a primeira opção');
    assert.equal(L(q, 'cep').estado, 'conflito');

    // a ficha já tem um dos valores: igual, com o outro na nota
    const r = propostasDaPessoa(docs, { endereco: '岐阜県見本市3-3' }, HOJE);
    const d = L(r, 'endereco');
    assert.equal(d.estado, 'igual');
    assert.equal(d.opcoes[d.escolha].valor, '岐阜県見本市3-3');
    assert.match(d.nota, /outro documento diz 愛知県碧南市新町2-2/);
  });

  test('免許 propõe carteira = sim', () => {
    const p = propostasDaPessoa([doc('Menkyo', {}, { lado: 'Frente' })], { carteira: 'nao' }, HOJE);
    assert.equal(L(p, 'carteira').opcoes[0].valor, 'sim');
    assert.equal(L(p, 'carteira').estado, 'diferente');
  });

  test('erro, bloqueado e processando não propõem nada', () => {
    const p = propostasDaPessoa([
      doc('ZairyuCard', { nome: 'X' }, { status: 'erro' }), doc('ZairyuCard', { nome: 'Y' }, { status: 'bloqueado' }),
      doc('ZairyuCard', { nome: 'Z' }, { status: 'processando' }),
    ], {}, HOJE);
    assert.equal(p.linhas.length, 0);
  });
});

describe('trabalho', () => {
  test('empresa do 社会保険 ≠ do holerite: conflito; mesma empresa com 株式会社: junta', () => {
    const p = propostasDaPessoa([
      doc('ShakaiHoken', { empresa: '株式会社見本工業' }), doc('Holerite', { ano_mes: '2026-10', empresa: '見本工業(株)', total_bruto: 300000 }),
    ], {}, HOJE);
    assert.equal(L(p, 'empresa').estado, 'novo');
    assert.equal(L(p, 'empresa').opcoes[0].origens.length, 2);
    const q = propostasDaPessoa([
      doc('ShakaiHoken', { empresa: '株式会社見本工業' }), doc('Holerite', { ano_mes: '2026-10', empresa: '有限会社テスト', total_bruto: 300000 }),
    ], {}, HOJE);
    assert.equal(L(q, 'empresa').estado, 'conflito');
  });

  test('派遣: pagadora vai em haken_nome, 就業場所 em empresa; a renda compara com a empreiteira', () => {
    const arquivos = [
      doc('ContratoTrabalho', { empresa: '株式会社見本派遣', empresa_endereco: '名古屋市見本1-1', local_trabalho: '見本自動車株式会社', contrato_tipo: 'haken', admissao: '2026-04-01' }),
      doc('Holerite', { ano_mes: '2026-08', tipo_pagamento: 'salario', total_bruto: 310000, transporte: 10000, empresa: '見本派遣' }),
      doc('Holerite', { ano_mes: '2026-09', tipo_pagamento: 'salario', total_bruto: 310000, transporte: 10000, empresa: '見本派遣' }),
      doc('Holerite', { ano_mes: '2026-10', tipo_pagamento: 'salario', total_bruto: 310000, transporte: 10000, empresa: '見本派遣' }),
    ];
    const p = propostasDaPessoa(arquivos, { empresa: '見本自動車株式会社' }, HOJE);
    assert.equal(p.haken, true);
    assert.equal(L(p, 'haken_nome').opcoes[0].valor, '株式会社見本派遣');
    assert.equal(L(p, 'haken_endereco').opcoes[0].valor, '名古屋市見本1-1');
    assert.equal(L(p, 'empresa').estado, 'igual', 'local de trabalho já está na ficha');
    assert.equal(L(p, 'empresa_endereco'), undefined);
    assert.equal(p.renda.resultado.renda_anual, 300000 * 12, 'holerites da empreiteira contam');
  });

  test('admissão: contrato antes do 社会保険; sem contrato, 資格取得日 com nota', () => {
    const p = propostasDaPessoa([
      doc('ContratoTrabalho', { admissao: '2026-04-01' }), doc('ShakaiHoken', { shikaku_shutoku: '2026-07-01' }),
    ], {}, HOJE);
    assert.equal(L(p, 'admissao').opcoes[0].valor, '2026-04-01');
    assert.match(L(p, 'admissao').nota, /2026-07-01/);
    const q = propostasDaPessoa([doc('ShakaiHoken', { shikaku_shutoku: '2026-07-01' })], {}, HOJE);
    assert.equal(L(q, 'admissao').opcoes[0].valor, '2026-07-01');
    assert.match(L(q, 'admissao').nota, /資格取得/);
  });

  test('empresa só pelo 源泉徴収票: proposta com confiança média e aviso', () => {
    const p = propostasDaPessoa([doc('Gensen', { ano: 2025, renda_gensen: 4000000, empresa: '株式会社旧職' })], {}, HOJE);
    assert.equal(L(p, 'empresa').opcoes[0].confianca, 'media');
    assert.match(L(p, 'empresa').nota, /源泉徴収票/);
  });
});

describe('renda', () => {
  test('源泉徴収票 de ano inteiro: proposta gensen, alta', () => {
    const p = propostasDaPessoa([
      doc('Gensen', { ano: 2025, renda_gensen: 4850000, empresa: '株式会社見本' }),
    ], { admissao: '2020-04-01', empresa: '見本' }, HOJE);
    const r = p.renda.linha;
    assert.deepEqual(r.opcoes[0].valor, { renda_anual: 4850000, renda_obs: 'gensen' });
    assert.equal(r.opcoes[0].confianca, 'alta');
    assert.equal(r.estado, 'novo');
  });

  test('holerites: poucos meses → média; ficha já igual → igual', () => {
    const hs = ['2026-09', '2026-10'].map((m) => doc('Holerite', { ano_mes: m, tipo_pagamento: 'salario', total_bruto: 300000, transporte: 0 }));
    const p = propostasDaPessoa(hs, { admissao: '2026-06-01' }, HOJE);
    assert.equal(p.renda.linha.opcoes[0].valor.renda_obs, 'mikomi');
    assert.equal(p.renda.linha.opcoes[0].confianca, 'media');
    const q = propostasDaPessoa(hs, { admissao: '2026-06-01', renda_anual: 3600000, renda_obs: 'mikomi' }, HOJE);
    assert.equal(q.renda.linha.estado, 'igual');
  });

  test('bônus marcado entra na conta', () => {
    const hs = [
      ...['2026-07', '2026-08', '2026-09'].map((m) => doc('Holerite', { ano_mes: m, tipo_pagamento: 'salario', total_bruto: 300000, transporte: 0 })),
      doc('Holerite', { ano_mes: '2026-07', tipo_pagamento: 'bonus', total_bruto: 200000, transporte: 0 }),
    ];
    const base = propostasDaPessoa(hs, { admissao: '2026-06-01' }, HOJE).renda.resultado.renda_anual;
    assert.equal(base, 3600000);
    const comBonus = propostasDaPessoa(hs, { admissao: '2026-06-01' }, { ...HOJE, incluirBonus: [hs[3].id] }).renda.resultado.renda_anual;
    assert.equal(comBonus, 3800000);
  });

  test('sem documento de renda: sem linha, com o motivo', () => {
    const p = propostasDaPessoa([doc('ZairyuCard', { nome: 'X' })], {}, HOJE);
    assert.equal(p.renda.linha, null);
    assert.ok(p.renda.resultado.alertas.length);
  });
});

describe('empréstimos', () => {
  test('linha nova com Quitar vazio; duas fotos da mesma dívida viram uma', () => {
    const p = propostasDaPessoa([
      doc('Emprestimo', { credor: 'TOYOTA FINANCE', finalidade: 'carro', data_inicio: '2024-03-01', valor_original: 2000000, parcela: 35000, saldo: 1200000 }),
      doc('Emprestimo', { credor: 'Toyota Finance', valor_original: 2000000, saldo: 1200000 }),
    ], {}, HOJE);
    assert.equal(p.emprestimos.length, 1);
    const e = p.emprestimos[0];
    assert.deepEqual(e.linha, { tipo: 'TOYOTA FINANCE', finalidade: 'carro', data: '2024-03-01', valor: 2000000, parcela: 35000, saldo: 1200000, quitar: '' });
    assert.equal(e.duplicata, null);
    assert.equal(e.origens.length, 2);
  });

  test('já na ficha (mesmo credor + valor parecido): duplicata; sem parcela: aviso', () => {
    const p = propostasDaPessoa([
      doc('Emprestimo', { credor: 'AEON CARD', valor_original: 500000, parcela: 10000, saldo: 300000 }),
      doc('Emprestimo', { credor: 'JACCS', valor_original: 800000, saldo: 400000 }),
    ], { emprestimos: [{ tipo: 'Aeon Card', valor: 520000, parcela: 10000, saldo: 290000, quitar: 'nao' }] }, HOJE);
    const [aeon, jaccs] = p.emprestimos;
    assert.equal(aeon.duplicata, 0);
    assert.match(aeon.avisos.join(), /já estar na ficha/);
    assert.equal(jaccs.duplicata, null);
    assert.match(jaccs.avisos.join(), /preencher manualmente/);
  });
});

describe('aplicar a leitura (sem revisão)', () => {
  const todos = (docs) => new Set(docs.map((d) => d.id));

  test('ficha vazia: entra tudo, com qualquer confiança; documentos que discordam: a primeira opção; o original não muda', () => {
    const pessoa = { nome: '', endereco: '', emprestimos: [{ tipo: 'X' }] };
    const docs = [
      doc('ZairyuCard', { nome: 'SILVA JOAO', nascimento: ['1990-05-12', 'media'], endereco: 'A市1-1' }, { lado: 'Frente' }),
      doc('Menkyo', { endereco: 'B市2-2' }, { lado: 'Frente' }),
      doc('Emprestimo', { credor: 'JACCS', valor_original: 800000, parcela: 20000, saldo: 400000 }),
      doc('Gensen', { ano: 2025, renda_gensen: 4000000 }),
    ];
    const r = aplicarLeitura(pessoa, propostasDaPessoa(docs, pessoa, HOJE), todos(docs));
    assert.equal(r.pessoa.nome, 'SILVA JOAO');
    assert.equal(r.pessoa.nascimento, '1990-05-12', 'confiança média também entra');
    assert.equal(r.pessoa.endereco, 'A市1-1', 'o 在留カード vem antes do 免許');
    assert.equal(r.pessoa.carteira, 'sim');
    assert.equal(r.pessoa.renda_anual, 4000000);
    assert.equal(r.pessoa.renda_obs, 'gensen');
    assert.deepEqual(r.pessoa.emprestimos.map((e) => e.tipo), ['X', 'JACCS']);
    assert.equal(pessoa.emprestimos.length, 1, 'original intacto');
    assert.equal(pessoa.nome, '');
    assert.deepEqual(r.mudancas.map((m) => m.campo).sort(),
      ['carteira', 'emprestimos', 'endereco', 'nascimento', 'nome', 'renda_anual'].sort());
  });

  test('ficha com outro valor: documento novo substitui; o que o corretor corrigiu não volta atrás', () => {
    const zc = doc('ZairyuCard', { nome: 'SILVA JOAO', nascimento: '1990-05-12' }, { lado: 'Frente' });
    const digitada = { nome: 'João', nascimento: '1990-05-21' };   // digitado antes de o documento chegar
    let r = aplicarLeitura(digitada, propostasDaPessoa([zc], digitada, HOJE), new Set([zc.id]));
    assert.equal(r.pessoa.nome, 'SILVA JOAO');
    assert.equal(r.pessoa.nascimento, '1990-05-12');
    assert.deepEqual(r.mudancas.find((m) => m.campo === 'nascimento'),
      { campo: 'nascimento', rotulo: ['Nascimento', '生年月日'], antes: '1990-05-21', depois: '1990-05-12' });

    // o corretor corrigiu o nascimento; chega um holerite (o 在留カード já foi aplicado)
    const hol = doc('Holerite', { ano_mes: '2026-10', tipo_pagamento: 'salario', total_bruto: 300000, transporte: 0 });
    const corrigida = { ...r.pessoa, nascimento: '1990-06-12' };
    r = aplicarLeitura(corrigida, propostasDaPessoa([zc, hol], corrigida, HOJE), new Set([hol.id]));
    assert.equal(r.pessoa.nascimento, '1990-06-12');
    assert.ok(!r.mudancas.some((m) => m.campo === 'nascimento'));
  });

  test('aplicar de novo não muda nada; empréstimo já na ficha não duplica; o que o corretor tirou não volta', () => {
    const docs = [doc('ZairyuCard', { nome: 'SILVA JOAO' }), doc('Emprestimo', { credor: 'JACCS', valor_original: 800000, parcela: 20000, saldo: 400000 })];
    const r1 = aplicarLeitura({}, propostasDaPessoa(docs, {}, HOJE), todos(docs));
    const r2 = aplicarLeitura(r1.pessoa, propostasDaPessoa(docs, r1.pessoa, HOJE), todos(docs));
    assert.deepEqual(r2.mudancas, []);
    assert.equal(r2.pessoa.emprestimos.length, 1);
    const semLinha = { ...r1.pessoa, emprestimos: [] };
    const r3 = aplicarLeitura(semLinha, propostasDaPessoa(docs, semLinha, HOJE), new Set());
    assert.equal(r3.pessoa.emprestimos.length, 0, 'documento já aplicado não põe a linha de volta');
  });
});

describe('conferir', () => {
  test('leitura incerta, documentos que discordam, ficha diferente do documento e parcela não lida', () => {
    const docs = [
      doc('ZairyuCard', { nome: 'SILVA JOAO', nascimento: ['1990-05-12', 'media'], endereco: 'A市1-1' }, { lado: 'Frente' }),
      doc('Menkyo', { endereco: 'B市2-2' }, { lado: 'Frente' }),
      doc('Emprestimo', { credor: 'JACCS', valor_original: 800000, saldo: 400000 }),
    ];
    const { pessoa } = aplicarLeitura({}, propostasDaPessoa(docs, {}, HOJE), new Set(docs.map((d) => d.id)));
    pessoa.nome = 'SILVA JOAO PEDRO';   // o corretor mudou na ficha
    const itens = paraConferir(propostasDaPessoa(docs, pessoa, HOJE), pessoa);
    const de = (k) => itens.find((i) => i.k === k);
    assert.equal(de('nascimento').tipo, 'conferir');
    assert.match(de('nascimento').texto, /média/);
    assert.match(de('endereco').texto, /outro documento diz B市2-2/);
    assert.equal(de('nome').tipo, 'diferente');
    assert.equal(de('nome').valor, 'SILVA JOAO PEDRO');
    assert.deepEqual(de('nome').lido, ['SILVA JOAO']);
    assert.match(itens.find((i) => i.campo === 'emprestimos').texto, /parcela/);
    assert.equal(de('carteira'), undefined, 'o que bate e veio com confiança alta não aparece');
  });
});

describe('ficha inteira', () => {
  test('co-devedor só se ativo; cada um com os seus documentos', () => {
    const arquivos = [doc('ZairyuCard', { nome: 'A' }), doc('ZairyuCard', { nome: 'B' }, { pessoa: 'CO' })];
    assert.equal(propostasDaFicha(arquivos, { ficha: {}, codevedor: { ativo: false } }, HOJE).length, 1);
    const ps = propostasDaFicha(arquivos, { ficha: {}, codevedor: { ativo: true } }, HOJE);
    assert.deepEqual(ps.map((p) => [p.pessoa, p.parte, L(p, 'nome').opcoes[0].valor]), [['REQ', 'ficha', 'A'], ['CO', 'codevedor', 'B']]);
  });

  test('normEndereco', () => {
    assert.equal(normEndereco('愛知県 碧南市 見本町１丁目２番地３号'), normEndereco('愛知県碧南市見本町1-2-3'));
    assert.equal(normEndereco('碧南市見本町1－2－3'), '碧南市見本町1-2-3');
  });
});
