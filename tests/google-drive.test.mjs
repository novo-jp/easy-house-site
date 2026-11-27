/**
 * lib/google-drive.mjs — troca do token OIDC da Vercel pelo da conta de
 * serviço (sem chave) e a conferência da configuração. O Google aqui é
 * falso: nada sai da máquina.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  credenciais, tokenOidcDe, tokenDeAcesso, esquecerToken, verificarDrive, PASTAS_DE_STATUS, PASTA_MIME,
} from '../lib/google-drive.mjs';

const CONTA = 'leitor@teste-123.iam.gserviceaccount.com';
const OIDC = 'oidc-da-vercel';
const RAIZ = 'pasta-raiz-1'; const DRIVE = 'drive-1';
const ENV = {
  GCP_PROJECT_NUMBER: '1234567890', GCP_WORKLOAD_IDENTITY_POOL_ID: 'vercel',
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'vercel', GCP_SERVICE_ACCOUNT_EMAIL: CONTA,
  GDRIVE_ROOT_FOLDER_ID: RAIZ, GDRIVE_SHARED_DRIVE_ID: DRIVE,
};
const AUDIENCIA = '//iam.googleapis.com/projects/1234567890/locations/global/workloadIdentityPools/vercel/providers/vercel';

/** Google falso: STS, iamcredentials, drives.get, files.get e files.list. */
function googleFalso({
  pasta = 200, api = 'ligada', capacidades = {}, pastas = [...PASTAS_DE_STATUS, 'HAYASHIDA MARISA', 'SILVA JOAO'],
  sts = 'ok', personificar = 'ok',
} = {}) {
  const chamadas = [];
  const resp = (status, corpo) => ({ ok: status < 300, status, json: async () => corpo });
  const fetch = async (url, op = {}) => {
    const u = new URL(url);
    chamadas.push({ url: u, op });
    if (u.href === 'https://sts.googleapis.com/v1/token') {
      const c = new URLSearchParams(op.body);
      assert.equal(c.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
      assert.equal(c.get('subject_token_type'), 'urn:ietf:params:oauth:token-type:jwt');
      assert.equal(c.get('audience'), AUDIENCIA);
      if (sts === 'recusado' || c.get('subject_token') !== OIDC) {
        return resp(400, { error: 'invalid_grant', error_description: 'The given credential is rejected by the attribute condition.' });
      }
      return resp(200, { access_token: 'fed-1', token_type: 'Bearer', expires_in: 3600 });
    }
    if (u.hostname === 'iamcredentials.googleapis.com') {
      assert.equal(u.pathname, `/v1/projects/-/serviceAccounts/${CONTA}:generateAccessToken`);
      assert.equal(op.headers.Authorization, 'Bearer fed-1');
      assert.deepEqual(JSON.parse(op.body).scope, ['https://www.googleapis.com/auth/drive']);
      if (personificar === 'negado') {
        return resp(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: "Permission 'iam.serviceAccounts.getAccessToken' denied on resource (or it may not exist)." } });
      }
      if (personificar === 'api_desligada') {
        return resp(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'IAM Service Account Credentials API has not been used in project 1234567890 before or it is disabled.' } });
      }
      return resp(200, { accessToken: 'tok-1', expireTime: new Date(Date.now() + 3600_000).toISOString() });
    }
    assert.equal(op.headers.Authorization, 'Bearer tok-1');
    assert.equal(u.searchParams.get('supportsAllDrives'), 'true');
    if (api === 'desligada') {
      return resp(403, { error: { message: 'Google Drive API has not been used in project 1 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } });
    }
    // a conta não é membro do Drive compartilhado: drives.get daria 404
    assert.doesNotMatch(u.pathname, /\/drives\//);
    if (u.pathname === `/drive/v3/files/${RAIZ}`) {
      if (pasta !== 200) return resp(404, { error: { message: `File not found: ${RAIZ}.`, errors: [{ reason: 'notFound' }] } });
      return resp(200, {
        id: RAIZ, name: 'Processos', mimeType: PASTA_MIME, driveId: DRIVE, trashed: false,
        capabilities: { canAddChildren: true, canRename: true, canListChildren: true, canTrashChildren: true, canMoveChildrenWithinDrive: true, ...capacidades },
      });
    }
    if (u.pathname === '/drive/v3/files') {
      assert.equal(u.searchParams.get('includeItemsFromAllDrives'), 'true');
      assert.equal(u.searchParams.get('corpora'), 'allDrives');
      assert.equal(u.searchParams.get('driveId'), null);
      return resp(200, { files: pastas.map((name) => ({ name })) });
    }
    throw new Error(`rota inesperada ${u.href}`);
  };
  return { fetch, chamadas };
}

beforeEach(() => esquecerToken());

describe('acesso ao Google sem chave (token da Vercel)', () => {
  test('lê a configuração da federação; variável faltando ou torta → null', () => {
    const c = credenciais({ env: ENV, oidc: OIDC });
    assert.equal(c.conta, CONTA);
    assert.equal(c.numero, '1234567890');
    assert.equal(c.oidc, OIDC);
    assert.equal(credenciais({ env: { ...ENV, GCP_PROJECT_NUMBER: '' } }), null);
    assert.equal(credenciais({ env: { ...ENV, GCP_PROJECT_NUMBER: 'easyhouse-documentos' } }), null);
    assert.equal(credenciais({ env: { ...ENV, GCP_SERVICE_ACCOUNT_EMAIL: 'alguem@gmail.com' } }), null);
  });

  test('o token vem do cabeçalho da requisição; sem ele, da variável', () => {
    assert.equal(tokenOidcDe({ headers: { 'x-vercel-oidc-token': ' abc ' } }, {}), 'abc');
    assert.equal(tokenOidcDe({ headers: {} }, { VERCEL_OIDC_TOKEN: 'do-env' }), 'do-env');
    assert.equal(tokenOidcDe(undefined, {}), '');
  });

  test('troca no STS, pega o token da conta de serviço e reaproveita enquanto vale', async () => {
    const g = googleFalso();
    const cred = credenciais({ env: ENV, oidc: OIDC });
    assert.equal(await tokenDeAcesso(cred, { fetch: g.fetch }), 'tok-1');
    assert.equal(await tokenDeAcesso(cred, { fetch: g.fetch }), 'tok-1');
    assert.deepEqual(g.chamadas.map((c) => c.url.hostname), ['sts.googleapis.com', 'iamcredentials.googleapis.com']);
  });

  test('sem token da Vercel → erro com motivo, sem chamar o Google', async () => {
    const g = googleFalso();
    await assert.rejects(tokenDeAcesso(credenciais({ env: ENV }), { fetch: g.fetch }), (e) => e.motivo === 'sem_oidc');
    assert.equal(g.chamadas.length, 0);
  });
});

describe('conferência da configuração', () => {
  test('tudo certo: Drive, pasta Processos, poderes e pastas de status', async () => {
    const g = googleFalso();
    const r = await verificarDrive({ env: ENV, fetch: g.fetch, oidc: OIDC });
    assert.equal(r.ok, true, r.problema);
    assert.equal(r.token_oidc_da_vercel, 'recebido');
    assert.equal(r.pasta_raiz.nome, 'Processos');
    assert.deepEqual(Object.values(r.pastas_de_status), [true, true, true, true]);
    assert.equal(r.pastas_de_clientes_na_raiz, 2);
    assert.equal(r.conta_de_servico, CONTA);
    // nenhum nome de cliente e nenhuma chave no relatório
    const texto = JSON.stringify(r);
    assert.doesNotMatch(texto, /HAYASHIDA|SILVA/);
    assert.doesNotMatch(texto, /oidc-da-vercel|fed-1|tok-1/);
    // só leitura: nenhum POST/PATCH/DELETE no Drive (os POSTs são só a troca de token)
    assert.ok(g.chamadas.filter((c) => c.url.hostname === 'www.googleapis.com').every((c) => (c.op.method || 'GET') === 'GET'));
  });

  test('pasta Processos não compartilhada com a conta → diz para compartilhar só ela', async () => {
    const r = await verificarDrive({ env: ENV, oidc: OIDC, fetch: googleFalso({ pasta: 404 }).fetch });
    assert.equal(r.ok, false);
    assert.match(r.o_que_fazer, /Gerente de conteúdo/);
  });

  test('Drive API desligada → diz onde ativar', async () => {
    const r = await verificarDrive({ env: ENV, oidc: OIDC, fetch: googleFalso({ api: 'desligada' }).fetch });
    assert.equal(r.ok, false);
    assert.match(r.o_que_fazer, /APIs e serviços/);
  });

  test('token da Vercel recusado pela federação → aponta o provedor', async () => {
    const r = await verificarDrive({ env: ENV, oidc: OIDC, fetch: googleFalso({ sts: 'recusado' }).fetch });
    assert.equal(r.ok, false);
    assert.match(r.problema, /invalid_grant/);
    assert.match(r.o_que_fazer, /provedor "vercel"/);
  });

  test('federação sem o papel na conta de serviço → diz qual papel falta', async () => {
    const r = await verificarDrive({ env: ENV, oidc: OIDC, fetch: googleFalso({ personificar: 'negado' }).fetch });
    assert.equal(r.ok, false);
    assert.match(r.o_que_fazer, /Usuário de identidade da carga de trabalho/);
  });

  test('API de credenciais desligada → diz onde ativar', async () => {
    const r = await verificarDrive({ env: ENV, oidc: OIDC, fetch: googleFalso({ personificar: 'api_desligada' }).fetch });
    assert.match(r.o_que_fazer, /APIs e serviços/);
  });

  test('sem token da Vercel → explica como ligar o OIDC', async () => {
    const g = googleFalso();
    const r = await verificarDrive({ env: ENV, fetch: g.fetch });
    assert.equal(r.ok, false);
    assert.equal(r.token_oidc_da_vercel, 'faltando');
    assert.match(r.o_que_fazer, /OIDC/);
    assert.equal(g.chamadas.length, 0);
  });

  test('papel baixo demais (não pode criar pastas) e pasta de status faltando', async () => {
    const r = await verificarDrive({
      env: ENV, oidc: OIDC, fetch: googleFalso({ capacidades: { canAddChildren: false }, pastas: ['0.PARADOS'] }).fetch,
    });
    assert.equal(r.ok, false);
    assert.match(r.problema, /criar_pastas_e_arquivos/);
    assert.equal(r.pastas_de_status['0.0 JIZEN APROVADO'], false);
    assert.equal(r.pastas_de_status['0.PARADOS'], true);
  });

  test('variável torta → não chama o Google', async () => {
    const g = googleFalso();
    const r = await verificarDrive({ env: { ...ENV, GCP_PROJECT_NUMBER: 'easyhouse-documentos' }, oidc: OIDC, fetch: g.fetch });
    assert.equal(r.variaveis.GCP_PROJECT_NUMBER, 'inválida');
    assert.equal(r.ok, false);
    assert.equal(g.chamadas.length, 0);
  });
});
