/**
 * lib/google-agenda.mjs — Google Agenda pela API REST, com OAuth da conta
 * yamanaka@easyhouse.homes (decisão do Alan, 07/12/2026).
 *
 * Por que OAuth e não a conta de serviço do Drive: os calendários precisam
 * ficar na conta do Alan. A organização proíbe chave de conta de serviço e
 * delegação em todo o domínio daria acesso à agenda de todo mundo — então é
 * o fluxo OAuth de servidor, com acesso offline, feito uma vez pelo Alan.
 *
 * Escopo: calendar.app.created — o app só enxerga e mexe nos calendários que
 * ELE criou ("Easy House · Trabalho"…). O calendário principal do Alan e as
 * agendas da Lu ficam fora do alcance, por construção.
 *
 * O refresh token é guardado CIFRADO (AES-256-GCM) em acomp_google_conexao.
 * A chave de cifra vem de AGENDA_CHAVE_CIFRA (32 bytes em hex ou base64) ou,
 * se faltar, é derivada de SESSAO_SEGREDO / da service key — como o cookie do
 * painel. Trocar a chave invalida o token guardado: é só conectar de novo.
 *
 * Variáveis (Vercel):
 *   GOOGLE_AGENDA_CLIENT_ID      — cliente OAuth "Aplicativo da Web" (app Interno)
 *   GOOGLE_AGENDA_CLIENT_SECRET  — segredo do cliente (Sensitive na Vercel)
 *   GOOGLE_AGENDA_REDIRECT_URI   — opcional; padrão https://<host>/agenda-google/retorno
 *   AGENDA_CHAVE_CIFRA           — opcional (ver acima)
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const ESCOPO = 'https://www.googleapis.com/auth/calendar.app.created';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOGAR_URL = 'https://oauth2.googleapis.com/revoke';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const API = 'https://www.googleapis.com/calendar/v3';

export class ErroAgenda extends Error {
  /** motivo: 'autorizacao' (precisa reconectar), 'transitorio' (tentar de novo), 'outro' */
  constructor(status, mensagem, motivo = 'outro') { super(mensagem); this.status = status; this.motivo = motivo; }
}

// ── configuração ────────────────────────────────────────────────────────────

// Sem espaço nem quebra de linha: um colado com sobra vira invalid_client.
const idCliente = (env) => String(env.GOOGLE_AGENDA_CLIENT_ID || '').trim();
const segredoCliente = (env) => String(env.GOOGLE_AGENDA_CLIENT_SECRET || '').trim();

export function configurado(env = process.env) {
  return !!(idCliente(env) && segredoCliente(env));
}

export function uriRetorno(req, env = process.env) {
  const fixo = String(env.GOOGLE_AGENDA_REDIRECT_URI || '').trim();
  if (fixo) return fixo;
  const host = String(req?.headers?.host || 'easyhouse.homes');
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${local ? 'http' : 'https'}://${host}/agenda-google/retorno`;
}

// ── cifra do refresh token ─────────────────────────────────────────────────

function chaveCifra(env = process.env) {
  const crua = String(env.AGENDA_CHAVE_CIFRA || '').trim();
  if (crua) {
    const b = /^[0-9a-f]{64}$/i.test(crua) ? Buffer.from(crua, 'hex') : Buffer.from(crua, 'base64');
    if (b.length === 32) return b;
    throw new Error('AGENDA_CHAVE_CIFRA precisa ter 32 bytes (64 hex ou base64)');
  }
  const base = String(env.SESSAO_SEGREDO || '').length >= 32 ? env.SESSAO_SEGREDO : env.SUPABASE_SERVICE_KEY;
  if (!base) throw new Error('sem chave para cifrar o token da agenda');
  return createHash('sha256').update(`agenda-google-v1|${base}`).digest();
}

export function cifrar(texto, env = process.env) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', chaveCifra(env), iv);
  const corpo = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${corpo.toString('base64url')}`;
}

export function decifrar(cifrado, env = process.env) {
  const [v, iv, tag, corpo] = String(cifrado || '').split('.');
  if (v !== 'v1' || !iv || !tag || !corpo) throw new ErroAgenda(401, 'token da agenda ilegível — conecte de novo', 'autorizacao');
  try {
    const d = createDecipheriv('aes-256-gcm', chaveCifra(env), Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(corpo, 'base64url')), d.final()]).toString('utf8');
  } catch {
    throw new ErroAgenda(401, 'token da agenda ilegível — conecte de novo', 'autorizacao');
  }
}

// ── state do OAuth (amarrado a quem clicou, vale 10 min) ────────────────────

function chaveState(env = process.env) { return createHash('sha256').update(Buffer.concat([chaveCifra(env), Buffer.from('state')])).digest(); }

export function criarState(userId, destino, env = process.env, agoraMs = Date.now()) {
  const corpo = Buffer.from(JSON.stringify({ u: userId, d: destino, e: agoraMs + 600_000, n: randomBytes(8).toString('hex') })).toString('base64url');
  const ass = createHmac('sha256', chaveState(env)).update(corpo).digest('base64url');
  return `${corpo}.${ass}`;
}

export function lerState(state, userId, env = process.env, agoraMs = Date.now()) {
  const [corpo, ass] = String(state || '').split('.');
  if (!corpo || !ass) return null;
  const esperada = Buffer.from(createHmac('sha256', chaveState(env)).update(corpo).digest('base64url'));
  const recebida = Buffer.from(ass);
  if (esperada.length !== recebida.length || !timingSafeEqual(esperada, recebida)) return null;
  let d;
  try { d = JSON.parse(Buffer.from(corpo, 'base64url').toString()); } catch { return null; }
  if (d.u !== userId || !(d.e > agoraMs)) return null;
  return { destino: d.d };
}

// ── OAuth ───────────────────────────────────────────────────────────────────

export function urlAutorizacao({ state, redirectUri, contaSugerida, env = process.env }) {
  const q = new URLSearchParams({
    client_id: idCliente(env),
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: `openid email ${ESCOPO}`,
    access_type: 'offline',          // refresh token: sincroniza sem navegador aberto
    prompt: 'consent',               // garante o refresh token mesmo em reconexão
    include_granted_scopes: 'false',
    state,
  });
  if (contaSugerida) q.set('login_hint', contaSugerida);
  return `${AUTH_URL}?${q}`;
}

async function postForm(fetchFn, url, campos) {
  const r = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(campos) });
  let dados = null;
  try { dados = await r.json(); } catch { /* corpo vazio */ }
  return { ok: r.ok, status: r.status, dados };
}

/** Troca o code pelo refresh token e descobre de que conta ele é. */
export async function trocarCodigo({ code, redirectUri, env = process.env, fetchFn = fetch }) {
  const r = await postForm(fetchFn, TOKEN_URL, {
    code, client_id: idCliente(env), client_secret: segredoCliente(env),
    redirect_uri: redirectUri, grant_type: 'authorization_code',
  });
  if (!r.ok) {
    // error_description do Google ("Unauthorized", "The OAuth client was not
    // found."…) não tem segredo e diz se o problema é a chave ou o cliente.
    const desc = String(r.dados?.error_description || '').slice(0, 80);
    throw new ErroAgenda(r.status, `Google recusou a autorização (${r.dados?.error || r.status}${desc ? `: ${desc}` : ''})`, 'autorizacao');
  }
  const { refresh_token: refresh, access_token: acesso, scope = '' } = r.dados || {};
  if (!refresh) throw new ErroAgenda(400, 'o Google não devolveu acesso offline — remova o app em myaccount.google.com/permissions e conecte de novo', 'autorizacao');
  if (!scope.split(' ').includes(ESCOPO)) throw new ErroAgenda(400, 'a permissão de agenda não foi concedida', 'autorizacao');
  const u = await fetchFn(USERINFO_URL, { headers: { Authorization: `Bearer ${acesso}` } });
  const info = u.ok ? await u.json() : {};
  return { refresh, acesso, email: String(info.email || '').toLowerCase() };
}

const cacheAcesso = new Map();   // refresh → { token, expira }
export function esquecerAcesso() { cacheAcesso.clear(); }

export async function tokenDeAcesso(refresh, { env = process.env, fetchFn = fetch, agoraMs = Date.now() } = {}) {
  const c = cacheAcesso.get(refresh);
  if (c && c.expira - 60_000 > agoraMs) return c.token;
  const r = await postForm(fetchFn, TOKEN_URL, {
    client_id: idCliente(env), client_secret: segredoCliente(env),
    refresh_token: refresh, grant_type: 'refresh_token',
  });
  if (!r.ok) {
    // invalid_grant = revogado, senha trocada, conta desativada: não insistir.
    const terminal = r.status === 400 || r.status === 401;
    throw new ErroAgenda(r.status, terminal ? 'a autorização do Google foi revogada ou expirou — conecte de novo' : 'Google indisponível',
      terminal ? 'autorizacao' : 'transitorio');
  }
  cacheAcesso.set(refresh, { token: r.dados.access_token, expira: agoraMs + (r.dados.expires_in || 3600) * 1000 });
  return r.dados.access_token;
}

export async function revogar(refresh, { fetchFn = fetch } = {}) {
  await postForm(fetchFn, REVOGAR_URL, { token: refresh }).catch(() => {});
  cacheAcesso.delete(refresh);
}

// ── Calendar API ────────────────────────────────────────────────────────────

async function api(fetchFn, token, metodo, caminho, corpo) {
  const r = await fetchFn(`${API}${caminho}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${token}`, ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  let dados = null;
  if (r.status !== 204) { try { dados = await r.json(); } catch { /* vazio */ } }
  if (r.ok) return { status: r.status, dados };
  const motivo = r.status === 401 ? 'autorizacao' : (r.status === 429 || r.status >= 500 || (r.status === 403 && /rate|quota/i.test(JSON.stringify(dados || {})))) ? 'transitorio' : 'outro';
  throw new ErroAgenda(r.status, `Google Agenda ${r.status}: ${dados?.error?.message || ''}`.trim(), motivo);
}

/** Cria um calendário secundário (nunca o principal). */
export async function criarCalendario(token, nome, { fetchFn = fetch } = {}) {
  const { dados } = await api(fetchFn, token, 'POST', '/calendars', { summary: nome, timeZone: 'Asia/Tokyo', description: 'Espelho da agenda do painel easyhouse.homes/acompanhamento. Edite pelo painel: mudanças feitas aqui são sobrescritas.' });
  return dados.id;
}

/** O calendário ainda existe e é nosso? */
export async function calendarioVivo(token, id, { fetchFn = fetch } = {}) {
  try { await api(fetchFn, token, 'GET', `/calendars/${encodeURIComponent(id)}`); return true; }
  catch (e) { if (e.status === 404 || e.status === 403) return false; throw e; }
}

/**
 * Cria ou atualiza com o MESMO id. Um timeout depois de criar não duplica:
 * a 2ª tentativa recebe 409 e vira atualização.
 */
export async function gravarEvento(token, calendarioId, corpo, { fetchFn = fetch, novo = false } = {}) {
  const cal = encodeURIComponent(calendarioId);
  // Novo (nunca mandado): vai direto ao POST — uma chamada em vez de duas.
  // A primeira carga são dezenas de eventos e o tempo da função é curto.
  if (!novo) {
    try {
      await api(fetchFn, token, 'PUT', `/calendars/${cal}/events/${corpo.id}?sendUpdates=none`, corpo);
      return 'atualizado';
    } catch (e) {
      if (e.status !== 404 && e.status !== 410) throw e;   // 410: apagado há tempo
    }
  }
  try {
    await api(fetchFn, token, 'POST', `/calendars/${cal}/events?sendUpdates=none`, corpo);
    return 'criado';
  } catch (e) {
    if (e.status !== 409) throw e;
    // 409: já existe (criado numa tentativa que pareceu falhar, ou apagado e
    // na lixeira). PUT com status confirmed traz de volta.
    await api(fetchFn, token, 'PUT', `/calendars/${cal}/events/${corpo.id}?sendUpdates=none`, { ...corpo, status: 'confirmed' });
    return 'atualizado';
  }
}

/** Remove só o evento com esse id. Já não existir conta como sucesso. */
export async function removerEvento(token, calendarioId, eventoId, { fetchFn = fetch } = {}) {
  try {
    await api(fetchFn, token, 'DELETE', `/calendars/${encodeURIComponent(calendarioId)}/events/${eventoId}?sendUpdates=none`);
  } catch (e) {
    if (e.status !== 404 && e.status !== 410) throw e;
  }
}
