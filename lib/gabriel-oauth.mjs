/**
 * lib/gabriel-oauth.mjs — o servidor de autorização (OAuth 2.1) do Gabriel.
 *
 * O ChatGPT conecta no MCP (api/mcp.mjs) em nome de um login do painel. Este
 * módulo é o "entrar com o painel" dessa conexão:
 *   - descoberta: /.well-known/oauth-protected-resource (RFC 9728) e
 *     /.well-known/oauth-authorization-server (RFC 8414);
 *   - cliente: CIMD (o client_id é a URL do documento do ChatGPT, só de
 *     hosts permitidos) ou registro dinâmico (RFC 7591);
 *   - /oauth/authorize: tela própria de login (a mesma senha e trava do
 *     painel) e de consentimento. Só ADMINISTRADOR autoriza. PKCE S256
 *     obrigatório. `iss` em toda resposta (RFC 9207);
 *   - /oauth/token: código → tokens; refresh com rotação e detecção de reuso;
 *   - /oauth/revoke e o botão "Revogar" no painel (Equipe → Gabriel).
 *
 * Tokens são aleatórios e só o hash (sha256) fica no banco. Acesso vale 1 h;
 * o refresh, 60 dias desde o último uso. O token vale só para este MCP
 * (`resource`), conferido a cada chamada.
 *
 * Redirecionamento só para hosts permitidos (GABRIEL_REDIRECT_HOSTS, padrão
 * chatgpt.com): mesmo com a senha certa, ninguém consegue mandar o código
 * para outro lugar.
 *
 * Tabelas: sql/acompanhamento-gabriel.sql.
 */

import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as verificarAssinatura } from 'node:crypto';
import { sb, quemEsta, entrar, emitirCookie, assinarDados } from './painel-sessao.mjs';
import { Recusa, uuidOk, contexto, auditar, tabelaAusente } from './servico-base.mjs';

export const ESCOPO = 'painel';
export const ACESSO_S = 3600;
export const REFRESH_S = 60 * 86_400;
const CODIGO_S = 300;
const REUSO_TOLERADO_MS = 60_000;   // dois refresh quase juntos (repetição do cliente) não derrubam a conexão
export const SQL_GABRIEL = 'falta rodar sql/acompanhamento-gabriel.sql no Supabase';

const hash = (t) => createHash('sha256').update(String(t)).digest('hex');
const novoToken = (prefixo) => `${prefixo}_${randomBytes(32).toString('base64url')}`;
const agoraIso = () => new Date().toISOString();
const emIso = (s) => new Date(Date.now() + s * 1000).toISOString();
const iguais = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

// ── origem e metadados ──────────────────────────────────────────────────────

/**
 * Origem pública canônica (o `issuer`). Produção é sempre
 * https://easyhouse.homes; preview, o próprio endereço do preview.
 * Host fora da lista = recusa (o issuer não pode vir de um cabeçalho forjado).
 */
export function origemDe(req) {
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').toLowerCase().split(',')[0].trim();
  if (host === 'easyhouse.homes' || host === 'www.easyhouse.homes') return 'https://easyhouse.homes';
  if (/^easy-house-site-[a-z0-9-]+\.vercel\.app$/.test(host)) return `https://${host}`;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return `http://${host}`;
  return null;
}

export const recursoDe = (origem) => `${origem}/mcp`;

export function metadadosRecurso(origem) {
  return {
    resource: recursoDe(origem),
    authorization_servers: [origem],
    scopes_supported: [ESCOPO],
    bearer_methods_supported: ['header'],
    resource_name: 'Easy House · painel de acompanhamento',
  };
}

const METODOS_CLIENTE = ['none', 'client_secret_post', 'client_secret_basic'];

export function metadadosAutorizacao(origem) {
  return {
    issuer: origem,
    authorization_endpoint: `${origem}/oauth/authorize`,
    token_endpoint: `${origem}/oauth/token`,
    registration_endpoint: `${origem}/oauth/register`,
    revocation_endpoint: `${origem}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: METODOS_CLIENTE,
    revocation_endpoint_auth_methods_supported: METODOS_CLIENTE,
    // offline_access: o ChatGPT procura isto para saber que haverá refresh
    // token (sem ele, pediria login de novo a cada hora). Damos refresh sempre.
    scopes_supported: [ESCOPO, 'offline_access'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

/** Cabeçalho do 401 do MCP: aponta para os metadados (RFC 9728 §5.1). */
export function desafio(origem, erro = null) {
  return `Bearer resource_metadata="${origem}/.well-known/oauth-protected-resource", scope="${ESCOPO}"${erro ? `, error="${erro}"` : ''}`;
}

// ── clientes ────────────────────────────────────────────────────────────────

const lista = (v, padrao) => String(v ?? padrao).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export function redirectPermitido(uri, env = process.env) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash) return false;
  return lista(env.GABRIEL_REDIRECT_HOSTS, 'chatgpt.com').includes(u.hostname.toLowerCase());
}

const ehCimd = (clientId) => /^https:\/\//i.test(String(clientId || ''));

/**
 * Documento CIMD: o client_id É a URL. Só de hosts permitidos (padrão
 * chatgpt.com) — buscar qualquer URL que chegue seria um convite a SSRF.
 * Guarda uma cópia por 1 h.
 */
async function clienteCimd(clientId, env, fetchFn) {
  let u;
  try { u = new URL(clientId); } catch { return null; }
  if (u.protocol !== 'https:' || !lista(env.GABRIEL_CIMD_HOSTS, 'chatgpt.com').includes(u.hostname.toLowerCase())) return null;
  const [guardado] = await sb(`acomp_oauth_cliente?select=*&client_id=eq.${encodeURIComponent(clientId)}`);
  if (guardado?.atualizado_em && Date.now() - Date.parse(guardado.atualizado_em) < 3600_000) return guardado;

  let doc;
  try {
    const r = await fetchFn(clientId, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!r.ok) return guardado || null;
    const texto = await r.text();
    if (texto.length > 20_000) return null;
    doc = JSON.parse(texto);
  } catch { return guardado || null; }
  if (doc?.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return null;
  const cliente = {
    client_id: clientId, tipo: 'cimd', nome: String(doc.client_name || u.hostname).slice(0, 80),
    redirect_uris: doc.redirect_uris.filter((x) => typeof x === 'string').slice(0, 20),
    metodo: 'none', segredo_hash: null, documento: doc, atualizado_em: agoraIso(),
  };
  await sb('acomp_oauth_cliente?on_conflict=client_id', { method: 'POST', prefer: 'resolution=merge-duplicates', body: cliente });
  return cliente;
}

export async function carregarCliente(clientId, { env = process.env, fetchFn = fetch } = {}) {
  if (!clientId || String(clientId).length > 500) return null;
  if (ehCimd(clientId)) return clienteCimd(String(clientId), env, fetchFn);
  const [c] = await sb(`acomp_oauth_cliente?select=*&client_id=eq.${encodeURIComponent(clientId)}&tipo=eq.dcr`);
  return c || null;
}

const erroOAuth = (status, error, descricao) => ({ status, json: { error, error_description: descricao } });

/** Registro dinâmico (RFC 7591). Só redirecionamento para hosts permitidos. */
export async function registrar(corpo = {}, { env = process.env } = {}) {
  const uris = Array.isArray(corpo.redirect_uris) ? corpo.redirect_uris : [];
  if (!uris.length || uris.length > 10 || !uris.every((u) => typeof u === 'string' && redirectPermitido(u, env))) {
    return erroOAuth(400, 'invalid_redirect_uri', 'redirect_uris ausente ou fora dos endereços permitidos');
  }
  // RFC 7591: sem método declarado, o padrão é client_secret_basic.
  const metodo = corpo.token_endpoint_auth_method || 'client_secret_basic';
  if (!METODOS_CLIENTE.includes(metodo)) return erroOAuth(400, 'invalid_client_metadata', 'token_endpoint_auth_method não suportado');
  const tipos = Array.isArray(corpo.grant_types) && corpo.grant_types.length ? corpo.grant_types : ['authorization_code'];
  if (!tipos.every((t) => ['authorization_code', 'refresh_token'].includes(t))) {
    return erroOAuth(400, 'invalid_client_metadata', 'grant_types não suportado');
  }
  // Freio contra registro em massa: cliente novo é coisa rara.
  const umaHora = new Date(Date.now() - 3600_000).toISOString();
  const recentes = await sb(`acomp_oauth_cliente?select=client_id&tipo=eq.dcr&criado_em=gt.${encodeURIComponent(umaHora)}&limit=31`);
  if (recentes.length > 30) return erroOAuth(429, 'temporarily_unavailable', 'registros demais nesta hora');

  const clientId = `eh_${randomBytes(16).toString('hex')}`;
  const segredo = metodo === 'none' ? null : randomBytes(32).toString('base64url');
  const nome = String(corpo.client_name || 'Cliente').slice(0, 80);
  await sb('acomp_oauth_cliente', {
    method: 'POST',
    body: { client_id: clientId, tipo: 'dcr', nome, redirect_uris: uris, metodo, segredo_hash: segredo ? hash(segredo) : null, criado_em: agoraIso() },
  });
  return {
    status: 201,
    json: {
      client_id: clientId,
      ...(segredo ? { client_secret: segredo, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: nome,
      redirect_uris: uris,
      token_endpoint_auth_method: metodo,
      grant_types: tipos,
      response_types: ['code'],
      scope: ESCOPO,
    },
  };
}

/** Confere a autenticação do cliente no /token e no /revoke. */
// ── private_key_jwt (RFC 7523) ──────────────────────────────────────────────
// O documento CIMD do ChatGPT declara private_key_jwt (assinatura RS256 com as
// chaves públicas do jwks_uri dele). Anunciamos só "none" (PKCE já protege o
// código), mas se a assinatura vier, ela é CONFERIDA — nunca aceita às cegas.

const TIPO_ASSERCAO = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const ALGS = { RS256: 'RSA-SHA256', ES256: 'sha256' };
const cacheJwks = new Map();   // url → { em, chaves }

const decodificar = (parte) => JSON.parse(Buffer.from(String(parte), 'base64url').toString());

async function chavesDoCliente(cliente, env, fetchFn) {
  const url = cliente.documento?.jwks_uri;
  let u;
  try { u = new URL(url); } catch { return []; }
  if (u.protocol !== 'https:' || !lista(env.GABRIEL_CIMD_HOSTS, 'chatgpt.com').includes(u.hostname.toLowerCase())) return [];
  const guardado = cacheJwks.get(url);
  if (guardado && Date.now() - guardado.em < 3600_000) return guardado.chaves;
  try {
    const r = await fetchFn(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!r.ok) return guardado?.chaves || [];
    const chaves = (JSON.parse(await r.text()).keys || []).filter((k) => k && typeof k === 'object');
    cacheJwks.set(url, { em: Date.now(), chaves });
    return chaves;
  } catch { return guardado?.chaves || []; }
}

/** Confere assinatura, emissor, público e validade da asserção do cliente. */
export async function assercaoValida(jwt, cliente, origem, { env = process.env, fetchFn = fetch } = {}) {
  const partes = String(jwt || '').split('.');
  if (partes.length !== 3) return false;
  let cab; let corpo;
  try { cab = decodificar(partes[0]); corpo = decodificar(partes[1]); } catch { return false; }
  const alg = ALGS[cab.alg];
  if (!alg) return false;
  const agoraS = Date.now() / 1000;
  const publicos = [].concat(corpo.aud || []);
  const aceitos = [origem, `${origem}/`, `${origem}/oauth/token`];
  if (corpo.iss !== cliente.client_id || corpo.sub !== cliente.client_id) return false;
  if (!publicos.some((a) => aceitos.includes(a))) return false;
  if (!(corpo.exp > agoraS - 60) || (corpo.nbf && corpo.nbf > agoraS + 60)) return false;
  const chaves = await chavesDoCliente(cliente, env, fetchFn);
  const candidatas = chaves.filter((k) => (!cab.kid || k.kid === cab.kid) && (!k.use || k.use === 'sig'));
  for (const jwk of candidatas) {
    try {
      const chave = createPublicKey({ key: jwk, format: 'jwk' });
      const dados = Buffer.from(`${partes[0]}.${partes[1]}`);
      const assinatura = Buffer.from(partes[2], 'base64url');
      const ok = cab.alg === 'ES256'
        ? verificarAssinatura(alg, dados, { key: chave, dsaEncoding: 'ieee-p1363' }, assinatura)
        : verificarAssinatura(alg, dados, chave, assinatura);
      if (ok) return true;
    } catch { /* chave de outro tipo: tenta a próxima */ }
  }
  return false;
}

/** Confere a autenticação do cliente no /token e no /revoke. */
async function autenticarCliente(corpo, cabecalhos, opcoes, origem) {
  if (corpo.client_assertion !== undefined) {
    // private_key_jwt: o cliente vem do "sub" da asserção (client_id é opcional).
    if (corpo.client_assertion_type !== TIPO_ASSERCAO) return null;
    let sub;
    try { sub = decodificar(String(corpo.client_assertion).split('.')[1]).sub; } catch { return null; }
    if (corpo.client_id && corpo.client_id !== sub) return null;
    const cliente = await carregarCliente(sub, opcoes);
    if (!cliente || cliente.tipo !== 'cimd') return null;
    return (await assercaoValida(corpo.client_assertion, cliente, origem, opcoes)) ? cliente : null;
  }
  let clientId = corpo.client_id; let segredo = corpo.client_secret;
  const basic = /^Basic\s+(.+)$/i.exec(String(cabecalhos?.authorization || ''));
  if (basic) {
    const [id, sec] = Buffer.from(basic[1], 'base64').toString().split(':');
    clientId = decodeURIComponent(id || ''); segredo = decodeURIComponent(sec || '');
  }
  const cliente = await carregarCliente(clientId, opcoes);
  if (!cliente) return null;
  if (cliente.metodo === 'none') return cliente;
  if (!segredo || !cliente.segredo_hash || !iguais(hash(segredo), cliente.segredo_hash)) return null;
  return cliente;
}

// ── /oauth/authorize ────────────────────────────────────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function pagina(titulo, miolo) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(titulo)} · Easy House</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f6f4ef;color:#1b1b1b;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;max-width:420px;width:calc(100% - 32px);padding:28px;border-radius:14px;box-shadow:0 2px 14px rgba(0,0,0,.08)}
h1{font-size:1.25rem;margin:0 0 12px}p,li{line-height:1.5;font-size:.95rem}label{display:block;font-size:.85rem;margin:12px 0 4px}
input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #ccc;border-radius:8px;font-size:1rem}
.botoes{display:flex;gap:10px;margin-top:20px}button{flex:1;padding:11px;border-radius:8px;border:1px solid #1b1b1b;font-size:1rem;cursor:pointer;background:#fff}
button.sim{background:#1b1b1b;color:#fff}.erro{color:#a40000}.mudo{color:#666;font-size:.85rem}</style></head>
<body><main><p class="mudo">EASY HOUSE · Acompanhamento</p>${miolo}</main></body></html>`;
}

/** Cabeçalhos da tela: nada de iframe (clickjacking) e formulário só para cá. */
function cabecalhosPagina(redirectUri) {
  let destino = '';
  try { destino = redirectUri ? ` ${new URL(redirectUri).origin}` : ''; } catch { /* sem destino */ }
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
    // form-action também vale para o redirecionamento depois do envio (Chrome).
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${destino}; frame-ancestors 'none'; base-uri 'none'`,
  };
}

const html = (status, titulo, miolo, redirectUri, extra = {}) =>
  ({ status, headers: { ...cabecalhosPagina(redirectUri), ...extra }, body: pagina(titulo, miolo) });

function voltarComErro(p, origem, error, descricao) {
  const u = new URL(p.redirect_uri);
  u.searchParams.set('error', error);
  if (descricao) u.searchParams.set('error_description', descricao);
  if (p.state) u.searchParams.set('state', p.state);
  u.searchParams.set('iss', origem);
  return { status: 302, headers: { Location: u.toString(), 'Cache-Control': 'no-store' }, body: '' };
}

const camposDoPedido = (q) => ({
  response_type: q.response_type, client_id: q.client_id, redirect_uri: q.redirect_uri, state: q.state,
  code_challenge: q.code_challenge, code_challenge_method: q.code_challenge_method, scope: q.scope, resource: q.resource,
});

const marcaFormulario = (perfil, p) => assinarDados('gabriel-autorizar',
  [perfil.user_id, p.client_id, p.redirect_uri, p.code_challenge, p.state || '', p.resource || ''].join('\n'));

function telaLogin(p, origem, mensagem = '', { status = 200, titulo = 'Conectar o Gabriel ao painel', texto = null } = {}) {
  return html(status, 'Conectar o Gabriel', `
<h1>${esc(titulo)}</h1>
<p>${texto ? esc(texto) : 'Entre com o seu login de <strong>administrador</strong> do painel para autorizar o acesso.'}</p>
${mensagem ? `<p class="erro">${esc(mensagem)}</p>` : ''}
<form method="post" action="${esc(urlDoPedido(origem, p))}">
<input type="hidden" name="acao" value="entrar">
<label for="u">Usuário</label><input id="u" name="usuario" autocomplete="username" required>
<label for="s">Senha</label><input id="s" name="senha" type="password" autocomplete="current-password" required>
<div class="botoes"><button class="sim" type="submit">Entrar</button></div>
</form>`, p.redirect_uri);
}

function telaConsentimento(p, origem, perfil, cliente, extra = {}) {
  return html(200, 'Autorizar o Gabriel', `
<h1>Autorizar o acesso ao painel?</h1>
<p><strong>${esc(cliente.nome || 'ChatGPT')}</strong> quer acessar o painel da Easy House como <strong>${esc(perfil.nome)}</strong> (${esc(perfil.usuario)}).</p>
<ul><li>Ver processos, etapas e a agenda da equipe.</li>
<li>Criar e editar processos, atualizar etapas e mexer na agenda.</li>
<li>Não apaga processos, não troca corretor nem banco, não vê documentos, crédito ou renda.</li></ul>
<p class="erro">Só autorize se foi você quem acabou de pedir esta conexão no ChatGPT. Link recebido de outra pessoa: cancele.</p>
<p class="mudo">Toda alteração fica registrada. Para cortar o acesso: painel → Equipe → Gabriel (ChatGPT) → Revogar.</p>
<form method="post" action="${esc(urlDoPedido(origem, p))}">
<input type="hidden" name="marca" value="${esc(marcaFormulario(perfil, p))}">
<div class="botoes"><button type="submit" name="acao" value="negar">Cancelar</button>
<button class="sim" type="submit" name="acao" value="autorizar">Autorizar</button></div>
</form>`, p.redirect_uri, extra);
}

function urlDoPedido(origem, p) {
  const u = new URL(`${origem}/oauth/authorize`);
  for (const [k, v] of Object.entries(p)) if (v) u.searchParams.set(k, v);
  return u.pathname + u.search;
}

/**
 * GET mostra login ou consentimento; POST entra, autoriza ou nega.
 * @returns {{ status, headers, body }}
 */
export async function autorizar(req, { query = {}, corpo = {}, env = process.env, fetchFn = fetch } = {}) {
  const origem = origemDe(req);
  if (!origem) return html(400, 'Endereço inválido', '<h1>Endereço inválido</h1>');
  const p = camposDoPedido(query);

  // Cliente e redirecionamento errados: NÃO redireciona (seria mandar o
  // usuário para um endereço não verificado). Mostra o erro aqui.
  let cliente;
  try { cliente = await carregarCliente(p.client_id, { env, fetchFn }); } catch (e) {
    if (tabelaAusente(e)) return html(503, 'Indisponível', `<h1>Ainda não configurado</h1><p>${esc(SQL_GABRIEL)}</p>`);
    throw e;
  }
  if (!cliente) return html(400, 'Cliente desconhecido', '<h1>Cliente desconhecido</h1><p>Refaça a conexão a partir do ChatGPT.</p>');
  if (!p.redirect_uri || !cliente.redirect_uris.includes(p.redirect_uri) || !redirectPermitido(p.redirect_uri, env)) {
    return html(400, 'Endereço de retorno inválido', '<h1>Endereço de retorno inválido</h1><p>Refaça a conexão a partir do ChatGPT.</p>');
  }

  if (p.response_type !== 'code') return voltarComErro(p, origem, 'unsupported_response_type');
  if (!p.code_challenge || p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) {
    return voltarComErro(p, origem, 'invalid_request', 'PKCE S256 obrigatório');
  }
  const recurso = recursoDe(origem);
  if (p.resource && p.resource.replace(/\/$/, '') !== recurso) return voltarComErro(p, origem, 'invalid_target', 'resource desconhecido');

  const acao = req.method === 'POST' ? String(corpo.acao || '') : '';
  let perfil = await quemEsta(req);
  let cookie = null;

  if (acao === 'entrar') {
    const r = await entrar(corpo.usuario, corpo.senha);
    if (!r.ok) {
      const msg = { travado: 'Muitas tentativas. Aguarde 15 minutos.', inativo: 'Este acesso foi desativado.' }[r.motivo] || 'Usuário ou senha incorretos.';
      return telaLogin(p, origem, msg);
    }
    perfil = r.perfil;
    cookie = emitirCookie(req, perfil.user_id);
  }

  if (!perfil) return telaLogin(p, origem);
  if (perfil.papel !== 'admin') {
    // Logado no painel como corretor: deixa entrar com o login de administrador ali mesmo.
    return telaLogin(p, origem, '', {
      status: 403, titulo: 'Só administrador',
      texto: `Você está no painel como ${perfil.nome}. O Gabriel só pode ser conectado por um administrador — entre com o login de administrador.`,
    });
  }
  const extra = cookie ? { 'Set-Cookie': cookie } : {};

  if (acao === 'negar') return voltarComErro(p, origem, 'access_denied', 'autorização cancelada');
  if (acao !== 'autorizar') return telaConsentimento(p, origem, perfil, cliente, extra);
  if (!iguais(String(corpo.marca || ''), marcaFormulario(perfil, p))) return telaConsentimento(p, origem, perfil, cliente);

  const codigo = novoToken('ehc');
  await sb('acomp_oauth_codigo', {
    method: 'POST',
    body: {
      codigo_hash: hash(codigo), client_id: cliente.client_id, user_id: perfil.user_id, redirect_uri: p.redirect_uri,
      desafio: p.code_challenge, recurso, escopo: ESCOPO, usado: false, expira_em: emIso(CODIGO_S), criado_em: agoraIso(),
    },
  });
  // faxina: código vale 5 min; os de ontem não servem para nada
  await sb(`acomp_oauth_codigo?expira_em=lt.${encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString())}`, { method: 'DELETE' }).catch(() => {});
  await auditar(contexto(perfil, { canal: 'gabriel', solicitante: cliente.nome }), 'gabriel_autorizar', null, { detalhes: { cliente: cliente.tipo } });
  const u = new URL(p.redirect_uri);
  u.searchParams.set('code', codigo);
  if (p.state) u.searchParams.set('state', p.state);
  u.searchParams.set('iss', origem);
  return { status: 302, headers: { Location: u.toString(), 'Cache-Control': 'no-store' }, body: '' };
}

// ── /oauth/token ────────────────────────────────────────────────────────────

const respostaTokens = (acesso, refresh) => ({
  status: 200,
  json: { access_token: acesso, token_type: 'Bearer', expires_in: ACESSO_S, refresh_token: refresh, scope: `${ESCOPO} offline_access` },
});

const pkceOk = (verificador, desafioGuardado) => /^[A-Za-z0-9._~-]{43,128}$/.test(String(verificador || ''))
  && iguais(createHash('sha256').update(verificador).digest('base64url'), desafioGuardado);

export async function trocarToken(req, corpo = {}, { env = process.env, fetchFn = fetch } = {}) {
  const origem = origemDe(req);
  if (!origem) return erroOAuth(400, 'invalid_request', 'host inválido');
  const cliente = await autenticarCliente(corpo, req.headers, { env, fetchFn }, origem);
  if (!cliente) return erroOAuth(401, 'invalid_client', 'cliente não reconhecido');
  const recurso = recursoDe(origem);
  if (corpo.resource && String(corpo.resource).replace(/\/$/, '') !== recurso) return erroOAuth(400, 'invalid_target', 'resource desconhecido');

  if (corpo.grant_type === 'authorization_code') {
    const agora = encodeURIComponent(agoraIso());
    // Usar o código é atômico: só uma troca vence, mesmo com duas juntas.
    const [c] = await sb(
      `acomp_oauth_codigo?codigo_hash=eq.${hash(corpo.code || '')}&usado=eq.false&expira_em=gt.${agora}&select=*`,
      { method: 'PATCH', prefer: 'return=representation', body: { usado: true } },
    );
    if (!c || c.client_id !== cliente.client_id || c.redirect_uri !== corpo.redirect_uri || c.recurso !== recurso) {
      return erroOAuth(400, 'invalid_grant', 'código inválido, vencido ou já usado');
    }
    if (!pkceOk(corpo.code_verifier, c.desafio)) return erroOAuth(400, 'invalid_grant', 'code_verifier não confere');
    const acesso = novoToken('eha'); const refresh = novoToken('ehr');
    await sb('acomp_oauth_conexao', {
      method: 'POST',
      body: {
        client_id: cliente.client_id, cliente_nome: cliente.nome, user_id: c.user_id, recurso, escopo: c.escopo,
        acesso_hash: hash(acesso), acesso_expira: emIso(ACESSO_S), refresh_hash: hash(refresh), refresh_expira: emIso(REFRESH_S),
        criado_em: agoraIso(),
      },
    });
    return respostaTokens(acesso, refresh);
  }

  if (corpo.grant_type === 'refresh_token') {
    const h = hash(corpo.refresh_token || '');
    let [c] = await sb(`acomp_oauth_conexao?select=*&refresh_hash=eq.${h}`);
    let repeticao = false;
    if (!c) {
      // Refresh já trocado, de novo. Até 1 min depois: o cliente repetiu
      // porque a resposta se perdeu — gira outra vez (o par que ele nunca
      // recebeu deixa de valer). Depois disso: alguém guardou uma cópia, e a
      // conexão cai inteira.
      const [velha] = await sb(`acomp_oauth_conexao?select=*&refresh_anterior_hash=eq.${h}`);
      if (!velha || velha.revogado_em) return erroOAuth(400, 'invalid_grant', 'refresh token inválido');
      if (Date.now() - Date.parse(velha.refresh_girado_em) > REUSO_TOLERADO_MS) {
        await sb(`acomp_oauth_conexao?id=eq.${velha.id}`, { method: 'PATCH', body: { revogado_em: agoraIso(), revogado_por: 'reuso de refresh token' } });
        return erroOAuth(400, 'invalid_grant', 'refresh token inválido');
      }
      c = velha; repeticao = true;
    }
    if (c.client_id !== cliente.client_id || c.revogado_em || Date.parse(c.refresh_expira) <= Date.now() || c.recurso !== recurso) {
      return erroOAuth(400, 'invalid_grant', 'refresh token inválido, vencido ou revogado');
    }
    const acesso = novoToken('eha'); const refresh = novoToken('ehr');
    const filtro = repeticao ? `refresh_anterior_hash=eq.${h}&refresh_hash=eq.${c.refresh_hash}` : `refresh_hash=eq.${h}`;
    const girou = await sb(`acomp_oauth_conexao?id=eq.${c.id}&${filtro}&select=id`, {
      method: 'PATCH', prefer: 'return=representation',
      body: {
        acesso_hash: hash(acesso), acesso_expira: emIso(ACESSO_S), refresh_hash: hash(refresh), refresh_expira: emIso(REFRESH_S),
        // Na repetição, o relógio da tolerância NÃO recomeça.
        ...(repeticao ? {} : { refresh_anterior_hash: h, refresh_girado_em: agoraIso() }),
      },
    });
    if (!girou?.length) return erroOAuth(400, 'invalid_grant', 'refresh token já usado');
    return respostaTokens(acesso, refresh);
  }

  return erroOAuth(400, 'unsupported_grant_type', 'use authorization_code ou refresh_token');
}

/** RFC 7009: sempre 200, exista ou não o token. */
export async function revogarToken(req, corpo = {}, opcoes = {}) {
  const origem = origemDe(req);
  if (!origem) return erroOAuth(400, 'invalid_request', 'host inválido');
  const cliente = await autenticarCliente(corpo, req.headers, opcoes, origem);
  if (!cliente) return erroOAuth(401, 'invalid_client', 'cliente não reconhecido');
  const h = hash(corpo.token || '');
  for (const coluna of ['acesso_hash', 'refresh_hash']) {
    await sb(`acomp_oauth_conexao?${coluna}=eq.${h}&client_id=eq.${encodeURIComponent(cliente.client_id)}&revogado_em=is.null`, {
      method: 'PATCH', body: { revogado_em: agoraIso(), revogado_por: 'cliente (revoke)' },
    });
  }
  return { status: 200, json: {} };
}

// ── o token nas chamadas do MCP ─────────────────────────────────────────────

/**
 * Token do cabeçalho → conexão + perfil. Confere: existe, não venceu, não foi
 * revogado, é deste MCP (resource) e o login ainda é administrador ativo.
 * @returns {{ conexao, perfil } | { erro }}
 */
export async function conexaoDoToken(authorization, origem) {
  const m = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(String(authorization || ''));
  if (!m) return { erro: null };   // sem token: 401 sem "error" (RFC 6750 §3.1)
  const [c] = await sb(`acomp_oauth_conexao?select=*&acesso_hash=eq.${hash(m[1])}`);
  if (!c || c.revogado_em || Date.parse(c.acesso_expira) <= Date.now() || c.recurso !== recursoDe(origem)) return { erro: 'invalid_token' };
  const [perfil] = await sb(`acomp_usuario?select=*&user_id=eq.${c.user_id}`);
  if (!perfil?.ativo || perfil.papel !== 'admin') return { erro: 'invalid_token' };
  if (!c.ultimo_uso || Date.now() - Date.parse(c.ultimo_uso) > 60_000) {
    await sb(`acomp_oauth_conexao?id=eq.${c.id}`, { method: 'PATCH', body: { ultimo_uso: agoraIso() } }).catch(() => {});
  }
  return { conexao: c, perfil };
}

// ── painel: listar e revogar ────────────────────────────────────────────────

export async function listarConexoes() {
  try {
    const agora = encodeURIComponent(agoraIso());
    const linhas = await sb(`acomp_oauth_conexao?select=id,cliente_nome,user_id,criado_em,ultimo_uso,refresh_expira&revogado_em=is.null&refresh_expira=gt.${agora}&order=criado_em.desc&limit=50`);
    const ids = [...new Set(linhas.map((l) => l.user_id))];
    const pessoas = ids.length ? await sb(`acomp_usuario?select=user_id,nome,usuario&user_id=in.(${ids.join(',')})`) : [];
    return {
      disponivel: true,
      conexoes: linhas.map(({ user_id, ...l }) => ({ ...l, autorizado_por: pessoas.find((p) => p.user_id === user_id)?.usuario || null })),
    };
  } catch (e) {
    if (tabelaAusente(e)) return { disponivel: false, aviso: SQL_GABRIEL, conexoes: [] };
    throw e;
  }
}

export async function revogarConexao(perfil, { id, todas = false } = {}) {
  if (!todas && !uuidOk(id)) throw new Recusa(400, 'conexão inválida');
  const filtro = todas ? 'revogado_em=is.null' : `id=eq.${id}&revogado_em=is.null`;
  const linhas = await sb(`acomp_oauth_conexao?${filtro}&select=id`, {
    method: 'PATCH', prefer: 'return=representation', body: { revogado_em: agoraIso(), revogado_por: perfil.usuario },
  });
  await auditar(contexto(perfil), 'gabriel_revogar', todas ? 'todas' : id, { detalhes: { conexoes: linhas.length } });
  return { ok: true, revogadas: linhas.length };
}
