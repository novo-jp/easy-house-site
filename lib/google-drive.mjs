/**
 * lib/google-drive.mjs — Google Drive pela API REST, SEM chave guardada.
 *
 * A organização easyhouse.homes proíbe chave JSON de conta de serviço
 * (iam.managed.disableServiceAccountKeyCreation). Em vez disso, cada execução
 * do painel na Vercel recebe um token OIDC assinado pela Vercel (cabeçalho
 * x-vercel-oidc-token) e o troca no Google:
 *
 *   1. sts.googleapis.com — token da Vercel → token federado, aceito só se
 *      vier da equipe/projeto/ambiente da condição do provedor "vercel";
 *   2. iamcredentials — token federado → token de 1 h da conta de serviço
 *      leitor-documentos (papel "Usuário de identidade da carga de trabalho").
 *
 * A conta de serviço NÃO é membro do Drive compartilhado "1.EASY HOUSE"
 * (que tem contratos e notas da empresa): só a pasta "Processos" foi
 * compartilhada com ela, como Gestor de conteúdos. Por isso nada aqui usa
 * drives.get nem corpora=drive — as listas vão com corpora=allDrives e a
 * pasta-mãe na consulta.
 *
 * Variáveis de ambiente (Vercel) — nenhuma é segredo:
 *   GCP_PROJECT_NUMBER                     — número do projeto easyhouse-documentos
 *   GCP_WORKLOAD_IDENTITY_POOL_ID          — vercel
 *   GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID — vercel
 *   GCP_SERVICE_ACCOUNT_EMAIL              — leitor-documentos@...iam.gserviceaccount.com
 *   GDRIVE_ROOT_FOLDER_ID                  — pasta "Processos"
 *   GDRIVE_SHARED_DRIVE_ID                 — o Drive compartilhado
 *
 * Toda chamada leva supportsAllDrives=true (e, nas listas,
 * includeItemsFromAllDrives=true): sem isso a API finge que pastas de Drive
 * compartilhado não existem.
 */

const ESCOPO = 'https://www.googleapis.com/auth/drive';
const STS_URL = 'https://sts.googleapis.com/v1/token';
const IAMCRED = 'https://iamcredentials.googleapis.com/v1';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
export const PASTA_MIME = 'application/vnd.google-apps.folder';

/** As pastas de status que já existem em "Processos" (movidas à mão). */
export const PASTAS_DE_STATUS = ['0.0 JIZEN APROVADO', '0.REPROVADOS FLAT 35', '0.PARADOS', '0.BLACK'];

export class ErroDrive extends Error {
  constructor(status, mensagem, motivo = '') {
    super(mensagem);
    this.status = status;
    this.motivo = motivo;
  }
}

/** Formato de cada variável da federação; o resto é só "preenchida ou não". */
const FORMATO = {
  GCP_PROJECT_NUMBER: /^\d{6,20}$/,
  GCP_WORKLOAD_IDENTITY_POOL_ID: /^[a-z0-9-]{4,32}$/,
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: /^[a-z0-9-]{4,32}$/,
  GCP_SERVICE_ACCOUNT_EMAIL: /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/,
};

const valor = (env, k) => String(env[k] || '').trim();
const estado = (env, k) => (!valor(env, k) ? 'faltando' : FORMATO[k] && !FORMATO[k].test(valor(env, k)) ? 'inválida' : 'ok');

/**
 * Credencial do Google para esta execução: a configuração da federação mais
 * o token OIDC que a Vercel mandou. null se faltar ou estiver torta alguma
 * variável (o token pode faltar: o erro sai na hora de trocar, com a dica).
 */
export function credenciais({ env = process.env, oidc = '' } = {}) {
  if (Object.keys(FORMATO).some((k) => estado(env, k) !== 'ok')) return null;
  return {
    numero: valor(env, 'GCP_PROJECT_NUMBER'),
    pool: valor(env, 'GCP_WORKLOAD_IDENTITY_POOL_ID'),
    provedor: valor(env, 'GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID'),
    conta: valor(env, 'GCP_SERVICE_ACCOUNT_EMAIL'),
    oidc: String(oidc || '').trim(),
  };
}

/** O token OIDC que a Vercel põe em cada requisição da função. */
export function tokenOidcDe(req, env = process.env) {
  return String(req?.headers?.['x-vercel-oidc-token'] || env.VERCEL_OIDC_TOKEN || '').trim();
}

let tokenGuardado = null;   // { conta, token, expira } — dura enquanto a função estiver quente

export async function tokenDeAcesso(cred, { fetch = globalThis.fetch, agoraMs = Date.now() } = {}) {
  if (tokenGuardado && tokenGuardado.conta === cred.conta && tokenGuardado.expira > agoraMs + 60_000) {
    return tokenGuardado.token;
  }
  if (!cred.oidc) {
    throw new ErroDrive(500, 'a Vercel não entregou o token OIDC (x-vercel-oidc-token)', 'sem_oidc');
  }

  // 1. token da Vercel → token federado
  const audience = `//iam.googleapis.com/projects/${cred.numero}/locations/global/workloadIdentityPools/${cred.pool}/providers/${cred.provedor}`;
  const r1 = await fetch(STS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      audience,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      subject_token: cred.oidc,
    }).toString(),
  });
  const d1 = await r1.json().catch(() => ({}));
  if (!r1.ok || !d1.access_token) {
    const detalhe = String(d1.error_description || d1.error?.message || '').slice(0, 160);
    throw new ErroDrive(r1.status, `Google recusou o token da Vercel: ${typeof d1.error === 'string' ? d1.error : d1.error?.status || r1.status}${detalhe ? ` — ${detalhe}` : ''}`,
      motivoDoErro(r1.status, d1) === 'api_desligada' ? 'api_desligada' : 'federacao_recusada');
  }

  // 2. token federado → token da conta de serviço (só o escopo do Drive)
  const r2 = await fetch(`${IAMCRED}/projects/-/serviceAccounts/${cred.conta}:generateAccessToken`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${d1.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: [ESCOPO], lifetime: '3600s' }),
  });
  const d2 = await r2.json().catch(() => ({}));
  if (!r2.ok || !d2.accessToken) {
    throw new ErroDrive(r2.status, `Google não liberou a conta de serviço: ${String(d2.error?.message || r2.status).slice(0, 160)}`,
      motivoDoErro(r2.status, d2) === 'api_desligada' ? 'api_desligada' : 'sem_personificacao');
  }
  tokenGuardado = { conta: cred.conta, token: d2.accessToken, expira: Date.parse(d2.expireTime) || agoraMs + 3600_000 };
  return tokenGuardado.token;
}

/** Só para os testes: esquece o token guardado. */
export function esquecerToken() { tokenGuardado = null; }

/** Traduz os erros mais comuns da API para o que fazer. */
function motivoDoErro(status, dados) {
  const razao = dados?.error?.errors?.[0]?.reason || dados?.error?.status || '';
  const msg = String(dados?.error?.message || '');
  if (status === 403 && /has not been used|is disabled|accessNotConfigured|SERVICE_DISABLED/i.test(`${razao} ${msg}`)) return 'api_desligada';
  if (status === 404) return 'sem_acesso';
  if (status === 403 && /insufficientFilePermissions|forbidden/i.test(razao)) return 'sem_permissao';
  if (status === 429 || /rateLimit|userRateLimit/i.test(razao)) return 'limite';
  return razao || 'drive';
}

let esperaBase = 800;
/** Só para os testes: espera entre tentativas (0 = sem espera). */
export function definirEspera(ms) { esperaBase = ms; }
const dormir = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * Uma chamada ao Google com o token da conta de serviço. 429, 5xx e queda de
 * rede tentam de novo (até 3 vezes no total, com espera crescente); o resto
 * vira ErroDrive na hora.
 */
async function pedir(cred, url, { metodo = 'GET', cabecalhos = {}, corpo, fetch = globalThis.fetch, bytes = false, cabecalho = null } = {}) {
  const token = await tokenDeAcesso(cred, { fetch });
  let ultimo;
  for (let tentativa = 1; tentativa <= 3; tentativa += 1) {
    if (tentativa > 1) await dormir(esperaBase * 2 ** (tentativa - 2) * (1 + Math.random() * 0.3));
    let r;
    try {
      r = await fetch(url, { method: metodo, headers: { Authorization: `Bearer ${token}`, ...cabecalhos }, body: corpo });
    } catch (e) {
      ultimo = new ErroDrive(503, `Drive fora do ar: ${String(e?.message || e).slice(0, 120)}`, 'rede');
      continue;
    }
    if (r.ok && bytes) return Buffer.from(await r.arrayBuffer());
    if (r.ok && cabecalho) {
      const v = r.headers?.get?.(cabecalho);
      if (v) return v;
      ultimo = new ErroDrive(502, `Drive sem o cabeçalho ${cabecalho}`, 'drive');
      continue;
    }
    const dados = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (r.ok) return dados;
    ultimo = new ErroDrive(r.status, `Drive ${r.status}: ${String(dados?.error?.message || '').slice(0, 160)}`, motivoDoErro(r.status, dados));
    if (!(r.status === 429 || r.status >= 500)) break;
  }
  throw ultimo;
}

/**
 * Chamada à API do Drive. `caminho` começa com "/" (ex.: "/files/ID").
 * `params` vira query string; supportsAllDrives entra sempre.
 */
export async function drive(cred, caminho, { metodo = 'GET', params = {}, corpo, fetch = globalThis.fetch } = {}) {
  const qs = new URLSearchParams({ supportsAllDrives: 'true', ...params });
  return pedir(cred, `${API}${caminho}?${qs}`, {
    metodo, fetch,
    cabecalhos: corpo ? { 'Content-Type': 'application/json' } : {},
    corpo: corpo ? JSON.stringify(corpo) : undefined,
  });
}

/** Aspas e barras escapadas para a consulta q= do Drive. */
const aspas = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

async function listarTudo(cred, q, campos, fetch) {
  const achados = [];
  let pageToken;
  for (let i = 0; i < 20; i += 1) {
    const pagina = await drive(cred, '/files', {
      params: {
        q, corpora: 'allDrives', includeItemsFromAllDrives: 'true',
        fields: `nextPageToken,files(${campos})`, pageSize: '1000',
        ...(pageToken ? { pageToken } : {}),
      },
      fetch,
    });
    achados.push(...(pagina.files || []));
    pageToken = pagina.nextPageToken;
    if (!pageToken) break;
  }
  return achados;
}

export const linkDaPasta = (id) => `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;
export const linkDoArquivo = (id) => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;

/** Nome da pasta do cliente: o nome da ficha em MAIÚSCULAS, espaços simples. */
export function nomeDaPasta(nome) {
  return String(nome ?? '').replace(/[\u0000-\u001f/\\]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 120);
}

/**
 * Pastas com este nome em "Processos" e nas pastas de status dentro dela
 * (a equipe move as pastas à mão para "0.0 JIZEN APROVADO" etc.).
 */
export async function pastasComNome(cred, nome, { raizId, fetch = globalThis.fetch } = {}) {
  const status = await listarTudo(cred,
    `${aspas(raizId)} in parents and mimeType = '${PASTA_MIME}' and trashed = false and (${PASTAS_DE_STATUS.map((n) => `name = ${aspas(n)}`).join(' or ')})`,
    'id,name', fetch);
  const pais = [raizId, ...status.map((s) => s.id)];
  const achadas = await listarTudo(cred,
    `name = ${aspas(nome)} and mimeType = '${PASTA_MIME}' and trashed = false and (${pais.map((p) => `${aspas(p)} in parents`).join(' or ')})`,
    'id,name,parents', fetch);
  return achadas.map((f) => ({
    id: f.id, nome: f.name,
    onde: status.find((s) => (f.parents || []).includes(s.id))?.name || 'Processos',
  }));
}

/** A pasta ainda existe e está fora da lixeira? */
export async function pastaViva(cred, id, { fetch = globalThis.fetch } = {}) {
  try {
    const f = await drive(cred, `/files/${encodeURIComponent(id)}`, { params: { fields: 'id,name,mimeType,trashed' }, fetch });
    return f.mimeType === PASTA_MIME && !f.trashed ? { id: f.id, nome: f.name } : null;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

export async function criarPasta(cred, nome, paiId, { fetch = globalThis.fetch } = {}) {
  const f = await drive(cred, '/files', {
    metodo: 'POST', params: { fields: 'id,name' },
    corpo: { name: nome, mimeType: PASTA_MIME, parents: [paiId] },
    fetch,
  });
  return { id: f.id, nome: f.name };
}

/** Upload simples (multipart): metadados + o arquivo numa requisição só. */
export async function enviarArquivo(cred, { nome, mime, bytes, paiId, fetch = globalThis.fetch }) {
  const fronteira = `easyhouse${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const meta = JSON.stringify({ name: nome, mimeType: mime, parents: [paiId] });
  const corpo = Buffer.concat([
    Buffer.from(`--${fronteira}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${fronteira}\r\nContent-Type: ${mime}\r\n\r\n`),
    Buffer.from(bytes),
    Buffer.from(`\r\n--${fronteira}--`),
  ]);
  const qs = new URLSearchParams({ uploadType: 'multipart', supportsAllDrives: 'true', fields: 'id,name' });
  const f = await pedir(cred, `${UPLOAD}/files?${qs}`, {
    metodo: 'POST', fetch, corpo,
    cabecalhos: { 'Content-Type': `multipart/related; boundary=${fronteira}` },
  });
  return { id: f.id, nome: f.name };
}

/** Arquivo (não pasta) com este nome direto dentro da pasta, fora da lixeira. */
export async function arquivoNaPasta(cred, nome, paiId, { fetch = globalThis.fetch } = {}) {
  const achados = await listarTudo(cred,
    `name = ${aspas(nome)} and ${aspas(paiId)} in parents and trashed = false and mimeType != '${PASTA_MIME}'`, 'id,name', fetch);
  return achados[0] ? { id: achados[0].id, nome: achados[0].name } : null;
}

/**
 * Grava um arquivo gerado pelo sistema (個人書類.pdf, 資金計画書.pdf…) na
 * pasta: se já existe um com o mesmo nome, vira uma versão nova DELE (o link
 * continua o mesmo e o Drive guarda a anterior no histórico de versões); se
 * não, cria. Upload "resumable" (sessão + envio): aceita arquivo maior que os
 * 5 MB do multipart.
 */
export async function gravarArquivoNaPasta(cred, { nome, mime, bytes, paiId, fetch = globalThis.fetch }) {
  const existente = await arquivoNaPasta(cred, nome, paiId, { fetch });
  const qs = new URLSearchParams({ uploadType: 'resumable', supportsAllDrives: 'true', fields: 'id,name' });
  const sessao = await pedir(cred, existente ? `${UPLOAD}/files/${encodeURIComponent(existente.id)}?${qs}` : `${UPLOAD}/files?${qs}`, {
    metodo: existente ? 'PATCH' : 'POST', fetch, cabecalho: 'location',
    cabecalhos: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(bytes.length),
    },
    corpo: JSON.stringify(existente ? {} : { name: nome, mimeType: mime, parents: [paiId] }),
  });
  let destino;
  try { destino = new URL(sessao); } catch { throw new ErroDrive(502, 'Drive devolveu uma sessão inválida', 'drive'); }
  if (destino.protocol !== 'https:' || destino.hostname !== 'www.googleapis.com') throw new ErroDrive(502, 'Drive devolveu uma sessão fora do Google', 'drive');
  const f = await pedir(cred, destino.href, { metodo: 'PUT', fetch, corpo: Buffer.from(bytes), cabecalhos: { 'Content-Type': mime } });
  return { id: f.id, nome: f.name, substituiu: !!existente };
}

export async function renomear(cred, id, nome, { fetch = globalThis.fetch } = {}) {
  return drive(cred, `/files/${encodeURIComponent(id)}`, { metodo: 'PATCH', params: { fields: 'id,name' }, corpo: { name: nome }, fetch });
}

/** O conteúdo do arquivo (para ler de novo com a IA). Recusa arquivo maior que `max`. */
export async function baixarArquivo(cred, id, { fetch = globalThis.fetch, max = 5_000_000 } = {}) {
  const meta = await drive(cred, `/files/${encodeURIComponent(id)}`, { params: { fields: 'id,size,trashed' }, fetch });
  if (meta.trashed) throw new ErroDrive(404, 'arquivo na lixeira do Drive', 'sem_acesso');
  if (Number(meta.size) > max) throw new ErroDrive(413, 'arquivo grande demais para ler de novo', 'grande');
  const qs = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' });
  return pedir(cred, `${API}/files/${encodeURIComponent(id)}?${qs}`, { fetch, bytes: true });
}

/**
 * Miniatura do arquivo como data: URL (a página não tem acesso ao Drive; a
 * CSP só aceita imagem própria, blob: e data:). null se o Drive ainda não
 * gerou ou se algo falhar — a lista mostra um ícone no lugar.
 * O token só vai para o servidor de imagens do Google, nunca para outro host.
 */
export async function miniatura(cred, id, { fetch = globalThis.fetch, tamanho = 240 } = {}) {
  const f = await drive(cred, `/files/${encodeURIComponent(id)}`, { params: { fields: 'id,thumbnailLink' }, fetch });
  if (!f.thumbnailLink) return null;
  let url;
  try { url = new URL(String(f.thumbnailLink).replace(/=s\d+$/, `=s${tamanho}`)); } catch { return null; }
  if (url.protocol !== 'https:' || !/(^|\.)googleusercontent\.com$/.test(url.hostname)) return null;
  const token = await tokenDeAcesso(cred, { fetch });
  const r = await fetch(url.href, { headers: { Authorization: `Bearer ${token}` } });
  const tipo = String(r.headers?.get?.('content-type') || '').split(';')[0].trim();
  if (!r.ok || !/^image\/(jpeg|png|webp|gif)$/.test(tipo)) return null;
  const b = Buffer.from(await r.arrayBuffer());
  if (!b.length || b.length > 250_000) return null;
  return `data:${tipo};base64,${b.toString('base64')}`;
}

/** Lixeira, não exclusão: o Drive guarda 30 dias e dá para restaurar. */
export async function mandarParaLixeira(cred, id, { fetch = globalThis.fetch } = {}) {
  return drive(cred, `/files/${encodeURIComponent(id)}`, { metodo: 'PATCH', params: { fields: 'id,trashed' }, corpo: { trashed: true }, fetch });
}

const DICAS = {
  sem_oidc: 'A Vercel não mandou o token OIDC. No projeto da Vercel, em Settings → Security, deixe "Secure backend access with OIDC federation" ligado (modo Team) e faça Redeploy.',
  federacao_recusada: 'O Google recusou o token da Vercel. Confira no provedor "vercel" da federação o emissor (https://oidc.vercel.com/<equipe>), o público permitido (https://vercel.com/<equipe>) e a condição (projeto easy-house-site, production).',
  sem_personificacao: 'A federação não pode usar a conta de serviço. Na conta, em "Principais com acesso", o principal da Vercel (…environment:production) precisa do papel "Usuário de identidade da carga de trabalho".',
  api_desligada: 'Uma API está desligada no projeto do Google Cloud (Drive, IAM Service Account Credentials ou Security Token Service). Ative em "APIs e serviços".',
  sem_acesso: 'A conta de serviço não enxerga a pasta Processos. Compartilhe a pasta (só ela) com o e-mail da conta como "Gerente de conteúdo" (Gestor de conteúdos).',
  sem_permissao: 'A conta de serviço vê a pasta Processos, mas com papel baixo demais. Ela precisa ser "Gerente de conteúdo" (Gestor de conteúdos).',
};

/**
 * Confere a configuração sem mudar nada no Drive: a troca do token da
 * Vercel pelo da conta de serviço, a pasta "Processos" (e se ela é do Drive
 * compartilhado certo), o que a conta pode fazer nela e se as
 * pastas de status estão lá. Devolve só contagens e nomes de pastas de
 * status — nenhum nome de cliente.
 */
export async function verificarDrive({
  env = process.env, fetch = globalThis.fetch, oidc = '',
} = {}) {
  const cred = credenciais({ env, oidc });
  const raizId = valor(env, 'GDRIVE_ROOT_FOLDER_ID');
  const driveId = valor(env, 'GDRIVE_SHARED_DRIVE_ID');
  const relatorio = {
    ok: false,
    variaveis: {
      ...Object.fromEntries(Object.keys(FORMATO).map((k) => [k, estado(env, k)])),
      GDRIVE_ROOT_FOLDER_ID: raizId ? 'ok' : 'faltando',
      GDRIVE_SHARED_DRIVE_ID: driveId ? 'ok' : 'faltando',
      ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ? 'ok' : 'faltando (só na etapa 2)',
    },
    token_oidc_da_vercel: String(oidc || '').trim() ? 'recebido' : 'faltando',
    modelo: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    conta_de_servico: cred?.conta || null,
  };
  if (!cred || !raizId || !driveId) {
    relatorio.problema = 'Variáveis de ambiente faltando ou erradas na Vercel (ver "variaveis").';
    return relatorio;
  }

  const passo = async (nome, fn) => {
    try { return await fn(); } catch (e) {
      relatorio.problema = `${nome}: ${e.message}`;
      relatorio.o_que_fazer = DICAS[e.motivo] || null;
      return null;
    }
  };

  if (!(await passo('token', () => tokenDeAcesso(cred, { fetch })))) return relatorio;

  const raiz = await passo('pasta raiz', () => drive(cred, `/files/${encodeURIComponent(raizId)}`, {
    params: { fields: 'id,name,mimeType,driveId,trashed,capabilities(canAddChildren,canRename,canListChildren,canTrashChildren,canMoveChildrenWithinDrive)' },
    fetch,
  }));
  if (!raiz) return relatorio;
  const cap = raiz.capabilities || {};
  relatorio.pasta_raiz = {
    nome: raiz.name,
    e_pasta: raiz.mimeType === PASTA_MIME,
    no_drive_certo: raiz.driveId === driveId,
    na_lixeira: !!raiz.trashed,
    pode: {
      criar_pastas_e_arquivos: !!cap.canAddChildren,
      renomear: !!cap.canRename,
      listar: !!cap.canListChildren,
      mandar_para_lixeira: !!cap.canTrashChildren,
      mover_dentro_do_drive: !!cap.canMoveChildrenWithinDrive,
    },
  };

  const filhas = [];
  let pageToken;
  for (let i = 0; i < 20; i += 1) {
    const pagina = await passo('listar pastas', () => drive(cred, '/files', {
      params: {
        q: `'${raizId}' in parents and mimeType = '${PASTA_MIME}' and trashed = false`,
        corpora: 'allDrives', includeItemsFromAllDrives: 'true',
        fields: 'nextPageToken,files(name)', pageSize: '1000',
        ...(pageToken ? { pageToken } : {}),
      },
      fetch,
    }));
    if (!pagina) return relatorio;
    filhas.push(...(pagina.files || []).map((f) => f.name));
    pageToken = pagina.nextPageToken;
    if (!pageToken) break;
  }
  relatorio.pastas_de_status = Object.fromEntries(PASTAS_DE_STATUS.map((n) => [n, filhas.includes(n)]));
  relatorio.pastas_de_clientes_na_raiz = filhas.filter((n) => !PASTAS_DE_STATUS.includes(n)).length;

  const p = relatorio.pasta_raiz;
  const faltaPoder = Object.entries(p.pode).filter(([, v]) => !v).map(([k]) => k);
  if (!p.e_pasta || !p.no_drive_certo || p.na_lixeira) {
    relatorio.problema = 'GDRIVE_ROOT_FOLDER_ID não é a pasta "Processos" deste Drive compartilhado.';
  } else if (faltaPoder.length) {
    relatorio.problema = `a conta de serviço não pode: ${faltaPoder.join(', ')}`;
    relatorio.o_que_fazer = DICAS.sem_permissao;
  } else {
    relatorio.ok = true;
  }
  return relatorio;
}
