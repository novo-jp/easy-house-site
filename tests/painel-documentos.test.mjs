/**
 * Aba Documentos da ficha — api/painel.mjs com Supabase, Google Drive e
 * Anthropic falsos (tests/apoio/). Nada daqui toca serviço de verdade, e os
 * "documentos" são bytes inventados.
 *
 * O que este arquivo segura:
 *   - sem consentimento não sobe nada; só o dono da ficha (ou o admin) envia;
 *   - マイナンバー no arquivo → descartado, nunca chega ao Drive;
 *   - nome padrão com _2/_3, pasta do cliente com o nome da ficha, e a
 *     pergunta quando já existe pasta com o mesmo nome;
 *   - limite de 60 por dia; log sem conteúdo do documento.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { criarSupabaseFalso } from './apoio/supabase-falso.mjs';
import { criarGoogleFalso, PASTA } from './apoio/google-falso.mjs';
import { definirClienteIA } from '../lib/documentos-ia.mjs';
import { esquecerToken, definirEspera } from '../lib/google-drive.mjs';
import { PDFDocument } from 'pdf-lib';
import { png, JPEG_8x5 } from './apoio/imagens-falsas.mjs';

const BASE = 'http://supabase.falso';
process.env.SUPABASE_URL = BASE;
process.env.SUPABASE_SERVICE_KEY = 'chave-de-teste-que-nao-abre-nada-0123456789';
delete process.env.SESSAO_SEGREDO;
Object.assign(process.env, {
  GCP_PROJECT_NUMBER: '1234567890', GCP_WORKLOAD_IDENTITY_POOL_ID: 'vercel', GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'vercel',
  GCP_SERVICE_ACCOUNT_EMAIL: 'leitor@teste-123.iam.gserviceaccount.com',
  GDRIVE_ROOT_FOLDER_ID: 'raiz-1', GDRIVE_SHARED_DRIVE_ID: 'drive-1',
});
delete process.env.ANTHROPIC_API_KEY;
delete process.env.VERCEL_OIDC_TOKEN;

const U = {
  admin: '00000000-0000-4000-8000-000000000001',
  ana: '00000000-0000-4000-8000-000000000002',
  bia: '00000000-0000-4000-8000-000000000003',
  cliente: '00000000-0000-4000-8000-000000000004',
};
const pessoa = (user_id, usuario, nome, papel) => ({ user_id, usuario, nome, papel, ativo: true, whatsapp: null, ultimo_acesso: null });

const JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, ...Buffer.from('foto ficticia 見本')]);
const PDF = Buffer.from('%PDF-1.4\n% ficticio 見本\n');
const foto = (bytes = JPEG, mime = 'image/jpeg') => ({ mime, base64: bytes.toString('base64') });

let sbf; let g; let handler; let emitirCookie; let logs;

/** Respostas da IA falsa, na ordem; cada uma é o JSON que ela "leu". */
let fila = [];
const ia = {
  pedidos: 0,
  messages: {
    create: async (corpo) => {
      ia.pedidos += 1;
      ia.ultimo = corpo;
      const r = fila.shift();
      if (r instanceof Error) throw r;
      return {
        model: corpo.model, stop_reason: 'end_turn',
        usage: { input_tokens: 2000, output_tokens: 500, cache_read_input_tokens: 1400, cache_creation_input_tokens: 0 },
        content: [{ type: 'text', text: JSON.stringify(r) }],
      };
    },
  },
};
const leitura = (codigo, extra = {}) => ({
  codigo, lado: null, detalhe: null, pessoa_nome_lido: 'TESTE MIHON', tem_my_number: false,
  resumo: `${codigo} fictício`, avisos: [], campos: [], ...extra,
});
const zairyu = (lado = 'Frente') => leitura('ZairyuCard', {
  lado, campos: [{ campo: 'nascimento', valor: '1990-05-12', confianca: 'alta', trecho_origem: '1990年05月12日' }],
});
const holerite = (mes) => leitura('Holerite', {
  campos: [{ campo: 'ano_mes', valor: mes, confianca: 'alta', trecho_origem: null },
    { campo: 'total_bruto', valor: 312345, confianca: 'alta', trecho_origem: '総支給額 312,345' }],
});

function montar() {
  sbf = criarSupabaseFalso({
    tabelas: {
      acomp_usuario: [
        pessoa(U.admin, 'teste-admin', 'Admin Teste', 'admin'),
        pessoa(U.ana, 'teste-ana', 'Ana Teste', 'corretor'),
        pessoa(U.bia, 'teste-bia', 'Bia Teste', 'corretor'),
        pessoa(U.cliente, 'teste-cliente', 'Cliente Teste', 'cliente'),
      ],
    },
  });
  g = criarGoogleFalso({ raiz: 'raiz-1', drive: 'drive-1' });
  const doSupabase = sbf.comoFetch(BASE);
  globalThis.fetch = (url, op) => (String(url).startsWith(BASE) ? doSupabase(url, op) : g.fetch(url, op));
  esquecerToken();
  fila = [];
  ia.pedidos = 0;
}

async function chamar(quem, metodo, acao, dados = {}, { oidc = 'oidc-teste' } = {}) {
  const req = {
    method: metodo,
    url: metodo === 'GET' ? `/api/painel?${new URLSearchParams({ acao, ...dados })}` : '/api/painel',
    headers: { host: 'localhost:3000', 'content-type': 'application/json', 'x-painel': '1', ...(oidc ? { 'x-vercel-oidc-token': oidc } : {}) },
    body: metodo === 'GET' ? undefined : { acao, ...dados },
  };
  if (quem) req.headers.cookie = emitirCookie(req, U[quem]).split(';')[0];
  const res = {
    codigo: 200, corpo: null,
    setHeader() {},
    status(c) { this.codigo = c; return this; },
    json(o) { this.corpo = o; return this; },
  };
  await handler(req, res);
  return { status: res.codigo, ...res.corpo };
}
const get = (quem, acao, dados) => chamar(quem, 'GET', acao, dados);
const post = (quem, acao, dados, op) => chamar(quem, 'POST', acao, dados, op);

async function fichaCom(quem = 'ana', nome = 'Teste 見本', { consentir = true } = {}) {
  const { id } = await post(quem, 'criar_ficha', { nome });
  if (consentir) assert.equal((await post(quem, 'consentimento_documentos', { ficha_id: id, aceito: true })).status, 200);
  return id;
}
const enviar = (quem, ficha_id, extra = {}) => post(quem, 'enviar_documento', { ficha_id, pessoa: 'REQ', arquivo: foto(), ...extra });
const doDrive = () => Object.values(g.arquivos).filter((f) => f.mimeType !== PASTA);
const pastas = () => Object.entries(g.arquivos).filter(([id, f]) => f.mimeType === PASTA && id !== 'raiz-1');

before(async () => {
  montar();
  handler = (await import('../api/painel.mjs')).default;
  ({ emitirCookie } = await import('../lib/painel-sessao.mjs'));
  definirEspera(0);
});
beforeEach(() => {
  montar();
  definirClienteIA(ia);
  logs = [];
  const guardar = (...a) => logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  console.log = guardar; console.error = guardar;
});
const { log: logOriginal, error: erroOriginal } = console;
afterEach(() => { console.log = logOriginal; console.error = erroOriginal; });

describe('quem pode', () => {
  test('cliente e visitante não chegam perto; outro corretor recebe 404', async () => {
    const id = await fichaCom('ana');
    for (const [metodo, acao, dados] of [
      ['GET', 'documentos', { ficha_id: id }], ['POST', 'consentimento_documentos', { ficha_id: id, aceito: true }],
      ['POST', 'enviar_documento', { ficha_id: id, pessoa: 'REQ', arquivo: foto() }],
      ['POST', 'apagar_documento', { id, confirmacao: 'apagar' }],
      ['POST', 'corrigir_documento', { id, detalhe: 'Verso' }], ['POST', 'reprocessar_documento', { id }],
      ['GET', 'miniaturas', { ficha_id: id }], ['POST', 'marcar_aplicados', { ficha_id: id, ids: [id] }],
      ['POST', 'gerar_kojin_shorui', { ficha_id: id }], ['POST', 'salvar_impresso', { ficha_id: id, tipo: 'ficha' }],
    ]) {
      assert.equal((await chamar('cliente', metodo, acao, dados)).status, 403, `cliente em ${acao}`);
      assert.equal((await chamar(null, metodo, acao, dados)).status, 401, `visitante em ${acao}`);
    }
    assert.equal((await get('bia', 'documentos', { ficha_id: id })).status, 404);
    assert.equal((await enviar('bia', id)).status, 404);
    assert.equal(ia.pedidos, 0);
    assert.equal(pastas().length, 0);
  });

  test('sem consentimento, nada sobe; o consentimento guarda quem e quando', async () => {
    const id = await fichaCom('ana', 'Teste 見本', { consentir: false });
    const r = await enviar('ana', id);
    assert.equal(r.status, 409);
    assert.match(r.erro, /consentimento/);
    assert.equal((await post('ana', 'consentimento_documentos', { ficha_id: id })).status, 422, 'sem aceito: true');
    const c = await post('ana', 'consentimento_documentos', { ficha_id: id, aceito: true });
    assert.equal(c.consentimento.por, U.ana);
    const f = sbf.db.tabelas.acomp_ficha.find((x) => x.id === id);
    assert.equal(f.consentimento_por, U.ana);
    assert.ok(f.consentimento_em);
    // marcar de novo não troca quem marcou
    await post('admin', 'consentimento_documentos', { ficha_id: id, aceito: true });
    assert.equal(sbf.db.tabelas.acomp_ficha.find((x) => x.id === id).consentimento_por, U.ana);
    assert.equal((await get('ana', 'ficha', { id })).ficha.consentimento_em, f.consentimento_em);
  });

  test('admin envia em ficha de corretor', async () => {
    const id = await fichaCom('ana');
    fila.push(zairyu());
    const r = await enviar('admin', id);
    assert.equal(r.status, 200);
    assert.equal(r.arquivo.enviado_por, U.admin);
  });
});

describe('o arquivo', () => {
  test('tipo, tamanho e conteúdo conferidos antes de gastar IA', async () => {
    const id = await fichaCom();
    assert.equal((await enviar('ana', id, { arquivo: { mime: 'image/gif', base64: 'R0lG' } })).status, 415);
    assert.equal((await enviar('ana', id, { arquivo: foto(PDF, 'image/jpeg') })).status, 415, 'PDF dizendo ser JPEG');
    assert.equal((await enviar('ana', id, { arquivo: { mime: 'image/jpeg', base64: '' } })).status, 422);
    const grande = Buffer.alloc(3_000_001, 0xFF);
    assert.equal((await enviar('ana', id, { arquivo: foto(grande) })).status, 413);
    assert.equal((await enviar('ana', id, { pessoa: 'X' })).status, 422);
    assert.equal(ia.pedidos, 0);
    assert.equal(sbf.db.tabelas.acomp_ficha_arquivo.length, 0);
  });

  test('aceita data URL e PDF', async () => {
    const id = await fichaCom();
    fila.push(zairyu(), leitura('Gensen', { campos: [{ campo: 'ano', valor: 2025, confianca: 'alta', trecho_origem: null }] }));
    const r1 = await enviar('ana', id, { arquivo: { mime: 'image/jpeg', base64: `data:image/jpeg;base64,${JPEG.toString('base64')}` } });
    assert.equal(r1.arquivo.status, 'extraido');
    const r2 = await enviar('ana', id, { arquivo: foto(PDF, 'application/pdf') });
    assert.equal(r2.arquivo.nome_arquivo, '05_REQ_Gensen_2025.pdf');
    assert.ok(g.arquivos[r2.arquivo.drive_file_id].bytes.equals(PDF), 'o Drive recebe os bytes exatos');
  });

  test('sem IA ou sem Drive configurados: 503, nada gravado', async () => {
    const id = await fichaCom();
    definirClienteIA(null);
    assert.equal((await enviar('ana', id)).status, 503);
    definirClienteIA(ia);
    const guardado = process.env.GDRIVE_ROOT_FOLDER_ID;
    delete process.env.GDRIVE_ROOT_FOLDER_ID;
    try { assert.equal((await enviar('ana', id)).status, 503); } finally { process.env.GDRIVE_ROOT_FOLDER_ID = guardado; }
    assert.equal(sbf.db.tabelas.acomp_ficha_arquivo.length, 0);
  });
});

describe('o fluxo completo', () => {
  test('lê, dá o nome, salva na pasta do cliente e grava a proposta', async () => {
    const id = await fichaCom('ana', '  teste   見本 ');
    fila.push(zairyu());
    const r = await enviar('ana', id);
    assert.equal(r.status, 200);
    assert.equal(r.arquivo.status, 'extraido');
    assert.equal(r.arquivo.nome_arquivo, '01_REQ_ZairyuCard_Frente.jpg');
    assert.equal(r.arquivo.codigo, 'ZairyuCard');
    assert.equal(r.arquivo.detalhe, 'Frente');
    assert.equal(r.arquivo.extracao.campos.nascimento.valor, '1990-05-12');
    assert.equal(r.arquivo.tokens_entrada, 2000);
    assert.equal(r.arquivo.tokens_cache_leitura, 1400);
    assert.equal(r.arquivo.tokens_saida, 500);
    assert.equal(r.arquivo.modelo, 'claude-sonnet-5-5');
    assert.match(r.arquivo.link, /^https:\/\/drive\.google\.com\/file\/d\//);
    assert.equal(r.pasta.nome, 'TESTE 見本');
    assert.equal(r.pasta.criada, true);
    assert.match(r.pasta.link, /^https:\/\/drive\.google\.com\/drive\/folders\//);

    const pasta = g.arquivos[r.pasta.id];
    assert.deepEqual(pasta.parents, ['raiz-1'], 'pasta do cliente direto em Processos');
    const arq = g.arquivos[r.arquivo.drive_file_id];
    assert.equal(arq.name, '01_REQ_ZairyuCard_Frente.jpg');
    assert.deepEqual(arq.parents, [r.pasta.id]);
    assert.equal(arq.mimeType, 'image/jpeg');
    const f = sbf.db.tabelas.acomp_ficha.find((x) => x.id === id);
    assert.equal(f.drive_pasta_id, r.pasta.id);
    assert.equal(f.drive_pasta_nome, 'TESTE 見本');
    // a ficha em si não muda: a leitura é só proposta
    assert.deepEqual(f.ficha.nascimento, undefined);
  });

  test('a segunda vez usa a mesma pasta; nome repetido ganha _2', async () => {
    const id = await fichaCom();
    fila.push(zairyu(), zairyu(), zairyu('Verso'), holerite('2026-08'), holerite('2026-09'), holerite('2026-10'));
    const nomes = [];
    for (let i = 0; i < 6; i += 1) nomes.push((await enviar('ana', id)).arquivo.nome_arquivo);
    assert.deepEqual(nomes, [
      '01_REQ_ZairyuCard_Frente.jpg', '01_REQ_ZairyuCard_Frente_2.jpg', '01_REQ_ZairyuCard_Verso.jpg',
      '06_REQ_Holerite_2026-08.jpg', '06_REQ_Holerite_2026-09.jpg', '06_REQ_Holerite_2026-10.jpg',
    ]);
    assert.equal(pastas().length, 1);
    assert.equal(doDrive().length, 6);
    const lista = await get('ana', 'documentos', { ficha_id: id });
    assert.equal(lista.arquivos.length, 6);
    assert.equal(lista.pasta.nome, 'TESTE 見本');
    assert.ok(lista.consentimento.em);
  });

  test('três envios ao mesmo tempo na primeira vez: uma pasta só, nomes sem colisão', async () => {
    const id = await fichaCom();
    fila.push(holerite('2026-08'), holerite('2026-08'), holerite('2026-08'));
    const rs = await Promise.all([enviar('ana', id), enviar('ana', id), enviar('ana', id)]);
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
    const vivas = pastas().filter(([, f]) => !f.trashed);
    assert.equal(vivas.length, 1, 'só uma pasta fora da lixeira');
    assert.ok(rs.every((r) => r.pasta.id === vivas[0][0]), 'todos na mesma pasta');
    assert.ok(doDrive().every((f) => f.parents[0] === vivas[0][0]));
    assert.deepEqual(rs.map((r) => r.arquivo.nome_arquivo).sort(),
      ['06_REQ_Holerite_2026-08.jpg', '06_REQ_Holerite_2026-08_2.jpg', '06_REQ_Holerite_2026-08_3.jpg']);
  });

  test('co-devedor: CO no nome', async () => {
    const id = await fichaCom();
    fila.push(zairyu());
    assert.equal((await enviar('ana', id, { pessoa: 'CO' })).arquivo.nome_arquivo, '01_CO_ZairyuCard_Frente.jpg');
  });

  test('ficha sem nome: pasta provisória NOVO – id curto', async () => {
    const id = await fichaCom('ana', '');
    fila.push(zairyu());
    const r = await enviar('ana', id);
    assert.equal(r.pasta.nome, `NOVO – ${id.slice(0, 8)}`);
  });

  test('pasta apagada no Drive: cria outra', async () => {
    const id = await fichaCom();
    fila.push(zairyu(), zairyu('Verso'));
    const r1 = await enviar('ana', id);
    g.arquivos[r1.pasta.id].trashed = true;
    const r2 = await enviar('ana', id);
    assert.notEqual(r2.pasta.id, r1.pasta.id);
    assert.equal(r2.pasta.criada, true);
  });
});

describe('pasta com o mesmo nome', () => {
  const pastaExistente = (nome, pai = 'raiz-1') => {
    const id = `existente-${Object.keys(g.arquivos).length}`;
    g.arquivos[id] = { name: nome, mimeType: PASTA, parents: [pai], trashed: false };
    return id;
  };

  test('pergunta antes, sem gastar IA; vincular usa a pasta existente', async () => {
    const id = await fichaCom();
    const existente = pastaExistente('TESTE 見本');
    const r = await enviar('ana', id);
    assert.equal(r.status, 409);
    assert.match(r.erro, /mesmo cliente/);
    assert.deepEqual(r.pasta_existente.map((p) => [p.id, p.onde]), [[existente, 'Processos']]);
    assert.equal(ia.pedidos, 0);
    assert.equal(sbf.db.tabelas.acomp_ficha_arquivo.length, 0);

    fila.push(zairyu());
    const v = await enviar('ana', id, { pasta: { acao: 'vincular', id: existente } });
    assert.equal(v.pasta.id, existente);
    assert.equal(v.pasta.criada, false);
    assert.deepEqual(g.arquivos[v.arquivo.drive_file_id].parents, [existente]);
  });

  test('acha também dentro das pastas de status', async () => {
    const id = await fichaCom();
    const status = pastaExistente('0.0 JIZEN APROVADO');
    const dentro = pastaExistente('TESTE 見本', status);
    pastaExistente('TESTE 見本', 'outra-pasta-qualquer');   // fora de Processos: não conta
    const r = await enviar('ana', id);
    assert.deepEqual(r.pasta_existente.map((p) => [p.id, p.onde]), [[dentro, '0.0 JIZEN APROVADO']]);
  });

  test('"é outro cliente": cria NOME (2); vincular a pasta errada é recusado', async () => {
    const id = await fichaCom();
    pastaExistente('TESTE 見本');
    assert.equal((await enviar('ana', id, { pasta: { acao: 'vincular', id: 'qualquer' } })).status, 422);
    fila.push(zairyu());
    const r = await enviar('ana', id, { pasta: { acao: 'nova' } });
    assert.equal(r.pasta.nome, 'TESTE 見本 (2)');
  });

  test('nome com aspas e barra não quebra a busca no Drive', async () => {
    const id = await fichaCom('ana', "d'ávila \\ teste");
    const existente = pastaExistente("D'ÁVILA TESTE");
    const r = await enviar('ana', id);
    assert.equal(r.status, 409, r.erro);
    assert.deepEqual(r.pasta_existente.map((p) => p.id), [existente]);
  });
});

describe('マイナンバー', () => {
  test('arquivo com マイナンバー é descartado: não vai para o Drive', async () => {
    const id = await fichaCom();
    fila.push(leitura('Gensen', {
      tem_my_number: true,
      campos: [{ campo: 'renda_gensen', valor: 4850000, confianca: 'alta', trecho_origem: '支払金額' }],
    }));
    const r = await enviar('ana', id, { arquivo: foto(PDF, 'application/pdf') });
    assert.equal(r.status, 200);
    assert.equal(r.arquivo.status, 'bloqueado');
    assert.match(r.arquivo.erro, /マイナンバー/);
    assert.equal(r.arquivo.drive_file_id, null);
    assert.equal(r.arquivo.nome_arquivo, '');
    assert.equal(r.arquivo.link, null);
    assert.deepEqual(r.arquivo.extracao, { codigo: 'Gensen', lado: null, bloqueio: 'my_number' }, 'nada do que foi lido fica');
    assert.equal(doDrive().length, 0);
  });
});

describe('falhas', () => {
  test('IA falhou: status erro, nada no Drive', async () => {
    const id = await fichaCom();
    fila.push(Object.assign(new Error('overloaded'), { status: 529 }));
    const r = await enviar('ana', id);
    assert.equal(r.status, 200);
    assert.equal(r.arquivo.status, 'erro');
    assert.match(r.arquivo.erro, /sobrecarregada/);
    assert.equal(doDrive().length, 0);
  });

  test('Drive falhou 3 vezes: erro e o nome fica livre; 1 falha só: tenta de novo e passa', async () => {
    const id = await fichaCom();
    fila.push(zairyu());
    await enviar('ana', id);   // cria a pasta
    g.falhar.upload = [503, 503, 503];
    fila.push(zairyu('Verso'));
    const r = await enviar('ana', id);
    assert.equal(r.arquivo.status, 'erro');
    assert.match(r.arquivo.erro, /Drive/);
    assert.equal(r.arquivo.nome_arquivo, '');
    assert.equal(r.arquivo.extracao.codigo, 'ZairyuCard', 'a leitura fica guardada');

    g.falhar.upload = [503];
    fila.push(zairyu('Verso'));
    const r2 = await enviar('ana', id);
    assert.equal(r2.arquivo.status, 'extraido');
    assert.equal(r2.arquivo.nome_arquivo, '01_REQ_ZairyuCard_Verso.jpg');
  });

  test('limite de 60 por dia, contado no dia do Japão', async () => {
    const id = await fichaCom();
    const { inicioDoDiaJST } = await import('../api/painel.mjs');
    assert.equal(inicioDoDiaJST(Date.parse('2026-11-27T14:59:00Z')), '2026-11-26T15:00:00.000Z');
    assert.equal(inicioDoDiaJST(Date.parse('2026-11-27T15:00:00Z')), '2026-11-27T15:00:00.000Z');
    const ontem = new Date(Date.parse(inicioDoDiaJST()) - 60_000).toISOString();
    for (let i = 0; i < 59; i += 1) {
      sbf.db.tabelas.acomp_ficha_arquivo.push({ id: `h${i}`, ficha_id: id, enviado_por: U.ana, criado_em: new Date().toISOString(), nome_arquivo: '' });
    }
    sbf.db.tabelas.acomp_ficha_arquivo.push({ id: 'ontem', ficha_id: id, enviado_por: U.ana, criado_em: ontem, nome_arquivo: '' });
    fila.push(zairyu());
    assert.equal((await enviar('ana', id)).status, 200, 'o 60º passa');
    const r = await enviar('ana', id);
    assert.equal(r.status, 429);
    assert.match(r.erro, /60/);
    fila.push(zairyu());
    assert.equal((await enviar('admin', id)).status, 200, 'o limite é de cada um');
  });
});

describe('apagar documento', () => {
  test('vai para a lixeira do Drive e some da lista; precisa confirmar; outro corretor não', async () => {
    const id = await fichaCom();
    fila.push(zairyu());
    const { arquivo } = await enviar('ana', id);
    assert.equal((await post('ana', 'apagar_documento', { id: arquivo.id })).status, 422);
    assert.equal((await post('bia', 'apagar_documento', { id: arquivo.id, confirmacao: 'apagar' })).status, 404);
    const r = await post('ana', 'apagar_documento', { id: arquivo.id, confirmacao: 'apagar' });
    assert.equal(r.status, 200);
    assert.equal(g.arquivos[arquivo.drive_file_id].trashed, true, 'lixeira, não exclusão');
    assert.equal((await get('ana', 'documentos', { ficha_id: id })).arquivos.length, 0);
  });

  test('apagar a ficha leva os registros junto (o Drive fica com a equipe)', async () => {
    const id = await fichaCom();
    fila.push(zairyu());
    await enviar('ana', id);
    assert.equal((await post('admin', 'apagar_ficha', { id, confirmacao: 'apagar' })).status, 200);
    assert.equal(sbf.db.tabelas.acomp_ficha_arquivo.length, 0);
    assert.equal(doDrive().length, 1);
  });
});

describe('corrigir documento', () => {
  test('troca tipo/detalhe/pessoa: renomeia no Drive e a leitura passa a usar o que o corretor disse', async () => {
    const id = await fichaCom();
    fila.push(leitura('Outro', { campos: [{ campo: 'total_bruto', valor: 300000, confianca: 'media', trecho_origem: null }] }));
    const { arquivo } = await enviar('ana', id);
    assert.equal(arquivo.nome_arquivo, '99_REQ_Outro_p1.jpg');

    const r = await post('ana', 'corrigir_documento', { id: arquivo.id, codigo: 'Holerite', detalhe: '2026-09' });
    assert.equal(r.status, 200, r.erro);
    assert.equal(r.arquivo.nome_arquivo, '06_REQ_Holerite_2026-09.jpg');
    assert.equal(r.arquivo.codigo, 'Holerite');
    assert.equal(r.arquivo.detalhe, '2026-09');
    assert.equal(r.arquivo.extracao.corrigido, true);
    assert.equal(r.arquivo.extracao.campos.ano_mes.valor, '2026-09');
    assert.equal(g.arquivos[arquivo.drive_file_id].name, '06_REQ_Holerite_2026-09.jpg', 'renomeado no Drive');

    const co = await post('ana', 'corrigir_documento', { id: arquivo.id, pessoa: 'CO' });
    assert.equal(co.arquivo.nome_arquivo, '06_CO_Holerite_2026-09.jpg');
    assert.deepEqual(co.arquivo.extracao, r.arquivo.extracao, 'mudar de pessoa não mexe na leitura');
    assert.equal(g.arquivos[arquivo.drive_file_id].name, '06_CO_Holerite_2026-09.jpg');
    assert.equal(ia.pedidos, 1, 'corrigir não gasta IA');
  });

  test('já aplicado na ficha volta a "lido" ao ser corrigido — a aba põe na ficha de novo', async () => {
    const id = await fichaCom();
    fila.push(zairyu());
    const { arquivo } = await enviar('ana', id);
    assert.deepEqual((await post('ana', 'marcar_aplicados', { ficha_id: id, ids: [arquivo.id] })).aplicados, [arquivo.id]);
    const r = await post('ana', 'corrigir_documento', { id: arquivo.id, detalhe: 'Verso' });
    assert.equal(r.status, 200, r.erro);
    assert.equal(r.arquivo.status, 'extraido');
  });

  test('detalhe fora do padrão, tipo inventado e outro corretor são recusados', async () => {
    const id = await fichaCom();
    fila.push(zairyu());
    const { arquivo } = await enviar('ana', id);
    const tenta = (dados, quem = 'ana') => post(quem, 'corrigir_documento', { id: arquivo.id, ...dados });
    assert.equal((await tenta({ detalhe: 'frente de novo' })).status, 422);
    assert.match((await tenta({ codigo: 'Gensen', detalhe: '25' })).erro, /2025/);
    assert.equal((await tenta({ codigo: 'Passaporte' })).status, 422);
    assert.equal((await tenta({ pessoa: 'X' })).status, 422);
    assert.equal((await tenta({ detalhe: 'Verso' }, 'bia')).status, 404);
    assert.equal((await tenta({ detalhe: 'Verso' }, 'cliente')).status, 403);
    assert.equal(g.arquivos[arquivo.drive_file_id].name, '01_REQ_ZairyuCard_Frente.jpg');
  });

  test('nome já usado ganha _2; o Drive falhou: o registro volta como estava', async () => {
    const id = await fichaCom();
    fila.push(zairyu(), zairyu('Verso'));
    await enviar('ana', id);
    const { arquivo } = await enviar('ana', id);
    const r = await post('ana', 'corrigir_documento', { id: arquivo.id, detalhe: 'Frente' });
    assert.equal(r.arquivo.nome_arquivo, '01_REQ_ZairyuCard_Frente_2.jpg');

    g.falhar.patch = [503, 503, 503];
    const f = await post('ana', 'corrigir_documento', { id: arquivo.id, detalhe: 'Verso' });
    assert.equal(f.status, 502);
    const linha = sbf.db.tabelas.acomp_ficha_arquivo.find((x) => x.id === arquivo.id);
    assert.equal(linha.nome_arquivo, '01_REQ_ZairyuCard_Frente_2.jpg');
    assert.equal(linha.detalhe, 'Frente');
    assert.equal(g.arquivos[arquivo.drive_file_id].name, '01_REQ_ZairyuCard_Frente_2.jpg');
  });

  test('documento que não chegou ao Drive não se corrige (manda de novo)', async () => {
    const id = await fichaCom();
    fila.push(Object.assign(new Error('overloaded'), { status: 529 }));
    const { arquivo } = await enviar('ana', id);
    assert.equal((await post('ana', 'corrigir_documento', { id: arquivo.id, codigo: 'Gensen', detalhe: '2025' })).status, 409);
  });
});

describe('reprocessar documento', () => {
  test('baixa do Drive, lê de novo, renomeia e soma o consumo', async () => {
    const id = await fichaCom();
    fila.push(leitura('Outro'));
    const { arquivo } = await enviar('ana', id);
    fila.push(holerite('2026-10'));
    const r = await post('ana', 'reprocessar_documento', { id: arquivo.id });
    assert.equal(r.status, 200, r.erro);
    assert.equal(r.arquivo.status, 'extraido');
    assert.equal(r.arquivo.nome_arquivo, '06_REQ_Holerite_2026-10.jpg');
    assert.equal(r.arquivo.tokens_entrada, 4000, 'soma as duas leituras');
    assert.equal(g.arquivos[arquivo.drive_file_id].name, '06_REQ_Holerite_2026-10.jpg');
    const enviado = ia.ultimo.messages[0].content.find((c) => c.type === 'image');
    assert.equal(enviado.source.data, JPEG.toString('base64'), 'a IA recebe os bytes que estão no Drive');
    assert.doesNotMatch(JSON.stringify(ia.ultimo.messages), /O corretor conferiu/);
  });

  test('depois de corrigir, a correção vai como dica', async () => {
    const id = await fichaCom();
    fila.push(leitura('Outro'));
    const { arquivo } = await enviar('ana', id);
    await post('ana', 'corrigir_documento', { id: arquivo.id, codigo: 'ZairyuCard', detalhe: 'Verso' });
    fila.push(zairyu('Verso'));
    const r = await post('ana', 'reprocessar_documento', { id: arquivo.id });
    assert.match(JSON.stringify(ia.ultimo.messages), /O corretor conferiu o arquivo e diz que o tipo é ZairyuCard, verso/);
    assert.equal(r.arquivo.extracao.campos.nascimento.valor, '1990-05-12', 'os campos vêm da releitura');
    assert.equal(r.arquivo.extracao.corrigido, true);

    // a IA insiste em outro tipo: fica o do corretor, com aviso
    fila.push(leitura('Menkyo', { lado: 'Frente' }));
    const r2 = await post('ana', 'reprocessar_documento', { id: arquivo.id });
    assert.equal(r2.arquivo.codigo, 'ZairyuCard');
    assert.equal(r2.arquivo.nome_arquivo, '01_REQ_ZairyuCard_Verso.jpg');
    assert.match(r2.arquivo.extracao.avisos.join(' '), /ficou o que o corretor corrigiu/);
  });

  test('マイナンバー na releitura: arquivo vai para a lixeira e o registro fica bloqueado', async () => {
    const id = await fichaCom();
    fila.push(leitura('Gensen', { campos: [{ campo: 'ano', valor: 2025, confianca: 'alta', trecho_origem: null }] }));
    const { arquivo } = await enviar('ana', id, { arquivo: foto(PDF, 'application/pdf') });
    fila.push(leitura('Gensen', { tem_my_number: true }));
    const r = await post('ana', 'reprocessar_documento', { id: arquivo.id });
    assert.equal(r.arquivo.status, 'bloqueado');
    assert.equal(r.arquivo.drive_file_id, null);
    assert.equal(r.arquivo.nome_arquivo, '');
    assert.equal(g.arquivos[arquivo.drive_file_id].trashed, true);
  });

  test('falha da IA vira erro sem perder o arquivo; arquivo sumido do Drive dá 409', async () => {
    const id = await fichaCom();
    fila.push(zairyu());
    const { arquivo } = await enviar('ana', id);
    fila.push(Object.assign(new Error('overloaded'), { status: 529 }));
    const r = await post('ana', 'reprocessar_documento', { id: arquivo.id });
    assert.equal(r.arquivo.status, 'erro');
    assert.equal(r.arquivo.drive_file_id, arquivo.drive_file_id);
    assert.equal(r.arquivo.nome_arquivo, arquivo.nome_arquivo);

    g.arquivos[arquivo.drive_file_id].trashed = true;
    const sumiu = await post('ana', 'reprocessar_documento', { id: arquivo.id });
    assert.equal(sumiu.status, 409);
    assert.match(sumiu.erro, /não está mais no Drive/);
    assert.equal((await post('bia', 'reprocessar_documento', { id: arquivo.id })).status, 404);
  });
});

describe('marcar aplicados', () => {
  test('só documentos lidos desta ficha; outro corretor não; erro/bloqueado não mudam', async () => {
    const id = await fichaCom();
    const outra = await fichaCom('ana', 'Outra 見本');
    fila.push(zairyu(), Object.assign(new Error('x'), { status: 529 }), zairyu('Verso'));
    const a = (await enviar('ana', id)).arquivo;
    const b = (await enviar('ana', id)).arquivo;        // erro
    const c = (await enviar('ana', outra)).arquivo;     // de outra ficha
    assert.equal((await post('bia', 'marcar_aplicados', { ficha_id: id, ids: [a.id] })).status, 404);
    assert.equal((await post('ana', 'marcar_aplicados', { ficha_id: id, ids: [] })).status, 422);
    assert.equal((await post('ana', 'marcar_aplicados', { ficha_id: id, ids: ['x'] })).status, 400);
    const r = await post('ana', 'marcar_aplicados', { ficha_id: id, ids: [a.id, b.id, c.id] });
    assert.deepEqual(r.aplicados, [a.id]);
    const st = Object.fromEntries(sbf.db.tabelas.acomp_ficha_arquivo.map((x) => [x.id, x.status]));
    assert.deepEqual([st[a.id], st[b.id], st[c.id]], ['aplicado', 'erro', 'extraido']);
    assert.equal(r.pasta, undefined, 'pasta com nome de cliente não muda');
  });

  test('pasta NOVO ganha o nome que a leitura pôs na ficha; nome já usado → (2); depois não mexe mais', async () => {
    const semNome = async (nome) => {
      const id = await fichaCom('ana', '');
      fila.push(zairyu());
      const { arquivo, pasta } = await enviar('ana', id);
      assert.match(pasta.nome, /^NOVO – /);
      const { ficha } = await get('ana', 'ficha', { id });
      const s = await post('ana', 'salvar_ficha', { id, versao: ficha.versao, mudanca: { ficha: { ...ficha.ficha, nome } } });
      assert.equal(s.status, 200, s.erro);
      return { id, arquivo, pasta };
    };
    const um = await semNome('Silva Teste Joao');
    const r = await post('ana', 'marcar_aplicados', { ficha_id: um.id, ids: [um.arquivo.id] });
    assert.equal(r.status, 200, r.erro);
    assert.equal(r.pasta.nome, 'SILVA TESTE JOAO');
    assert.equal(r.pasta.id, um.pasta.id, 'a mesma pasta, renomeada');
    assert.equal(g.arquivos[um.pasta.id].name, 'SILVA TESTE JOAO');
    assert.equal((await get('ana', 'documentos', { ficha_id: um.id })).pasta.nome, 'SILVA TESTE JOAO');
    assert.equal((await post('ana', 'marcar_aplicados', { ficha_id: um.id, ids: [um.arquivo.id] })).pasta, undefined);

    const dois = await semNome('silva teste joao');
    const r2 = await post('ana', 'marcar_aplicados', { ficha_id: dois.id, ids: [dois.arquivo.id] });
    assert.equal(r2.pasta.nome, 'SILVA TESTE JOAO (2)', 'nunca junta com a pasta de outra ficha');
  });

  test('pasta com o nome digitado no lead: ganha o nome lido no documento só com nome_lido', async () => {
    const id = await fichaCom('ana', 'joão');
    fila.push(zairyu());
    const { arquivo, pasta } = await enviar('ana', id);
    assert.equal(pasta.nome, 'JOÃO');
    const { ficha } = await get('ana', 'ficha', { id });
    assert.equal((await post('ana', 'salvar_ficha', { id, versao: ficha.versao, mudanca: { ficha: { ...ficha.ficha, nome: 'TESTE MIHON' } } })).status, 200);
    assert.equal((await post('ana', 'marcar_aplicados', { ficha_id: id, ids: [arquivo.id] })).pasta, undefined, 'sem nome_lido: fica');
    const r = await post('ana', 'marcar_aplicados', { ficha_id: id, ids: [arquivo.id], nome_lido: true });
    assert.equal(r.pasta.nome, 'TESTE MIHON');
    assert.equal(g.arquivos[pasta.id].name, 'TESTE MIHON');
    assert.equal((await post('ana', 'marcar_aplicados', { ficha_id: id, ids: [arquivo.id], nome_lido: true })).pasta, undefined, 'já tem o nome');
  });
});

describe('miniaturas', () => {
  test('data: URL por documento; sem miniatura ou com falha → null; outro corretor não vê', async () => {
    const id = await fichaCom();
    fila.push(zairyu(), zairyu('Verso'), Object.assign(new Error('x'), { status: 529 }));
    const a = (await enviar('ana', id)).arquivo;
    const b = (await enviar('ana', id)).arquivo;
    const c = (await enviar('ana', id)).arquivo;   // erro: sem arquivo no Drive
    g.arquivos[b.drive_file_id].miniatura = false;
    const r = await get('ana', 'miniaturas', { ficha_id: id });
    assert.equal(r.status, 200);
    assert.match(r.miniaturas[a.id], /^data:image\/jpeg;base64,/);
    assert.equal(r.miniaturas[b.id], null);
    assert.equal(c.id in r.miniaturas, false);
    assert.equal((await get('bia', 'miniaturas', { ficha_id: id })).status, 404);
    const pedidosAoGoogle = g.chamadas.filter((x) => x.url.hostname === 'lh3.googleusercontent.com');
    assert.equal(pedidosAoGoogle.length, 1);
  });
});

describe('log', () => {
  test('só id, status e tokens — nada do documento', async () => {
    const id = await fichaCom();
    fila.push(leitura('Gensen', {
      pessoa_nome_lido: 'NOME SECRETO',
      campos: [{ campo: 'renda_gensen', valor: 4850000, confianca: 'alta', trecho_origem: '支払金額 4,850,000' },
        { campo: 'empresa', valor: 'EMPRESA SECRETA', confianca: 'alta', trecho_origem: null }],
    }));
    fila.push(Object.assign(new Error('boom'), { status: 500 }));
    await enviar('ana', id, { arquivo: foto(PDF, 'application/pdf') });
    await enviar('ana', id);
    const tudo = logs.join('\n');
    assert.ok(logs.length >= 2, 'houve log');
    assert.doesNotMatch(tudo, /SECRET|4850000|4,850,000|ficticio|base64/);
    assert.doesNotMatch(tudo, new RegExp(JPEG.toString('base64').slice(0, 12).replace(/[+/]/g, '.')));
  });
});

describe('PDFs para o banco', () => {
  const pdfsNoDrive = (nome) => doDrive().filter((f) => f.name === nome && !f.trashed);
  const paginas = async (f) => (await PDFDocument.load(f.bytes)).getPageCount();

  test('個人書類.pdf: junta os lidos na ordem do banco, na pasta do cliente; de novo, mesmo arquivo', async () => {
    const id = await fichaCom('ana', 'Teste 見本');
    fila.push(zairyu('Verso'), holerite('2026-09'), zairyu('Frente'), leitura('ContratoTrabalho', { detalhe: 'p1' }));
    await enviar('ana', id, { arquivo: foto(JPEG_8x5) });
    await enviar('ana', id, { arquivo: foto(png(5, 8), 'image/png') });
    await enviar('ana', id, { arquivo: foto(JPEG_8x5) });
    await enviar('ana', id, { arquivo: foto(JPEG_8x5) });

    const r = await post('ana', 'gerar_kojin_shorui', { ficha_id: id });
    assert.equal(r.status, 200, r.erro);
    assert.equal(r.paginas, 2, '在留カード frente+verso numa página, holerite noutra');
    assert.equal(r.incluidos, 3);
    assert.deepEqual(r.fora, [{ nome: '04_REQ_ContratoTrabalho_p1.jpg', motivo: 'não faz parte do 個人書類' }]);
    assert.deepEqual(r.problemas, []);
    assert.equal(r.arquivo.nome, '個人書類.pdf');
    assert.equal(r.arquivo.substituiu, false);
    assert.match(r.arquivo.link, /^https:\/\/drive\.google\.com\/file\/d\//);
    const [noDrive] = pdfsNoDrive('個人書類.pdf');
    assert.deepEqual(noDrive.parents, [r.pasta.id]);
    assert.equal(noDrive.mimeType, 'application/pdf');
    assert.equal(await paginas(noDrive), 2);

    // gerar de novo: o mesmo arquivo no Drive, versão nova
    fila.push(holerite('2026-10'));
    await enviar('ana', id, { arquivo: foto(JPEG_8x5) });
    const r2 = await post('ana', 'gerar_kojin_shorui', { ficha_id: id });
    assert.deepEqual([r2.status, r2.arquivo.id, r2.arquivo.substituiu, r2.paginas], [200, r.arquivo.id, true, 3]);
    assert.equal(pdfsNoDrive('個人書類.pdf').length, 1);
    assert.equal(await paginas(pdfsNoDrive('個人書類.pdf')[0]), 3);

    // log: ficha, páginas e tamanho — nada dos documentos
    const linha = logs.find((l) => l.includes('個人書類'));
    assert.match(linha, /"paginas":2/);
    assert.doesNotMatch(logs.join('\n'), /TESTE MIHON|312345|1990-05-12/);
  });

  test('sem documento lido: 422; sem consentimento: 409; outro corretor: 404', async () => {
    const id = await fichaCom('ana');
    assert.equal((await post('ana', 'gerar_kojin_shorui', { ficha_id: id })).status, 422);
    const sem = await fichaCom('ana', 'Outro 見本', { consentir: false });
    assert.equal((await post('ana', 'gerar_kojin_shorui', { ficha_id: sem })).status, 409);
    fila.push(zairyu());
    await enviar('ana', id, { arquivo: foto(JPEG_8x5) });
    assert.equal((await post('bia', 'gerar_kojin_shorui', { ficha_id: id })).status, 404);
    assert.equal(pdfsNoDrive('個人書類.pdf').length, 0);
    assert.equal((await post('admin', 'gerar_kojin_shorui', { ficha_id: id })).status, 200, 'admin pode');
  });

  test('arquivo que sumiu do Drive fica de fora com o motivo; nenhum abriu: 422 e nada salvo', async () => {
    const id = await fichaCom('ana');
    fila.push(zairyu('Frente'), holerite('2026-09'));
    const a = (await enviar('ana', id, { arquivo: foto(JPEG_8x5) })).arquivo;
    const b = (await enviar('ana', id, { arquivo: foto(JPEG_8x5) })).arquivo;
    g.arquivos[b.drive_file_id].trashed = true;
    const r = await post('ana', 'gerar_kojin_shorui', { ficha_id: id });
    assert.equal(r.status, 200);
    assert.deepEqual(r.fora, []);
    assert.deepEqual(r.problemas, [{ nome: b.nome_arquivo, motivo: 'não está mais no Drive (apagado ou movido)' }]);
    g.arquivos[a.drive_file_id].trashed = true;
    pdfsNoDrive('個人書類.pdf').forEach((f) => { f.trashed = true; });
    const r2 = await post('ana', 'gerar_kojin_shorui', { ficha_id: id });
    assert.equal(r2.status, 422);
    assert.equal(r2.problemas.length, 2);
    assert.equal(pdfsNoDrive('個人書類.pdf').length, 0);
  });

  test('ローン審査用シート e 資金計画書: o PDF da impressão na pasta do cliente (criada se preciso)', async () => {
    const id = await fichaCom('ana', 'Silva Teste');
    const ficha = await get('ana', 'ficha', { id });
    const salvo = await post('ana', 'salvar_ficha', {
      id, versao: ficha.ficha.versao,
      mudanca: { codevedor: { ...ficha.ficha.codevedor, ativo: true, nome: 'Maria Teste' } },
    });
    assert.equal(salvo.status, 200, salvo.erro);

    const r = await post('ana', 'salvar_impresso', { ficha_id: id, tipo: 'ficha' });
    assert.equal(r.status, 200, r.erro);
    assert.equal(r.arquivo.nome, 'ローン審査用シート.pdf');
    assert.equal(r.pasta.nome, 'SILVA TESTE');
    assert.equal(r.pasta.criada, true);
    const [shinsa] = pdfsNoDrive('ローン審査用シート.pdf');
    assert.deepEqual(shinsa.parents, [r.pasta.id]);
    assert.equal(await paginas(shinsa), 2, 'requerente e 連帯');
    assert.equal(shinsa.bytes.subarray(0, 5).toString('latin1'), '%PDF-');

    const s = await post('ana', 'salvar_impresso', { ficha_id: id, tipo: 'sim' });
    assert.equal(s.status, 200, s.erro);
    assert.equal(s.arquivo.nome, '資金計画書.pdf');
    assert.equal(s.pasta.id, r.pasta.id, 'mesma pasta');
    assert.equal(await paginas(pdfsNoDrive('資金計画書.pdf')[0]), 1);

    const de_novo = await post('ana', 'salvar_impresso', { ficha_id: id, tipo: 'sim' });
    assert.deepEqual([de_novo.arquivo.id, de_novo.arquivo.substituiu], [s.arquivo.id, true]);
    assert.equal((await post('ana', 'salvar_impresso', { ficha_id: id, tipo: 'outro' })).status, 422);
    assert.equal((await post('bia', 'salvar_impresso', { ficha_id: id, tipo: 'ficha' })).status, 404);
    assert.ok(logs.some((l) => l.includes('impresso no Drive')));
    assert.doesNotMatch(logs.join('\n'), /SILVA|Maria Teste/);
  });

  test('salvar impresso: não pede o consentimento da aba Documentos; pasta com o mesmo nome, a mesma pergunta do envio', async () => {
    const sem = await fichaCom('ana', 'Souza Teste', { consentir: false });
    const livre = await post('ana', 'salvar_impresso', { ficha_id: sem, tipo: 'ficha' });
    assert.equal(livre.status, 200, livre.erro);
    assert.equal(livre.pasta.nome, 'SOUZA TESTE');
    assert.deepEqual(pdfsNoDrive('ローン審査用シート.pdf')[0].parents, [livre.pasta.id]);

    g.arquivos.antiga = { name: 'SILVA TESTE', mimeType: PASTA, parents: ['raiz-1'], trashed: false };
    const id = await fichaCom('ana', 'Silva Teste');
    const r = await post('ana', 'salvar_impresso', { ficha_id: id, tipo: 'sim' });
    assert.equal(r.status, 409);
    assert.deepEqual(r.pasta_existente.map((p) => p.id), ['antiga']);
    assert.equal(pdfsNoDrive('資金計画書.pdf').length, 0, 'nada salvo antes da resposta');
    const ok = await post('ana', 'salvar_impresso', { ficha_id: id, tipo: 'sim', pasta: { acao: 'vincular', id: 'antiga' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(pdfsNoDrive('資金計画書.pdf')[0].parents, ['antiga']);
  });
});
