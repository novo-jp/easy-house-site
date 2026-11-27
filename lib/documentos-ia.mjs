/**
 * lib/documentos-ia.mjs — leitura dos documentos do cliente pela API da
 * Anthropic e o nome do arquivo no Drive.
 *
 * Uma chamada por arquivo: a IA classifica (em qual dos 8 tipos da lista
 * oficial ele cai, frente ou verso) e extrai os campos daquele tipo. A saída
 * vem em JSON com esquema fixo (structured outputs) — nada de ler texto livre.
 *
 * Privacidade (não negociável):
 *   - マイナンバー: a IA só diz SE aparece (tem_my_number). O número nunca
 *     é pedido nem guardado; o painel descarta o arquivo inteiro.
 *   - O número do 在留カード e o do 免許 também não são pedidos.
 *   - Rede de segurança: qualquer texto da resposta passa por limparNumeros(),
 *     que apaga sequências com cara de マイナンバー/免許 (12 dígitos) e de
 *     在留カード (AB12345678CD), mesmo se a IA errar.
 *   - Nada do conteúdo vai para log — quem chama loga só id, status e tokens.
 */

import Anthropic from '@anthropic-ai/sdk';
import { CODIGOS, CAMPOS_DO_CODIGO, detalheValido, DICA_DETALHE } from './documentos-checklist.mjs';

// Tipos e regras do nome ficam no módulo puro (a página usa também).
export { CODIGOS, CAMPOS_DO_CODIGO, detalheValido, DICA_DETALHE };

export const MODELO_PADRAO = 'claude-sonnet-5-5';


/** O que a página pode mandar, e a extensão no Drive. */
export const MIMES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

// ── campos ──────────────────────────────────────────────────────────────────

const ENUMS = {
  permanente: ['sim', 'tokubetsu', 'teiju', 'nikkei', 'outro'],
  tipo_seguro: ['kyokai', 'kumiai', 'kokuho', 'outro'],
  contrato_tipo: ['seishain', 'keiyaku', 'haken', 'part', 'jiei', 'yakuin'],
  tipo_pagamento: ['salario', 'bonus'],
};
const DATAS = ['nascimento', 'zairyu_validade', 'shikaku_shutoku', 'admissao', 'gensen_nyusha', 'data_inicio', 'saldo_em'];
const IENES = ['salario_base', 'salario_hora', 'renda_gensen', 'total_bruto', 'transporte', 'descontos', 'liquido',
  'valor_original', 'parcela', 'saldo'];

const TODOS_OS_CAMPOS = [...new Set(Object.values(CAMPOS_DO_CODIGO).flat())];

// ── esquema da resposta ─────────────────────────────────────────────────────

const textoOuNulo = { anyOf: [{ type: 'string' }, { type: 'null' }] };

export const ESQUEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['codigo', 'lado', 'detalhe', 'pessoa_nome_lido', 'tem_my_number', 'resumo', 'avisos', 'campos'],
  properties: {
    codigo: { type: 'string', enum: Object.keys(CODIGOS) },
    lado: { anyOf: [{ type: 'string', enum: ['Frente', 'Verso'] }, { type: 'null' }] },
    detalhe: textoOuNulo,
    pessoa_nome_lido: textoOuNulo,
    tem_my_number: { type: 'boolean' },
    resumo: { type: 'string' },
    avisos: { type: 'array', items: { type: 'string' } },
    campos: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['campo', 'valor', 'confianca', 'trecho_origem'],
        properties: {
          campo: { type: 'string', enum: TODOS_OS_CAMPOS },
          valor: { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
          confianca: { type: 'string', enum: ['alta', 'media', 'baixa'] },
          trecho_origem: textoOuNulo,
        },
      },
    },
  },
};

// ── instruções ──────────────────────────────────────────────────────────────

export const INSTRUCOES = `Você lê documentos de clientes da EASY HOUSE, uma imobiliária no Japão, para a pré-análise de financiamento imobiliário. Os clientes são estrangeiros, quase sempre brasileiros. Cada mensagem traz UM arquivo (foto ou PDF). Classifique o documento e extraia os campos do tipo dele. O corretor revisa tudo antes de usar, então um campo vazio é muito melhor que um campo errado.

TIPOS (codigo) E CAMPOS
- ZairyuCard — 在留カード. Campos: nome, nascimento, nacionalidade (como impressa, em japonês: ブラジル, ペルー…), zairyu_shikaku (o 在留資格 exatamente como impresso), permanente, zairyu_validade (在留期間 満了日), endereco (住居地; no verso, o registro mais recente), cep (só se aparecer).
  permanente: 永住者 → "sim"; 特別永住者 → "tokubetsu"; 定住者 → "teiju"; 日本人の配偶者等 → "nikkei"; qualquer outro → "outro".
- Menkyo — 運転免許証. Campos: nome, nascimento, endereco (se o verso tiver mudança de endereço, a mais recente), cep (só se aparecer).
- ShakaiHoken — carta ou cartão do seguro de saúde (資格取得通知, 資格確認書, 保険証). Campos: empresa (事業所名称), shikaku_shutoku (資格取得年月日), tipo_seguro: 全国健康保険協会/協会けんぽ → "kyokai"; 健康保険組合 → "kumiai"; 国民健康保険 → "kokuho"; outro → "outro". Se for 国民健康保険, ponha em avisos que o cliente não tem 社会保険 pela empresa.
- ContratoTrabalho — 雇用契約書 / 労働条件通知書. Campos: empresa (o empregador que assina; num 派遣, o 派遣元), empresa_endereco, local_trabalho (就業場所 ou 派遣先, se for outra empresa), admissao (入社日 / 雇用開始日), contrato_tipo: 正社員 → "seishain"; 契約社員 → "keiyaku"; 派遣社員 → "haken"; パート・アルバイト → "part"; 自営業 → "jiei"; 役員 → "yakuin"; contrato_prazo (契約期間 / 更新, em texto curto como impresso), salario_base (基本給 mensal), salario_hora (時給).
- Gensen — 源泉徴収票. Campos: ano (o ano do 〇年分, número inteiro), renda_gensen (支払金額), empresa (支払者 氏名又は名称), empresa_endereco (支払者 住所), gensen_nyusha (data de 就職 do quadro 中途就・退職, só se houver).
- Holerite — 給与明細 / 賞与明細. Campos: ano_mes (o mês do holerite como impresso, "〇年〇月分"; se só houver a data de pagamento 支給日, o mês do pagamento), tipo_pagamento ("salario" ou "bonus" para 賞与), total_bruto (総支給額), transporte (通勤手当, separado), descontos (控除合計), liquido (差引支給額), dias_trabalhados (出勤日数), empresa.
- Emprestimo — hagaki, extrato ou contrato de empréstimo vigente (carro, cartão リボ/分割, キャッシング etc.). Campos: credor (nome do credor como impresso), finalidade (carro, cartão, pessoal… em português), data_inicio (契約日), valor_original (当初借入額), parcela (pagamento mensal; num cartão リボ, o valor fixo 定額), saldo (残高), saldo_em (a data do saldo). Sem parcela mensal impressa, deixe parcela null e avise.
- Outro — qualquer outro documento, ou ilegível. Nenhum campo; só o resumo.

FORMATO
- Datas em AAAA-MM-DD; ano_mes em AAAA-MM. Converta as eras: 令和N = 2018+N, 平成N = 1988+N, 昭和N = 1925+N (元年 = 1).
- Valores em ienes, como número inteiro, sem vírgula nem 円.
- nome e pessoa_nome_lido: em letras latinas MAIÚSCULAS, exatamente como no documento (sem traduzir nem completar). Se o documento só tiver o nome em katakana ou kanji, copie como está.
- lado: "Frente" ou "Verso" para 在留カード, 免許 e cartão de seguro; null para os outros.
- detalhe: para Emprestimo, o nome do credor em letras latinas sem espaços, em CamelCase (ex.: "ToyotaFinance", "AeonCard"); para documentos de várias páginas fotografadas separadamente, "p1", "p2"… se a página estiver indicada; senão null.
- confianca: "alta" só quando o valor está nítido e sem ambiguidade; "media" se teve de interpretar; "baixa" se está parcialmente legível.
- trecho_origem: o texto curto do documento de onde saiu o valor (ex.: "支払金額 4,850,000"), ou null.
- resumo: uma frase em português dizendo o que é o documento.
- avisos: em português, curtos — documento vencido ou vencendo, ilegível, cortado, de outra pessoa, 国民健康保険, falta de parcela etc.
- Só ponha em campos os campos do tipo escolhido. Campo que não aparece ou não está legível: não inclua, ou valor null. NUNCA invente nem complete um valor.

PRIVACIDADE — OBRIGATÓRIO
- NUNCA escreva, em campo nenhum (nem em trecho_origem, resumo ou avisos), a マイナンバー (個人番号, 12 dígitos), o número do 在留カード nem o número do 運転免許証.
- tem_my_number = true se a マイナンバー (個人番号) aparece impressa no arquivo, mesmo em parte ou numa foto ao fundo. Campo de 個人番号 vazio, riscado ou mascarado (****) → false.`;

// ── cliente da API ──────────────────────────────────────────────────────────

let clienteTeste = null;
/** Só para os testes: troca o cliente da Anthropic por um falso (null desfaz). */
export function definirClienteIA(c) { clienteTeste = c; }

/** Há como ler? (chave na Vercel, ou o cliente falso dos testes) */
export function iaConfigurada(env = process.env) {
  return !!clienteTeste || !!String(env.ANTHROPIC_API_KEY || '').trim();
}

let clienteGuardado = null;
function cliente(env) {
  if (clienteTeste) return clienteTeste;
  const chave = String(env.ANTHROPIC_API_KEY || '').trim();
  if (!chave) throw new ErroLeitura('a chave da Anthropic não está configurada', 'config');
  if (!clienteGuardado || clienteGuardado.chave !== chave) {
    // timeout por tentativa; o SDK repete sozinho 429, 529, 5xx e queda de
    // conexão, com espera crescente: 3 tentativas no total.
    clienteGuardado = { chave, api: new Anthropic({ apiKey: chave, maxRetries: 2, timeout: 75_000 }) };
  }
  return clienteGuardado.api;
}

export class ErroLeitura extends Error {
  constructor(mensagem, motivo = 'leitura') {
    super(mensagem);
    this.motivo = motivo;
  }
}

/** Erro da API → mensagem para o corretor (sem nada do documento). */
function traduzirErro(e) {
  if (e instanceof ErroLeitura) return e;
  const status = e?.status;
  if (status === 401 || status === 403) return new ErroLeitura('a chave da Anthropic foi recusada', 'config');
  if (status === 400 || status === 413) return new ErroLeitura('a IA não conseguiu abrir este arquivo — mande outra foto ou outro PDF', 'arquivo');
  if (status === 429 || status === 529 || (status >= 500 && status < 600)) {
    return new ErroLeitura('a IA está sobrecarregada agora — tente de novo em alguns minutos', 'ocupada');
  }
  if (e instanceof Anthropic.APIConnectionError) return new ErroLeitura('a IA não respondeu a tempo — tente de novo', 'ocupada');
  return new ErroLeitura('falha na leitura por IA', 'leitura');
}

/**
 * Lê um arquivo. bytes: Buffer; mime: um de MIMES; pessoa: 'REQ' | 'CO'.
 * Devolve { extracao (já normalizada), uso: tokens, modelo }.
 */
/** Data de hoje no Japão (AAAA-MM-DD): sem ela a IA acha "futuro" o holerite do mês passado. */
export const hojeJST = (agoraMs = Date.now()) => new Date(agoraMs + 9 * 3_600_000).toISOString().slice(0, 10);

export async function lerDocumento({ bytes, mime, pessoa = 'REQ', env = process.env, agoraMs = Date.now(), dica = null }) {
  if (!MIMES[mime]) throw new ErroLeitura('tipo de arquivo não aceito', 'arquivo');
  const modelo = String(env.ANTHROPIC_MODEL || '').trim() || MODELO_PADRAO;
  const dados = Buffer.from(bytes).toString('base64');
  const arquivo = mime === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: mime, data: dados } }
    : { type: 'image', source: { type: 'base64', media_type: mime, data: dados } };

  let resp;
  try {
    resp = await cliente(env).messages.create({
      model: modelo,
      max_tokens: 16000,
      system: [{ type: 'text', text: INSTRUCOES, cache_control: { type: 'ephemeral' } }],
      messages: [{
        role: 'user',
        content: [
          arquivo,
          { type: 'text', text: `Hoje é ${hojeJST(agoraMs)} (Japão). Documento do ${pessoa === 'CO' ? 'co-devedor (連帯)' : 'requerente (申込人)'}, segundo o corretor.${dicaDoCorretor(dica)} Classifique e extraia.` },
        ],
      }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: ESQUEMA } },
    });
  } catch (e) {
    throw traduzirErro(e);
  }

  const uso = {
    entrada: resp.usage?.input_tokens || 0,
    cache_leitura: resp.usage?.cache_read_input_tokens || 0,
    cache_escrita: resp.usage?.cache_creation_input_tokens || 0,
    saida: resp.usage?.output_tokens || 0,
  };
  const comUso = (erro) => Object.assign(erro, { uso, modelo: resp.model || modelo });
  if (resp.stop_reason === 'refusal') throw comUso(new ErroLeitura('a IA recusou ler este arquivo', 'recusa'));
  if (resp.stop_reason === 'max_tokens') throw comUso(new ErroLeitura('a leitura ficou incompleta — tente de novo', 'incompleta'));

  const texto = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let bruto;
  try { bruto = JSON.parse(texto); } catch { throw comUso(new ErroLeitura('a IA devolveu uma resposta inválida — tente de novo', 'resposta')); }
  return { extracao: normalizar(bruto), uso, modelo: resp.model || modelo };
}

/** Tipo (e lado) que o corretor corrigiu à mão: vai como dica na releitura. */
function dicaDoCorretor(dica) {
  if (!dica || !CODIGOS[dica.codigo]) return '';
  const lado = ['Frente', 'Verso'].includes(dica.lado) ? `, ${dica.lado === 'Frente' ? 'frente' : 'verso'}` : '';
  return ` O corretor conferiu o arquivo e diz que o tipo é ${dica.codigo}${lado}.`;
}

// ── normalização ────────────────────────────────────────────────────────────

const OMITIDO = '[omitido]';
/**
 * Apaga números de documento que não podem ser guardados: 12 dígitos
 * seguidos (マイナンバー e número do 免許, com ou sem espaço/hífen) e o
 * formato do 在留カード (2 letras, 8 dígitos, 2 letras).
 */
export function limparNumeros(s) {
  return String(s)
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    .replace(/(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g, OMITIDO)
    .replace(/(?<![A-Za-z0-9])[A-Za-z]{2}\s?\d{8}\s?[A-Za-z]{2}(?![A-Za-z0-9])/g, OMITIDO);
}

const texto = (v, max = 240) => {
  if (v === null || v === undefined) return null;
  const s = limparNumeros(String(v)).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const paraMeia = (s) => String(s).replace(/[０-９，．－／]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));

function dataIso(v) {
  const m = paraMeia(v ?? '').trim().match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (!m) return null;
  const [a, mes, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(a, mes - 1, d));
  if (a < 1900 || a > 2100 || dt.getUTCMonth() !== mes - 1 || dt.getUTCDate() !== d) return null;
  return `${m[1]}-${String(mes).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function anoMes(v) {
  const m = paraMeia(v ?? '').trim().match(/^(\d{4})[-/.](\d{1,2})$/);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12 || Number(m[1]) < 1990 || Number(m[1]) > 2100) return null;
  return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}`;
}
function ienes(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 && v <= 10_000_000_000 ? v : null;
  const t = paraMeia(v ?? '').replace(/[¥￥,\s円]/g, '');
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n <= 10_000_000_000 ? n : null;
}

/** Valor bruto da IA → valor do tipo certo, ou null. */
export function valorDoCampo(campo, v) {
  if (v === null || v === undefined || v === '') return null;
  if (DATAS.includes(campo)) return dataIso(v);
  if (IENES.includes(campo)) return ienes(v);
  if (ENUMS[campo]) return ENUMS[campo].includes(String(v).trim()) ? String(v).trim() : null;
  if (campo === 'ano') { const n = Number(paraMeia(v)); return Number.isInteger(n) && n >= 1990 && n <= 2100 ? n : null; }
  if (campo === 'ano_mes') return anoMes(v);
  if (campo === 'dias_trabalhados') {
    const n = Number(paraMeia(v));
    return Number.isFinite(n) && n >= 0 && n <= 31 ? Math.round(n * 10) / 10 : null;
  }
  if (campo === 'cep') { const d = paraMeia(v).replace(/[^\d]/g, ''); return d.length === 7 ? `${d.slice(0, 3)}-${d.slice(3)}` : null; }
  if (campo === 'nome') return texto(v, 120)?.toUpperCase() || null;
  return texto(v);
}

const PESO = { alta: 3, media: 2, baixa: 1 };

/**
 * Resposta da IA → o que o painel grava. Só os campos do tipo escolhido,
 * cada um com o valor no formato certo; o que não passa vira nada.
 * campos sai como objeto { campo: { valor, confianca, trecho_origem } }.
 */
export function normalizar(bruto) {
  const b = bruto && typeof bruto === 'object' ? bruto : {};
  const codigo = CODIGOS[b.codigo] ? b.codigo : 'Outro';
  const permitidos = CAMPOS_DO_CODIGO[codigo];
  const campos = {};
  for (const c of Array.isArray(b.campos) ? b.campos : []) {
    if (!c || !permitidos.includes(c.campo)) continue;
    const valor = valorDoCampo(c.campo, c.valor);
    if (valor === null) continue;
    const confianca = PESO[c.confianca] ? c.confianca : 'baixa';
    const atual = campos[c.campo];
    if (atual && PESO[atual.confianca] >= PESO[confianca]) continue;
    campos[c.campo] = { valor, confianca, trecho_origem: texto(c.trecho_origem, 160) };
  }
  // Quem tem 免許 tem carteira: o campo da ficha sai do próprio tipo.
  if (codigo === 'Menkyo') campos.carteira = { valor: 'sim', confianca: 'alta', trecho_origem: null };

  return {
    codigo,
    lado: ['Frente', 'Verso'].includes(b.lado) ? b.lado : null,
    detalhe: detalheDoArquivo(codigo, b, campos),
    pessoa_nome_lido: texto(b.pessoa_nome_lido, 120)?.toUpperCase() || null,
    tem_my_number: b.tem_my_number === true,
    resumo: texto(b.resumo, 300) || '',
    avisos: (Array.isArray(b.avisos) ? b.avisos : []).map((a) => texto(a, 200)).filter(Boolean).slice(0, 10),
    campos,
  };
}

// ── nome do arquivo ─────────────────────────────────────────────────────────

/** Só letras latinas sem acento, dígitos e hífen; até 40 caracteres. */
export function soAscii(s, max = 40) {
  return String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9-]/g, '').replace(/^-+|-+$/g, '').slice(0, max);
}

/**
 * Detalhe do nome: Frente/Verso, o ano (2025), o ano-mês (2026-09), o
 * credor (ToyotaFinance) ou a página (p1).
 */
export function detalheDoArquivo(codigo, b, campos) {
  const pagina = /^p[1-9]\d?$/.test(String(b.detalhe || '')) ? b.detalhe : 'p1';
  const lado = ['Frente', 'Verso'].includes(b.lado) ? b.lado : null;
  switch (codigo) {
    case 'ZairyuCard': case 'Menkyo': case 'ShakaiHoken':
      return lado || pagina;
    case 'Gensen':
      return campos.ano ? String(campos.ano.valor) : pagina;
    case 'Holerite':
      if (!campos.ano_mes) return pagina;
      return campos.tipo_pagamento?.valor === 'bonus' ? `${campos.ano_mes.valor}-Bonus` : campos.ano_mes.valor;
    case 'Emprestimo':
      return soAscii(b.detalhe) || pagina;
    default:
      return pagina;
  }
}

/** 01_REQ_ZairyuCard_Frente.jpg — n > 1 acrescenta _2, _3. */
export function nomeArquivo({ codigo, pessoa, detalhe, mime, n = 1 }) {
  const c = CODIGOS[codigo] ? codigo : 'Outro';
  const p = pessoa === 'CO' ? 'CO' : 'REQ';
  const d = soAscii(detalhe) || 'p1';
  const ext = MIMES[mime] || 'bin';
  return `${CODIGOS[c]}_${p}_${c}_${d}${n > 1 ? `_${n}` : ''}.${ext}`;
}

/** O arquivo é mesmo do tipo que diz ser? (assinatura dos primeiros bytes) */
export function conteudoBate(bytes, mime) {
  const b = Buffer.from(bytes);
  if (mime === 'image/jpeg') return b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
  if (mime === 'image/png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  if (mime === 'image/webp') return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
  if (mime === 'application/pdf') return b.subarray(0, 5).toString('latin1') === '%PDF-';
  return false;
}

// ── correção pelo corretor ──────────────────────────────────────────────────


/**
 * A leitura depois de o corretor corrigir tipo/detalhe: o lado, o ano do
 * 源泉徴収票 e o mês do holerite passam a valer o que ele digitou (é deles
 * que sai a renda); campos que não são do tipo novo saem.
 */
export function extracaoCorrigida(ex, { codigo, detalhe }) {
  const novo = structuredClone(ex && typeof ex === 'object' ? ex : {});
  const corrigido = (valor) => ({ valor, confianca: 'alta', trecho_origem: 'corrigido pelo corretor' });
  novo.codigo = codigo;
  novo.detalhe = detalhe;
  novo.campos = novo.campos && typeof novo.campos === 'object' ? novo.campos : {};
  novo.lado = ['ZairyuCard', 'Menkyo', 'ShakaiHoken'].includes(codigo) && ['Frente', 'Verso'].includes(detalhe) ? detalhe : null;
  if (codigo === 'Gensen' && /^\d{4}$/.test(detalhe)) novo.campos.ano = corrigido(Number(detalhe));
  const mes = codigo === 'Holerite' && String(detalhe).match(/^(\d{4}-\d{2})(-Bonus)?$/);
  if (mes) {
    novo.campos.ano_mes = corrigido(mes[1]);
    novo.campos.tipo_pagamento = corrigido(mes[2] ? 'bonus' : 'salario');
  }
  for (const k of Object.keys(novo.campos)) {
    if (!CAMPOS_DO_CODIGO[codigo].includes(k) && !(codigo === 'Menkyo' && k === 'carteira')) delete novo.campos[k];
  }
  if (codigo === 'Menkyo') novo.campos.carteira = { valor: 'sim', confianca: 'alta', trecho_origem: null };
  novo.corrigido = true;
  return novo;
}
