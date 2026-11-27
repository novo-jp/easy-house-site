/**
 * lib/acompanhamento-impressos.mjs — o conteúdo das folhas que o sistema
 * imprime: a ローン審査用情報記入シート (uma por pessoa) e o 資金計画書.
 *
 * Um modelo só, desenhado de dois jeitos:
 *   - na página, em HTML, para imprimir (acompanhamento-credito.js);
 *   - no servidor, em PDF, para salvar no Drive (lib/documentos-pdf.mjs).
 * Assim o PDF do Drive é a mesma folha que o corretor imprime.
 *
 * Puro (sem dependência além do cálculo): roda no servidor e na página.
 * Os dois documentos saem SEM endereço e SEM nome de imobiliária (decisão da
 * Easy House, 13/11/2026): data, 融資担当 com celular, e os dados do cliente.
 *
 * Folha: { topo: { data, direita: [linhas] }, titulo, blocos: [bloco] }
 * Bloco: { t: 'tabela', meia?, linhas: [{ cab?, celulas: [celula] }] }
 *        { t: 'cliente', nome }  { t: 'nota', texto }  { t: 'sub', texto }
 *        { t: 'duas', tabelas: [tabela] }
 * Célula: { texto, th?, sec?, colspan?, r? (à direita), b? (negrito) }
 */

import * as L from './acompanhamento-credito.mjs';

export const yen = (v) => `¥${Math.round(L.num(v)).toLocaleString('ja-JP')}`;
const fmtDec = (v) => (v === '' || v === null || v === undefined ? '' : String(v).replace('.', ','));
const simNaoJP = (v) => (v === 'sim' ? 'はい' : v === 'nao' ? 'いいえ' : '');
const comCep = (cep, endereco) => `${cep ? `〒${cep}　` : ''}${endereco || ''}`;
const txt = (v) => (v === null || v === undefined ? '' : String(v));

const th = (texto) => ({ th: true, texto: txt(texto) });
const td = (texto, extra = {}) => ({ texto: txt(texto), ...extra });
const linha = (...celulas) => ({ celulas });
const cab = (...titulos) => ({ cab: true, celulas: titulos.map(th) });
const sec = (texto, colspan) => linha({ texto, sec: true, colspan });
const um = (a, b) => linha(th(a), td(b, { colspan: 3 }));
const dois = (a, b, c, d) => linha(th(a), td(b), th(c), td(d));
const tabela = (...linhas) => ({ t: 'tabela', linhas: linhas.flat() });

/** Data de referência: hoje no Japão (as idades saem do dia de Tóquio, em qualquer servidor). */
const referencia = (hoje) => new Date(`${hoje}T00:00:00`);

function topo(responsavel, hoje) {
  const r = responsavel || {};
  return {
    data: L.dataJP(hoje),
    direita: [r.nome ? `融資担当　${r.nome}` : null, r.whatsapp ? `携帯　${r.whatsapp}` : null].filter(Boolean),
  };
}

/** Uma ローン審査用情報記入シート: `p` é a ficha (申込人) ou o co-devedor (連帯). */
export function folhaPessoa(p, titulo, responsavel, hoje = L.hojeJST()) {
  const ref = referencia(hoje);
  const anos = L.idade(p.nascimento, ref);
  const familia = (p.familia || []).map((f) => linha(
    td(f.nome), td(f.relacao),
    td(f.nascimento ? `${L.dataJP(f.nascimento)}（${L.idade(f.nascimento, ref)}歳）` : ''),
    td(f.renda ? yen(f.renda) : '', { r: true }), td(f.trabalho)));
  const emprestimos = (p.emprestimos || []).map((e) => linha(
    td(e.tipo), td(e.finalidade), td(e.data ? L.dataJP(e.data) : ''),
    td(e.valor ? yen(e.valor) : '', { r: true }), td(e.parcela ? yen(e.parcela) : '', { r: true }),
    td(e.saldo ? yen(e.saldo) : '', { r: true }), td(simNaoJP(e.quitar))));

  return {
    topo: topo(responsavel, hoje),
    titulo,
    blocos: [
      tabela(
        sec('お客様について', 4),
        dois('フリガナ', p.furigana, '通称名', p.alias),
        um('氏名', p.nome),
        dois('生年月日', p.nascimento ? `${L.dataJP(p.nascimento)}${anos != null ? `（${anos}歳）` : ''}` : '', '国籍', p.nacionalidade),
        dois('永住権', L.permanenteJP(p.permanente), '運転免許証', simNaoJP(p.carteira)),
        um('住所', comCep(p.cep, p.endereco)),
        dois('連絡先', p.telefone, 'E-mail', p.email),
        dois('日本での居住期間', p.tempo_japao, '現住所居住期間', p.tempo_residencia),
        um('家賃', p.aluguel ? `${yen(p.aluguel)} / 月` : '')),
      tabela(
        sec('家族構成（同居予定者）', 5),
        cab('氏名', '続柄', '生年月日', '年収', '勤務先・学校'),
        familia.length ? familia : linha(td('—', { colspan: 5 }))),
      tabela(
        sec('勤務先及び収入について', 4),
        dois('派遣元 会社名', p.haken_nome, '電話番号', p.haken_tel),
        um('派遣元 住所', comCep(p.haken_cep, p.haken_endereco)),
        dois('勤務先 会社名', p.empresa, '電話番号', p.empresa_tel),
        um('勤務先 住所', comCep(p.empresa_cep, p.empresa_endereco)),
        dois('業務内容', p.servico, '入社日', p.admissao ? L.dataJP(p.admissao) : ''),
        dois('雇用形態', L.contratoJP(p.contrato_tipo), '契約期間', p.contrato_prazo),
        dois('年収', p.renda_anual ? yen(p.renda_anual) : '', '給料日', p.dia_pagamento ? `${p.dia_pagamento}日` : ''),
        dois('現在の通勤手段・時間', p.transporte_atual, '引越し後', p.transporte_novo)),
      tabela(
        sec('現在の借入状況（クレジットカード分割・リボ・キャッシング・オートローン等）', 7),
        cab('種類', '資金使途', '借入日', '借入額', '月額', '残高', '完済予定'),
        emprestimos.length ? emprestimos : linha(td('なし', { colspan: 7 }))),
      tabela(
        sec('産休・育休', 4),
        dois('産休・育休', simNaoJP(p.licenca), '復職予定', p.licenca_retorno ? L.dataJP(p.licenca_retorno) : ''),
        um('期間', p.licenca_periodo)),
    ],
  };
}

/** As folhas da ficha: requerente e, com co-devedor ativo, a do 連帯. */
export function folhasFicha(c, responsavel, hoje = L.hojeJST()) {
  return [
    folhaPessoa(c.ficha || {}, 'ローン審査用情報記入シート', responsavel, hoje),
    c.codevedor?.ativo ? folhaPessoa(c.codevedor, 'ローン審査用情報記入シート（連帯）', responsavel, hoje) : null,
  ].filter(Boolean);
}

/** O 資金計画書, com o cálculo de sempre (L.simulacao). */
export function folhaSimulacao(c, responsavel, hoje = L.hojeJST()) {
  const s = c.simulacao || {};
  const r = L.simulacao(c);
  const area = (v) => (v ? `${Number(v).toLocaleString('ja-JP')}㎡（${(L.dec(v) * 0.3025).toFixed(2)}坪）` : '');
  const custos = r.linhas.filter((l) => l.calc).map((l) => linha(td(l.nome), td(l.obs), td(l.pagar), td(yen(l.calc), { r: true })));
  const plano = r.tranches.map((t) => ({
    t: 'tabela', meia: true,
    linhas: [
      linha({ texto: `${t.nome || ''}${t.extra ? '（別途）' : ''}`, sec: true, colspan: 2 }),
      linha(th('金額'), td(yen(t.valor_calc), { r: true })),
      linha(th('借入期間'), td(`${fmtDec(t.prazo)}年`, { r: true })),
      linha(th('金利プラン'), td(`${t.tipo || ''}　${L.dec(t.taxa).toFixed(3)}%`, { r: true })),
      linha(th('月々'), td(yen(t.mensal), { r: true, b: true })),
      linha(th('年間返済額'), td(yen(t.anual), { r: true })),
    ],
  }));

  const blocos = [
    { t: 'cliente', nome: txt(c.ficha?.nome) },
    tabela(
      linha(th('御検討物件'), td(s.imovel, { colspan: 3 })),
      dois('建物面積', area(s.area_constr), '土地面積', area(s.area_terreno)),
      linha(th('物件価格'), td(yen(r.preco), { r: true, b: true }), th('売主'), td(s.vendedor))),
    tabela(
      cab('名目', '備考', '支払先', '金額'),
      custos,
      r.arredondamento ? linha(td('調整額'), td('総予算の端数調整'), td(''), td(yen(r.arredondamento), { r: true })) : [],
      linha(td('諸費用合計', { colspan: 3, b: true }), td(yen(r.custos + r.arredondamento), { r: true, b: true }))),
    tabela(
      linha({ texto: '資金計画', sec: true, colspan: 2 }),
      linha(th('総予算'), td(`約 ${yen(r.total)}`, { r: true, b: true })),
      linha(th('自己資金'), td(yen(r.proprio), { r: true })),
      linha(th('借入金額'), td(yen(r.emprestimo), { r: true, b: true }))),
    { t: 'nota', texto: '＊決済時必要資金計画に固定資産税は含まれていません。金利は審査結果・実行時の金利により変動します。' },
  ];
  if (plano.length) blocos.push({ t: 'sub', texto: '返済計画' }, { t: 'duas', tabelas: plano });
  if (r.tranches.length > 1) {
    blocos.push(tabela(linha(th('月々返済額合計'), td(yen(r.mensal), { r: true, b: true }), th('年間返済額合計'), td(yen(r.anual), { r: true }))));
  }
  return { topo: topo(responsavel, hoje), titulo: '資金計画書', blocos };
}
