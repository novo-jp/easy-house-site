/**
 * lib/google-drive.mjs — Google Drive pela API REST, com service account.
 *
 * Sem biblioteca do Google: o token sai de um JWT assinado com node:crypto
 * (RS256) e trocado em oauth2.googleapis.com. A conta de serviço só enxerga
 * o Drive compartilhado onde foi adicionada como membro.
 *
 * Variáveis de ambiente (Vercel):
 *   GOOGLE_SERVICE_ACCOUNT_JSON — o arquivo .json da chave, inteiro
 *   GDRIVE_ROOT_FOLDER_ID       — pasta "Processos"
 *   GDRIVE_SHARED_DRIVE_ID      — o Drive compartilhado
 *
 * Toda chamada leva supportsAllDrives=true (e, nas listas,
 * includeItemsFromAllDrives=true): sem isso a API finge que pastas de Drive
 * compartilhado não existem.
 */

import { createSign } from 'node:crypto';

const ESCOPO = 'https://www.googleapis.com/auth/drive';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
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

/**
 * Lê a chave da conta de serviço. Aceita o JSON como o Google entrega
 * (várias linhas) ou em base64. Nunca devolve nem registra a chave em erro.
 */
export function lerCredenciais(texto = process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
  const t = String(texto || '').trim();
  if (!t) return null;
  let bruto = t;
  if (!t.startsWith('{')) {
    try { bruto = Buffer.from(t, 'base64').toString('utf8'); } catch { return null; }
  }
  let c;
  try { c = JSON.parse(bruto); } catch { return null; }
  if (!c || c.type !== 'service_account' || !c.client_email || !c.private_key) return null;
  return { client_email: c.client_email, private_key: c.private_key, private_key_id: c.private_key_id, project_id: c.project_id };
}

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** JWT assinado que o Google troca por um token de acesso (válido 1 h). */
export function montarJwt(cred, agoraMs = Date.now()) {
  const iat = Math.floor(agoraMs / 1000);
  const cabecalho = b64url({ alg: 'RS256', typ: 'JWT', ...(cred.private_key_id ? { kid: cred.private_key_id } : {}) });
  const corpo = b64url({ iss: cred.client_email, scope: ESCOPO, aud: TOKEN_URL, iat, exp: iat + 3600 });
  const assinatura = createSign('RSA-SHA256').update(`${cabecalho}.${corpo}`).sign(cred.private_key, 'base64url');
  return `${cabecalho}.${corpo}.${assinatura}`;
}

let tokenGuardado = null;   // { conta, token, expira } — dura enquanto a função estiver quente

export async function tokenDeAcesso(cred, { fetch = globalThis.fetch, agoraMs = Date.now() } = {}) {
  if (tokenGuardado && tokenGuardado.conta === cred.client_email && tokenGuardado.expira > agoraMs + 60_000) {
    return tokenGuardado.token;
  }
  let jwt;
  try { jwt = montarJwt(cred, agoraMs); } catch {
    throw new ErroDrive(500, 'a chave da conta de serviço não abre (private_key inválida)', 'chave_invalida');
  }
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString(),
  });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok || !dados.access_token) {
    // invalid_grant = chave apagada/desativada no Google, ou relógio errado.
    throw new ErroDrive(r.status, `Google recusou a chave: ${dados.error || r.status}`, dados.error || 'token');
  }
  tokenGuardado = { conta: cred.client_email, token: dados.access_token, expira: agoraMs + (Number(dados.expires_in) || 3600) * 1000 };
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

/**
 * Chamada à API do Drive. `caminho` começa com "/" (ex.: "/files/ID").
 * `params` vira query string; supportsAllDrives entra sempre.
 */
export async function drive(cred, caminho, { metodo = 'GET', params = {}, corpo, fetch = globalThis.fetch } = {}) {
  const token = await tokenDeAcesso(cred, { fetch });
  const qs = new URLSearchParams({ supportsAllDrives: 'true', ...params });
  const r = await fetch(`${API}${caminho}?${qs}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${token}`, ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const dados = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ErroDrive(r.status, `Drive ${r.status}: ${String(dados?.error?.message || '').slice(0, 160)}`, motivoDoErro(r.status, dados));
  }
  return dados;
}

const DICAS = {
  chave_invalida: 'A variável GOOGLE_SERVICE_ACCOUNT_JSON não tem uma chave válida. Cole o conteúdo inteiro do arquivo .json.',
  invalid_grant: 'O Google não aceitou a chave: ela pode ter sido apagada ou desativada. Gere outra e troque na Vercel.',
  api_desligada: 'A Google Drive API está desligada no projeto do Google Cloud. Ative em "APIs e serviços".',
  sem_acesso: 'A conta de serviço não enxerga o Drive compartilhado. Adicione o e-mail dela como "Gerente de conteúdo".',
  sem_permissao: 'A conta de serviço entrou no Drive, mas com papel baixo demais. Ela precisa ser "Gerente de conteúdo".',
};

/**
 * Confere a configuração sem mudar nada no Drive: chave, acesso ao Drive
 * compartilhado, a pasta "Processos", o que a conta pode fazer nela e se as
 * pastas de status estão lá. Devolve só contagens e nomes de pastas de
 * status — nenhum nome de cliente.
 */
export async function verificarDrive({
  env = process.env, fetch = globalThis.fetch,
} = {}) {
  const cred = lerCredenciais(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const raizId = String(env.GDRIVE_ROOT_FOLDER_ID || '').trim();
  const driveId = String(env.GDRIVE_SHARED_DRIVE_ID || '').trim();
  const relatorio = {
    ok: false,
    variaveis: {
      GOOGLE_SERVICE_ACCOUNT_JSON: env.GOOGLE_SERVICE_ACCOUNT_JSON ? (cred ? 'ok' : 'inválida') : 'faltando',
      GDRIVE_ROOT_FOLDER_ID: raizId ? 'ok' : 'faltando',
      GDRIVE_SHARED_DRIVE_ID: driveId ? 'ok' : 'faltando',
      ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ? 'ok' : 'faltando (só na etapa 2)',
    },
    modelo: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    conta_de_servico: cred?.client_email || null,
  };
  if (!cred || !raizId || !driveId) {
    relatorio.problema = 'Faltam variáveis de ambiente na Vercel (ver "variaveis").';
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

  const d = await passo('drive compartilhado', () => drive(cred, `/drives/${encodeURIComponent(driveId)}`, { params: { fields: 'id,name' }, fetch }));
  if (!d) return relatorio;
  relatorio.drive_compartilhado = d.name;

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
        corpora: 'drive', driveId, includeItemsFromAllDrives: 'true',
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
