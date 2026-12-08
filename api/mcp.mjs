/**
 * api/mcp.mjs — o Gabriel (ChatGPT) falando com o painel.
 *
 * A 12ª e última função do plano Hobby da Vercel: tudo do Gabriel passa por
 * aqui, roteado por ?rota= (vercel.json → rewrites):
 *
 *   /mcp                                         → servidor MCP (lib/gabriel-mcp.mjs)
 *   /.well-known/oauth-protected-resource[/mcp]  → metadados do recurso (RFC 9728)
 *   /.well-known/oauth-authorization-server      → metadados do OAuth (RFC 8414)
 *   /oauth/authorize | token | register | revoke → OAuth (lib/gabriel-oauth.mjs)
 *
 * Sem token válido, o /mcp responde 401 com o endereço dos metadados: é assim
 * que o ChatGPT descobre onde fazer o login.
 */

import {
  origemDe, metadadosRecurso, metadadosAutorizacao, desafio, registrar, autorizar, trocarToken, revogarToken,
  conexaoDoToken, SQL_GABRIEL,
} from '../lib/gabriel-oauth.mjs';
import { processarMensagem } from '../lib/gabriel-mcp.mjs';
import { tabelaAusente } from '../lib/servico-base.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
  'Access-Control-Max-Age': '600',
};

function enviar(res, status, corpo, cabecalhos = {}) {
  for (const [k, v] of Object.entries(cabecalhos)) res.setHeader(k, v);
  if (corpo === undefined || corpo === '') return res.status(status).end();
  if (typeof corpo === 'string') return res.status(status).send(corpo);
  return res.status(status).json(corpo);
}

/** Corpo da requisição: JSON ou formulário, já lido pela Vercel. JSON quebrado → null. */
function lerCorpo(req) {
  try {
    const b = req.body;
    if (b && typeof b === 'object') return b;
    if (typeof b === 'string' && b) {
      const tipo = String(req.headers['content-type'] || '');
      if (tipo.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(b));
      return JSON.parse(b);
    }
    return {};
  } catch { return null; }
}

async function mcp(req, res, origem) {
  // Token primeiro, em qualquer método: o 401 é o que leva o cliente ao login.
  const quem = await conexaoDoToken(req.headers.authorization, origem);
  if (!quem.perfil) {
    return enviar(res, 401, { erro: 'autorização necessária' }, { 'WWW-Authenticate': desafio(origem, quem.erro) });
  }
  // Sem sessão e sem fluxo SSE: cada POST é completo.
  if (req.method !== 'POST') return enviar(res, 405, { erro: 'use POST' }, { Allow: 'POST' });

  const corpo = lerCorpo(req);
  if (corpo === null) return enviar(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } });
  const lote = Array.isArray(corpo);
  const mensagens = lote ? corpo : [corpo];
  if (!mensagens.length || mensagens.length > 20) {
    return enviar(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'requisição vazia ou grande demais' } });
  }
  const respostas = [];
  for (const m of mensagens) {
    const r = await processarMensagem(m, quem);
    if (r) respostas.push(r);
  }
  if (!respostas.length) return enviar(res, 202, '');   // só notificações
  return enviar(res, 200, lote ? respostas : respostas[0]);
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const rota = url.searchParams.get('rota') || 'mcp';
  const query = Object.fromEntries(url.searchParams);
  delete query.rota;

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  // A tela de login (authorize) é para o navegador: sem CORS. O resto é API.
  if (rota !== 'authorize') for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  if (req.method === 'OPTIONS') return enviar(res, 204, '');

  const origem = origemDe(req);
  if (!origem) return enviar(res, 400, { erro: 'host desconhecido' });

  try {
    switch (rota) {
      case 'prm':
        return enviar(res, 200, metadadosRecurso(origem));
      case 'as':
        return enviar(res, 200, metadadosAutorizacao(origem));
      case 'register': {
        if (req.method !== 'POST') return enviar(res, 405, { error: 'invalid_request' }, { Allow: 'POST' });
        const r = await registrar(lerCorpo(req) || {});
        return enviar(res, r.status, r.json);
      }
      case 'token': {
        if (req.method !== 'POST') return enviar(res, 405, { error: 'invalid_request' }, { Allow: 'POST' });
        const r = await trocarToken(req, lerCorpo(req) || {});
        return enviar(res, r.status, r.json, { Pragma: 'no-cache' });
      }
      case 'revoke': {
        if (req.method !== 'POST') return enviar(res, 405, { error: 'invalid_request' }, { Allow: 'POST' });
        const r = await revogarToken(req, lerCorpo(req) || {});
        return enviar(res, r.status, r.json);
      }
      case 'authorize': {
        if (req.method !== 'GET' && req.method !== 'POST') return enviar(res, 405, '', { Allow: 'GET, POST' });
        const r = await autorizar(req, { query, corpo: req.method === 'POST' ? lerCorpo(req) || {} : {} });
        return enviar(res, r.status, r.body, r.headers);
      }
      case 'mcp':
        return await mcp(req, res, origem);
      default:
        return enviar(res, 404, { erro: 'rota desconhecida' });
    }
  } catch (e) {
    if (tabelaAusente(e)) return enviar(res, 503, { error: 'temporarily_unavailable', error_description: SQL_GABRIEL });
    console.error('[mcp]', rota, e);
    return enviar(res, 500, { error: 'server_error', error_description: 'falha interna' });
  }
}
