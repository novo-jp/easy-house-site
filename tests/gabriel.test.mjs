/**
 * Gabriel (ChatGPT → painel): OAuth + MCP (api/mcp.mjs, lib/gabriel-*.mjs).
 * Rodar: node --test tests/
 *
 * Contra o Supabase em memória. Segura:
 *   - descoberta: 401 com resource_metadata; metadados com issuer, PKCE S256,
 *     CIMD e iss na resposta;
 *   - login: só administrador autoriza; formulário com marca (CSRF);
 *     redirecionamento só para hosts permitidos; código de uso único + PKCE;
 *   - refresh girando, repetição tolerada por 1 min, reuso derruba a conexão;
 *   - revogar no painel corta o acesso na hora; rebaixar o login também;
 *   - as ferramentas leem e gravam pela camada de serviço, em qualquer
 *     processo (inclusive de outro corretor), com auditoria.
 */

import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, generateKeyPairSync, sign as assinar } from 'node:crypto';
import { criarSupabaseFalso } from './apoio/supabase-falso.mjs';

const BASE = 'http://supabase.falso';
process.env.SUPABASE_URL = BASE;
process.env.SUPABASE_SERVICE_KEY = 'chave-de-teste-que-nao-abre-nada-0123456789';
process.env.GABRIEL_REDIRECT_HOSTS = 'chatgpt.com';
delete process.env.SESSAO_SEGREDO;
delete process.env.GABRIEL_CIMD_HOSTS;

const HOST = 'localhost:3000';
const ORIGEM = `http://${HOST}`;
const RETORNO = 'https://chatgpt.com/connector_platform_oauth_redirect';
const SENHA = 'senha-de-teste-123';

const U = {
  admin: '00000000-0000-4000-8000-000000000001',
  alan: '00000000-0000-4000-8000-000000000002',
  lu: '00000000-0000-4000-8000-000000000003',
};
const PERFIS = [
  { user_id: U.admin, usuario: 'teste-admin', nome: 'Admin Teste', papel: 'admin', ativo: true },
  { user_id: U.alan, usuario: 'teste-alan', nome: 'Alan Teste', papel: 'corretor', ativo: true },
  { user_id: U.lu, usuario: 'teste-lu', nome: 'Lu Teste', papel: 'corretor', ativo: true },
];

let falso; let mcpHandler; let painelHandler; let emitirCookie; let OAuth;
const T = () => falso.db.tabelas;

function novoBanco() {
  const contas = Object.fromEntries(PERFIS.map((p) => [p.user_id, { id: p.user_id, email: `${p.usuario}@acompanhamento.easyhouse.homes`, senha: SENHA }]));
  falso = criarSupabaseFalso({
    tabelas: { acomp_usuario: PERFIS.map((p) => ({ ...p, whatsapp: null, ultimo_acesso: null })) },
    contas,
  });
  globalThis.fetch = falso.comoFetch(BASE);
}

/** Chama api/mcp.mjs como a Vercel chamaria depois do rewrite. */
async function chamar(rota, { method = 'GET', query = {}, body, headers = {}, host = HOST } = {}) {
  const qs = new URLSearchParams({ rota, ...query }).toString();
  const req = { method, url: `/api/mcp?${qs}`, headers: { host, ...headers }, body };
  const res = {
    codigo: 200, cab: {}, corpo: undefined,
    setHeader(k, v) { this.cab[k.toLowerCase()] = v; },
    status(c) { this.codigo = c; return this; },
    json(o) { this.corpo = o; return this; },
    send(s) { this.corpo = s; return this; },
    end() { return this; },
  };
  await mcpHandler(req, res);
  return res;
}

const pkce = () => {
  const verificador = randomBytes(32).toString('base64url');
  return { verificador, desafio: createHash('sha256').update(verificador).digest('base64url') };
};

async function registrarCliente() {
  const r = await chamar('register', { method: 'POST', body: { client_name: 'ChatGPT', redirect_uris: [RETORNO], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] } });
  assert.equal(r.codigo, 201, JSON.stringify(r.corpo));
  return r.corpo.client_id;
}

const pedido = (clientId, desafio, extra = {}) => ({
  response_type: 'code', client_id: clientId, redirect_uri: RETORNO, state: 'estado-xyz',
  code_challenge: desafio, code_challenge_method: 'S256', resource: `${ORIGEM}/mcp`, scope: 'painel', ...extra,
});

const marcaDe = (html) => /name="marca" value="([^"]+)"/.exec(html)?.[1];

/** Login + consentimento como o navegador faria. Devolve o código. */
async function autorizarComo(usuario, clientId, desafio) {
  const query = pedido(clientId, desafio);
  const login = await chamar('authorize', { method: 'POST', query, body: { acao: 'entrar', usuario, senha: SENHA } });
  if (login.codigo !== 200) return { login };
  const cookie = String(login.cab['set-cookie']).split(';')[0];
  const marca = marcaDe(login.corpo);
  const r = await chamar('authorize', { method: 'POST', query, body: { acao: 'autorizar', marca }, headers: { cookie } });
  const loc = new URL(r.cab.location);
  return { login, r, loc, codigo: loc.searchParams.get('code'), cookie };
}

async function conectar(usuario = 'teste-admin') {
  const clientId = await registrarCliente();
  const { verificador, desafio } = pkce();
  const { codigo } = await autorizarComo(usuario, clientId, desafio);
  const t = await chamar('token', { method: 'POST', body: { grant_type: 'authorization_code', code: codigo, redirect_uri: RETORNO, client_id: clientId, code_verifier: verificador, resource: `${ORIGEM}/mcp` } });
  assert.equal(t.codigo, 200, JSON.stringify(t.corpo));
  return { clientId, ...t.corpo };
}

let seq = 0;
async function rpc(token, method, params, { host } = {}) {
  seq += 1;
  const r = await chamar('mcp', { method: 'POST', host, body: { jsonrpc: '2.0', id: seq, method, params }, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  return r;
}
async function ferramenta(token, name, args = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  assert.equal(r.codigo, 200);
  assert.ok(r.corpo.result, JSON.stringify(r.corpo));
  return r.corpo.result;
}

before(async () => {
  novoBanco();
  mcpHandler = (await import('../api/mcp.mjs')).default;
  painelHandler = (await import('../api/painel.mjs')).default;
  ({ emitirCookie } = await import('../lib/painel-sessao.mjs'));
  OAuth = await import('../lib/gabriel-oauth.mjs');
});
beforeEach(() => novoBanco());

describe('descoberta', () => {
  test('/mcp sem token: 401 apontando para os metadados', async () => {
    const r = await chamar('mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
    assert.equal(r.codigo, 401);
    assert.match(r.cab['www-authenticate'], new RegExp(`resource_metadata="${ORIGEM}/.well-known/oauth-protected-resource"`));
    assert.doesNotMatch(r.cab['www-authenticate'], /error=/);
    const ruim = await chamar('mcp', { method: 'POST', body: {}, headers: { authorization: 'Bearer eha_inventado' } });
    assert.equal(ruim.codigo, 401);
    assert.match(ruim.cab['www-authenticate'], /error="invalid_token"/);
  });

  test('metadados do recurso e do servidor de autorização', async () => {
    const prm = (await chamar('prm')).corpo;
    assert.equal(prm.resource, `${ORIGEM}/mcp`);
    assert.deepEqual(prm.authorization_servers, [ORIGEM]);
    const as = (await chamar('as')).corpo;
    assert.equal(as.issuer, ORIGEM);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    assert.equal(as.client_id_metadata_document_supported, true);
    assert.equal(as.authorization_response_iss_parameter_supported, true);
    assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
    assert.equal(as.registration_endpoint, `${ORIGEM}/oauth/register`);
  });

  test('produção: issuer é sempre https://easyhouse.homes (com ou sem www); host estranho é recusado', async () => {
    assert.equal((await chamar('as', { host: 'www.easyhouse.homes' })).corpo.issuer, 'https://easyhouse.homes');
    assert.equal((await chamar('prm', { host: 'easyhouse.homes' })).corpo.resource, 'https://easyhouse.homes/mcp');
    assert.equal((await chamar('as', { host: 'atacante.example' })).codigo, 400);
  });
});

describe('registro e autorização', () => {
  test('registro só aceita retorno em host permitido', async () => {
    const r = await chamar('register', { method: 'POST', body: { redirect_uris: ['https://atacante.example/cb'], token_endpoint_auth_method: 'none' } });
    assert.equal(r.codigo, 400);
    assert.equal(r.corpo.error, 'invalid_redirect_uri');
    const http = await chamar('register', { method: 'POST', body: { redirect_uris: ['http://chatgpt.com/cb'], token_endpoint_auth_method: 'none' } });
    assert.equal(http.codigo, 400);
    assert.equal(T().acomp_oauth_cliente.length, 0);
  });

  test('retorno diferente do registrado: erro na tela, sem redirecionar', async () => {
    const clientId = await registrarCliente();
    const r = await chamar('authorize', { query: pedido(clientId, pkce().desafio, { redirect_uri: 'https://chatgpt.com/outro' }) });
    assert.equal(r.codigo, 400);
    assert.equal(r.cab.location, undefined);
  });

  test('sem PKCE S256: volta ao cliente com erro e iss', async () => {
    const clientId = await registrarCliente();
    const r = await chamar('authorize', { query: pedido(clientId, 'curto', { code_challenge_method: 'plain' }) });
    assert.equal(r.codigo, 302);
    const loc = new URL(r.cab.location);
    assert.equal(loc.searchParams.get('error'), 'invalid_request');
    assert.equal(loc.searchParams.get('iss'), ORIGEM);
    assert.equal(loc.searchParams.get('state'), 'estado-xyz');
  });

  test('tela de login sem iframe; senha errada não autoriza', async () => {
    const clientId = await registrarCliente();
    const { desafio } = pkce();
    const g = await chamar('authorize', { query: pedido(clientId, desafio) });
    assert.equal(g.codigo, 200);
    assert.match(g.corpo, /name="senha"/);
    assert.match(g.cab['content-security-policy'], /frame-ancestors 'none'/);
    assert.match(g.cab['content-security-policy'], /form-action 'self' https:\/\/chatgpt\.com/);
    const r = await chamar('authorize', { method: 'POST', query: pedido(clientId, desafio), body: { acao: 'entrar', usuario: 'teste-admin', senha: 'errada' } });
    assert.match(r.corpo, /incorretos/);
    assert.equal(T().acomp_oauth_codigo.length, 0);
  });

  test('corretor não autoriza; administrador sim (com state e iss)', async () => {
    const clientId = await registrarCliente();
    const { desafio } = pkce();
    const corretor = await autorizarComo('teste-alan', clientId, desafio);
    assert.equal(corretor.login.codigo, 403);
    assert.equal(T().acomp_oauth_codigo.length, 0);
    const adm = await autorizarComo('teste-admin', clientId, desafio);
    assert.equal(adm.r.codigo, 302);
    assert.equal(adm.loc.origin + adm.loc.pathname, RETORNO);
    assert.ok(adm.codigo);
    assert.equal(adm.loc.searchParams.get('state'), 'estado-xyz');
    assert.equal(adm.loc.searchParams.get('iss'), ORIGEM);
    assert.ok(T().acomp_auditoria.some((a) => a.operacao === 'gabriel_autorizar' && a.ator === 'teste-admin'));
  });

  test('autorizar sem a marca do formulário (CSRF) não gera código; negar volta com access_denied', async () => {
    const clientId = await registrarCliente();
    const { desafio } = pkce();
    const query = pedido(clientId, desafio);
    const cookie = emitirCookie({ headers: { host: HOST } }, U.admin).split(';')[0];
    const forjado = await chamar('authorize', { method: 'POST', query, body: { acao: 'autorizar', marca: 'inventada' }, headers: { cookie } });
    assert.equal(forjado.codigo, 200);
    assert.equal(T().acomp_oauth_codigo.length, 0);
    const negado = await chamar('authorize', { method: 'POST', query, body: { acao: 'negar' }, headers: { cookie } });
    assert.equal(new URL(negado.cab.location).searchParams.get('error'), 'access_denied');
  });
});

describe('tokens', () => {
  test('código: uso único, preso ao PKCE e ao retorno', async () => {
    const clientId = await registrarCliente();
    const { verificador, desafio } = pkce();
    const { codigo } = await autorizarComo('teste-admin', clientId, desafio);
    const base = { grant_type: 'authorization_code', code: codigo, redirect_uri: RETORNO, client_id: clientId };
    const errado = await chamar('token', { method: 'POST', body: { ...base, code_verifier: pkce().verificador } });
    assert.equal(errado.corpo.error, 'invalid_grant');
    // o código queimou na tentativa errada: nem o verificador certo usa mais
    const depois = await chamar('token', { method: 'POST', body: { ...base, code_verifier: verificador } });
    assert.equal(depois.corpo.error, 'invalid_grant');
  });

  test('tokens não ficam no banco, só o hash', async () => {
    const t = await conectar();
    assert.match(t.access_token, /^eha_/);
    assert.equal(t.token_type, 'Bearer');
    assert.equal(t.expires_in, 3600);
    const banco = JSON.stringify(T().acomp_oauth_conexao);
    assert.ok(!banco.includes(t.access_token) && !banco.includes(t.refresh_token));
  });

  test('refresh gira; repetição em 1 min é tolerada; reuso depois disso derruba a conexão', async () => {
    const t = await conectar();
    const girar = (rt) => chamar('token', { method: 'POST', body: { grant_type: 'refresh_token', refresh_token: rt, client_id: t.clientId } });
    const r1 = await girar(t.refresh_token);
    assert.equal(r1.codigo, 200);
    assert.notEqual(r1.corpo.refresh_token, t.refresh_token);
    assert.equal((await rpc(t.access_token, 'ping')).codigo, 401);     // acesso antigo morreu
    assert.equal((await rpc(r1.corpo.access_token, 'ping')).codigo, 200);
    // o cliente repetiu (a resposta se perdeu): ganha um par novo, o anterior deixa de valer
    const r2 = await girar(t.refresh_token);
    assert.equal(r2.codigo, 200);
    assert.equal((await rpc(r1.corpo.access_token, 'ping')).codigo, 401);
    assert.equal((await rpc(r2.corpo.access_token, 'ping')).codigo, 200);
    // muito depois, o refresh velho aparece de novo: alguém tem uma cópia
    T().acomp_oauth_conexao[0].refresh_girado_em = new Date(Date.now() - 5 * 60_000).toISOString();
    assert.equal((await girar(t.refresh_token)).corpo.error, 'invalid_grant');
    assert.ok(T().acomp_oauth_conexao[0].revogado_em);
    assert.equal((await rpc(r2.corpo.access_token, 'ping')).codigo, 401);
    assert.equal((await girar(r2.corpo.refresh_token)).corpo.error, 'invalid_grant');
  });

  test('revogar no painel corta na hora; rebaixar o login também', async () => {
    const t = await conectar();
    assert.equal((await rpc(t.access_token, 'ping')).codigo, 200);
    const cookie = emitirCookie({ headers: { host: HOST } }, U.admin).split(';')[0];
    const painel = async (acao, dados = {}, method = 'POST') => {
      const req = {
        method, url: `/api/painel${method === 'GET' ? `?acao=${acao}` : ''}`,
        headers: { host: HOST, cookie, 'content-type': 'application/json', 'x-painel': '1' },
        body: method === 'POST' ? { acao, ...dados } : undefined,
      };
      const res = { codigo: 200, corpo: null, setHeader() {}, status(c) { this.codigo = c; return this; }, json(o) { this.corpo = o; return this; } };
      await painelHandler(req, res);
      return { status: res.codigo, ...res.corpo };
    };
    const lista = await painel('gabriel_conexoes', {}, 'GET');
    assert.equal(lista.status, 200);
    assert.equal(lista.mcp, `${ORIGEM}/mcp`);
    assert.equal(lista.conexoes.length, 1);
    assert.equal(lista.conexoes[0].autorizado_por, 'teste-admin');
    assert.ok(!JSON.stringify(lista).includes('hash'));
    const r = await painel('gabriel_revogar', { id: lista.conexoes[0].id });
    assert.equal(r.revogadas, 1);
    assert.equal((await rpc(t.access_token, 'ping')).codigo, 401);
    assert.equal((await painel('gabriel_conexoes', {}, 'GET')).conexoes.length, 0);

    const t2 = await conectar();
    T().acomp_usuario.find((p) => p.user_id === U.admin).papel = 'corretor';
    assert.equal((await rpc(t2.access_token, 'ping')).codigo, 401);
  });

  test('token de um endereço não vale em outro (resource)', async () => {
    const t = await conectar();
    assert.equal((await rpc(t.access_token, 'ping', {}, { host: '127.0.0.1:3000' })).codigo, 401);
  });

  test('CIMD: só busca documento em host permitido e confere client_id e retorno', async () => {
    let buscas = 0;
    const doc = { client_id: 'https://chatgpt.com/oauth/client.json', client_name: 'ChatGPT', redirect_uris: [RETORNO] };
    const fetchFn = async () => { buscas += 1; return { ok: true, text: async () => JSON.stringify(doc) }; };
    assert.equal(await OAuth.carregarCliente('https://atacante.example/client.json', { fetchFn }), null);
    assert.equal(buscas, 0);
    const c = await OAuth.carregarCliente(doc.client_id, { fetchFn });
    assert.deepEqual(c.redirect_uris, [RETORNO]);
    await OAuth.carregarCliente(doc.client_id, { fetchFn });
    assert.equal(buscas, 1);   // cache de 1 h
    const outro = { ...doc, client_id: 'https://chatgpt.com/outro.json' };
    assert.equal(await OAuth.carregarCliente('https://chatgpt.com/mentira.json', { fetchFn: async () => ({ ok: true, text: async () => JSON.stringify(outro) }) }), null);
  });
});

describe('MCP: protocolo', () => {
  test('initialize, notificação, ping, método desconhecido', async () => {
    const t = await conectar();
    const ini = await rpc(t.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } });
    assert.equal(ini.corpo.result.protocolVersion, '2025-06-18');
    assert.ok(ini.corpo.result.capabilities.tools);
    assert.match(ini.corpo.result.instructions, /JST/);
    const velho = await rpc(t.access_token, 'initialize', { protocolVersion: '2024-01-01' });
    assert.equal(velho.corpo.result.protocolVersion, '2026-07-28');
    const n = await chamar('mcp', { method: 'POST', body: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { authorization: `Bearer ${t.access_token}` } });
    assert.equal(n.codigo, 202);
    assert.deepEqual((await rpc(t.access_token, 'ping')).corpo.result, {});
    assert.equal((await rpc(t.access_token, 'resources/list')).corpo.error.code, -32601);
    assert.equal((await rpc(t.access_token, 'tools/call', { name: 'apagar_tudo' })).corpo.error.code, -32602);
  });

  test('tools/list: leituras marcadas como só-leitura, cancelar como destrutiva', async () => {
    const t = await conectar();
    const { tools } = (await rpc(t.access_token, 'tools/list')).corpo.result;
    const nomes = tools.map((x) => x.name);
    for (const n of ['diagnostico_conexao', 'buscar_processos', 'consultar_processo', 'listar_agenda', 'verificar_conflitos',
      'criar_processo', 'editar_processo', 'atualizar_etapa', 'criar_compromisso', 'remarcar_compromisso', 'cancelar_compromisso']) {
      assert.ok(nomes.includes(n), n);
    }
    const por = Object.fromEntries(tools.map((x) => [x.name, x]));
    assert.equal(por.buscar_processos.annotations.readOnlyHint, true);
    assert.equal(por.criar_processo.annotations.readOnlyHint, false);
    assert.equal(por.cancelar_compromisso.annotations.destructiveHint, true);
    assert.ok(tools.every((x) => x.annotations.openWorldHint === false && x.inputSchema.type === 'object'));
  });

  test('argumentos errados voltam como erro da ferramenta, sem gravar', async () => {
    const t = await conectar();
    const r = await ferramenta(t.access_token, 'criar_processo', { cliente_nome: 'X', banco: 'banco-falso', chave_idempotencia: 'abc-12345' });
    assert.equal(r.isError, true);
    const r2 = await ferramenta(t.access_token, 'criar_processo', { cliente_nome: 'X', banco: 'rokin', chave_idempotencia: 'abc-12345', extra: 1 });
    assert.equal(r2.isError, true);
    assert.equal(T().acomp_processo.length, 0);
  });
});

describe('MCP: leitura e escrita de ponta a ponta (processo fictício)', () => {
  test('cria no nome do Alan, lê, marca etapa, mexe em compromissos e no cadastro — tudo auditado', async () => {
    const t = await conectar();
    const tk = t.access_token;

    const diag = (await ferramenta(tk, 'diagnostico_conexao')).structuredContent;
    assert.equal(diag.em_nome_de.usuario, 'teste-admin');
    assert.equal(diag.todos_os_processos, true);
    assert.ok(diag.equipe.some((p) => p.usuario === 'teste-alan'));

    const criado = (await ferramenta(tk, 'criar_processo', { cliente_nome: 'TESTE GABRIEL', banco: 'rokin', corretor: 'teste-alan', chave_idempotencia: 'teste-gabriel-0001' })).structuredContent;
    assert.ok(criado.ok);
    const repetido = (await ferramenta(tk, 'criar_processo', { cliente_nome: 'TESTE GABRIEL', banco: 'rokin', corretor: 'teste-alan', chave_idempotencia: 'teste-gabriel-0001' })).structuredContent;
    assert.equal(repetido.processo_id, criado.processo_id);
    assert.equal(T().acomp_processo.length, 1);
    assert.equal(T().acomp_processo[0].corretor_id, U.alan);

    const busca = (await ferramenta(tk, 'buscar_processos', { texto: 'teste gabriel' })).structuredContent;
    assert.equal(busca.total, 1);
    assert.equal(busca.processos[0].corretor, 'teste-alan');

    let p = (await ferramenta(tk, 'consultar_processo', { processo_id: criado.processo_id })).structuredContent;
    assert.ok(p.etapas.some((e) => e.chave === 'vistoria'));
    assert.equal(p.etapa_atual, 'Escolher sua casa');

    // etapa por chave, horário do Japão
    let r = (await ferramenta(tk, 'atualizar_etapa', { processo_id: criado.processo_id, etapa: 'vistoria', acao: 'marcar_data', data: '2026-12-20T10:00', versao: p.processo.versao })).structuredContent;
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(T().acomp_etapa.find((e) => e.processo_id === criado.processo_id && e.chave === 'vistoria').data_prevista, '2026-12-20T01:00:00.000Z');
    assert.match(r.google_agenda, /não conectado/);
    // versão velha: recusa
    const velha = await ferramenta(tk, 'atualizar_etapa', { processo_id: criado.processo_id, etapa: 'vistoria', acao: 'concluir', versao: p.processo.versao });
    assert.equal(velha.isError, true);
    assert.equal(velha.structuredContent.status, 409);
    r = (await ferramenta(tk, 'atualizar_etapa', { processo_id: criado.processo_id, etapa: 'escolher_casa', acao: 'concluir' })).structuredContent;
    assert.ok(r.ok);

    // compromisso do processo: cria (dia inteiro), remarca, cancela
    const c = (await ferramenta(tk, 'criar_compromisso', { processo_id: criado.processo_id, titulo: 'Reunião no banco', data: '2026-12-18', chave_idempotencia: 'teste-gabriel-0002' })).structuredContent;
    assert.equal(c.compromisso.data, '2026-12-17T15:00:00.000Z');
    assert.equal(c.compromisso.criado_por, 'Gabriel (Admin Teste)');
    const conflitos = (await ferramenta(tk, 'verificar_conflitos', { inicio: '2026-12-20T10:30' })).structuredContent;
    assert.equal(conflitos.livre, false);
    const rm = (await ferramenta(tk, 'remarcar_compromisso', { processo_id: criado.processo_id, compromisso_id: c.compromisso.id, nova_data: '2026-12-19T14:00' })).structuredContent;
    assert.equal(rm.compromisso.data, '2026-12-19T05:00:00.000Z');
    const agenda = (await ferramenta(tk, 'listar_agenda', { de: '2026-12-15', ate: '2026-12-31' })).structuredContent;
    assert.ok(agenda.itens.some((i) => i.tipo === 'compromisso' && i.id === c.compromisso.id));
    assert.ok(agenda.itens.some((i) => i.tipo === 'etapa' && i.etapa === 'vistoria'));
    await ferramenta(tk, 'cancelar_compromisso', { processo_id: criado.processo_id, compromisso_id: c.compromisso.id });
    p = (await ferramenta(tk, 'consultar_processo', { processo_id: criado.processo_id })).structuredContent;
    assert.equal(p.compromissos.length, 0);

    // agenda da equipe, de outra pessoa
    const eq = (await ferramenta(tk, 'criar_compromisso', { pessoa: 'teste-lu', titulo: 'Visita', data: '2026-12-21T09:00', chave_idempotencia: 'teste-gabriel-0003' })).structuredContent;
    assert.equal(eq.pessoa, 'teste-lu');
    await ferramenta(tk, 'remarcar_compromisso', { compromisso_id: eq.compromisso.id, novo_titulo: 'Visita (remarcada)' });
    await ferramenta(tk, 'cancelar_compromisso', { compromisso_id: eq.compromisso.id });
    assert.equal(T().acomp_evento_equipe.length, 0);

    // cadastro: sim; corretor/banco: não
    const ed = (await ferramenta(tk, 'editar_processo', { processo_id: criado.processo_id, campos: { casa_titulo: 'Casa fictícia', casa_preco_yen: 25000000 } })).structuredContent;
    assert.ok(ed.ok);
    const troca = await ferramenta(tk, 'editar_processo', { processo_id: criado.processo_id, campos: { banco: 'flat35' } });
    assert.equal(troca.isError, true);
    assert.equal(T().acomp_processo[0].banco, 'rokin');
    assert.equal(T().acomp_processo[0].corretor_id, U.alan);

    // auditoria: canal gabriel, em nome do admin, sem conteúdo
    const a = T().acomp_auditoria.filter((x) => x.canal === 'gabriel' && x.operacao !== 'gabriel_autorizar');
    assert.ok(a.length >= 9, String(a.length));
    assert.ok(a.every((x) => x.ator === 'teste-admin' && x.solicitante === 'ChatGPT' && /^mcp:/.test(x.correlacao)));
    assert.ok(!JSON.stringify(a).includes('TESTE GABRIEL') && !JSON.stringify(a).includes('Reunião'));
  });

  test('etapa inexistente e processo inválido: erro claro, sem gravar', async () => {
    const t = await conectar();
    const { processo_id } = (await ferramenta(t.access_token, 'criar_processo', { cliente_nome: 'X', banco: 'rokin', chave_idempotencia: 'teste-gabriel-0004' })).structuredContent;
    const e = await ferramenta(t.access_token, 'atualizar_etapa', { processo_id, etapa: 'voar', acao: 'concluir' });
    assert.equal(e.isError, true);
    assert.match(e.structuredContent.erro, /etapa não encontrada/);
    const p = await ferramenta(t.access_token, 'consultar_processo', { processo_id: 'nao-e-uuid' });
    assert.equal(p.isError, true);
  });
});

describe('CIMD do ChatGPT com private_key_jwt (como o documento dele declara)', () => {
  const CID = 'https://chatgpt.com/oauth/client.json';
  const JWKS = 'https://chatgpt.com/oauth/jwks.json';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const outra = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const doc = { client_id: CID, client_name: 'ChatGPT', redirect_uris: [RETORNO], jwks_uri: JWKS, token_endpoint_auth_method: 'private_key_jwt' };
  const fetchFn = async (url) => {
    const corpo = url === CID ? doc : url === JWKS ? { keys: [jwk] } : null;
    return corpo ? { ok: true, text: async () => JSON.stringify(corpo) } : { ok: false, text: async () => '' };
  };
  const jwt = ({ chave = privateKey, aud = `${ORIGEM}/oauth/token`, sub = CID, exp = Math.floor(Date.now() / 1000) + 300 } = {}) => {
    const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const dados = `${b({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b({ iss: sub, sub, aud, exp, iat: Math.floor(Date.now() / 1000), jti: randomBytes(8).toString('hex') })}`;
    return `${dados}.${assinar('RSA-SHA256', Buffer.from(dados), chave).toString('base64url')}`;
  };
  const req = (extra = {}) => ({ method: 'POST', headers: { host: HOST, ...extra } });

  async function codigoCimd(desafio) {
    const cookie = emitirCookie({ headers: { host: HOST } }, U.admin).split(';')[0];
    const query = pedido(CID, desafio);
    const tela = await OAuth.autorizar({ method: 'GET', headers: { host: HOST, cookie } }, { query, fetchFn });
    assert.equal(tela.status, 200, tela.body);
    const r = await OAuth.autorizar({ method: 'POST', headers: { host: HOST, cookie } }, { query, corpo: { acao: 'autorizar', marca: marcaDe(tela.body) }, fetchFn });
    assert.equal(r.status, 302);
    return new URL(r.headers.Location).searchParams.get('code');
  }

  test('assinatura válida troca o código (sem client_id no corpo) e gira o refresh', async () => {
    const { verificador, desafio } = pkce();
    const code = await codigoCimd(desafio);
    const t = await OAuth.trocarToken(req(), {
      grant_type: 'authorization_code', code, redirect_uri: RETORNO, code_verifier: verificador,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: jwt(),
    }, { fetchFn });
    assert.equal(t.status, 200, JSON.stringify(t.json));
    const r = await OAuth.trocarToken(req(), {
      grant_type: 'refresh_token', refresh_token: t.json.refresh_token,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: jwt({ aud: ORIGEM }),
    }, { fetchFn });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });

  test('assinatura de outra chave, público errado, vencida ou client_id trocado: invalid_client', async () => {
    const base = { grant_type: 'authorization_code', code: 'qualquer', redirect_uri: RETORNO, code_verifier: pkce().verificador, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' };
    for (const client_assertion of [
      jwt({ chave: outra }), jwt({ aud: 'https://outro.example/oauth/token' }), jwt({ exp: Math.floor(Date.now() / 1000) - 600 }), 'nao.e.jwt',
    ]) {
      const r = await OAuth.trocarToken(req(), { ...base, client_assertion }, { fetchFn });
      assert.equal(r.json.error, 'invalid_client');
    }
    const trocado = await OAuth.trocarToken(req(), { ...base, client_id: 'eh_outro', client_assertion: jwt() }, { fetchFn });
    assert.equal(trocado.json.error, 'invalid_client');
    const tipoErrado = await OAuth.trocarToken(req(), { ...base, client_assertion_type: 'outro', client_assertion: jwt() }, { fetchFn });
    assert.equal(tipoErrado.json.error, 'invalid_client');
  });

  test('sem assinatura (método none, o que anunciamos) também funciona com PKCE', async () => {
    const { verificador, desafio } = pkce();
    const code = await codigoCimd(desafio);
    const t = await OAuth.trocarToken(req(), { grant_type: 'authorization_code', code, redirect_uri: RETORNO, code_verifier: verificador, client_id: CID }, { fetchFn });
    assert.equal(t.status, 200, JSON.stringify(t.json));
  });
});
