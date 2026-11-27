/**
 * lib/documentos-checklist.mjs — o que a aba Documentos sabe sem IA e sem
 * servidor: os tipos da lista oficial, o detalhe aceito no nome do arquivo,
 * a checklist por pessoa e de quem parece ser um documento.
 *
 * Puro (sem dependência): roda no servidor (api/painel.mjs, via
 * documentos-ia.mjs) e na página (/lib/documentos-checklist.mjs).
 */

import { admissaoDosDocumentos } from './documentos-renda.mjs';

/** Ordem fixa no nome do arquivo (01_…, 02_…). */
export const CODIGOS = {
  ZairyuCard: '01', Menkyo: '02', ShakaiHoken: '03', ContratoTrabalho: '04',
  Gensen: '05', Holerite: '06', Emprestimo: '07', Outro: '99',
};

/** Quais campos cada tipo pode trazer; o resto da resposta é descartado. */
export const CAMPOS_DO_CODIGO = {
  ZairyuCard: ['nome', 'nascimento', 'nacionalidade', 'zairyu_shikaku', 'permanente', 'zairyu_validade', 'cep', 'endereco'],
  Menkyo: ['nome', 'nascimento', 'cep', 'endereco'],
  ShakaiHoken: ['empresa', 'shikaku_shutoku', 'tipo_seguro'],
  ContratoTrabalho: ['empresa', 'empresa_endereco', 'local_trabalho', 'admissao', 'contrato_tipo', 'contrato_prazo',
    'salario_base', 'salario_hora'],
  Gensen: ['ano', 'renda_gensen', 'empresa', 'empresa_endereco', 'gensen_nyusha'],
  Holerite: ['ano_mes', 'tipo_pagamento', 'total_bruto', 'transporte', 'descontos', 'liquido', 'dias_trabalhados', 'empresa'],
  Emprestimo: ['credor', 'finalidade', 'data_inicio', 'valor_original', 'parcela', 'saldo', 'saldo_em'],
  Outro: [],
};

/** Nome do tipo na tela. */
export const TIPOS = {
  ZairyuCard: '在留カード', Menkyo: '運転免許証', ShakaiHoken: '健康保険証', ContratoTrabalho: '雇用契約書',
  Gensen: '源泉徴収票', Holerite: '給与明細', Emprestimo: 'Empréstimo (ハガキ/契約書)', Outro: 'Outro',
};

/** Rótulo de cada campo lido, para o "O que foi lido". */
export const ROTULOS = {
  nome: 'Nome', nascimento: 'Nascimento', nacionalidade: 'Nacionalidade', zairyu_shikaku: '在留資格',
  permanente: 'Categoria do visto (ficha)', zairyu_validade: 'Validade do 在留カード', cep: 'CEP (〒)', endereco: 'Endereço',
  carteira: 'Carteira de motorista', empresa: 'Empresa', shikaku_shutoku: '資格取得日', tipo_seguro: 'Tipo de seguro',
  empresa_endereco: 'Endereço da empresa', local_trabalho: 'Local de trabalho', admissao: 'Admissão (入社日)',
  contrato_tipo: 'Tipo de contrato', contrato_prazo: 'Prazo do contrato', salario_base: 'Salário-base', salario_hora: 'Salário por hora',
  ano: 'Ano', renda_gensen: '支払金額', gensen_nyusha: '中途就職 (入社)', ano_mes: 'Mês', tipo_pagamento: 'Pagamento',
  total_bruto: '総支給額', transporte: '通勤手当', descontos: '控除', liquido: '差引支給額', dias_trabalhados: '出勤日数',
  credor: 'Credor', finalidade: 'Finalidade', data_inicio: 'Início', valor_original: 'Valor original', parcela: 'Parcela mensal',
  saldo: 'Saldo devedor', saldo_em: 'Saldo em',
};

/** O detalhe digitado pelo corretor serve para este tipo? */
export function detalheValido(codigo, detalhe) {
  const d = String(detalhe ?? '');
  const pagina = /^p[1-9]\d?$/.test(d);
  switch (codigo) {
    case 'ZairyuCard': case 'Menkyo': case 'ShakaiHoken': return pagina || d === 'Frente' || d === 'Verso';
    case 'Gensen': return pagina || /^(19|20)\d{2}$/.test(d);
    case 'Holerite': return pagina || /^(19|20)\d{2}-(0[1-9]|1[0-2])(-Bonus)?$/.test(d);
    case 'Emprestimo': return /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/.test(d);
    case 'ContratoTrabalho': case 'Outro': return pagina;
    default: return false;
  }
}

/** O que escrever no detalhe de cada tipo (mensagem de erro e dica na tela). */
export const DICA_DETALHE = {
  ZairyuCard: 'Frente, Verso', Menkyo: 'Frente, Verso', ShakaiHoken: 'Frente, Verso ou p1',
  ContratoTrabalho: 'a página: p1, p2…', Gensen: 'o ano: 2025', Holerite: 'o mês: 2026-09 (bônus: 2026-07-Bonus)',
  Emprestimo: 'o credor sem espaços: ToyotaFinance', Outro: 'p1, p2…',
};

// ── checklist ───────────────────────────────────────────────────────────────

/** A lista oficial, na ordem da tela. */
export const ITENS = [
  { k: 'zairyu_frente', codigo: 'ZairyuCard', lado: 'Frente', rotulo: '在留カード — frente' },
  { k: 'zairyu_verso', codigo: 'ZairyuCard', lado: 'Verso', rotulo: '在留カード — verso' },
  { k: 'menkyo_frente', codigo: 'Menkyo', lado: 'Frente', rotulo: '運転免許証 — frente' },
  { k: 'menkyo_verso', codigo: 'Menkyo', lado: 'Verso', rotulo: '運転免許証 — verso' },
  { k: 'shakai', codigo: 'ShakaiHoken', rotulo: '健康保険証 (社会保険)' },
  { k: 'gensen', codigo: 'Gensen', rotulo: '源泉徴収票' },
  { k: 'holerites', codigo: 'Holerite', rotulo: '給与明細 (3 meses)' },
  { k: 'emprestimo', codigo: 'Emprestimo', rotulo: 'Empréstimos (ハガキ/契約書)', opcional: true },
  { k: 'contrato', codigo: 'ContratoTrabalho', rotulo: '雇用契約書', opcional: true },
];

/** Só conta o que foi lido e está no Drive (ou já aplicado). */
const RECEBIDO = ['extraido', 'aplicado'];

/** Lado do documento: o que a leitura disse, ou o detalhe do nome. */
const ladoDe = (d) => d.extracao?.lado || (['Frente', 'Verso'].includes(d.detalhe) ? d.detalhe : null);

const hojeLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Meses inteiros entre duas datas AAAA-MM-DD (null se alguma faltar). */
export function mesesEntre(de, ate) {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(de || ''));
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ate || ''));
  if (!a || !b) return null;
  let m = (Number(b[1]) - Number(a[1])) * 12 + (Number(b[2]) - Number(a[2]));
  if (Number(b[3]) < Number(a[3])) m -= 1;
  return m;
}

/**
 * Checklist de UMA pessoa.
 *   documentos — as linhas da pessoa (acomp_ficha_arquivo)
 *   pessoa     — a parte da ficha (ficha ou codevedor): carteira, admissao
 * Cada item: { k, rotulo, status: 'ok'|'falta'|'na'|'opcional'|'indefinido', nota, arquivos }.
 * 'indefinido' = holerites quando não se sabe a admissão.
 */
export function checklistDaPessoa(documentos, pessoa = {}, { hoje = hojeLocal() } = {}) {
  const docs = (documentos || []).filter((d) => d && RECEBIDO.includes(d.status));
  const admissao = pessoa.admissao
    ? { data: pessoa.admissao, origem: 'ficha' }
    : admissaoDosDocumentos(documentos || []);
  const meses = admissao ? mesesEntre(admissao.data, hoje) : null;

  return ITENS.map((item) => {
    const doTipo = docs.filter((d) => d.codigo === item.codigo);
    const base = { k: item.k, rotulo: item.rotulo, codigo: item.codigo, lado: item.lado || null };

    if (item.lado) {
      const deste = doTipo.filter((d) => ladoDe(d) === item.lado);
      if (deste.length) return { ...base, status: 'ok', nota: '', arquivos: deste.map((d) => d.id) };
      const semLado = doTipo.filter((d) => !ladoDe(d)).length;
      const nota = semLado ? `${semLado} arquivo${semLado > 1 ? 's' : ''} sem frente/verso — use "Corrigir"` : '';
      if (item.codigo === 'Menkyo' && pessoa.carteira === 'nao') return { ...base, status: 'na', nota: 'sem carteira (ficha)', arquivos: [] };
      return {
        ...base, status: 'falta', arquivos: [],
        nota: nota || (item.codigo === 'Menkyo' && !pessoa.carteira ? 'se não tiver carteira, marque "Não" na ficha' : ''),
      };
    }

    if (item.codigo === 'Holerite') {
      const salarios = doTipo.filter((d) => {
        const t = d.extracao?.campos?.tipo_pagamento?.valor;
        return t !== 'bonus' && !/-Bonus$/.test(d.detalhe || '');
      });
      const mesesLidos = new Set(salarios.map((d) => d.extracao?.campos?.ano_mes?.valor || d.detalhe).filter(Boolean));
      const n = mesesLidos.size;
      const exigido = meses === null ? null : meses < 12;
      const ids = doTipo.map((d) => d.id);
      base.meses = n;
      if (n >= 3) return { ...base, status: 'ok', nota: `${n} meses`, arquivos: ids };
      if (exigido === false) {
        return { ...base, status: 'na', arquivos: ids, nota: `${meses} meses de casa — o 源泉徴収票 basta${n ? ` (${n} recebido${n > 1 ? 's' : ''})` : ''}` };
      }
      if (exigido === null) {
        return { ...base, status: 'indefinido', arquivos: ids, nota: `${n} de 3 — exigidos só com menos de 1 ano de casa; informe a admissão na ficha` };
      }
      return { ...base, status: 'falta', arquivos: ids, nota: `${n} de 3 — menos de 1 ano de casa (${meses} ${meses === 1 ? 'mês' : 'meses'})` };
    }

    if (doTipo.length) {
      const nota = doTipo.length > 1 ? `${doTipo.length} arquivos` : '';
      return { ...base, status: 'ok', nota, arquivos: doTipo.map((d) => d.id) };
    }
    if (item.opcional) return { ...base, status: 'opcional', nota: 'opcional', arquivos: [] };
    return { ...base, status: 'falta', nota: '', arquivos: [] };
  });
}

/**
 * Checklist da ficha: requerente sempre; co-devedor só se ativo na ficha.
 * Devolve [{ pessoa: 'REQ'|'CO', nome, itens, faltam }].
 */
export function checklistDaFicha(arquivos, conteudo = {}, opcoes = {}) {
  const pessoas = [['REQ', conteudo.ficha || {}]];
  if (conteudo.codevedor?.ativo) pessoas.push(['CO', conteudo.codevedor]);
  return pessoas.map(([sigla, p]) => {
    const itens = checklistDaPessoa((arquivos || []).filter((a) => a.pessoa === sigla), p, opcoes);
    return { pessoa: sigla, nome: p.nome || '', itens, faltam: itens.filter((i) => i.status === 'falta').length };
  });
}

// ── de quem é o documento ───────────────────────────────────────────────────

const PARTICULAS = new Set(['DA', 'DE', 'DO', 'DAS', 'DOS', 'E', 'DEL', 'LA', 'Y']);

/** Palavras do nome, sem acento, em maiúsculas (nomes em kana ficam inteiros, sem espaço). */
export function palavrasDoNome(nome) {
  return String(nome ?? '').normalize('NFKC').normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC')
    .toUpperCase().replace(/[・･,.'’\-‐－_/()（）]/g, ' ')
    .split(/[\s　]+/).filter((p) => p.length > 1 && !PARTICULAS.has(p));
}

function parecido(lido, nomes) {
  const a = new Set(palavrasDoNome(lido));
  if (!a.size) return 0;
  let melhor = 0;
  for (const n of nomes) {
    const b = new Set(palavrasDoNome(n));
    if (!b.size) continue;
    const comuns = [...a].filter((p) => b.has(p)).length;
    melhor = Math.max(melhor, comuns / Math.min(a.size, b.size));
  }
  return melhor;
}

/**
 * De quem parece ser o documento, pelo nome que a IA leu: 'REQ', 'CO' ou
 * null (não dá para dizer). Compara com nome, furigana e alias de cada um.
 * É só sugestão — o corretor confirma.
 */
export function pessoaSugerida(nomeLido, requerente = {}, codevedor = null) {
  if (!nomeLido) return null;
  const nomes = (p) => [p?.nome, p?.furigana, p?.alias].filter(Boolean);
  const req = parecido(nomeLido, nomes(requerente));
  const co = codevedor?.ativo ? parecido(nomeLido, nomes(codevedor)) : 0;
  const LIMIAR = 0.6;
  if (req >= LIMIAR && req > co) return 'REQ';
  if (co >= LIMIAR && co > req) return 'CO';
  return null;
}
