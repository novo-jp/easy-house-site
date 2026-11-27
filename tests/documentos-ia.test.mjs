/**
 * lib/documentos-ia.mjs — o pedido à IA, a limpeza da resposta e o nome do
 * arquivo. A Anthropic aqui é falsa: nada sai da máquina, e os "documentos"
 * são bytes inventados (nenhum documento real no repositório).
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';

import {
  lerDocumento, normalizar, nomeArquivo, limparNumeros, valorDoCampo, conteudoBate, soAscii,
  definirClienteIA, iaConfigurada, hojeJST, ESQUEMA, INSTRUCOES, CODIGOS, CAMPOS_DO_CODIGO, MODELO_PADRAO,
  detalheValido, DICA_DETALHE, extracaoCorrigida,
} from '../lib/documentos-ia.mjs';

const JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]);
const PDF = Buffer.from('%PDF-1.4\n% documento ficticio\n');

/** Cliente falso: guarda o pedido e devolve o que o teste mandar. */
function iaFalsa(resposta) {
  const pedidos = [];
  const c = {
    pedidos,
    messages: {
      create: async (corpo) => {
        pedidos.push(corpo);
        if (resposta instanceof Error) throw resposta;
        const r = typeof resposta === 'function' ? resposta(corpo) : resposta;
        return {
          model: corpo.model, stop_reason: 'end_turn',
          usage: { input_tokens: 1800, output_tokens: 420, cache_read_input_tokens: 1500, cache_creation_input_tokens: 0 },
          ...r,
          content: r.content || [{ type: 'text', text: JSON.stringify(r.json) }],
        };
      },
    },
  };
  definirClienteIA(c);
  return c;
}
afterEach(() => definirClienteIA(null));

const respostaZairyu = {
  codigo: 'ZairyuCard', lado: 'Frente', detalhe: null, pessoa_nome_lido: 'teste mihon', tem_my_number: false,
  resumo: 'Frente do 在留カード (見本).', avisos: [],
  campos: [
    { campo: 'nome', valor: 'teste mihon', confianca: 'alta', trecho_origem: '氏名 TESTE MIHON' },
    { campo: 'nascimento', valor: '1990-05-12', confianca: 'alta', trecho_origem: '1990年05月12日' },
    { campo: 'permanente', valor: 'sim', confianca: 'alta', trecho_origem: '在留資格 永住者' },
    { campo: 'zairyu_validade', valor: '2030-08-15', confianca: 'media', trecho_origem: null },
    { campo: 'renda_gensen', valor: 999, confianca: 'alta', trecho_origem: null },   // não é campo do 在留カード
  ],
};

describe('pedido à Anthropic', () => {
  test('foto vai como image, PDF como document; esquema fixo; instruções em cache', async () => {
    const ia = iaFalsa({ json: respostaZairyu });
    const r = await lerDocumento({ bytes: JPEG, mime: 'image/jpeg', pessoa: 'REQ', env: {} });
    const p = ia.pedidos[0];
    assert.equal(p.model, MODELO_PADRAO);
    assert.equal(p.system[0].text, INSTRUCOES);
    assert.deepEqual(p.system[0].cache_control, { type: 'ephemeral' });
    assert.equal(p.output_config.format.type, 'json_schema');
    assert.equal(p.output_config.format.schema, ESQUEMA);
    assert.equal(p.tool_choice, undefined, 'Sonnet 5.5 recusa tool_choice forçado');
    const [arquivo, texto] = p.messages[0].content;
    assert.equal(arquivo.type, 'image');
    assert.equal(arquivo.source.media_type, 'image/jpeg');
    assert.equal(Buffer.from(arquivo.source.data, 'base64').equals(JPEG), true);
    assert.match(texto.text, /requerente/);
    assert.match(texto.text, /^Hoje é \d{4}-\d{2}-\d{2} \(Japão\)/);
    assert.deepEqual(r.uso, { entrada: 1800, cache_leitura: 1500, cache_escrita: 0, saida: 420 });
    assert.equal(r.extracao.codigo, 'ZairyuCard');

    await lerDocumento({ bytes: PDF, mime: 'application/pdf', pessoa: 'CO', env: { ANTHROPIC_MODEL: 'claude-opus-5-5' } });
    assert.equal(ia.pedidos[1].model, 'claude-opus-5-5');
    assert.equal(ia.pedidos[1].messages[0].content[0].type, 'document');
    assert.match(ia.pedidos[1].messages[0].content[1].text, /co-devedor/);
  });

  test('a data de hoje vai no dia do Japão', async () => {
    const ia = iaFalsa({ json: respostaZairyu });
    await lerDocumento({ bytes: JPEG, mime: 'image/jpeg', env: {}, agoraMs: Date.parse('2026-11-27T15:30:00Z') });
    assert.match(ia.pedidos[0].messages[0].content[1].text, /Hoje é 2026-11-28/);
  });

  test('o pedido não leva nada do cliente além do arquivo', async () => {
    const ia = iaFalsa({ json: respostaZairyu });
    await lerDocumento({ bytes: JPEG, mime: 'image/jpeg', pessoa: 'REQ', env: {} });
    const textos = JSON.stringify(ia.pedidos[0].messages[0].content[1]);
    assert.doesNotMatch(textos, /TESTE|MIHON/);
  });

  test('esquema: todo objeto fechado e sem limites que a API recusa', () => {
    const visitar = (no) => {
      if (!no || typeof no !== 'object') return;
      if (no.type === 'object') {
        assert.equal(no.additionalProperties, false);
        assert.deepEqual([...no.required].sort(), Object.keys(no.properties).sort());
      }
      for (const k of ['minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'format']) assert.ok(!(k in no), `esquema com ${k}`);
      Object.values(no).forEach(visitar);
    };
    visitar(ESQUEMA);
    assert.deepEqual(ESQUEMA.properties.codigo.enum, Object.keys(CODIGOS));
  });

  test('instruções proíbem os números de documento', () => {
    assert.match(INSTRUCOES, /NUNCA escreva[^]*マイナンバー[^]*在留カード[^]*運転免許証/);
    assert.match(INSTRUCOES, /tem_my_number = true/);
    assert.match(INSTRUCOES, /令和N = 2018\+N/);
  });

  test('recusa, resposta cortada e JSON quebrado viram erro com os tokens gastos', async () => {
    iaFalsa({ stop_reason: 'refusal', content: [] });
    await assert.rejects(lerDocumento({ bytes: JPEG, mime: 'image/jpeg', env: {} }),
      (e) => e.motivo === 'recusa' && e.uso.entrada === 1800);
    iaFalsa({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"codigo":' }] });
    await assert.rejects(lerDocumento({ bytes: JPEG, mime: 'image/jpeg', env: {} }), (e) => e.motivo === 'incompleta');
    iaFalsa({ content: [{ type: 'text', text: 'não é json' }] });
    await assert.rejects(lerDocumento({ bytes: JPEG, mime: 'image/jpeg', env: {} }), (e) => e.motivo === 'resposta');
  });

  test('erros da API viram mensagem para o corretor', async () => {
    const erro = (status) => Object.assign(new Error(`erro ${status}`), { status });
    for (const [status, motivo] of [[401, 'config'], [400, 'arquivo'], [429, 'ocupada'], [529, 'ocupada'], [500, 'ocupada']]) {
      iaFalsa(erro(status));
      await assert.rejects(lerDocumento({ bytes: JPEG, mime: 'image/jpeg', env: {} }), (e) => e.motivo === motivo, `status ${status}`);
    }
    iaFalsa(new Anthropic.APIConnectionError({ message: 'timeout' }));
    await assert.rejects(lerDocumento({ bytes: JPEG, mime: 'image/jpeg', env: {} }), (e) => e.motivo === 'ocupada');
  });

  test('sem chave e sem cliente falso: não configurada', async () => {
    definirClienteIA(null);
    assert.equal(iaConfigurada({}), false);
    assert.equal(iaConfigurada({ ANTHROPIC_API_KEY: '  ' }), false);
    assert.equal(iaConfigurada({ ANTHROPIC_API_KEY: 'x' }), true);
    await assert.rejects(lerDocumento({ bytes: JPEG, mime: 'image/jpeg', env: {} }), (e) => e.motivo === 'config');
    await assert.rejects(lerDocumento({ bytes: JPEG, mime: 'image/gif', env: { ANTHROPIC_API_KEY: 'x' } }), (e) => e.motivo === 'arquivo');
  });
});

describe('limpeza da resposta', () => {
  test('só os campos do tipo, no formato certo; o resto cai', () => {
    const ex = normalizar(respostaZairyu);
    assert.deepEqual(Object.keys(ex.campos).sort(), ['nascimento', 'nome', 'permanente', 'zairyu_validade']);
    assert.equal(ex.campos.nome.valor, 'TESTE MIHON');
    assert.equal(ex.pessoa_nome_lido, 'TESTE MIHON');
    assert.equal(ex.detalhe, 'Frente');
    assert.equal(ex.tem_my_number, false);
    for (const [codigo, lista] of Object.entries(CAMPOS_DO_CODIGO)) {
      assert.ok(lista.every((c) => ESQUEMA.properties.campos.items.properties.campo.enum.includes(c)), codigo);
    }
  });

  test('valores: datas, ienes, ano, ano-mês, enums e CEP', () => {
    assert.equal(valorDoCampo('nascimento', '1990/5/2'), '1990-05-02');
    assert.equal(valorDoCampo('nascimento', '1990-02-30'), null);
    assert.equal(valorDoCampo('nascimento', '平成2年5月2日'), null, 'a era é a IA quem converte');
    assert.equal(valorDoCampo('renda_gensen', '4,850,000円'), 4850000);
    assert.equal(valorDoCampo('renda_gensen', '４８５００００'), 4850000);
    assert.equal(valorDoCampo('renda_gensen', -5), null);
    assert.equal(valorDoCampo('renda_gensen', 'cerca de 4 milhões'), null);
    assert.equal(valorDoCampo('ano', '2025'), 2025);
    assert.equal(valorDoCampo('ano', 25), null);
    assert.equal(valorDoCampo('ano_mes', '2026-9'), '2026-09');
    assert.equal(valorDoCampo('ano_mes', '2026-13'), null);
    assert.equal(valorDoCampo('permanente', 'sim'), 'sim');
    assert.equal(valorDoCampo('permanente', '永住者'), null);
    assert.equal(valorDoCampo('contrato_tipo', 'haken'), 'haken');
    assert.equal(valorDoCampo('cep', '〒448-0001'), '448-0001');
    assert.equal(valorDoCampo('cep', '448'), null);
    assert.equal(valorDoCampo('dias_trabalhados', '20.5'), 20.5);
  });

  test('campo repetido: fica o de maior confiança', () => {
    const ex = normalizar({
      codigo: 'Gensen', campos: [
        { campo: 'renda_gensen', valor: 4000000, confianca: 'baixa', trecho_origem: null },
        { campo: 'renda_gensen', valor: 4850000, confianca: 'alta', trecho_origem: '支払金額 4,850,000' },
        { campo: 'renda_gensen', valor: 1, confianca: 'media', trecho_origem: null },
        { campo: 'ano', valor: 2025, confianca: 'alta', trecho_origem: null },
      ],
    });
    assert.equal(ex.campos.renda_gensen.valor, 4850000);
    assert.equal(ex.detalhe, '2025');
  });

  test('números de documento somem de qualquer texto, mesmo se a IA errar', () => {
    assert.equal(limparNumeros('個人番号 1234 5678 9012'), '個人番号 [omitido]');
    assert.equal(limparNumeros('番号 123456789012 fim'), '番号 [omitido] fim');
    assert.equal(limparNumeros('１２３４５６７８９０１２'), '[omitido]');
    assert.equal(limparNumeros('番号 AB12345678CD'), '番号 [omitido]');
    assert.equal(limparNumeros('法人番号 1234567890123'), '法人番号 1234567890123', '13 dígitos não é マイナンバー');
    assert.equal(limparNumeros('TEL 0566-12-3456 · 4,850,000円'), 'TEL 0566-12-3456 · 4,850,000円');
    const ex = normalizar({
      codigo: 'ZairyuCard', lado: 'Frente', resumo: 'Cartão AB12345678CD', avisos: ['número 1234-5678-9012 visível'],
      campos: [{ campo: 'endereco', valor: '愛知県 1234 5678 9012', confianca: 'alta', trecho_origem: 'AB12345678CD' }],
    });
    const tudo = JSON.stringify(ex);
    assert.doesNotMatch(tudo, /AB12345678CD|5678/);
  });

  test('tem_my_number só com true de verdade', () => {
    assert.equal(normalizar({ codigo: 'Gensen', tem_my_number: true }).tem_my_number, true);
    assert.equal(normalizar({ codigo: 'Gensen', tem_my_number: 'true' }).tem_my_number, false);
    assert.equal(normalizar(null).codigo, 'Outro');
    assert.equal(normalizar({ codigo: 'Passaporte' }).codigo, 'Outro');
  });

  test('免許 marca carteira = sim', () => {
    const ex = normalizar({ codigo: 'Menkyo', lado: 'Verso', campos: [] });
    assert.deepEqual(ex.campos.carteira, { valor: 'sim', confianca: 'alta', trecho_origem: null });
    assert.equal(ex.detalhe, 'Verso');
  });
});

describe('nome do arquivo', () => {
  const nome = (bruto, pessoa = 'REQ', mime = 'image/jpeg', n = 1) => {
    const ex = normalizar(bruto);
    return nomeArquivo({ codigo: ex.codigo, pessoa, detalhe: ex.detalhe, mime, n });
  };

  test('os exemplos do padrão', () => {
    assert.equal(nome({ codigo: 'ZairyuCard', lado: 'Frente' }), '01_REQ_ZairyuCard_Frente.jpg');
    assert.equal(nome({ codigo: 'ZairyuCard', lado: 'Verso' }), '01_REQ_ZairyuCard_Verso.jpg');
    assert.equal(nome({ codigo: 'Menkyo', lado: 'Frente' }), '02_REQ_Menkyo_Frente.jpg');
    assert.equal(nome({ codigo: 'Gensen', campos: [{ campo: 'ano', valor: 2025, confianca: 'alta' }] }, 'REQ', 'application/pdf'),
      '05_REQ_Gensen_2025.pdf');
    assert.equal(nome({ codigo: 'Holerite', campos: [{ campo: 'ano_mes', valor: '2026-09', confianca: 'alta' }] }),
      '06_REQ_Holerite_2026-09.jpg');
    assert.equal(nome({ codigo: 'Emprestimo', detalhe: 'ToyotaFinance' }), '07_REQ_Emprestimo_ToyotaFinance.jpg');
    assert.equal(nome({ codigo: 'ZairyuCard', lado: 'Frente' }, 'CO'), '01_CO_ZairyuCard_Frente.jpg');
  });

  test('repetido ganha _2, _3; sem detalhe vira p1', () => {
    assert.equal(nome({ codigo: 'ZairyuCard', lado: 'Frente' }, 'REQ', 'image/jpeg', 2), '01_REQ_ZairyuCard_Frente_2.jpg');
    assert.equal(nome({ codigo: 'Outro' }, 'REQ', 'image/png', 3), '99_REQ_Outro_p1_3.png');
    assert.equal(nome({ codigo: 'ShakaiHoken' }), '03_REQ_ShakaiHoken_p1.jpg');
    assert.equal(nome({ codigo: 'ContratoTrabalho', detalhe: 'p2' }, 'REQ', 'application/pdf'), '04_REQ_ContratoTrabalho_p2.pdf');
    assert.equal(nome({ codigo: 'Gensen' }, 'REQ', 'application/pdf'), '05_REQ_Gensen_p1.pdf');
  });

  test('bônus separado; credor só em ASCII', () => {
    assert.equal(nome({ codigo: 'Holerite', campos: [
      { campo: 'ano_mes', valor: '2026-07', confianca: 'alta' }, { campo: 'tipo_pagamento', valor: 'bonus', confianca: 'alta' },
    ] }), '06_REQ_Holerite_2026-07-Bonus.jpg');
    assert.equal(nome({ codigo: 'Emprestimo', detalhe: 'Crédito Fácil ../../x' }), '07_REQ_Emprestimo_CreditoFacilx.jpg');
    assert.equal(nome({ codigo: 'Emprestimo', detalhe: 'トヨタ' }), '07_REQ_Emprestimo_p1.jpg');
    assert.equal(soAscii('a'.repeat(80)).length, 40);
  });
});

describe('assinatura do arquivo', () => {
  test('confere os primeiros bytes', () => {
    assert.equal(conteudoBate(JPEG, 'image/jpeg'), true);
    assert.equal(conteudoBate(PDF, 'application/pdf'), true);
    assert.equal(conteudoBate(PDF, 'image/jpeg'), false);
    assert.equal(conteudoBate(Buffer.from('<html>'), 'application/pdf'), false);
    assert.equal(conteudoBate(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0]), 'image/png'), true);
    assert.equal(conteudoBate(Buffer.from('RIFF\0\0\0\0WEBPVP8 '), 'image/webp'), true);
  });
});

describe('correção pelo corretor', () => {
  test('detalhe aceito por tipo', () => {
    const ok = [['ZairyuCard', 'Frente'], ['ZairyuCard', 'Verso'], ['Menkyo', 'p2'], ['ShakaiHoken', 'p1'],
      ['Gensen', '2025'], ['Holerite', '2026-09'], ['Holerite', '2026-07-Bonus'], ['Emprestimo', 'ToyotaFinance'],
      ['Emprestimo', 'JACCS-2'], ['ContratoTrabalho', 'p3'], ['Outro', 'p1']];
    const nao = [['ZairyuCard', 'frente'], ['ZairyuCard', '2025'], ['Gensen', '25'], ['Gensen', '1890'], ['Holerite', '2026-9'],
      ['Holerite', '2026-13'], ['Emprestimo', 'Toyota Finance'], ['Emprestimo', 'トヨタ'], ['ContratoTrabalho', 'Frente'],
      ['Outro', ''], ['Outro', 'p0'], ['Nada', 'p1']];
    for (const [c, d] of ok) assert.equal(detalheValido(c, d), true, `${c} ${d}`);
    for (const [c, d] of nao) assert.equal(detalheValido(c, d), false, `${c} ${d}`);
    for (const c of Object.keys(CODIGOS)) assert.ok(DICA_DETALHE[c], `dica para ${c}`);
  });

  test('a correção vira campo de confiança alta e tira o que não é do tipo', () => {
    const lido = normalizar({
      codigo: 'Outro', resumo: 'x',
      campos: [{ campo: 'total_bruto', valor: 1, confianca: 'alta' }],
    });
    const h = extracaoCorrigida({ ...lido, campos: { total_bruto: { valor: 312345, confianca: 'media', trecho_origem: null }, nome: { valor: 'X' } } },
      { codigo: 'Holerite', detalhe: '2026-07-Bonus' });
    assert.equal(h.codigo, 'Holerite');
    assert.equal(h.corrigido, true);
    assert.deepEqual(h.campos.ano_mes, { valor: '2026-07', confianca: 'alta', trecho_origem: 'corrigido pelo corretor' });
    assert.equal(h.campos.tipo_pagamento.valor, 'bonus');
    assert.equal(h.campos.total_bruto.valor, 312345, 'campo do tipo fica');
    assert.equal(h.campos.nome, undefined, 'campo de outro tipo sai');
    const z = extracaoCorrigida(h, { codigo: 'Menkyo', detalhe: 'Verso' });
    assert.equal(z.lado, 'Verso');
    assert.equal(z.campos.carteira.valor, 'sim');
    assert.equal(z.campos.ano_mes, undefined);
    assert.equal(extracaoCorrigida(null, { codigo: 'Gensen', detalhe: '2025' }).campos.ano.valor, 2025);
    assert.equal(h.campos.ano_mes.valor, '2026-07', 'não mexe no original');
  });

  test('a dica do corretor entra no pedido', async () => {
    const c = iaFalsa({ json: { codigo: 'Gensen', lado: null, detalhe: null, pessoa_nome_lido: null, tem_my_number: false, resumo: '', avisos: [], campos: [] } });
    definirClienteIA(c);
    await lerDocumento({ bytes: PDF, mime: 'application/pdf', pessoa: 'REQ', env: { ANTHROPIC_API_KEY: 'x' }, dica: { codigo: 'Gensen', lado: null } });
    await lerDocumento({ bytes: JPEG, mime: 'image/jpeg', pessoa: 'REQ', env: { ANTHROPIC_API_KEY: 'x' }, dica: { codigo: 'Inventado' } });
    const textos = c.pedidos.map((p) => JSON.stringify(p.messages));
    assert.match(textos[0], /o tipo é Gensen\./);
    assert.doesNotMatch(textos[1], /O corretor conferiu/);
  });
});
