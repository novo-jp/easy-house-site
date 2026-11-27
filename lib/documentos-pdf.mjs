/**
 * lib/documentos-pdf.mjs — os PDFs que vão para a pasta do cliente no Drive.
 *
 *   montarKojinShorui(folhas, arquivos) — o 個人書類.pdf para o banco: as fotos
 *     e PDFs do cliente, na ordem de kojinShorui() (lib/documentos-checklist.mjs).
 *     Frente e verso do mesmo cartão na mesma página (a cópia 表裏).
 *   pdfDasFolhas(folhas, { titulo }) — a ローン審査用シート e o 資金計画書, a
 *     partir do mesmo modelo que a página imprime (lib/acompanhamento-impressos.mjs).
 *
 * Só no servidor (pdf-lib + fontkit). A fonte é a IPAexゴシック
 * (lib/fontes/, licença IPA no mesmo lugar): o PDF leva só os caracteres usados.
 * Nada daqui grava log: o conteúdo é do cliente.
 */

import { readFile } from 'node:fs/promises';
import {
  PDFDocument, PageSizes, rgb, EncryptedPDFError,
  pushGraphicsState, popGraphicsState, setTextRenderingMode, TextRenderingMode, setLineWidth, setStrokingColor,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

const MM = 72 / 25.4;
const A4 = PageSizes.A4;                 // [595.28, 841.89] pt, retrato
const A4_DEITADO = [A4[1], A4[0]];
const PRODUTOR = 'EASY HOUSE';

let fonteGuardada = null;
/** Os bytes da IPAexゴシック, lidos uma vez por instância. */
export function bytesDaFonte() {
  fonteGuardada ||= readFile(new URL('./fontes/ipaexg.ttf', import.meta.url)).catch((e) => { fonteGuardada = null; throw e; });
  return fonteGuardada;
}

function novoPdf(titulo) {
  return PDFDocument.create().then((pdf) => {
    pdf.setTitle(titulo, { showInWindowTitleBar: true });
    pdf.setAuthor(PRODUTOR);
    pdf.setCreator(PRODUTOR);
    pdf.setProducer(PRODUTOR);
    pdf.setLanguage('ja-JP');
    return pdf;
  });
}

// ── 個人書類.pdf ─────────────────────────────────────────────────────────────

const ehImagem = (mime) => ['image/jpeg', 'image/png'].includes(mime);
const MOTIVO_FORMATO = 'formato que não entra no PDF (só JPEG, PNG e PDF) — mande a foto de novo';

/**
 * Cópia em Uint8Array próprio: o pdf-lib lê o ArrayBuffer inteiro e ignora o
 * deslocamento — um Buffer pequeno do Node (que vive dentro de um bloco
 * compartilhado) chegaria lá como "não é JPEG".
 */
const proprio = (b) => new Uint8Array(b);

async function embutirImagem(pdf, { bytes, mime }) {
  return mime === 'image/png' ? pdf.embedPng(proprio(bytes)) : pdf.embedJpg(proprio(bytes));
}

/** A imagem inteira dentro da caixa, centralizada na horizontal e no alto da caixa. */
function caber(img, caixa, { centroVertical = false } = {}) {
  const k = Math.min(caixa.w / img.width, caixa.h / img.height);
  const w = img.width * k; const h = img.height * k;
  const y = centroVertical ? caixa.y + (caixa.h - h) / 2 : caixa.y + caixa.h - h;
  return { x: caixa.x + (caixa.w - w) / 2, y, width: w, height: h };
}

async function anexarPdf(pdf, bytes) {
  const origem = await PDFDocument.load(proprio(bytes), { updateMetadata: false });
  const paginas = await pdf.copyPages(origem, origem.getPageIndices());
  for (const p of paginas) pdf.addPage(p);
  return paginas.length;
}

/**
 * folhas: as de kojinShorui() — { tipo: 'cartao'|'documento', ids, rotulo }.
 * arquivos: Map id → { bytes, mime } (o que não veio do Drive fica de fora).
 * Devolve { bytes, paginas, problemas: [{ id, motivo }] }. Um arquivo que não
 * abre não derruba o resto: vai para `problemas` e o PDF sai sem ele.
 */
export async function montarKojinShorui(folhas, arquivos) {
  const pdf = await novoPdf('個人書類');
  const problemas = [];
  const falhou = (id, motivo) => problemas.push({ id, motivo });

  for (const folha of folhas) {
    const itens = folha.ids.map((id) => ({ id, ...(arquivos.get(id) || {}) })).filter((x) => x.bytes);
    // PDF nunca entra na meia página: as páginas dele vão inteiras
    const imagens = [];
    for (const it of itens) {
      if (it.mime === 'application/pdf') {
        try {
          await anexarPdf(pdf, it.bytes);
        } catch (e) {
          falhou(it.id, e instanceof EncryptedPDFError || /encrypt/i.test(e?.message || '')
            ? 'PDF protegido por senha — peça a versão sem senha' : 'o PDF não abriu');
        }
      } else if (!ehImagem(it.mime)) {
        falhou(it.id, MOTIVO_FORMATO);
      } else {
        try {
          imagens.push(await embutirImagem(pdf, it));
        } catch {
          falhou(it.id, 'a imagem não abriu');
        }
      }
    }
    if (!imagens.length) continue;

    if (folha.tipo === 'cartao') {
      // frente em cima, verso embaixo, na mesma folha A4
      const m = 15 * MM; const vao = 10 * MM;
      const pg = pdf.addPage(A4);
      const alt = (A4[1] - 2 * m - vao) / 2;
      imagens.forEach((img, i) => {
        const caixa = { x: m, y: A4[1] - m - alt * (i + 1) - vao * i, w: A4[0] - 2 * m, h: alt };
        pg.drawImage(img, caber(img, caixa));
      });
    } else {
      for (const img of imagens) {
        const tamanho = img.width > img.height * 1.05 ? A4_DEITADO : A4;
        const pg = pdf.addPage(tamanho);
        const m = 10 * MM;
        pg.drawImage(img, caber(img, { x: m, y: m, w: tamanho[0] - 2 * m, h: tamanho[1] - 2 * m }, { centroVertical: true }));
      }
    }
  }
  const paginas = pdf.getPageCount();
  return { bytes: paginas ? Buffer.from(await pdf.save()) : null, paginas, problemas };
}

// ── folhas do sistema (審査シート, 資金計画書) ─────────────────────────────────
//
// O mesmo desenho do CSS .pg (acompanhamento-credito.css, @media print):
// A4 com margem de 12 mm, tabelas com borda #444, th #eef1f4, faixa de seção
// #1b3a5c com texto branco, 9 pt nas células, entrelinha 1,4.

const COR = {
  preto: rgb(0, 0, 0), branco: rgb(1, 1, 1), borda: rgb(0x44 / 255, 0x44 / 255, 0x44 / 255),
  th: rgb(0xee / 255, 0xf1 / 255, 0xf4 / 255), sec: rgb(0x1b / 255, 0x3a / 255, 0x5c / 255),
};
const MARGEM = 12 * MM;
const LARGURA = A4[0] - 2 * MARGEM;
const PAD_X = 2 * MM;
const PAD_Y = 1.1 * MM;
const CELULA = 9;
const ENTRE = 1.4;
const BORDA = 0.75;
const APOS_TABELA = 3 * MM;
// negrito: a IPAex não tem; o contorno do próprio texto engrossa o traço
const NEGRITO = { semi: 0.022, forte: 0.04 };

const limpo = (t) => String(t ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');

function medidor(fonte) {
  const cache = new Map();
  const larg = (ch, tam) => {
    let w = cache.get(ch);
    if (w === undefined) {
      try { w = fonte.widthOfTextAtSize(ch, 1000) / 1000; } catch { w = 1; }
      cache.set(ch, w);
    }
    return w * tam;
  };
  const texto = (t, tam) => { let w = 0; for (const ch of t) w += larg(ch, tam); return w; };
  return { larg, texto };
}

const ehCJK = (ch) => /[　-鿿豈-﫿＀-￯]/.test(ch);

/**
 * Quebra em linhas que cabem em `largura`: japonês quebra em qualquer
 * caractere; texto latino, nos espaços (palavra maior que a linha, no meio).
 */
export function quebrar(texto, largura, tam, med) {
  const linhas = [];
  for (const paragrafo of limpo(texto).split('\n')) {
    let linha = ''; let w = 0; let corte = -1;
    for (const ch of paragrafo) {
      const wc = med.larg(ch, tam);
      if (linha && w + wc > largura) {
        if (ch === ' ') { linhas.push(linha); linha = ''; w = 0; corte = -1; continue; }
        if (corte > 0 && !ehCJK(ch)) {
          linhas.push(linha.slice(0, corte).trimEnd());
          linha = linha.slice(corte).trimStart();
        } else {
          linhas.push(linha.trimEnd());
          linha = '';
        }
        w = med.texto(linha, tam);
        corte = -1;
      }
      linha += ch; w += wc;
      if (ch === ' ' || ehCJK(ch)) corte = linha.length;
    }
    linhas.push(linha);
  }
  return linhas;
}

function escrever(pg, fonte, texto, x, y, { tam = CELULA, cor = COR.preto, peso = null, espaco = 0, med = null } = {}) {
  const t = limpo(texto);
  if (!t) return;
  if (peso) pg.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.FillAndOutline), setLineWidth(tam * NEGRITO[peso]), setStrokingColor(cor));
  if (espaco && med) {
    let cx = x;
    for (const ch of t) { pg.drawText(ch, { x: cx, y, size: tam, font: fonte, color: cor }); cx += med.larg(ch, tam) + espaco; }
  } else {
    pg.drawText(t, { x, y, size: tam, font: fonte, color: cor });
  }
  if (peso) pg.pushOperators(popGraphicsState());
}

/** Linha de base dentro de uma linha de texto (entrelinha 1,4, como no CSS). */
const base = (topo, tam) => topo - tam * (ENTRE - 1) / 2 - tam * 0.88;

const colunasDa = (linha) => linha.celulas.reduce((s, c) => s + (c.colspan || 1), 0);

/**
 * Larguras das colunas. Tabela de pares (th td th td): th com 22% (42% nas
 * meias), como no CSS. Tabela com cabeçalho: pelo texto mais largo de cada
 * coluna, como o navegador faz.
 */
function larguras(t, total, med) {
  const n = Math.max(1, ...t.linhas.map(colunasDa));
  if (!t.linhas.some((l) => l.cab)) {
    const modelo = t.linhas.find((l) => l.celulas.length === n);
    if (modelo) {
      const ths = modelo.celulas.map((c) => !!c.th);
      const nTh = ths.filter(Boolean).length;
      const pTh = t.meia ? 0.42 : 0.22;
      const pTd = nTh === n ? 0 : (1 - pTh * nTh) / (n - nTh);
      return ths.map((e) => total * (nTh === n ? 1 / n : e ? pTh : pTd));
    }
  }
  const nat = Array(n).fill(2 * PAD_X); const min = Array(n).fill(2 * PAD_X);
  for (const l of t.linhas) {
    let i = 0;
    for (const c of l.celulas) {
      const span = c.colspan || 1;
      if (span === 1) {
        const txt = limpo(c.texto);
        nat[i] = Math.max(nat[i], med.texto(txt, CELULA) + 2 * PAD_X);
        // cabeçalho não quebra (white-space: nowrap no CSS); o resto, no caractere mais largo
        const menor = l.cab ? med.texto(txt, CELULA) : Math.max(0, ...[...txt].map((ch) => med.larg(ch, CELULA)));
        min[i] = Math.max(min[i], menor + 2 * PAD_X);
      }
      i += span;
    }
  }
  const sNat = nat.reduce((a, b) => a + b, 0); const sMin = min.reduce((a, b) => a + b, 0);
  if (sNat <= total) return nat.map((w) => (w * total) / sNat);
  if (sMin >= total) return min.map((w) => (w * total) / sMin);
  const folga = sNat - sMin;
  return min.map((w, i) => w + ((total - sMin) * (nat[i] - w)) / folga);
}

/** Mede a tabela: cada linha com as células posicionadas, as linhas de texto e a altura. */
function medirTabela(t, largura, med) {
  const cols = larguras(t, largura, med);
  const lh = CELULA * ENTRE;
  return t.linhas.map((l) => {
    let x = 0; let i = 0;
    const celulas = l.celulas.map((c) => {
      const span = c.colspan || 1;
      const w = cols.slice(i, i + span).reduce((a, b) => a + b, 0);
      const cel = { ...c, x, w, linhas: quebrar(c.texto, Math.max(1, w - 2 * PAD_X), CELULA, med) };
      x += w; i += span;
      return cel;
    });
    const altura = Math.max(...celulas.map((c) => c.linhas.length)) * lh + 2 * PAD_Y;
    return { celulas, altura };
  });
}

const alturaDe = (medida) => medida.reduce((s, l) => s + l.altura, 0);

function desenharLinha(pg, fonte, med, linhaMedida, x0, topo) {
  const lh = CELULA * ENTRE;
  for (const c of linhaMedida.celulas) {
    const x = x0 + c.x;
    const fundo = c.sec ? COR.sec : c.th ? COR.th : null;
    pg.drawRectangle({
      x, y: topo - linhaMedida.altura, width: c.w, height: linhaMedida.altura,
      ...(fundo ? { color: fundo } : {}), borderColor: COR.borda, borderWidth: BORDA,
    });
    const cor = c.sec ? COR.branco : COR.preto;
    const peso = c.sec || c.b ? 'forte' : c.th ? 'semi' : null;
    c.linhas.forEach((t, k) => {
      const y = base(topo - PAD_Y - k * lh, CELULA);
      const tx = c.r ? x + c.w - PAD_X - med.texto(t, CELULA) : x + PAD_X;
      escrever(pg, fonte, t, tx, y, { cor, peso });
    });
  }
}

/** Uma folha A4 em andamento: página atual e onde o próximo bloco começa. */
class Pagina {
  constructor(pdf) { this.pdf = pdf; this.nova(); }
  nova() { this.pg = this.pdf.addPage(A4); this.y = A4[1] - MARGEM; this.vazia = true; }
  /** Pula de página se `altura` não cabe (e se já há algo nesta). */
  reservar(altura) {
    if (this.y - altura < MARGEM && !this.vazia) this.nova();
    this.vazia = false;
  }
}

function desenharTabela(P, fonte, med, t, { x = MARGEM, largura = LARGURA } = {}) {
  for (const l of medirTabela(t, largura, med)) {
    P.reservar(l.altura);
    desenharLinha(P.pg, fonte, med, l, x, P.y);
    P.y -= l.altura;
  }
  P.y -= APOS_TABELA;
}

function desenharParagrafo(P, fonte, med, texto, { tam = 10, peso = null, depois = 3 * MM, antes = 0 } = {}) {
  const lh = tam * ENTRE;
  P.y -= antes;
  for (const t of quebrar(texto, LARGURA, tam, med)) {
    P.reservar(lh);
    escrever(P.pg, fonte, t, MARGEM, base(P.y, tam), { tam, peso });
    P.y -= lh;
  }
  P.y -= depois;
}

function desenharFolha(pdf, fonte, med, folha) {
  const P = new Pagina(pdf);
  const pg = P.pg;
  // topo: data à esquerda; 融資担当 e celular à direita
  const tTopo = 9.5; const lhTopo = tTopo * ENTRE;
  escrever(pg, fonte, folha.topo.data, MARGEM, base(P.y, tTopo), { tam: tTopo });
  folha.topo.direita.forEach((t, i) => {
    escrever(pg, fonte, t, A4[0] - MARGEM - med.texto(limpo(t), tTopo), base(P.y - i * lhTopo, tTopo), { tam: tTopo });
  });
  P.y -= Math.max(1, folha.topo.direita.length) * lhTopo + 4 * MM;

  // título centralizado, espaçado, com o traço embaixo
  const tTit = 17; const espaco = 4.5;
  const chars = [...limpo(folha.titulo)];
  const wTit = chars.reduce((s, ch) => s + med.larg(ch, tTit), 0) + espaco * Math.max(0, chars.length - 1);
  escrever(pg, fonte, folha.titulo, (A4[0] - wTit) / 2, base(P.y, tTit), { tam: tTit, peso: 'forte', espaco, med });
  P.y -= tTit * 1.25 + 1.5 * MM;
  pg.drawLine({ start: { x: MARGEM, y: P.y }, end: { x: A4[0] - MARGEM, y: P.y }, thickness: 1.5, color: COR.preto });
  P.y -= 4 * MM;
  P.vazia = false;

  for (const b of folha.blocos) {
    if (b.t === 'tabela') desenharTabela(P, fonte, med, b);
    else if (b.t === 'cliente') {
      const tam = 11; const lh = tam * ENTRE;
      P.reservar(lh);
      escrever(P.pg, fonte, b.nome, MARGEM, base(P.y, tam), { tam, peso: 'forte' });
      escrever(P.pg, fonte, '　様', MARGEM + med.texto(limpo(b.nome), tam), base(P.y, tam), { tam });
      P.y -= lh + 3 * MM;
    } else if (b.t === 'nota') desenharParagrafo(P, fonte, med, b.texto, { tam: 9 });
    else if (b.t === 'sub') desenharParagrafo(P, fonte, med, b.texto, { tam: 10, peso: 'forte', antes: 3 * MM });
    else if (b.t === 'duas') {
      const vao = 4 * MM; const w = (LARGURA - vao) / 2;
      for (let i = 0; i < b.tabelas.length; i += 2) {
        const par = b.tabelas.slice(i, i + 2).map((t) => medirTabela(t, w, med));
        P.reservar(Math.max(...par.map(alturaDe)));
        const topo = P.y;
        par.forEach((m, k) => {
          let y = topo;
          for (const l of m) { desenharLinha(P.pg, fonte, med, l, MARGEM + k * (w + vao), y); y -= l.altura; }
        });
        P.y = topo - Math.max(...par.map(alturaDe)) - APOS_TABELA;
      }
    }
  }
}

/** As folhas (de lib/acompanhamento-impressos.mjs) num PDF A4, uma por página. */
export async function pdfDasFolhas(folhas, { titulo = folhas[0]?.titulo || 'EASY HOUSE' } = {}) {
  const pdf = await novoPdf(titulo);
  pdf.registerFontkit(fontkit);
  const fonte = await pdf.embedFont(proprio(await bytesDaFonte()), { subset: true });
  const med = medidor(fonte);
  for (const folha of folhas) desenharFolha(pdf, fonte, med, folha);
  return Buffer.from(await pdf.save());
}
