/**
 * PDFs da aba Documentos — dados e imagens inventados.
 *   lib/acompanhamento-impressos.mjs: o conteúdo das folhas (o mesmo da impressão);
 *   lib/documentos-pdf.mjs: o 個人書類.pdf e as folhas em PDF.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { folhasFicha, folhaSimulacao, folhaPessoa } from '../lib/acompanhamento-impressos.mjs';
import { montarKojinShorui, pdfDasFolhas, quebrar } from '../lib/documentos-pdf.mjs';
import { custosPadrao } from '../lib/acompanhamento-credito.mjs';
import { png, JPEG_8x5 } from './apoio/imagens-falsas.mjs';

const HOJE = '2026-11-27';
const RESP = { nome: 'Ana Teste', whatsapp: '080-0000-0000' };
const ficha = {
  nome: 'SILVA TESTE JOAO', furigana: 'シルバ テステ ジョアン', nascimento: '1985-11-28', permanente: 'sim', carteira: 'sim',
  cep: '448-0001', endereco: '愛知県刈谷市見本町1-2-3', renda_anual: 4567000, admissao: '2019-06-01', contrato_tipo: 'haken',
  familia: [{ nome: 'SILVA TESTE MARIA', relacao: '妻', nascimento: '1987-08-01', renda: 1800000 }],
  emprestimos: [],
};
const conteudo = (extra = {}) => ({
  ficha, codevedor: { ativo: false },
  simulacao: {
    imovel: '見本町 新築戸建', preco: 32800000, proprio: 0, custos: custosPadrao(),
    tranches: [{ nome: 'FLAT35', modo: 'resto', taxa: 1.84, prazo: 35, tipo: '固定' }],
  },
  ...extra,
});

/** Todas as células de uma folha, como "rótulo → valor" das linhas th/td. */
function celulas(folha) {
  const linhas = folha.blocos.flatMap((b) => (b.t === 'tabela' ? [b] : b.t === 'duas' ? b.tabelas : [])).flatMap((t) => t.linhas);
  return linhas.map((l) => l.celulas.map((c) => c.texto).join(' | '));
}

describe('folhas impressas (modelo único da impressão e do PDF)', () => {
  test('ローン審査用シート: topo com 融資担当, idade no dia do Japão, renda em ienes', () => {
    const [f] = folhasFicha(conteudo(), RESP, HOJE);
    assert.equal(f.titulo, 'ローン審査用情報記入シート');
    assert.deepEqual(f.topo, { data: '2026年11月27日', direita: ['融資担当　Ana Teste', '携帯　080-0000-0000'] });
    const c = celulas(f);
    assert.ok(c.includes('生年月日 | 1985年11月28日（40歳） | 国籍 | '), 'faz 41 só amanhã');
    assert.ok(c.includes('永住権 | はい（永住者） | 運転免許証 | はい'));
    assert.ok(c.includes('住所 | 〒448-0001　愛知県刈谷市見本町1-2-3'));
    assert.ok(c.includes('年収 | ¥4,567,000 | 給料日 | '));
    assert.ok(c.includes('SILVA TESTE MARIA | 妻 | 1987年8月1日（39歳） | ¥1,800,000 | '));
    assert.ok(c.includes('なし'), 'sem empréstimos');
  });

  test('co-devedor ativo: segunda folha (連帯); responsável ausente: topo só com a data', () => {
    const folhas = folhasFicha(conteudo({ codevedor: { ativo: true, nome: 'SILVA TESTE MARIA' } }), null, HOJE);
    assert.deepEqual(folhas.map((f) => f.titulo), ['ローン審査用情報記入シート', 'ローン審査用情報記入シート（連帯）']);
    assert.deepEqual(folhas[1].topo.direita, []);
    assert.equal(folhaPessoa({}, 'x', null, HOJE).blocos.length, 5);
  });

  test('資金計画書: cliente, custos, plano e o total do cálculo de sempre', () => {
    const f = folhaSimulacao(conteudo(), RESP, HOJE);
    assert.equal(f.titulo, '資金計画書');
    assert.deepEqual(f.blocos[0], { t: 'cliente', nome: 'SILVA TESTE JOAO' });
    const c = celulas(f);
    assert.ok(c.includes('物件価格 | ¥32,800,000 | 売主 | '));
    assert.ok(c.some((l) => /^諸費用合計 \| ¥[\d,]+$/.test(l)));
    assert.ok(c.some((l) => /^総予算 \| 約 ¥[\d,]+$/.test(l)));
    assert.ok(c.includes('金利プラン | 固定　1.840%'));
    assert.ok(f.blocos.some((b) => b.t === 'sub' && b.texto === '返済計画'));
    assert.ok(!f.blocos.some((b) => b.t === 'tabela' && celulas({ blocos: [b] }).some((l) => l.startsWith('月々返済額合計'))),
      'total das parcelas só com mais de uma');
  });
});

describe('folhas em PDF', () => {
  test('uma página por folha, A4, com título; da fonte, só os caracteres usados', async () => {
    const bytes = await pdfDasFolhas(folhasFicha(conteudo({ codevedor: { ativo: true, nome: 'B' } }), RESP, HOJE));
    assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
    const pdf = await PDFDocument.load(bytes);
    assert.equal(pdf.getPageCount(), 2);
    assert.deepEqual(pdf.getPage(0).getSize(), { width: 595.28, height: 841.89 });
    assert.equal(pdf.getTitle(), 'ローン審査用情報記入シート');
    assert.ok(bytes.length < 200_000, `só os caracteres usados da fonte (${bytes.length} bytes)`);
  });

  test('folha comprida continua na página seguinte', async () => {
    const muitos = Array.from({ length: 60 }, (_, i) => ({ tipo: 'カードローン', finalidade: `見本 ${i}`, valor: 100000, parcela: 5000, saldo: 50000 }));
    const bytes = await pdfDasFolhas([folhaPessoa({ nome: 'X', emprestimos: muitos }, 'ローン審査用情報記入シート', RESP, HOJE)]);
    assert.ok((await PDFDocument.load(bytes)).getPageCount() >= 2);
  });

  test('quebra de linha: japonês em qualquer caractere, latino nos espaços', () => {
    const med = { larg: () => 10, texto: (t) => [...t].length * 10 };
    assert.deepEqual(quebrar('愛知県刈谷市見本町', 40, 9, med), ['愛知県刈', '谷市見本', '町']);
    assert.deepEqual(quebrar('SILVA TESTE JOAO', 90, 9, med), ['SILVA', 'TESTE', 'JOAO']);
    assert.deepEqual(quebrar('SILVA TESTE JOAO', 100, 9, med), ['SILVA', 'TESTE JOAO']);
    assert.deepEqual(quebrar('ABCDEFGHIJKL', 50, 9, med), ['ABCDE', 'FGHIJ', 'KL']);
    assert.deepEqual(quebrar('', 50, 9, med), ['']);
  });
});

describe('個人書類.pdf', () => {
  const pdfDeUmaPagina = async () => {
    const d = await PDFDocument.create();
    d.addPage([300, 400]);
    d.addPage([300, 400]);
    return Buffer.from(await d.save());
  };

  test('cartão: frente e verso numa página; documento deitado em A4 deitada; PDF entra com as páginas dele', async () => {
    const arquivos = new Map([
      ['f', { bytes: JPEG_8x5, mime: 'image/jpeg' }],
      ['v', { bytes: png(8, 5), mime: 'image/png' }],
      ['g', { bytes: await pdfDeUmaPagina(), mime: 'application/pdf' }],
      ['h', { bytes: JPEG_8x5, mime: 'image/jpeg' }],
      ['p', { bytes: png(5, 8), mime: 'image/png' }],
    ]);
    const r = await montarKojinShorui([
      { tipo: 'cartao', ids: ['f', 'v'] },
      { tipo: 'documento', ids: ['g'] },
      { tipo: 'documento', ids: ['h'] },
      { tipo: 'documento', ids: ['p'] },
    ], arquivos);
    assert.deepEqual(r.problemas, []);
    assert.equal(r.paginas, 5);   // 1 cartão + 2 do PDF + 2 fotos
    const pdf = await PDFDocument.load(r.bytes);
    const tamanhos = pdf.getPages().map((p) => { const s = p.getSize(); return `${Math.round(s.width)}x${Math.round(s.height)}`; });
    assert.deepEqual(tamanhos, ['595x842', '300x400', '300x400', '842x595', '595x842']);
    assert.equal(pdf.getTitle(), '個人書類');
  });

  test('arquivo que não abre vai para os problemas, e o resto sai', async () => {
    const webp = Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ', 'latin1');
    const r = await montarKojinShorui([
      { tipo: 'documento', ids: ['quebrado'] },
      { tipo: 'documento', ids: ['webp'] },
      { tipo: 'documento', ids: ['pdfruim'] },
      { tipo: 'documento', ids: ['ok'] },
      { tipo: 'documento', ids: ['nao-baixou'] },
    ], new Map([
      ['quebrado', { bytes: Buffer.from('não é jpeg'), mime: 'image/jpeg' }],
      ['webp', { bytes: webp, mime: 'image/webp' }],
      ['pdfruim', { bytes: Buffer.from('%PDF-1.4 quebrado'), mime: 'application/pdf' }],
      ['ok', { bytes: JPEG_8x5, mime: 'image/jpeg' }],
    ]));
    assert.equal(r.paginas, 1);
    assert.deepEqual(r.problemas.map((p) => p.id), ['quebrado', 'webp', 'pdfruim']);
    assert.match(r.problemas[1].motivo, /JPEG, PNG e PDF/);
  });

  test('nada abriu: sem PDF', async () => {
    const r = await montarKojinShorui([{ tipo: 'documento', ids: ['x'] }], new Map());
    assert.equal(r.paginas, 0);
    assert.equal(r.bytes, null);
  });
});
