/**
 * lib/documentos-revisao.mjs — o que os documentos lidos propõem para a
 * ficha, campo a campo, e a aplicação do que o corretor marcou.
 *
 * Regras da tela de revisão (pedido da EASY HOUSE):
 *   - marcado por padrão: só campo VAZIO na ficha com confiança ALTA;
 *   - desmarcado e destacado: campo já preenchido com outro valor, ou
 *     confiança média/baixa;
 *   - conflito entre documentos (endereço do 在留カード ≠ do 免許, empresa do
 *     社会保険 ≠ do holerite): mostra as opções e o corretor escolhe;
 *   - renda pelo calcularRendaAnual (cálculo aberto na tela);
 *   - cada empréstimo vira uma linha nova, com checagem de duplicata
 *     (mesmo credor + valor parecido) e "Quitar?" vazio;
 *   - nada vai para a ficha sem o clique do corretor: aqui só se monta a
 *     proposta e, depois do clique, o objeto novo da pessoa.
 *
 * 派遣: quem assina o contrato, paga o holerite e aparece no 社会保険 é a
 * empreiteira (派遣元) — campo haken_nome da ficha. O local de trabalho
 * (就業場所/派遣先) vai em empresa.
 *
 * Puro (sem rede nem Node): roda na página e nos testes.
 */

import { calcularRendaAnual, mesmaEmpresa } from './documentos-renda.mjs';
import { palavrasDoNome } from './documentos-checklist.mjs';

const PESO = { alta: 3, media: 2, baixa: 1 };
const RECEBIDO = ['extraido', 'aplicado'];
const menor = (a, b) => (PESO[a] <= PESO[b] ? a : b);
const maior = (a, b) => (PESO[a] >= PESO[b] ? a : b);

/** Rótulo do campo da ficha na tela de revisão. */
export const CAMPOS_FICHA = {
  nome: ['Nome (romaji)', '氏名'], nascimento: ['Nascimento', '生年月日'], nacionalidade: ['Nacionalidade', '国籍'],
  permanente: ['Categoria do visto', '在留資格'], carteira: ['Carteira de motorista', '運転免許証'],
  cep: ['CEP', '〒'], endereco: ['Endereço atual', '住所'],
  haken_nome: ['Empreiteira', '派遣元 会社名'], haken_endereco: ['Endereço da empreiteira', '派遣元 住所'],
  empresa: ['Empresa (local de trabalho)', '勤務先 会社名'], empresa_endereco: ['Endereço do trabalho', '勤務先 住所'],
  admissao: ['Data de contratação', '入社日'], contrato_tipo: ['Tipo de contrato', '雇用形態'],
  contrato_prazo: ['Prazo do contrato', '契約期間'], renda_anual: ['Renda anual', '年収'],
};

// ── comparação ──────────────────────────────────────────────────────────────

const vazio = (v) => v === null || v === undefined || v === '';
const normTexto = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toUpperCase();

/** Endereço: largura, espaços, hífens e 丁目/番地/号 → "1-2-3". */
export function normEndereco(s) {
  return String(s ?? '').normalize('NFKC')
    .replace(/[‐‑‒–—―−－]/g, '-')
    .replace(/(\d+)\s*丁目/g, '$1-').replace(/(\d+)\s*番地?/g, '$1-').replace(/(\d+)\s*号/g, '$1')
    .replace(/\s+/g, '').replace(/-+/g, '-').replace(/-$/, '')
    .toUpperCase();
}

const IGUAL = {
  nome: (a, b) => palavrasDoNome(a).sort().join(' ') === palavrasDoNome(b).sort().join(' '),
  endereco: (a, b) => normEndereco(a) === normEndereco(b),
  haken_endereco: (a, b) => normEndereco(a) === normEndereco(b),
  empresa_endereco: (a, b) => normEndereco(a) === normEndereco(b),
  cep: (a, b) => String(a).replace(/\D/g, '') === String(b).replace(/\D/g, ''),
  empresa: (a, b) => mesmaEmpresa(a, b) === true,
  haken_nome: (a, b) => mesmaEmpresa(a, b) === true,
};
const igual = (campo, a, b) => (IGUAL[campo] || ((x, y) => normTexto(x) === normTexto(y)))(a, b);

// ── documentos ──────────────────────────────────────────────────────────────

function lerDocs(arquivos) {
  return (arquivos || []).filter((a) => a && RECEBIDO.includes(a.status) && a.extracao).map((a) => {
    const campos = a.extracao.campos || {};
    return {
      id: a.id, nome_arquivo: a.nome_arquivo || '', codigo: a.codigo, criado_em: a.criado_em || '',
      lado: a.extracao.lado || (['Frente', 'Verso'].includes(a.detalhe) ? a.detalhe : null),
      tem: (k) => !vazio(campos[k]?.valor),
      v: (k) => campos[k]?.valor ?? null,
      c: (k) => (PESO[campos[k]?.confianca] ? campos[k].confianca : 'baixa'),
      t: (k) => campos[k]?.trecho_origem || null,
    };
  });
}

const origem = (d) => ({ id: d.id, nome_arquivo: d.nome_arquivo, codigo: d.codigo });
const candidato = (d, k, valor = d.v(k), confianca = d.c(k)) => ({ valor, confianca, trecho: d.t(k), origens: [origem(d)] });

/**
 * Um valor por tipo de documento: verso antes da frente (endereço novo), o
 * holerite mais recente, e então a maior confiança e o envio mais novo.
 */
function doTipo(docs, codigo, k, { verso = false } = {}) {
  const lista = docs.filter((d) => d.codigo === codigo && d.tem(k));
  lista.sort((a, b) => (verso ? Number(b.lado === 'Verso') - Number(a.lado === 'Verso') : 0)
    || String(b.v('ano_mes') || '').localeCompare(String(a.v('ano_mes') || ''))
    || PESO[b.c(k)] - PESO[a.c(k)]
    || String(b.criado_em).localeCompare(String(a.criado_em)));
  return lista[0] || null;
}

/** Junta candidatos com o mesmo valor (comparado como o campo pede). */
function agrupar(campo, cands) {
  const grupos = [];
  for (const c of cands) {
    const g = grupos.find((x) => igual(campo, x.valor, c.valor));
    if (!g) { grupos.push({ ...c, origens: [...c.origens] }); continue; }
    if (PESO[c.confianca] > PESO[g.confianca]) { g.valor = c.valor; g.trecho = c.trecho; }
    g.confianca = maior(g.confianca, c.confianca);
    g.origens.push(...c.origens);
  }
  return grupos;
}

/** A linha de um campo: estado, marcado por padrão e destaque. */
function linha(campo, cands, atual, nota = '') {
  const lista = cands.filter((c) => c && !vazio(c.valor));
  if (!lista.length) return null;
  const opcoes = agrupar(campo, lista);
  let conflito = opcoes.length > 1;
  // conflito já decidido: a ficha tem o valor de um dos documentos
  const naFicha = conflito && !vazio(atual) ? opcoes.findIndex((o) => igual(campo, atual, o.valor)) : -1;
  if (naFicha >= 0) {
    const outros = opcoes.filter((_, i) => i !== naFicha).map((o) => String(o.valor)).join(' / ');
    nota = [nota, `outro documento diz ${outros}`].filter(Boolean).join('; ');
    conflito = false;
  }
  let estado = 'diferente';
  if (conflito) estado = 'conflito';
  else if (naFicha >= 0) estado = 'igual';
  else if (vazio(atual)) estado = 'novo';
  else if (igual(campo, atual, opcoes[0].valor)) estado = 'igual';
  return {
    k: campo, campo, rotulo: CAMPOS_FICHA[campo], atual: vazio(atual) ? null : atual,
    opcoes, escolha: conflito ? null : Math.max(naFicha, 0), estado,
    marcado: estado === 'novo' && opcoes[0].confianca === 'alta',
    destaque: estado === 'diferente' || estado === 'conflito' || opcoes.some((o) => o.confianca !== 'alta'),
    nota,
  };
}

// ── renda ───────────────────────────────────────────────────────────────────

/**
 * A proposta de renda: o resultado do calcularRendaAnual e a linha da tela.
 * Confiança: a menor dos valores usados; média quando o cálculo tem
 * ressalva (poucos meses, 通勤手当 não lido, 源泉徴収票 sem admissão ou antigo).
 */
function propostaRenda(arquivos, docs, pessoa, empresaPagadora, opcoes) {
  const resultado = calcularRendaAnual(arquivos, pessoa.admissao || null, {
    hoje: opcoes.hoje, empresa: empresaPagadora || undefined,
    incluirBonus: opcoes.incluirBonus, descartar: opcoes.descartar,
  });
  if (resultado.renda_anual === null) return { resultado, linha: null };

  const porNome = (nome) => docs.find((d) => d.nome_arquivo === nome);
  let confianca = 'alta';
  const origens = [];
  if (resultado.regra === 'gensen') {
    const g = docs.find((d) => d.codigo === 'Gensen' && d.v('renda_gensen') === resultado.renda_anual);
    if (g) { confianca = g.c('renda_gensen'); origens.push(origem(g)); }
    if (resultado.alertas.length) confianca = menor(confianca, 'media');
  } else {
    for (const m of resultado.calculo.meses) {
      const d = porNome(m.documento);
      if (!d) continue;
      origens.push(origem(d));
      confianca = menor(confianca, d.c('total_bruto'));
      if (m.transporte !== null) confianca = menor(confianca, d.c('transporte'));
    }
    const semTransporte = resultado.calculo.meses.some((m) => !m.bonus && m.transporte === null);
    if (resultado.calculo.meses_usados < 3 || semTransporte) confianca = menor(confianca, 'media');
  }
  const valor = { renda_anual: resultado.renda_anual, renda_obs: resultado.renda_obs };
  const atual = vazio(pessoa.renda_anual) ? null : { renda_anual: pessoa.renda_anual, renda_obs: pessoa.renda_obs || '' };
  let estado = 'diferente';
  if (!atual) estado = 'novo';
  else if (Number(atual.renda_anual) === valor.renda_anual && atual.renda_obs === valor.renda_obs) estado = 'igual';
  return {
    resultado,
    linha: {
      k: 'renda', campo: 'renda_anual', rotulo: CAMPOS_FICHA.renda_anual, atual,
      opcoes: [{ valor, confianca, trecho: null, origens }], escolha: 0, estado,
      marcado: estado === 'novo' && confianca === 'alta',
      destaque: estado === 'diferente' || confianca !== 'alta',
      nota: resultado.regra === 'gensen' ? 'pelo 源泉徴収票' : `estimada por ${resultado.calculo.meses_usados} holerite(s)`,
    },
  };
}

// ── empréstimos ─────────────────────────────────────────────────────────────

const parecido = (a, b) => !vazio(a) && !vazio(b) && Math.abs(Number(a) - Number(b)) <= 0.1 * Math.max(Number(a), Number(b));

/**
 * Cada empréstimo lido vira uma linha nova. Duas fotos da mesma dívida
 * (mesmo credor e valor/parcela parecidos) viram uma só; linha que já está
 * na ficha (mesmo credor + valor parecido) fica desmarcada como duplicata.
 */
function propostasEmprestimo(docs, existentes) {
  const lidos = docs.filter((d) => d.codigo === 'Emprestimo' && d.tem('credor'));
  const grupos = [];
  for (const d of lidos) {
    const g = grupos.find((x) => mesmaEmpresa(x.d.v('credor'), d.v('credor'))
      && (parecido(x.d.v('valor_original'), d.v('valor_original')) || parecido(x.d.v('parcela'), d.v('parcela'))));
    if (g) { g.outros.push(d); continue; }
    grupos.push({ d, outros: [] });
  }
  return grupos.map(({ d, outros }) => {
    const pegar = (k) => [d, ...outros].find((x) => x.tem(k)) || null;
    const valor = (k) => pegar(k)?.v(k) ?? '';
    const nova = {
      tipo: String(d.v('credor')).slice(0, 80), finalidade: String(valor('finalidade')).slice(0, 80),
      data: valor('data_inicio'), valor: valor('valor_original'), parcela: valor('parcela'), saldo: valor('saldo'),
      quitar: '',   // quem decide é o corretor com o cliente
    };
    let confianca = 'alta';
    for (const k of ['credor', 'parcela', 'saldo', 'valor_original']) {
      const x = pegar(k);
      if (x) confianca = menor(confianca, x.c(k));
    }
    const avisos = [];
    if (vazio(nova.parcela)) { avisos.push('Parcela mensal não lida — preencher manualmente.'); confianca = menor(confianca, 'media'); }
    const duplicata = (existentes || []).findIndex((e) => mesmaEmpresa(e.tipo, nova.tipo)
      && (parecido(e.valor, nova.valor) || parecido(e.saldo, nova.saldo) || parecido(e.parcela, nova.parcela)
        || (vazio(e.valor) && vazio(e.saldo) && vazio(e.parcela))));
    const mesmoCredor = duplicata < 0 ? (existentes || []).findIndex((e) => mesmaEmpresa(e.tipo, nova.tipo)) : -1;
    if (duplicata >= 0) avisos.push(`Parece já estar na ficha (linha ${duplicata + 1}: ${existentes[duplicata].tipo || 'sem nome'}).`);
    else if (mesmoCredor >= 0) avisos.push(`Mesmo credor da linha ${mesmoCredor + 1}, com valores diferentes — confira se é outro empréstimo.`);
    return {
      k: `emp-${d.id}`, linha: nova, confianca, duplicata: duplicata >= 0 ? duplicata : null,
      origens: [d, ...outros].map(origem), avisos,
      marcado: duplicata < 0 && mesmoCredor < 0 && confianca === 'alta',
      destaque: duplicata >= 0 || mesmoCredor >= 0 || confianca !== 'alta',
    };
  });
}

// ── proposta de uma pessoa ──────────────────────────────────────────────────

/**
 * arquivos: as linhas de acomp_ficha_arquivo DESTA pessoa.
 * pessoa:   a parte da ficha (ficha ou codevedor).
 * opcoes:   { hoje, incluirBonus, descartar } — vão para a renda.
 * Devolve { linhas, renda: { resultado, linha }, emprestimos, haken }.
 */
export function propostasDaPessoa(arquivos, pessoa = {}, opcoes = {}) {
  const docs = lerDocs(arquivos);
  const linhas = [];
  const por = (campo, cands, nota) => { const l = linha(campo, cands, pessoa[campo], nota); if (l) linhas.push(l); };
  const de = (codigo, k, o) => { const d = doTipo(docs, codigo, k, o); return d ? candidato(d, k) : null; };

  // pessoais
  por('nome', [de('ZairyuCard', 'nome'), de('Menkyo', 'nome')]);
  por('nascimento', [de('ZairyuCard', 'nascimento'), de('Menkyo', 'nascimento')]);
  por('nacionalidade', [de('ZairyuCard', 'nacionalidade')]);
  por('permanente', [de('ZairyuCard', 'permanente')]);
  const menkyo = docs.find((d) => d.codigo === 'Menkyo');
  if (menkyo) por('carteira', [{ valor: 'sim', confianca: 'alta', trecho: null, origens: [origem(menkyo)] }]);
  por('cep', [de('ZairyuCard', 'cep', { verso: true }), de('Menkyo', 'cep', { verso: true })]);
  por('endereco', [de('ZairyuCard', 'endereco', { verso: true }), de('Menkyo', 'endereco', { verso: true })]);

  // trabalho: o contrato decide se é 派遣
  const contrato = doTipo(docs, 'ContratoTrabalho', 'contrato_tipo');
  por('contrato_tipo', [contrato ? candidato(contrato, 'contrato_tipo') : null]);
  por('contrato_prazo', [de('ContratoTrabalho', 'contrato_prazo')]);
  const tipo = contrato?.v('contrato_tipo') || pessoa.contrato_tipo || '';
  const haken = tipo === 'haken';
  const pagadora = haken ? 'haken_nome' : 'empresa';
  const enderecoPagadora = haken ? 'haken_endereco' : 'empresa_endereco';

  const pagadoras = [de('ContratoTrabalho', 'empresa'), de('ShakaiHoken', 'empresa'), de('Holerite', 'empresa')].filter(Boolean);
  // 源泉徴収票 pode ser do emprego anterior: só entra se for o único que diz a empresa
  const gensen = de('Gensen', 'empresa');
  if (!pagadoras.length && gensen) {
    por(pagadora, [{ ...gensen, confianca: menor(gensen.confianca, 'media') }], 'só pelo 源泉徴収票 — confira se é o emprego atual');
  } else {
    por(pagadora, pagadoras, haken ? 'em 派遣, quem paga o salário é a empreiteira' : '');
  }
  if (haken) por('empresa', [de('ContratoTrabalho', 'local_trabalho')], '就業場所 do contrato');

  // endereço da pagadora: o do contrato; o do 源泉徴収票 só se for da mesma empresa
  const nomePagadora = pessoa[pagadora] || pagadoras[0]?.valor || null;
  const endGensen = doTipo(docs, 'Gensen', 'empresa_endereco');
  const endGensenOk = endGensen && (pagadoras.length ? mesmaEmpresa(endGensen.v('empresa'), nomePagadora) === true : true);
  por(enderecoPagadora, [de('ContratoTrabalho', 'empresa_endereco'), endGensenOk ? candidato(endGensen, 'empresa_endereco') : null]);

  // admissão: 入社日 do contrato; sem contrato, o 資格取得日 do 社会保険
  const adContrato = de('ContratoTrabalho', 'admissao');
  const adSeguro = docs.filter((d) => d.codigo === 'ShakaiHoken' && d.tem('shikaku_shutoku'))
    .sort((a, b) => String(b.v('shikaku_shutoku')).localeCompare(String(a.v('shikaku_shutoku'))))[0];
  if (adContrato) {
    por('admissao', [adContrato], adSeguro && adSeguro.v('shikaku_shutoku') !== adContrato.valor
      ? `o 社会保険 diz ${adSeguro.v('shikaku_shutoku')} (vale o contrato)` : '');
  } else if (adSeguro) {
    por('admissao', [candidato(adSeguro, 'shikaku_shutoku')], 'data do 資格取得 do 社会保険 — confira com o cliente');
  }

  const renda = propostaRenda(arquivos, docs, pessoa, pessoa[pagadora] || null, opcoes);
  const emprestimos = propostasEmprestimo(docs, pessoa.emprestimos);
  return { linhas, renda, emprestimos, haken };
}

/**
 * Proposta da ficha: requerente e, se ativo, co-devedor.
 * opcoesPorPessoa: { REQ: {incluirBonus, descartar}, CO: {...} }.
 */
export function propostasDaFicha(arquivos, conteudo = {}, { hoje, opcoesPorPessoa = {} } = {}) {
  const lista = [['REQ', 'ficha']];
  if (conteudo.codevedor?.ativo) lista.push(['CO', 'codevedor']);
  return lista.map(([sigla, parte]) => ({
    pessoa: sigla, parte,
    ...propostasDaPessoa((arquivos || []).filter((a) => a.pessoa === sigla), conteudo[parte] || {},
      { hoje, ...(opcoesPorPessoa[sigla] || {}) }),
  }));
}

/** Quantas propostas pedem atenção (para o botão da aba). */
export function contarPropostas(propostas) {
  let novas = 0; let revisar = 0;
  for (const p of propostas) {
    const todas = [...p.linhas, ...(p.renda.linha ? [p.renda.linha] : [])];
    for (const l of todas) {
      if (l.estado === 'igual') continue;
      if (l.estado === 'novo' && !l.destaque) novas += 1; else revisar += 1;
    }
    for (const e of p.emprestimos) if (e.duplicata === null) { if (e.destaque) revisar += 1; else novas += 1; }
  }
  return { novas, revisar, total: novas + revisar };
}

/**
 * Aplica o que o corretor marcou. Devolve { pessoa, campos, ids }: o objeto
 * novo da pessoa (o original não muda), os campos alterados e os
 * documentos de onde veio o que entrou. Conflito sem escolha não entra.
 */
export function aplicarEscolhas(pessoa, proposta) {
  const novo = { ...pessoa, emprestimos: [...(pessoa.emprestimos || [])] };
  const campos = [];
  const ids = new Set();
  const usar = (op) => op.origens.forEach((o) => ids.add(o.id));
  for (const l of proposta.linhas) {
    if (!l.marcado || l.escolha === null || l.estado === 'igual') continue;
    const op = l.opcoes[l.escolha];
    if (!op) continue;
    novo[l.campo] = op.valor;
    campos.push(l.campo);
    usar(op);
  }
  const r = proposta.renda?.linha;
  if (r && r.marcado && r.estado !== 'igual') {
    Object.assign(novo, r.opcoes[0].valor);
    campos.push('renda_anual', 'renda_obs');
    usar(r.opcoes[0]);
  }
  for (const e of proposta.emprestimos || []) {
    if (!e.marcado) continue;
    novo.emprestimos.push({ ...e.linha });
    if (!campos.includes('emprestimos')) campos.push('emprestimos');
    e.origens.forEach((o) => ids.add(o.id));
  }
  return { pessoa: novo, campos, ids: [...ids] };
}
