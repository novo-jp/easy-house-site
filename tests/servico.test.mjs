/**
 * Camada de serviço (fase 1 do plano Gabriel): lib/servico-*.mjs.
 * Rodar: node --test tests/
 *
 * Roda contra o Supabase em memória (tests/apoio/supabase-falso.mjs). Segura:
 *   - o painel continua fazendo o mesmo, agora pela camada de serviço;
 *   - versão: gravar com a versão velha é recusado, e duas gravações juntas
 *     não apagam uma à outra;
 *   - idempotência: repetir com a mesma chave não duplica;
 *   - o limite do Gabriel: autorizado por administrador, grava em qualquer
 *     processo (decisão de 08/12/2026); autorizado por corretor, só nos dele;
 *   - a auditoria não guarda conteúdo (nome de cliente, título).
 */

import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { criarSupabaseFalso } from './apoio/supabase-falso.mjs';

const BASE = 'http://supabase.falso';
process.env.SUPABASE_URL = BASE;
process.env.SUPABASE_SERVICE_KEY = 'chave-de-teste-que-nao-abre-nada-0123456789';
delete process.env.SESSAO_SEGREDO;

const U = {
  admin: '00000000-0000-4000-8000-000000000001',
  alan: '00000000-0000-4000-8000-000000000002',
  lu: '00000000-0000-4000-8000-000000000003',
  cliente: '00000000-0000-4000-8000-000000000004',
};
const PERFIS = {
  admin: { user_id: U.admin, usuario: 'teste-admin', nome: 'Admin Teste', papel: 'admin', ativo: true },
  alan: { user_id: U.alan, usuario: 'teste-alan', nome: 'Alan Teste', papel: 'corretor', ativo: true },
  lu: { user_id: U.lu, usuario: 'teste-lu', nome: 'Lu Teste', papel: 'corretor', ativo: true },
  cliente: { user_id: U.cliente, usuario: 'teste-cliente', nome: 'Cliente Teste', papel: 'cliente', ativo: true },
};

let falso; let handler; let emitirCookie;
let S;   // módulos de serviço

function novoBanco() {
  falso = criarSupabaseFalso({
    tabelas: { acomp_usuario: Object.values(PERFIS).map((p) => ({ ...p, whatsapp: null, ultimo_acesso: null })) },
  });
  globalThis.fetch = falso.comoFetch(BASE);
}
const T = () => falso.db.tabelas;

async function chamar(quem, acao, dados = {}) {
  const req = {
    method: 'POST', url: '/api/painel',
    headers: { host: 'localhost:3000', 'content-type': 'application/json', 'x-painel': '1' },
    body: { acao, ...dados },
  };
  if (quem) req.headers.cookie = emitirCookie(req, U[quem]).split(';')[0];
  const res = {
    codigo: 200, corpo: null, setHeader() {},
    status(c) { this.codigo = c; return this; },
    json(o) { this.corpo = o; return this; },
  };
  await handler(req, res);
  return { status: res.codigo, ...res.corpo };
}

const painel = (quem) => S.base.contexto(PERFIS[quem], { canal: 'painel' });
const gabriel = (quem = 'alan') => S.base.contexto(PERFIS[quem], { canal: 'gabriel', solicitante: 'Alan' });
async function recusa(promessa, status) {
  await assert.rejects(promessa, (e) => {
    assert.ok(e instanceof S.base.Recusa, `esperava Recusa, veio ${e}`);
    assert.equal(e.status, status, e.message);
    return true;
  });
}

before(async () => {
  novoBanco();
  handler = (await import('../api/painel.mjs')).default;
  ({ emitirCookie } = await import('../lib/painel-sessao.mjs'));
  S = {
    base: await import('../lib/servico-base.mjs'),
    proc: await import('../lib/servico-processos.mjs'),
    agenda: await import('../lib/servico-agenda.mjs'),
  };
});
beforeEach(() => novoBanco());

describe('o painel faz o mesmo de antes, agora pela camada de serviço', () => {
  test('criar processo: etapas e documentos do modelo, corretor escolhido, auditoria sem o nome', async () => {
    const r = await chamar('admin', 'criar_processo', { cliente_nome: 'HAYASHIDA MARISA', banco: 'rokin', corretor_id: U.lu });
    assert.equal(r.status, 200);
    const p = T().acomp_processo.find((x) => x.id === r.id);
    assert.equal(p.corretor_id, U.lu);
    assert.equal(r.versao, p.atualizado_em);
    assert.ok(T().acomp_etapa.filter((e) => e.processo_id === r.id).length > 3);
    assert.ok(T().acomp_documento.filter((d) => d.processo_id === r.id).length > 3);
    const [a] = T().acomp_auditoria;
    assert.equal(a.canal, 'painel');
    assert.equal(a.operacao, 'criar_processo');
    assert.equal(a.alvo, r.id);
    assert.ok(!JSON.stringify(T().acomp_auditoria).includes('HAYASHIDA'));
  });

  test('erros de sempre: nome vazio, banco inválido, cliente sem permissão', async () => {
    assert.equal((await chamar('alan', 'criar_processo', { cliente_nome: ' ', banco: 'rokin' })).status, 422);
    assert.equal((await chamar('alan', 'criar_processo', { cliente_nome: 'X', banco: 'nao-existe' })).status, 422);
    assert.equal((await chamar('cliente', 'criar_processo', { cliente_nome: 'X', banco: 'rokin' })).status, 403);
    assert.equal(T().acomp_processo.length, 0);
  });

  test('etapa: data, concluir e reabrir; processo inexistente é 404', async () => {
    const { id } = await chamar('alan', 'criar_processo', { cliente_nome: 'TANI KENJI', banco: 'rokin' });
    const etapa = T().acomp_etapa.find((e) => e.processo_id === id);
    let r = await chamar('lu', 'etapa', { etapa_id: etapa.id, operacao: 'data', data: '2026-12-20T05:00:00Z' });
    assert.equal(r.status, 200);   // no painel, a equipe inteira grava em qualquer processo
    assert.equal(etapa.data_prevista, '2026-12-20T05:00:00.000Z');
    r = await chamar('alan', 'etapa', { etapa_id: etapa.id, operacao: 'concluir' });
    assert.ok(etapa.concluida_em);
    r = await chamar('alan', 'etapa', { etapa_id: etapa.id, operacao: 'reabrir' });
    assert.equal(etapa.concluida_em, null);
    assert.equal((await chamar('alan', 'etapa', { etapa_id: etapa.id, operacao: 'voar' })).status, 400);
    assert.equal((await chamar('alan', 'etapa', { etapa_id: etapa.id, operacao: 'data', data: 'ontem' })).status, 422);
    assert.equal((await chamar('alan', 'etapa', { etapa_id: '00000000-0000-4000-8000-0000000000ff', operacao: 'concluir' })).status, 404);
  });

  test('compromisso do processo: adicionar e remover devolvem a lista, como antes', async () => {
    const { id } = await chamar('alan', 'criar_processo', { cliente_nome: 'ITO', banco: 'rokin' });
    const a = await chamar('alan', 'evento', { processo_id: id, operacao: 'adicionar', titulo: 'Buscar o Juminhyo', data: '2026-12-15T01:00:00Z' });
    assert.equal(a.status, 200);
    assert.equal(a.eventos.length, 1);
    assert.equal(a.eventos[0].criado_por, 'Alan Teste');
    const b = await chamar('alan', 'evento', { processo_id: id, operacao: 'remover', evento_id: a.eventos[0].id });
    assert.deepEqual(b.eventos, []);
    assert.equal((await chamar('alan', 'evento', { processo_id: id, operacao: 'adicionar', titulo: '', data: '2026-12-15' })).status, 422);
    assert.equal((await chamar('alan', 'evento', { processo_id: id, operacao: 'adicionar', titulo: 'X' })).status, 422);
  });

  test('editar o cadastro e trocar de banco continuam iguais', async () => {
    const { id } = await chamar('alan', 'criar_processo', { cliente_nome: 'CASTELO', banco: 'rokin' });
    const r = await chamar('alan', 'editar_processo', { processo_id: id, campos: { casa_titulo: 'Casa em Toyota', casa_preco_yen: 26990000 } });
    assert.equal(r.status, 200);
    const p = T().acomp_processo.find((x) => x.id === id);
    assert.equal(p.casa_titulo, 'Casa em Toyota');
    assert.equal((await chamar('alan', 'editar_processo', { processo_id: id, campos: { casa_preco_yen: 26990 } })).status, 422);
    assert.equal((await chamar('alan', 'editar_processo', { processo_id: id, campos: { cliente_nome: '' } })).status, 422);
    const audit = T().acomp_auditoria.filter((x) => x.operacao === 'editar_processo');
    assert.deepEqual(audit[0].detalhes.campos.sort(), ['casa_preco_yen', 'casa_titulo']);
    assert.ok(!JSON.stringify(audit).includes('Toyota'));
  });
});

describe('versão: ninguém grava por cima do que não leu', () => {
  test('gravar com a versão velha é 409 e não muda nada; com a atual, grava e devolve a nova', async () => {
    const { id, versao } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'KLEBER', banco: 'rokin' });
    const etapa = T().acomp_etapa.find((e) => e.processo_id === id);
    const r1 = await S.proc.mexerEtapa(painel('alan'), etapa.id, 'data', { data: '2026-12-20T05:00:00Z', versao });
    assert.notEqual(r1.versao, versao);
    await recusa(S.proc.mexerEtapa(painel('alan'), etapa.id, 'data', { data: '2026-12-21T05:00:00Z', versao }), 409);
    assert.equal(etapa.data_prevista, '2026-12-20T05:00:00.000Z');
    const r2 = await S.agenda.mexerCompromisso(painel('alan'), id, 'adicionar', { titulo: 'Banco', data: '2026-12-22T01:00:00Z' }, { versao: r1.versao });
    assert.equal(r2.eventos.length, 1);
    await recusa(S.agenda.mexerCompromisso(painel('alan'), id, 'adicionar', { titulo: 'Outro', data: '2026-12-23T01:00:00Z' }, { versao: r1.versao }), 409);
  });

  test('dois "adicionar compromisso" ao mesmo tempo: os dois ficam (antes um apagava o outro)', async () => {
    const { id } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'KABAYASHI', banco: 'rokin' });
    await Promise.all([
      S.agenda.mexerCompromisso(painel('alan'), id, 'adicionar', { titulo: 'A', data: '2026-12-22T01:00:00Z' }),
      S.agenda.mexerCompromisso(painel('lu'), id, 'adicionar', { titulo: 'B', data: '2026-12-23T01:00:00Z' }),
      S.agenda.mexerCompromisso(painel('admin'), id, 'adicionar', { titulo: 'C', data: '2026-12-24T01:00:00Z' }),
    ]);
    const p = T().acomp_processo.find((x) => x.id === id);
    assert.deepEqual(p.extras.eventos.map((e) => e.titulo).sort(), ['A', 'B', 'C']);
  });

  test('a versão nova é sempre maior, mesmo no mesmo milissegundo', async () => {
    const { id } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'X', banco: 'rokin' });
    const p = T().acomp_processo.find((x) => x.id === id);
    p.atualizado_em = new Date(Date.now() + 60_000).toISOString();   // relógio do banco à frente
    const antes = p.atualizado_em;
    const r = await S.agenda.mexerCompromisso(painel('alan'), id, 'adicionar', { titulo: 'A', data: '2026-12-22T01:00:00Z' });
    assert.ok(Date.parse(r.versao) > Date.parse(antes));
  });
});

describe('remarcar compromisso (para o Gabriel, fase 4)', () => {
  test('muda a data e mantém o mesmo id; id que não existe é 404', async () => {
    const { id } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'TANI', banco: 'rokin' });
    const { evento } = await S.agenda.mexerCompromisso(painel('alan'), id, 'adicionar', { titulo: 'Prefeitura', data: '2026-12-15T01:00:00Z' });
    const r = await S.agenda.mexerCompromisso(gabriel(), id, 'remarcar', { evento_id: evento.id, data: '2026-12-16T02:00:00Z' });
    assert.equal(r.evento.id, evento.id);
    assert.equal(r.evento.data, '2026-12-16T02:00:00.000Z');
    assert.equal(r.evento.titulo, 'Prefeitura');
    assert.equal(r.evento.atualizado_por, 'Gabriel (Alan Teste)');
    assert.equal(r.eventos.length, 1);
    await recusa(S.agenda.mexerCompromisso(gabriel(), id, 'remarcar', { evento_id: 'nao-existe', data: '2026-12-16T02:00:00Z' }), 404);
    await recusa(S.agenda.mexerCompromisso(gabriel(), id, 'remarcar', { evento_id: evento.id }), 422);
  });
});

describe('idempotência: repetir o pedido não duplica', () => {
  test('mesma chave → um processo só, e a repetição devolve a primeira resposta', async () => {
    const a = await S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'conversa-1:criar-ito' });
    const b = await S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'conversa-1:criar-ito' });
    assert.equal(T().acomp_processo.length, 1);
    assert.equal(b.id, a.id);
    assert.equal(b.repetido, true);
    // a chave é de cada pessoa: a mesma chave de outra pessoa é outro pedido
    await S.proc.criarProcesso(gabriel('lu'), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'conversa-1:criar-ito' });
    assert.equal(T().acomp_processo.length, 2);
  });

  test('chave usada em outra operação é 409; chave malformada é 400', async () => {
    const { id } = await S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'chave-unica-123' });
    await recusa(S.agenda.mexerCompromisso(gabriel(), id, 'adicionar', { titulo: 'A', data: '2026-12-22T01:00:00Z' }, { chave: 'chave-unica-123' }), 409);
    await recusa(S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'curta' }), 400);
  });

  test('falhou: a reserva sai e a repetição pode tentar de novo', async () => {
    await recusa(S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'nao-existe' }, { chave: 'tentativa-que-falha' }), 422);
    assert.equal(T().acomp_idempotencia.length, 0);
    const { id } = await S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'tentativa-que-falha' });
    // erro depois de reservar (compromisso em processo de outra pessoa): reserva apagada
    const daLu = (await S.proc.criarProcesso(painel('lu'), { cliente_nome: 'TANI', banco: 'rokin' })).id;
    await recusa(S.agenda.mexerCompromisso(gabriel(), daLu, 'adicionar', { titulo: 'A', data: '2026-12-22T01:00:00Z' }, { chave: 'compromisso-recusado' }), 403);
    assert.ok(!T().acomp_idempotencia.some((r) => r.chave.endsWith('compromisso-recusado')));
    assert.ok(id);
  });

  test('reserva abandonada (a função caiu no meio) não trava para sempre', async () => {
    T().acomp_idempotencia.push({ chave: `gabriel:${U.alan}:caiu-no-meio`, operacao: 'criar_processo', status: 'em_andamento', criado_em: new Date(Date.now() - 10 * 60_000).toISOString() });
    const r = await S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'caiu-no-meio' });
    assert.ok(r.id);
    // e a recente ainda em andamento é 409 (não executa duas vezes)
    T().acomp_idempotencia.push({ chave: `gabriel:${U.alan}:ainda-rodando`, operacao: 'criar_processo', status: 'em_andamento', criado_em: new Date().toISOString() });
    await recusa(S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'ainda-rodando' }), 409);
  });

  test('sem o SQL da tabela: 503 com o aviso, e sem chave segue funcionando', async () => {
    delete T().acomp_idempotencia;
    await recusa(S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin' }, { chave: 'sem-tabela-ainda' }), 503);
    assert.ok((await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'ITO', banco: 'rokin' })).id);
  });
});

describe('Gabriel autorizado por CORRETOR: grava só no que é dele', () => {
  test('cria sempre com quem autorizou como corretor, mesmo pedindo outro', async () => {
    const { id } = await S.proc.criarProcesso(gabriel(), { cliente_nome: 'ITO', banco: 'rokin', corretor_id: U.lu });
    assert.equal(T().acomp_processo.find((x) => x.id === id).corretor_id, U.alan);
  });

  test('processo de outra corretora: nenhuma gravação passa', async () => {
    const { id } = await S.proc.criarProcesso(painel('lu'), { cliente_nome: 'TANI', banco: 'rokin' });
    const etapa = T().acomp_etapa.find((e) => e.processo_id === id);
    const { evento } = await S.agenda.mexerCompromisso(painel('lu'), id, 'adicionar', { titulo: 'A', data: '2026-12-22T01:00:00Z' });
    const antes = JSON.stringify(T().acomp_processo.find((x) => x.id === id));
    await recusa(S.proc.mexerEtapa(gabriel(), etapa.id, 'concluir'), 403);
    await recusa(S.proc.mexerEtapa(gabriel(), etapa.id, 'data', { data: '2026-12-20T05:00:00Z' }), 403);
    await recusa(S.agenda.mexerCompromisso(gabriel(), id, 'adicionar', { titulo: 'B', data: '2026-12-22T01:00:00Z' }), 403);
    await recusa(S.agenda.mexerCompromisso(gabriel(), id, 'remarcar', { evento_id: evento.id, data: '2026-12-23T01:00:00Z' }), 403);
    await recusa(S.agenda.mexerCompromisso(gabriel(), id, 'remover', { evento_id: evento.id }), 403);
    assert.equal(etapa.concluida_em, null);
    assert.equal(etapa.data_prevista, null);
    assert.equal(JSON.stringify(T().acomp_processo.find((x) => x.id === id)), antes);
  });

  test('no processo de quem autorizou: conclui, marca data e mexe em compromissos', async () => {
    const { id } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'ITO', banco: 'rokin' });
    const etapa = T().acomp_etapa.find((e) => e.processo_id === id);
    await S.proc.mexerEtapa(gabriel(), etapa.id, 'data', { data: '2026-12-20T05:00:00Z' });
    await S.proc.mexerEtapa(gabriel(), etapa.id, 'concluir');
    assert.ok(etapa.concluida_em);
    const { evento } = await S.agenda.mexerCompromisso(gabriel(), id, 'adicionar', { titulo: 'Banco', data: '2026-12-22T01:00:00Z' });
    assert.equal(evento.criado_por, 'Gabriel (Alan Teste)');
    await S.agenda.mexerCompromisso(gabriel(), id, 'remover', { evento_id: evento.id });
    const a = T().acomp_auditoria.filter((x) => x.canal === 'gabriel');
    assert.ok(a.length >= 4);
    assert.ok(a.every((x) => x.ator === 'teste-alan' && x.solicitante === 'Alan'));
  });

  test('no que é dele: edita o cadastro e reabre etapa; nunca troca corretor nem banco', async () => {
    const { id } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'ITO', banco: 'rokin' });
    const etapa = T().acomp_etapa.find((e) => e.processo_id === id);
    for (const campos of [{ corretor_id: U.lu }, { banco: 'flat35' }, { cliente_nome: 'Outro', banco: 'flat35' }]) {
      await recusa(S.proc.editarProcesso(gabriel(), id, campos), 403);
    }
    await S.proc.editarProcesso(gabriel(), id, { cliente_nome: 'ITO KENJI', arquivado: true });
    await S.proc.mexerEtapa(gabriel(), etapa.id, 'concluir');
    await S.proc.mexerEtapa(gabriel(), etapa.id, 'reabrir');
    const p = T().acomp_processo.find((x) => x.id === id);
    assert.equal(p.cliente_nome, 'ITO KENJI');
    assert.equal(p.arquivado, true);
    assert.equal(p.corretor_id, U.alan);
    assert.equal(p.banco, 'rokin');
    assert.equal(etapa.concluida_em, null);
  });

  test('agenda da equipe: só os compromissos de quem autorizou', async () => {
    const meu = await S.agenda.mexerCompromissoEquipe(gabriel(), 'adicionar', { dono_id: U.alan, titulo: 'Dentista', data: '2026-12-22T01:00:00Z' });
    assert.equal(meu.evento.criado_por, 'Gabriel (Alan Teste)');
    await recusa(S.agenda.mexerCompromissoEquipe(gabriel(), 'adicionar', { dono_id: U.lu, titulo: 'X', data: '2026-12-22T01:00:00Z' }), 403);
    const daLu = await S.agenda.mexerCompromissoEquipe(painel('lu'), 'adicionar', { dono_id: U.lu, titulo: 'Y', data: '2026-12-22T01:00:00Z' });
    await recusa(S.agenda.mexerCompromissoEquipe(gabriel(), 'remover', { evento_id: daLu.evento.id }), 403);
    assert.equal(T().acomp_evento_equipe.length, 2);
    await S.agenda.mexerCompromissoEquipe(gabriel(), 'remover', { evento_id: meu.evento.id });
    assert.equal(T().acomp_evento_equipe.length, 1);
  });

  test('cliente não grava nem pelo serviço direto', async () => {
    const cli = S.base.contexto(PERFIS.cliente, { canal: 'gabriel' });
    await recusa(S.proc.criarProcesso(cli, { cliente_nome: 'X', banco: 'rokin' }), 403);
    await recusa(S.agenda.mexerCompromissoEquipe(cli, 'adicionar', { dono_id: U.cliente, titulo: 'X', data: '2026-12-22' }), 403);
  });
});

describe('Gabriel autorizado por ADMINISTRADOR: sem trava por corretor (decisão de 08/12/2026)', () => {
  const adm = () => gabriel('admin');

  test('cria escolhendo o corretor (ex.: processo do Alan)', async () => {
    const { id } = await S.proc.criarProcesso(adm(), { cliente_nome: 'ITO', banco: 'rokin', corretor_id: U.alan });
    assert.equal(T().acomp_processo.find((x) => x.id === id).corretor_id, U.alan);
  });

  test('grava no processo de outro corretor sem trocar o corretor do cadastro', async () => {
    const { id } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'TANI', banco: 'rokin' });
    const etapa = T().acomp_etapa.find((e) => e.processo_id === id);
    await S.proc.mexerEtapa(adm(), etapa.id, 'data', { data: '2026-12-20T05:00:00Z' });
    await S.proc.mexerEtapa(adm(), etapa.id, 'concluir');
    await S.proc.mexerEtapa(adm(), etapa.id, 'reabrir');
    const { evento } = await S.agenda.mexerCompromisso(adm(), id, 'adicionar', { titulo: 'Banco', data: '2026-12-22T01:00:00Z' });
    await S.agenda.mexerCompromisso(adm(), id, 'remarcar', { evento_id: evento.id, data: '2026-12-23T01:00:00Z' });
    await S.agenda.mexerCompromisso(adm(), id, 'remover', { evento_id: evento.id });
    await S.proc.editarProcesso(adm(), id, { casa_titulo: 'Casa em Okazaki' });
    const p = T().acomp_processo.find((x) => x.id === id);
    assert.equal(p.corretor_id, U.alan);
    assert.equal(p.casa_titulo, 'Casa em Okazaki');
    assert.equal(etapa.data_prevista, '2026-12-20T05:00:00.000Z');
    assert.deepEqual(p.extras.eventos, []);
    const a = T().acomp_auditoria.filter((x) => x.canal === 'gabriel');
    assert.ok(a.length >= 7);
    assert.ok(a.every((x) => x.ator === 'teste-admin'));
  });

  test('ainda assim: não troca corretor nem banco', async () => {
    const { id } = await S.proc.criarProcesso(painel('alan'), { cliente_nome: 'TANI', banco: 'rokin' });
    await recusa(S.proc.editarProcesso(adm(), id, { corretor_id: U.lu }), 403);
    await recusa(S.proc.editarProcesso(adm(), id, { banco: 'flat35' }), 403);
  });

  test('agenda da equipe de qualquer pessoa: cria, remarca e remove', async () => {
    const r = await S.agenda.mexerCompromissoEquipe(adm(), 'adicionar', { dono_id: U.lu, titulo: 'Visita', data: '2026-12-22T01:00:00Z' });
    assert.equal(r.evento.criado_por, 'Gabriel (Admin Teste)');
    const m = await S.agenda.mexerCompromissoEquipe(adm(), 'remarcar', { evento_id: r.evento.id, data: '2026-12-23T02:00:00Z', titulo: 'Visita (nova)' });
    assert.equal(m.evento.data, '2026-12-23T02:00:00.000Z');
    assert.equal(m.evento.titulo, 'Visita (nova)');
    await S.agenda.mexerCompromissoEquipe(adm(), 'remover', { evento_id: r.evento.id });
    assert.equal(T().acomp_evento_equipe.length, 0);
  });

  test('as permissões dos outros não mudaram: Gabriel de corretor continua travado', async () => {
    const { id } = await S.proc.criarProcesso(painel('lu'), { cliente_nome: 'TANI', banco: 'rokin' });
    const etapa = T().acomp_etapa.find((e) => e.processo_id === id);
    await recusa(S.proc.mexerEtapa(gabriel('alan'), etapa.id, 'concluir'), 403);
  });
});
