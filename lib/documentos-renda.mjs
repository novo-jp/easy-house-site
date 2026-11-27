/**
 * lib/documentos-renda.mjs — renda anual (renda_anual / renda_obs da ficha)
 * a partir dos documentos lidos pela IA (acomp_ficha_arquivo.extracao).
 *
 * Regra da EASY HOUSE, exatamente:
 *   1. 源泉徴収票 de um ano INTEIRO no emprego atual (入社/資格取得 antes de
 *      1º de janeiro daquele ano): renda = 支払金額, renda_obs = 'gensen'.
 *   2. Menos de 1 ano no emprego (ou o 源泉徴収票 é de outro empregador, ou
 *      de ano incompleto): estimativa pelos holerites do emprego atual —
 *      (総支給額 − 通勤手当) de cada mês, descartando o primeiro mês se ele
 *      estiver incompleto; renda = média × 12, renda_obs = 'mikomi'.
 *      Menos de 3 meses → alerta. Bônus (賞与) não entra, a não ser que o
 *      corretor marque (opcoes.incluirBonus).
 *   3. Tem os dois (源泉徴収票 antigo + holerites do emprego novo): vale o
 *      emprego atual (regra 2); o 源泉徴収票 aparece como referência.
 *
 * Por que tirar o 通勤手当: o 支払金額 do 源泉徴収票 não inclui o
 * transporte isento, então sem ele a estimativa fica comparável.
 *
 * Função pura, sem rede nem Node: roda no servidor e na página (a tela de
 * revisão mostra o cálculo aberto — meses, valores, média).
 * Não mexe na ficha nem no cálculo de crédito: só PROPÕE o valor.
 */

const ienes = (n) => `¥${Math.round(n).toLocaleString('ja-JP')}`;
const dataOk = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const mesOk = (s) => typeof s === 'string' && /^\d{4}-\d{2}$/.test(s);
const mesDe = (iso) => iso.slice(0, 7);
function somarMeses(mes, n) {
  const [a, m] = mes.split('-').map(Number);
  const t = a * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}
function mesesEntre(de, ate) {   // meses completos entre duas datas ISO
  const [a1, m1, d1] = de.split('-').map(Number);
  const [a2, m2, d2] = ate.split('-').map(Number);
  return (a2 - a1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0);
}
const mediana = (xs) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
};

/**
 * Mesma empresa? Compara sem 株式会社/(株)/espaços e com largura
 * normalizada. null = não dá para saber (falta um dos nomes).
 */
export function mesmaEmpresa(a, b) {
  const n = (s) => String(s || '').normalize('NFKC')
    .replace(/株式会社|有限会社|合同会社|\(株\)|\(有\)|\(同\)/g, '')
    .replace(/[\s・.,、。()（）「」-]/g, '').toLowerCase();
  const x = n(a); const y = n(b);
  if (!x || !y) return null;
  return x === y || (Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x)));
}

/** Linhas de acomp_ficha_arquivo (ou extrações soltas) → forma única. */
function lerDocumentos(documentos) {
  return (Array.isArray(documentos) ? documentos : [])
    .filter((d) => d && !['erro', 'bloqueado', 'processando'].includes(d.status))
    .map((d, i) => {
      const ex = d.extracao && typeof d.extracao === 'object' ? d.extracao : d;
      const campos = ex.campos && typeof ex.campos === 'object' ? ex.campos : {};
      const v = (k) => campos[k]?.valor ?? null;
      return { id: d.id ?? i, arquivo: d.nome_arquivo || null, codigo: d.codigo || ex.codigo, v };
    });
}

/**
 * Data de admissão vinda dos documentos, se a ficha não tiver: 入社日 do
 * contrato; senão a data de 資格取得 do 社会保険 mais recente.
 */
export function admissaoDosDocumentos(documentos) {
  const docs = lerDocumentos(documentos);
  const contrato = docs.filter((d) => d.codigo === 'ContratoTrabalho' && dataOk(d.v('admissao')))
    .sort((a, b) => b.v('admissao').localeCompare(a.v('admissao')))[0];
  if (contrato) return { data: contrato.v('admissao'), origem: 'contrato de trabalho (入社日)' };
  const seguro = docs.filter((d) => d.codigo === 'ShakaiHoken' && dataOk(d.v('shikaku_shutoku')))
    .sort((a, b) => b.v('shikaku_shutoku').localeCompare(a.v('shikaku_shutoku')))[0];
  if (seguro) return { data: seguro.v('shikaku_shutoku'), origem: '社会保険 (資格取得日)' };
  return null;
}

const hojeLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * documentos: as linhas de UMA pessoa (requerente ou co-devedor).
 * admissao: 入社日 da ficha (AAAA-MM-DD) ou null — aí sai dos documentos.
 * opcoes:
 *   hoje         — AAAA-MM-DD (padrão: hoje)
 *   empresa      — empresa atual da ficha (senão: a do holerite mais recente)
 *   incluirBonus — ids ou ano-mês de holerites de bônus que o corretor marcou
 *   descartar    — ano-mês que o corretor tirou da conta
 *
 * Devolve { renda_anual, renda_obs, regra, admissao, calculo, referencia,
 * alertas: [['aviso'|'erro', texto]], explicacao: [texto] }.
 */
export function calcularRendaAnual(documentos, admissao = null, opcoes = {}) {
  const hoje = dataOk(opcoes.hoje) ? opcoes.hoje : hojeLocal();
  const anoAtual = Number(hoje.slice(0, 4));
  const marcados = new Set((opcoes.incluirBonus || []).map(String));
  const tirados = new Set((opcoes.descartar || []).map(String));
  const docs = lerDocumentos(documentos);
  const alertas = [];
  const explicacao = [];

  const adm = dataOk(admissao) ? { data: admissao, origem: 'ficha' } : admissaoDosDocumentos(documentos);

  const holerites = docs.filter((d) => d.codigo === 'Holerite');
  const salarios = holerites.filter((d) => d.v('tipo_pagamento') !== 'bonus' && mesOk(d.v('ano_mes')));
  const maisRecente = [...salarios].sort((a, b) => b.v('ano_mes').localeCompare(a.v('ano_mes')))
    .find((d) => d.v('empresa'));
  const empresaAtual = opcoes.empresa || maisRecente?.v('empresa')
    || docs.find((d) => d.codigo === 'ContratoTrabalho' && d.v('empresa'))?.v('empresa')
    || docs.find((d) => d.codigo === 'ShakaiHoken' && d.v('empresa'))?.v('empresa') || null;

  if (adm && mesesEntre(adm.data, hoje) < 12) {
    alertas.push(['aviso', `Menos de 1 ano no emprego atual (admissão ${adm.data}).`]);
  }

  // ── regra 1: 源泉徴収票 de ano inteiro no emprego atual ──────────────────
  const gensens = docs.filter((d) => d.codigo === 'Gensen' && Number.isInteger(d.v('ano')) && Number.isInteger(d.v('renda_gensen')))
    .sort((a, b) => b.v('ano') - a.v('ano'));
  const resumoGensen = (g, motivo) => ({
    ano: g.v('ano'), valor: g.v('renda_gensen'), empresa: g.v('empresa'), documento: g.arquivo, motivo,
  });

  let referencia = null;
  for (const g of gensens) {
    const ano = g.v('ano');
    const mesma = mesmaEmpresa(g.v('empresa'), empresaAtual);
    const nyusha = g.v('gensen_nyusha');
    let motivo = null;
    if (mesma === false) motivo = `é de outro empregador (${g.v('empresa')})`;
    else if (dataOk(nyusha) && Number(nyusha.slice(0, 4)) === ano) motivo = `ano incompleto: entrou em ${nyusha}`;
    else if (adm && !(adm.data < `${ano}-01-01`)) motivo = `ano incompleto no emprego atual (admissão ${adm.data})`;
    if (motivo) {
      referencia ??= resumoGensen(g, motivo);
      continue;
    }
    if (!adm && !dataOk(nyusha)) {
      alertas.push(['aviso', `Sem data de admissão: confirme que o 源泉徴収票 de ${ano} é de um ano inteiro no emprego atual.`]);
    }
    if (ano < anoAtual - 1) {
      alertas.push(['aviso', `源泉徴収票 de ${ano}: peça o de ${anoAtual - 1}, o banco quer o mais recente.`]);
    }
    explicacao.push(`源泉徴収票 de ${ano}${g.v('empresa') ? ` (${g.v('empresa')})` : ''}: 支払金額 ${ienes(g.v('renda_gensen'))}.`);
    explicacao.push(adm
      ? `Ano inteiro no emprego atual: admissão em ${adm.data}, antes de 1º de janeiro de ${ano}.`
      : 'Sem data de admissão na ficha nem nos documentos.');
    return {
      renda_anual: g.v('renda_gensen'), renda_obs: 'gensen', regra: 'gensen', admissao: adm,
      calculo: null, referencia: null, alertas, explicacao,
    };
  }

  // ── regra 2: estimativa pelos holerites do emprego atual ─────────────────
  const usados = [];
  const descartados = [];
  const fora = (d, motivo) => descartados.push({ ano_mes: d.v('ano_mes'), documento: d.arquivo, motivo });

  const candidatos = [];
  for (const d of holerites) {
    const mes = d.v('ano_mes');
    const bruto = d.v('total_bruto');
    const bonus = d.v('tipo_pagamento') === 'bonus';
    if (!mesOk(mes)) { fora(d, 'mês do holerite não lido'); continue; }
    if (!Number.isInteger(bruto) || bruto <= 0) { fora(d, '総支給額 não lido'); continue; }
    if (bonus && !marcados.has(String(d.id)) && !marcados.has(mes)) { fora(d, 'bônus (賞与): só entra se o corretor marcar'); continue; }
    if (tirados.has(mes)) { fora(d, 'tirado da conta pelo corretor'); continue; }
    if (mesmaEmpresa(d.v('empresa'), empresaAtual) === false) { fora(d, `outra empresa (${d.v('empresa')})`); continue; }
    if (adm && mes < mesDe(adm.data)) { fora(d, `antes da admissão (${adm.data})`); continue; }
    if (!bonus && candidatos.some((c) => !c.bonus && c.mes === mes)) { fora(d, 'mês repetido'); continue; }
    const transporte = Number.isInteger(d.v('transporte')) ? d.v('transporte') : null;
    candidatos.push({
      d, mes, bonus, bruto, transporte, dias: typeof d.v('dias_trabalhados') === 'number' ? d.v('dias_trabalhados') : null,
      base: Math.max(0, bruto - (transporte || 0)),
    });
  }
  candidatos.sort((a, b) => a.mes.localeCompare(b.mes) || Number(a.bonus) - Number(b.bonus));

  // Primeiro mês incompleto (entrada no meio do mês). Com 出勤日数 nos
  // holerites, compara os dias; sem eles, a data de admissão decide.
  const salariosOk = candidatos.filter((c) => !c.bonus);
  const primeiro = salariosOk[0];
  const outros = salariosOk.slice(1);
  if (primeiro && !tirados.has(primeiro.mes)) {
    let motivo = null;
    const diasOutros = outros.map((c) => c.dias).filter((x) => x !== null);
    const diaAdm = adm ? Number(adm.data.slice(8, 10)) : null;
    if (primeiro.dias !== null && diasOutros.length) {
      if (primeiro.dias < 0.75 * mediana(diasOutros)) {
        motivo = `primeiro mês incompleto: ${primeiro.dias} dias trabalhados, contra ${mediana(diasOutros)} nos outros meses`;
      }
    } else if (adm && diaAdm > 1 && primeiro.mes === mesDe(adm.data)) {
      motivo = `primeiro mês incompleto: admissão no dia ${diaAdm}`;
    } else if (adm && diaAdm > 1 && primeiro.mes === somarMeses(mesDe(adm.data), 1) && outros.length
      && primeiro.base < 0.8 * mediana(outros.map((c) => c.base))) {
      motivo = `primeiro mês incompleto: admissão no dia ${diaAdm} e valor abaixo dos outros meses`;
    }
    if (motivo) {
      fora(primeiro.d, motivo);
      candidatos.splice(candidatos.indexOf(primeiro), 1);
    }
  }

  for (const c of candidatos) {
    usados.push({
      ano_mes: c.mes, documento: c.d.arquivo, bonus: c.bonus,
      total_bruto: c.bruto, transporte: c.transporte, base: c.base,
    });
  }
  descartados.sort((a, b) => String(a.ano_mes).localeCompare(String(b.ano_mes)));

  if (!usados.length) {
    if (referencia) {
      alertas.push(['erro', `O 源泉徴収票 de ${referencia.ano} não serve (${referencia.motivo}) e faltam holerites do emprego atual para estimar a renda.`]);
    } else if (gensens.length || holerites.length) {
      alertas.push(['erro', 'Nenhum holerite do emprego atual pôde ser usado para estimar a renda.']);
    } else {
      alertas.push(['erro', 'Sem 源泉徴収票 nem holerites: não dá para calcular a renda.']);
    }
    return {
      renda_anual: null, renda_obs: null, regra: null, admissao: adm,
      calculo: usados.length || descartados.length ? { meses: usados, descartados, media: null, meses_usados: 0 } : null,
      referencia, alertas, explicacao,
    };
  }

  const mensais = usados.filter((u) => !u.bonus);
  const bonus = usados.filter((u) => u.bonus);
  const n = mensais.length;
  if (!n) {
    alertas.push(['erro', 'Só holerites de bônus marcados: sem salário mensal para estimar a renda.']);
    return {
      renda_anual: null, renda_obs: null, regra: null, admissao: adm,
      calculo: { meses: usados, descartados, media: null, meses_usados: 0 }, referencia, alertas, explicacao,
    };
  }
  const media = Math.round(mensais.reduce((s, u) => s + u.base, 0) / n);
  const somaBonus = bonus.reduce((s, u) => s + u.base, 0);
  const renda = media * 12 + somaBonus;

  if (n < 3) alertas.push(['aviso', 'Renda estimada com poucos meses — banco pode recusar.']);
  const semTransporte = mensais.filter((u) => u.transporte === null).map((u) => u.ano_mes);
  if (semTransporte.length) {
    alertas.push(['aviso', `通勤手当 não lido em ${semTransporte.join(', ')}: confira no holerite (se houver, a renda está superestimada).`]);
  }
  explicacao.push('Estimativa pelos holerites do emprego atual (見込み年収): 総支給額 − 通勤手当 de cada mês.');
  if (referencia) {
    explicacao.push(`源泉徴収票 de ${referencia.ano} (${ienes(referencia.valor)}) fica só como referência: ${referencia.motivo}.`);
  }
  explicacao.push(...mensais.map((u) => `${u.ano_mes}: ${ienes(u.total_bruto)} − 通勤手当 ${ienes(u.transporte || 0)} = ${ienes(u.base)}`));
  explicacao.push(`Média de ${n} ${n === 1 ? 'mês' : 'meses'}: ${ienes(media)} × 12 = ${ienes(media * 12)}`);
  if (bonus.length) {
    explicacao.push(`Bônus marcados pelo corretor: ${bonus.map((u) => `${u.ano_mes} ${ienes(u.base)}`).join(', ')} → total ${ienes(renda)}`);
  }

  return {
    renda_anual: renda, renda_obs: 'mikomi', regra: 'holerites', admissao: adm,
    calculo: { meses: usados, descartados, media, meses_usados: n },
    referencia, alertas, explicacao,
  };
}
