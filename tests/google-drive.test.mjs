/**
 * lib/google-drive.mjs — chave da conta de serviço, token e a conferência
 * da configuração. O Google aqui é falso: nada sai da máquina.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';

import {
  lerCredenciais, montarJwt, tokenDeAcesso, esquecerToken, verificarDrive, PASTAS_DE_STATUS, PASTA_MIME,
} from '../lib/google-drive.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const CHAVE = {
  type: 'service_account', project_id: 'teste', private_key_id: 'abc123',
  private_key: PEM, client_email: 'leitor@teste.iam.gserviceaccount.com',
};
const JSON_CHAVE = JSON.stringify(CHAVE, null, 2);
const RAIZ = 'pasta-raiz-1'; const DRIVE = 'drive-1';
const ENV = { GOOGLE_SERVICE_ACCOUNT_JSON: JSON_CHAVE, GDRIVE_ROOT_FOLDER_ID: RAIZ, GDRIVE_SHARED_DRIVE_ID: DRIVE };

/** Google falso: responde token, drives.get, files.get e files.list. */
function googleFalso({ drive = 200, api = 'ligada', capacidades = {}, pastas = [...PASTAS_DE_STATUS, 'HAYASHIDA MARISA', 'SILVA JOAO'], tokenOk = true } = {}) {
  const chamadas = [];
  const resp = (status, corpo) => ({ ok: status < 300, status, json: async () => corpo });
  const fetch = async (url, op = {}) => {
    const u = new URL(url);
    chamadas.push({ url: u, op });
    if (u.href === 'https://oauth2.googleapis.com/token') {
      return tokenOk ? resp(200, { access_token: 'tok-1', expires_in: 3600 }) : resp(400, { error: 'invalid_grant' });
    }
    assert.equal(op.headers.Authorization, 'Bearer tok-1');
    assert.equal(u.searchParams.get('supportsAllDrives'), 'true');
    if (api === 'desligada') {
      return resp(403, { error: { message: 'Google Drive API has not been used in project 1 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } });
    }
    if (u.pathname === `/drive/v3/drives/${DRIVE}`) {
      return drive === 200 ? resp(200, { id: DRIVE, name: 'EASY HOUSE' }) : resp(404, { error: { message: 'Shared drive not found', errors: [{ reason: 'notFound' }] } });
    }
    if (u.pathname === `/drive/v3/files/${RAIZ}`) {
      return resp(200, {
        id: RAIZ, name: 'Processos', mimeType: PASTA_MIME, driveId: DRIVE, trashed: false,
        capabilities: { canAddChildren: true, canRename: true, canListChildren: true, canTrashChildren: true, canMoveChildrenWithinDrive: true, ...capacidades },
      });
    }
    if (u.pathname === '/drive/v3/files') {
      assert.equal(u.searchParams.get('includeItemsFromAllDrives'), 'true');
      assert.equal(u.searchParams.get('driveId'), DRIVE);
      return resp(200, { files: pastas.map((name) => ({ name })) });
    }
    throw new Error(`rota inesperada ${u.href}`);
  };
  return { fetch, chamadas };
}

beforeEach(() => esquecerToken());

describe('chave da conta de serviço', () => {
  test('aceita o .json como o Google entrega, ou em base64', () => {
    assert.equal(lerCredenciais(JSON_CHAVE).client_email, CHAVE.client_email);
    assert.equal(lerCredenciais(Buffer.from(JSON_CHAVE).toString('base64')).client_email, CHAVE.client_email);
  });

  test('recusa o que não é chave de conta de serviço', () => {
    assert.equal(lerCredenciais(''), null);
    assert.equal(lerCredenciais('{quebrado'), null);
    assert.equal(lerCredenciais(JSON.stringify({ ...CHAVE, type: 'authorized_user' })), null);
    assert.equal(lerCredenciais(JSON.stringify({ ...CHAVE, private_key: '' })), null);
  });

  test('o JWT sai assinado com a chave e pede o escopo do Drive', () => {
    const jwt = montarJwt(lerCredenciais(JSON_CHAVE), Date.UTC(2026, 10, 23));
    const [cab, corpo, ass] = jwt.split('.');
    assert.ok(createVerify('RSA-SHA256').update(`${cab}.${corpo}`).verify(publicKey, ass, 'base64url'));
    const c = JSON.parse(Buffer.from(corpo, 'base64url'));
    assert.equal(c.iss, CHAVE.client_email);
    assert.equal(c.scope, 'https://www.googleapis.com/auth/drive');
    assert.equal(c.exp - c.iat, 3600);
    assert.equal(JSON.parse(Buffer.from(cab, 'base64url')).kid, 'abc123');
  });

  test('o token é reaproveitado enquanto vale', async () => {
    const g = googleFalso();
    const cred = lerCredenciais(JSON_CHAVE);
    assert.equal(await tokenDeAcesso(cred, { fetch: g.fetch }), 'tok-1');
    assert.equal(await tokenDeAcesso(cred, { fetch: g.fetch }), 'tok-1');
    assert.equal(g.chamadas.length, 1);
    const corpo = new URLSearchParams(g.chamadas[0].op.body);
    assert.equal(corpo.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  });
});

describe('conferência da configuração', () => {
  test('tudo certo: Drive, pasta Processos, poderes e pastas de status', async () => {
    const g = googleFalso();
    const r = await verificarDrive({ env: ENV, fetch: g.fetch });
    assert.equal(r.ok, true, r.problema);
    assert.equal(r.drive_compartilhado, 'EASY HOUSE');
    assert.equal(r.pasta_raiz.nome, 'Processos');
    assert.deepEqual(Object.values(r.pastas_de_status), [true, true, true, true]);
    assert.equal(r.pastas_de_clientes_na_raiz, 2);
    assert.equal(r.conta_de_servico, CHAVE.client_email);
    // nenhum nome de cliente e nenhuma chave no relatório
    const texto = JSON.stringify(r);
    assert.doesNotMatch(texto, /HAYASHIDA|SILVA/);
    assert.doesNotMatch(texto, /PRIVATE KEY|tok-1/);
    // só leitura: nenhum POST/PATCH/DELETE no Drive
    assert.ok(g.chamadas.filter((c) => c.url.hostname === 'www.googleapis.com').every((c) => (c.op.method || 'GET') === 'GET'));
  });

  test('conta de serviço fora do Drive compartilhado → diz para adicioná-la', async () => {
    const r = await verificarDrive({ env: ENV, fetch: googleFalso({ drive: 404 }).fetch });
    assert.equal(r.ok, false);
    assert.match(r.o_que_fazer, /Gerente de conteúdo/);
  });

  test('Drive API desligada → diz onde ativar', async () => {
    const r = await verificarDrive({ env: ENV, fetch: googleFalso({ api: 'desligada' }).fetch });
    assert.equal(r.ok, false);
    assert.match(r.o_que_fazer, /APIs e serviços/);
  });

  test('chave recusada pelo Google', async () => {
    const r = await verificarDrive({ env: ENV, fetch: googleFalso({ tokenOk: false }).fetch });
    assert.equal(r.ok, false);
    assert.match(r.o_que_fazer, /Gere outra/);
  });

  test('papel baixo demais (não pode criar pastas) e pasta de status faltando', async () => {
    const r = await verificarDrive({
      env: ENV, fetch: googleFalso({ capacidades: { canAddChildren: false }, pastas: ['0.PARADOS'] }).fetch,
    });
    assert.equal(r.ok, false);
    assert.match(r.problema, /criar_pastas_e_arquivos/);
    assert.equal(r.pastas_de_status['0.0 JIZEN APROVADO'], false);
    assert.equal(r.pastas_de_status['0.PARADOS'], true);
  });

  test('chave inválida na variável → não chama o Google', async () => {
    const g = googleFalso();
    const r = await verificarDrive({ env: { ...ENV, GOOGLE_SERVICE_ACCOUNT_JSON: 'colado-errado' }, fetch: g.fetch });
    assert.equal(r.variaveis.GOOGLE_SERVICE_ACCOUNT_JSON, 'inválida');
    assert.equal(g.chamadas.length, 0);
  });
});
