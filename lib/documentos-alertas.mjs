/**
 * lib/documentos-alertas.mjs — os alertas que saem da leitura dos documentos
 * e a mensagem de cobrança (WhatsApp) com o que ainda falta.
 *
 * Puro: roda na página (aba Documentos) e nos testes. Só lê o que já foi
 * extraído; nada aqui grava na ficha.
 *
 * Alertas (por pessoa):
 *   - 在留カード vencido ou vencendo em menos de 6 meses;
 *   - 在留資格 diferente de 永住者/特別永住者 (a FLAT35 exige 永住権);
 *   - 源泉徴収票 mais recente de ano velho;
 *   - menos de 1 ano no emprego atual;
 *   - 国民健康保険 em vez de 社会保険;
 *   - renda estimada com menos de 3 holerites.
 */

import { checklistDaFicha, mesesEntre } from './documentos-checklist.mjs';
import { admissaoDosDocumentos } from './documentos-renda.mjs';
import { propostasDaPessoa } from './documentos-revisao.mjs';

const RECEBIDO = ['extraido', 'aplicado'];
const PERMANENTES = ['sim', 'tokubetsu'];
const VISTO = { teiju: '定住者', nikkei: '日本人の配偶者等', outro: 'outro visto' };
const PESO = { erro: 0, aviso: 1, info: 2 };

const dataOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const hojeLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;

/** AAAA-MM-DD → DD/MM/AAAA. */
export const dataBR = (s) => (dataOk(s) ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : String(s ?? ''));

function lidos(arquivos) {
  return (arquivos || []).filter((a) => a && RECEBIDO.includes(a.status) && a.extracao).map((a) => {
    const campos = a.extracao.campos || {};
    return {
      id: a.id, nome_arquivo: a.nome_arquivo || '', codigo: a.codigo, criado_em: a.criado_em || '',
      v: (k) => campos[k]?.valor ?? null,
    };
  });
}
const origem = (d) => ({ id: d.id, nome_arquivo: d.nome_arquivo, codigo: d.codigo });

/**
 * arquivos: as linhas de acomp_ficha_arquivo DESTA pessoa.
 * pessoa:   a parte da ficha (ficha ou codevedor).
 * opcoes:   { hoje, incluirBonus, descartar } — os dois últimos vão para a renda.
 * Devolve [{ k, tipo: 'erro'|'aviso'|'info', texto, origens, dados }], erros primeiro.
 */
export function alertasDaPessoa(arquivos, pessoa = {}, opcoes = {}) {
  const hoje = dataOk(opcoes.hoje) ? opcoes.hoje : hojeLocal();
  const anoAtual = Number(hoje.slice(0, 4));
  const docs = lidos(arquivos);
  const alertas = [];
  const add = (k, tipo, texto, ds = [], dados = {}) => alertas.push({ k, tipo, texto, origens: ds.map(origem), dados });
  const maisNovo = (a, b) => String(b.criado_em).localeCompare(String(a.criado_em));

  // 在留カード: vale o cartão com a validade mais longa (o mais novo)
  const cartoes = docs.filter((d) => d.codigo === 'ZairyuCard' && dataOk(d.v('zairyu_validade')))
    .sort((a, b) => b.v('zairyu_validade').localeCompare(a.v('zairyu_validade')));
  if (cartoes.length) {
    const c = cartoes[0];
    const validade = c.v('zairyu_validade');
    if (validade < hoje) {
      add('zairyu_vencido', 'erro', `在留カード vencido em ${dataBR(validade)}: peça o cartão renovado antes de mandar ao banco.`, [c], { validade });
    } else {
      const m = mesesEntre(hoje, validade);
      if (m < 6) {
        add('zairyu_vence', 'aviso', `在留カード vence em ${dataBR(validade)} (${m < 1 ? 'menos de 1 mês' : `daqui a ${plural(m, 'mês', 'meses')}`}): o banco pode pedir o cartão renovado.`, [c], { validade });
      }
    }
  }

  // 在留資格: o 在留カード mais novo que diz o visto
  const comVisto = docs.filter((d) => d.codigo === 'ZairyuCard' && (d.v('permanente') || d.v('zairyu_shikaku'))).sort(maisNovo);
  if (comVisto.length) {
    const z = comVisto[0];
    const impresso = z.v('zairyu_shikaku') ? String(z.v('zairyu_shikaku')) : '';
    let perm = z.v('permanente');
    if (!perm) perm = /特別永住者/.test(impresso) ? 'tokubetsu' : /永住者/.test(impresso) ? 'sim' : 'outro';
    if (!PERMANENTES.includes(perm)) {
      add('visto', 'erro', `在留資格 lido no 在留カード: ${impresso || VISTO[perm] || perm} — não é 永住者. A FLAT35 exige 永住権 e a maioria dos bancos também.`, [z], { visto: perm });
    }
  }

  // 源泉徴収票: o mais recente tem de ser do ano passado
  const gensens = docs.filter((d) => d.codigo === 'Gensen' && Number.isInteger(d.v('ano'))).sort((a, b) => b.v('ano') - a.v('ano'));
  if (gensens.length && gensens[0].v('ano') < anoAtual - 1) {
    const g = gensens[0];
    const janeiro = hoje.slice(5, 7) === '01' ? ' (a empresa entrega até o fim de janeiro)' : '';
    add('gensen_velho', 'aviso', `O 源泉徴収票 mais recente é de ${g.v('ano')}: peça o de ${anoAtual - 1}${janeiro} — o banco quer o do último ano.`, [g], { ano: g.v('ano'), pedir: anoAtual - 1 });
  }

  // tempo de casa: 入社日 da ficha; sem ela, o dos documentos
  const adm = dataOk(pessoa.admissao) ? { data: pessoa.admissao, origem: 'ficha' } : admissaoDosDocumentos(arquivos);
  if (adm && dataOk(adm.data)) {
    const m = Math.max(0, mesesEntre(adm.data, hoje) ?? 0);
    if (m < 12) {
      const fonte = adm.origem === 'ficha' ? []
        : docs.filter((d) => (d.codigo === 'ContratoTrabalho' && d.v('admissao') === adm.data)
          || (d.codigo === 'ShakaiHoken' && d.v('shikaku_shutoku') === adm.data)).slice(0, 1);
      add('pouco_tempo', 'aviso', `Menos de 1 ano no emprego atual: admissão em ${dataBR(adm.data)}, há ${plural(m, 'mês', 'meses')}${adm.origem === 'ficha' ? '' : ` — data do ${adm.origem}`}. Holerites dos últimos 3 meses são obrigatórios e a renda vira estimativa (見込み).`, fonte, { admissao: adm.data, meses: m });
    }
  }

  // seguro de saúde: 国民健康保険 = sem 社会保険 pela empresa
  const seguros = docs.filter((d) => d.codigo === 'ShakaiHoken' && d.v('tipo_seguro'));
  const kokuho = seguros.filter((d) => d.v('tipo_seguro') === 'kokuho');
  if (kokuho.length) {
    if (seguros.some((d) => ['kyokai', 'kumiai'].includes(d.v('tipo_seguro')))) {
      add('kokuho', 'info', 'Entre os documentos há um 国民健康保険 e um 社会保険: confira qual é o atual.', kokuho);
    } else {
      add('kokuho', 'aviso', '国民健康保険 em vez de 社会保険: o cliente não tem seguro saúde pela empresa. Confirme o vínculo (自営業? empresa sem 社会保険?) — o banco vai perguntar.', kokuho);
    }
  }

  // renda pelos holerites com menos de 3 meses (a mesma conta da revisão)
  const { renda } = propostasDaPessoa(arquivos, pessoa, { hoje, incluirBonus: opcoes.incluirBonus, descartar: opcoes.descartar });
  const r = renda.resultado;
  if (r.regra === 'holerites' && r.calculo.meses_usados < 3) {
    const n = r.calculo.meses_usados;
    const usados = r.calculo.meses.filter((m) => !m.bonus).map((m) => docs.find((d) => d.nome_arquivo === m.documento)).filter(Boolean);
    add('poucos_holerites', 'aviso', `Renda estimada com ${plural(n, 'holerite', 'holerites')}: o banco pode recusar — peça 3 meses completos.`, usados, { meses: n });
  }

  return alertas.sort((a, b) => PESO[a.tipo] - PESO[b.tipo]);
}

/**
 * Alertas da ficha: requerente e, se ativo, co-devedor.
 * opcoesPorPessoa: { REQ: {incluirBonus, descartar}, CO: {...} } (escolhas da revisão).
 */
export function alertasDaFicha(arquivos, conteudo = {}, { hoje, opcoesPorPessoa = {} } = {}) {
  const lista = [['REQ', 'ficha']];
  if (conteudo.codevedor?.ativo) lista.push(['CO', 'codevedor']);
  return lista.map(([sigla, parte]) => {
    const p = conteudo[parte] || {};
    return {
      pessoa: sigla, parte, nome: p.nome || '',
      alertas: alertasDaPessoa((arquivos || []).filter((a) => a.pessoa === sigla), p, { hoje, ...(opcoesPorPessoa[sigla] || {}) }),
    };
  });
}

/** O que pedir ao cliente, em português, a partir da checklist e dos alertas. */
function pedidosDaPessoa(itens, alertas, pessoa, anoAtual) {
  const st = Object.fromEntries(itens.map((i) => [i.k, i]));
  const falta = (k) => st[k]?.status === 'falta';
  const alerta = (k) => alertas.find((a) => a.k === k);
  const lados = (frente, verso) => (frente && verso ? 'frente e verso' : frente ? 'frente' : 'verso');
  const pedidos = [];

  if (falta('zairyu_frente') || falta('zairyu_verso')) {
    pedidos.push(`在留カード (cartão de residente) — ${lados(falta('zairyu_frente'), falta('zairyu_verso'))}`);
  } else {
    const v = alerta('zairyu_vencido') || alerta('zairyu_vence');
    if (v) pedidos.push(`在留カード renovado, frente e verso (o atual ${v.k === 'zairyu_vencido' ? 'venceu' : 'vence'} em ${dataBR(v.dados.validade)})`);
  }
  if (falta('menkyo_frente') || falta('menkyo_verso')) {
    pedidos.push(`運転免許証 (carteira de motorista) — ${lados(falta('menkyo_frente'), falta('menkyo_verso'))}${pessoa.carteira ? '' : ' (se não tiver carteira, é só avisar)'}`);
  }
  if (falta('shakai')) pedidos.push('Carta ou cartão do seguro saúde da empresa (健康保険: 資格確認書, 資格取得通知 ou 保険証)');
  if (falta('gensen')) {
    pedidos.push(`源泉徴収票 de ${anoAtual - 1}`);
  } else {
    const g = alerta('gensen_velho');
    if (g) pedidos.push(`源泉徴収票 de ${g.dados.pedir} (o que temos é de ${g.dados.ano})`);
  }
  if (falta('holerites')) {
    const n = st.holerites.meses || 0;
    pedidos.push(`Holerites (給与明細) dos últimos 3 meses${n ? ` — já temos ${n}, ${3 - n === 1 ? 'falta 1' : `faltam ${3 - n}`}` : ''}`);
  } else if (st.holerites?.status === 'indefinido') {
    pedidos.push('Data em que entrou na empresa atual — e, se faz menos de 1 ano, os holerites (給与明細) dos últimos 3 meses');
  }
  return pedidos;
}

/**
 * Mensagem para o corretor colar no WhatsApp do cliente com o que ainda
 * falta da lista oficial (e o que precisa ser trocado: 在留カード vencendo,
 * 源泉徴収票 velho). null quando não falta nada.
 */
export function mensagemCobranca(arquivos, conteudo = {}, { hoje, assinatura = '' } = {}) {
  const dia = dataOk(hoje) ? hoje : hojeLocal();
  const anoAtual = Number(dia.slice(0, 4));
  const comCo = !!conteudo.codevedor?.ativo;
  const blocos = checklistDaFicha(arquivos, conteudo, { hoje: dia }).map((p) => {
    const pessoa = (p.pessoa === 'CO' ? conteudo.codevedor : conteudo.ficha) || {};
    const alertas = alertasDaPessoa((arquivos || []).filter((a) => a.pessoa === p.pessoa), pessoa, { hoje: dia });
    return { titulo: p.nome || (p.pessoa === 'CO' ? 'Co-devedor' : 'Requerente'), pedidos: pedidosDaPessoa(p.itens, alertas, pessoa, anoAtual) };
  }).filter((b) => b.pedidos.length);
  if (!blocos.length) return null;

  const linhas = ['Olá, tudo bem?', '', 'Para seguirmos com a análise do financiamento, ainda precisamos destes documentos:', ''];
  for (const b of blocos) {
    if (comCo) linhas.push(`*${b.titulo}*`);
    linhas.push(...b.pedidos.map((x) => `• ${x}`), '');
  }
  linhas.push(
    'Pode mandar as fotos por aqui mesmo: o documento inteiro, sem reflexo e com tudo legível.',
    'Se aparecer o número da マイナンバー em algum documento, cubra o número antes de fotografar.',
    '',
    'Obrigado!',
  );
  if (assinatura) linhas.push(assinatura);
  return linhas.join('\n');
}
