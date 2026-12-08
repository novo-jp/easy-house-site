/**
 * lib/gabriel-mcp.mjs — o servidor MCP do Gabriel (ChatGPT → painel).
 *
 * Protocolo: MCP por HTTP ("Streamable HTTP"), sem sessão — cada POST traz
 * uma mensagem JSON-RPC e a resposta volta em JSON. O token (OAuth,
 * lib/gabriel-oauth.mjs) diz em nome de quem o Gabriel age.
 *
 * As ferramentas chamam a MESMA camada de serviço do painel
 * (lib/servico-*.mjs): mesma validação, mesma versão, mesma auditoria, mesma
 * sincronização com o Google Agenda. O Gabriel não tem atalho próprio.
 *
 * Decisão de 08/12/2026: autorizado por administrador, lê e grava em
 * qualquer processo (inclusive os do Alan), sem a trava por corretor — só
 * nesta integração; o painel continua como era. NÃO faz pelo Gabriel: apagar
 * processo, trocar corretor ou banco, ver documentos, crédito, renda, notas.
 */

import { randomUUID } from 'node:crypto';
import { sb } from './painel-sessao.mjs';
import { Recusa, contexto, exigirUuid } from './servico-base.mjs';
import { criarProcesso, editarProcesso, mexerEtapa, MODELOS } from './servico-processos.mjs';
import { mexerCompromisso, mexerCompromissoEquipe } from './servico-agenda.mjs';
import {
  BANCOS, pessoaDaEquipe, buscarProcessos, consultarProcesso, listarAgenda, verificarConflitos,
} from './servico-leitura.mjs';
import { lerConexao, destinoAtual } from './agenda-sync.mjs';

export const VERSOES = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
export const SERVIDOR = { name: 'easyhouse-painel', title: 'Easy House · Painel de acompanhamento', version: '1.0.0' };

const ETAPAS = Object.keys(MODELOS.etapas);

export const INSTRUCOES = `Painel de acompanhamento da Easy House (compra de casa no Japão com financiamento).
- Datas e horários são do Japão (JST, UTC+9). Data sem hora (AAAA-MM-DD) = compromisso de dia inteiro.
- Antes de gravar, leia (buscar_processos / consultar_processo) para ter o id e a "versao". Mande a versao ao gravar: se alguém mudou o processo no meio, a gravação é recusada e você deve ler de novo.
- Em criar_processo e criar_compromisso, mande uma chave_idempotencia nova por pedido (ex.: um UUID). Se repetir a chamada por falta de resposta, use a MESMA chave: não duplica.
- Etapas do processo: ${ETAPAS.join(', ')}.
- Não existe aqui: apagar processo, trocar corretor ou banco, documentos, crédito, renda ou notas — isso é só no painel.
- Toda alteração fica registrada no painel em nome de quem autorizou a conexão.`;

// ── datas ───────────────────────────────────────────────────────────────────

/**
 * "2026-12-15" → meia-noite no Japão (dia inteiro). "2026-12-15T14:30" ou
 * "2026-12-15 14:30" → hora do Japão. Com Z ou fuso explícito, como veio.
 */
export function dataJst(v, campo = 'data') {
  const s = String(v ?? '').trim();
  if (!s) throw new Recusa(422, `informe ${campo}`);
  let iso = s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) iso = `${s}T00:00:00+09:00`;
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) iso = `${s.replace(' ', 'T')}+09:00`;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new Recusa(422, `${campo} inválida: use AAAA-MM-DD ou AAAA-MM-DDTHH:MM (horário do Japão)`);
  return new Date(t).toISOString();
}

// ── ferramentas ─────────────────────────────────────────────────────────────

const LER = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const GRAVAR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const APAGAR = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const S = (type, description, extra = {}) => ({ type, description, ...extra });
const ID_PROCESSO = S('string', 'id do processo (de buscar_processos)');
const VERSAO = S('string', 'versao lida do processo (recomendado: recusa se alguém mudou no meio)');
const CHAVE = S('string', 'chave única deste pedido (ex.: UUID); repetir a mesma chave não duplica', { minLength: 8, maxLength: 120 });
const DATA = S('string', 'AAAA-MM-DD (dia inteiro) ou AAAA-MM-DDTHH:MM, horário do Japão');
const objeto = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const CAMPOS_EDITAVEIS = {
  cliente_nome: S('string', 'nome do cliente'),
  lead_code: S('string', 'código do lead'),
  casa_titulo: S('string', 'casa: título'),
  casa_endereco: S('string', 'casa: endereço'),
  casa_url: S('string', 'casa: link (https://)'),
  casa_preco_yen: S('integer', 'casa: preço em ienes, valor inteiro (ex.: 26990000)'),
  arquivado: S('boolean', 'arquivar (true) ou desarquivar (false)'),
};

export const FERRAMENTAS = [
  {
    name: 'diagnostico_conexao',
    title: 'Diagnóstico da conexão',
    description: 'Confere a conexão com o painel: em nome de quem o Gabriel age, o que pode fazer, a equipe (usuários para corretor/pessoa), os bancos e o estado do Google Agenda.',
    inputSchema: objeto({}),
    annotations: LER,
  },
  {
    name: 'buscar_processos',
    title: 'Buscar processos',
    description: 'Lista processos de compra, com etapa atual, progresso, próxima data e versao. Filtra por texto (nome do cliente, código do lead ou casa), sem diferença de acento ou maiúscula.',
    inputSchema: objeto({
      texto: S('string', 'trecho do nome do cliente, do código do lead ou da casa'),
      incluir_arquivados: S('boolean', 'incluir processos arquivados (padrão: não)'),
    }),
    annotations: LER,
  },
  {
    name: 'consultar_processo',
    title: 'Consultar processo',
    description: 'Um processo: cadastro, etapas (com id, chave, data e conclusão) e compromissos. Devolve a versao para gravar.',
    inputSchema: objeto({ processo_id: ID_PROCESSO }, ['processo_id']),
    annotations: LER,
  },
  {
    name: 'listar_agenda',
    title: 'Listar agenda',
    description: 'Agenda de um período: datas de etapas, compromissos dos processos e compromissos da equipe. Padrão: de ontem a 30 dias. Máximo 120 dias.',
    inputSchema: objeto({ de: DATA, ate: DATA }),
    annotations: LER,
  },
  {
    name: 'verificar_conflitos',
    title: 'Verificar conflitos de horário',
    description: 'O que já está marcado num horário (sobreposição real) e os compromissos de dia inteiro no mesmo dia.',
    inputSchema: objeto({
      inicio: S('string', 'AAAA-MM-DDTHH:MM, horário do Japão'),
      duracao_min: S('integer', 'duração em minutos (padrão 60)', { minimum: 5, maximum: 720 }),
    }, ['inicio']),
    annotations: LER,
  },
  {
    name: 'criar_processo',
    title: 'Criar processo',
    description: 'Cria um processo de compra com as etapas e documentos do banco. Depois use editar_processo para os dados da casa.',
    inputSchema: objeto({
      cliente_nome: S('string', 'nome do cliente (ou casal)'),
      banco: S('string', `banco: ${Object.entries(BANCOS).map(([k, n]) => `${k} (${n})`).join(', ')}`, { enum: Object.keys(BANCOS) }),
      corretor: S('string', 'usuário do corretor responsável (ex.: alan.yamanaka); padrão: quem autorizou'),
      lead_code: S('string', 'código do lead, se houver'),
      chave_idempotencia: CHAVE,
    }, ['cliente_nome', 'banco', 'chave_idempotencia']),
    annotations: GRAVAR,
  },
  {
    name: 'editar_processo',
    title: 'Editar processo',
    description: 'Muda o cadastro: nome do cliente, código do lead, dados da casa, arquivar/desarquivar. Não troca corretor nem banco.',
    inputSchema: objeto({
      processo_id: ID_PROCESSO,
      versao: VERSAO,
      campos: { ...objeto(CAMPOS_EDITAVEIS), minProperties: 1, description: 'só os campos que mudam' },
    }, ['processo_id', 'campos']),
    annotations: GRAVAR,
  },
  {
    name: 'atualizar_etapa',
    title: 'Atualizar etapa',
    description: 'Conclui, reabre, marca ou tira a data de uma etapa do processo. A data vai para o Google Agenda.',
    inputSchema: objeto({
      processo_id: ID_PROCESSO,
      etapa: S('string', `chave da etapa (${ETAPAS.join(', ')}) ou o id dela`),
      acao: S('string', 'o que fazer', { enum: ['concluir', 'reabrir', 'marcar_data', 'tirar_data'] }),
      data: S('string', 'para marcar_data: AAAA-MM-DD (dia inteiro) ou AAAA-MM-DDTHH:MM, horário do Japão'),
      versao: VERSAO,
    }, ['processo_id', 'etapa', 'acao']),
    annotations: GRAVAR,
  },
  {
    name: 'criar_compromisso',
    title: 'Criar compromisso',
    description: 'Marca um compromisso num processo ou na agenda própria de uma pessoa da equipe (os dois vão para o Google Agenda; o da equipe com o apelido, ex.: "Consulado (Kou)"). Informe processo_id OU pessoa.',
    inputSchema: objeto({
      titulo: S('string', 'o que é (ex.: Reunião no banco)'),
      data: DATA,
      processo_id: S('string', 'id do processo (compromisso do cliente)'),
      pessoa: S('string', 'usuário da pessoa da equipe (compromisso sem cliente)'),
      chave_idempotencia: CHAVE,
    }, ['titulo', 'data', 'chave_idempotencia']),
    annotations: GRAVAR,
  },
  {
    name: 'remarcar_compromisso',
    title: 'Remarcar compromisso',
    description: 'Muda a data e/ou o título de um compromisso. Com processo_id: compromisso do processo; sem: da agenda da equipe.',
    inputSchema: objeto({
      compromisso_id: S('string', 'id do compromisso (de consultar_processo ou listar_agenda)'),
      processo_id: S('string', 'id do processo, se o compromisso for de um processo'),
      nova_data: DATA,
      novo_titulo: S('string', 'novo título'),
      versao: VERSAO,
    }, ['compromisso_id']),
    annotations: GRAVAR,
  },
  {
    name: 'cancelar_compromisso',
    title: 'Cancelar compromisso',
    description: 'Tira um compromisso da agenda (e do Google Agenda). Com processo_id: do processo; sem: da agenda da equipe.',
    inputSchema: objeto({
      compromisso_id: S('string', 'id do compromisso'),
      processo_id: S('string', 'id do processo, se o compromisso for de um processo'),
      versao: VERSAO,
    }, ['compromisso_id']),
    annotations: APAGAR,
  },
];

const POR_NOME = new Map(FERRAMENTAS.map((f) => [f.name, f]));

/** O resumo da sincronização com o Google, em palavras. */
function googleAgenda(a) {
  if (!a) return undefined;
  if (a.erro) return 'não sincronizou agora (tenta de novo na próxima gravação ou às 03:00)';
  if (a.pulado === 'sem_conexao') return 'Google Agenda não conectado neste ambiente';
  if (a.pulado === 'pausado') return 'sincronização com o Google Agenda pausada no painel';
  if (a.autorizacao) return 'Google Agenda pede reconexão no painel';
  return `sincronizado (${a.enviados} enviado(s), ${a.removidos} removido(s)${a.pendentes ? `, ${a.pendentes} pendente(s)` : ''}${a.falhas ? `, ${a.falhas} falha(s)` : ''})`;
}
const comAgenda = ({ agenda, ...resto }) => ({ ...resto, ...(agenda ? { google_agenda: googleAgenda(agenda) } : {}) });

async function etapaDoProcesso(processoId, etapa) {
  exigirUuid(processoId, 'processo');
  const v = String(etapa || '').trim();
  const filtro = /^[0-9a-f-]{36}$/i.test(v) ? `id=eq.${v}` : `chave=eq.${encodeURIComponent(v)}`;
  const [e] = await sb(`acomp_etapa?select=id,chave,titulo&processo_id=eq.${processoId}&${filtro}`);
  if (!e) throw new Recusa(404, `etapa não encontrada neste processo: ${v} (use uma de: ${ETAPAS.join(', ')})`);
  return e;
}

const EXECUTAR = {
  async diagnostico_conexao(ctx) {
    const [equipe, agenda] = await Promise.all([
      sb('acomp_usuario?select=usuario,nome,papel&ativo=eq.true&papel=in.(admin,corretor)&order=nome'),
      lerConexao(sb, destinoAtual()).catch(() => null),
    ]);
    return {
      conectado: true,
      em_nome_de: { usuario: ctx.perfil.usuario, nome: ctx.perfil.nome, papel: ctx.perfil.papel },
      pode: ['consultar processos e agenda', 'criar e editar processos', 'atualizar etapas', 'criar, remarcar e cancelar compromissos'],
      nao_pode: ['apagar processo', 'trocar corretor ou banco', 'ver documentos, crédito, renda ou notas'],
      todos_os_processos: ctx.perfil.papel === 'admin',
      equipe,
      bancos: BANCOS,
      etapas: ETAPAS,
      google_agenda: agenda && !agenda.ausente
        ? { conectado: !!agenda.refresh_cifrado, ativo: !!agenda.ativo, calendario: agenda.calendario_nome || null, ultima_sync: agenda.ultima_sync || null }
        : { conectado: false },
      horario_japao: new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' '),
    };
  },

  async buscar_processos(ctx, a) {
    const processos = await buscarProcessos(ctx, { texto: a.texto || '', incluirArquivados: !!a.incluir_arquivados });
    return { total: processos.length, processos };
  },

  consultar_processo: (ctx, a) => consultarProcesso(ctx, a.processo_id),

  listar_agenda: (ctx, a) => listarAgenda(ctx, {
    de: a.de ? dataJst(a.de, 'de') : undefined,
    // "até 20/12" inclui o dia 20 inteiro
    ate: a.ate ? (/^\d{4}-\d{2}-\d{2}$/.test(a.ate) ? dataJst(`${a.ate}T23:59`, 'ate') : dataJst(a.ate, 'ate')) : undefined,
  }),

  verificar_conflitos: (ctx, a) => verificarConflitos(ctx, { inicio: dataJst(a.inicio, 'inicio'), duracaoMin: a.duracao_min }),

  async criar_processo(ctx, a) {
    const corretor = a.corretor ? await pessoaDaEquipe(a.corretor) : null;
    const r = await criarProcesso(ctx, {
      cliente_nome: a.cliente_nome, banco: a.banco, corretor_id: corretor?.user_id, lead_code: a.lead_code,
    }, { chave: a.chave_idempotencia });
    return { ok: true, processo_id: r.id, versao: r.versao, ...(r.repetido ? { repetido: true } : {}) };
  },

  async editar_processo(ctx, a) {
    const campos = a.campos || {};
    if ('corretor' in campos || 'corretor_id' in campos || 'banco' in campos) {
      throw new Recusa(403, 'o Gabriel não troca corretor nem banco — use o painel');
    }
    return comAgenda(await editarProcesso(ctx, a.processo_id, campos, { versao: a.versao }));
  },

  async atualizar_etapa(ctx, a) {
    const e = await etapaDoProcesso(a.processo_id, a.etapa);
    const op = { concluir: 'concluir', reabrir: 'reabrir', marcar_data: 'data', tirar_data: 'data' }[a.acao];
    if (!op) throw new Recusa(400, 'acao inválida: concluir, reabrir, marcar_data ou tirar_data');
    const data = a.acao === 'marcar_data' ? dataJst(a.data, 'a data') : null;
    const r = await mexerEtapa(ctx, e.id, op, { data, versao: a.versao });
    return comAgenda({ ...r, etapa: e.chave, titulo: e.titulo, ...(op === 'data' ? { data } : {}) });
  },

  async criar_compromisso(ctx, a) {
    const data = dataJst(a.data);
    if (a.processo_id && a.pessoa) throw new Recusa(422, 'informe processo_id OU pessoa, não os dois');
    if (a.processo_id) {
      const r = await mexerCompromisso(ctx, a.processo_id, 'adicionar', { titulo: a.titulo, data }, { chave: a.chave_idempotencia });
      return comAgenda({ ok: true, onde: 'processo', compromisso: r.evento, versao: r.versao, agenda: r.agenda, ...(r.repetido ? { repetido: true } : {}) });
    }
    if (!a.pessoa) throw new Recusa(422, 'informe processo_id (compromisso do cliente) ou pessoa (agenda da equipe)');
    const p = await pessoaDaEquipe(a.pessoa);
    const r = await mexerCompromissoEquipe(ctx, 'adicionar', { dono_id: p.user_id, titulo: a.titulo, data }, { chave: a.chave_idempotencia });
    return comAgenda({ ok: true, onde: 'equipe', pessoa: p.usuario, compromisso: r.evento, agenda: r.agenda, ...(r.repetido ? { repetido: true } : {}) });
  },

  async remarcar_compromisso(ctx, a) {
    const dados = {
      evento_id: a.compromisso_id,
      ...(a.nova_data !== undefined ? { data: dataJst(a.nova_data, 'a nova data') } : {}),
      ...(a.novo_titulo !== undefined ? { titulo: a.novo_titulo } : {}),
    };
    if (a.processo_id) {
      const r = await mexerCompromisso(ctx, a.processo_id, 'remarcar', dados, { versao: a.versao });
      return comAgenda({ ok: true, onde: 'processo', compromisso: r.evento, versao: r.versao, agenda: r.agenda });
    }
    const r = await mexerCompromissoEquipe(ctx, 'remarcar', dados);
    return comAgenda({ ok: true, onde: 'equipe', compromisso: r.evento, agenda: r.agenda });
  },

  async cancelar_compromisso(ctx, a) {
    if (a.processo_id) {
      const r = await mexerCompromisso(ctx, a.processo_id, 'remover', { evento_id: a.compromisso_id }, { versao: a.versao });
      return comAgenda({ ok: true, onde: 'processo', versao: r.versao, agenda: r.agenda });
    }
    const r = await mexerCompromissoEquipe(ctx, 'remover', { evento_id: a.compromisso_id });
    return comAgenda({ ok: true, onde: 'equipe', agenda: r.agenda });
  },
};

// ── JSON-RPC ────────────────────────────────────────────────────────────────

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const falha = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** Confere o básico do esquema (obrigatórios e tipos), sem biblioteca. */
function conferirArgumentos(ferramenta, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments precisa ser um objeto';
  const { properties = {}, required = [] } = ferramenta.inputSchema;
  for (const k of required) if (args[k] === undefined || args[k] === null || args[k] === '') return `falta "${k}"`;
  for (const [k, v] of Object.entries(args)) {
    const p = properties[k];
    if (!p) return `parâmetro desconhecido: "${k}"`;
    if (v === null || v === undefined) continue;
    const tipo = p.type === 'integer' ? (Number.isInteger(v) ? 'integer' : typeof v) : (typeof v === 'object' ? 'object' : typeof v);
    if (tipo !== p.type) return `"${k}" precisa ser ${p.type}`;
    if (p.enum && !p.enum.includes(v)) return `"${k}" precisa ser um de: ${p.enum.join(', ')}`;
  }
  return null;
}

function respostaFerramenta(resultado, erro = false) {
  const estrutura = Array.isArray(resultado) ? { itens: resultado } : resultado;
  return { content: [{ type: 'text', text: JSON.stringify(estrutura, null, 2) }], structuredContent: estrutura, isError: erro };
}

async function chamarFerramenta(ctx, params) {
  const ferramenta = POR_NOME.get(params?.name);
  if (!ferramenta) return { erroRpc: [-32602, `ferramenta desconhecida: ${params?.name}`] };
  const args = params.arguments ?? {};
  const problema = conferirArgumentos(ferramenta, args);
  if (problema) return { resultado: respostaFerramenta({ erro: problema, status: 400 }, true) };
  try {
    return { resultado: respostaFerramenta(await EXECUTAR[ferramenta.name](ctx, args)) };
  } catch (e) {
    if (e instanceof Recusa) {
      return { resultado: respostaFerramenta({ erro: e.message, status: e.status, ...(e.extra || {}) }, true) };
    }
    console.error('[mcp]', ferramenta.name, e);
    return { resultado: respostaFerramenta({ erro: 'falha interna — tente de novo em instantes', status: 500 }, true) };
  }
}

/**
 * Uma mensagem JSON-RPC → resposta (ou null para notificação).
 * @param conexao  linha de acomp_oauth_conexao; perfil: o login que autorizou
 */
export async function processarMensagem(msg, { perfil, conexao }) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return falha(msg?.id, -32600, 'requisição JSON-RPC inválida');
  const notificacao = msg.id === undefined || msg.id === null;
  if (notificacao) return null;   // notifications/initialized, cancelled… nada a responder
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize': {
      const pedida = params?.protocolVersion;
      return ok(id, {
        protocolVersion: VERSOES.includes(pedida) ? pedida : VERSOES[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVIDOR,
        instructions: INSTRUCOES,
      });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: FERRAMENTAS });
    case 'tools/call': {
      const ctx = contexto(perfil, {
        canal: 'gabriel',
        solicitante: conexao?.cliente_nome || 'ChatGPT',
        correlacao: `mcp:${String(conexao?.id || '').slice(0, 8)}:${randomUUID().slice(0, 8)}`,
      });
      const r = await chamarFerramenta(ctx, params);
      return r.erroRpc ? falha(id, ...r.erroRpc) : ok(id, r.resultado);
    }
    default:
      return falha(id, -32601, `método não suportado: ${method}`);
  }
}
