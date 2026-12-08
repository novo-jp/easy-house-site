/**
 * Agenda do painel → Google Agenda: projeção, OAuth/cifra e sincronização.
 * Google e Supabase aqui são falsos: nada sai da máquina.
 * Rodar: node --test tests/*.test.mjs
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  projetar, corpoGoogle, diferencas, sobrenomeDe, tituloGoogle, idGoogle, diaInteiro, hashCorpo,
} from '../lib/agenda-projecao.mjs';
import {
  cifrar, decifrar, criarState, lerState, urlAutorizacao, gravarEvento, esquecerAcesso, ErroAgenda, ESCOPO,
} from '../lib/google-agenda.mjs';
import { sincronizar, previa, estadoAgenda, lerTudo } from '../lib/agenda-sync.mjs';

const ENV = { SESSAO_SEGREDO: 'x'.repeat(40), GOOGLE_AGENDA_CLIENT_ID: 'cid', GOOGLE_AGENDA_CLIENT_SECRET: 'csec' };
const AGORA = Date.parse('2026-12-07T01:00:00Z');   // 07/12 10:00 no Japão
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

const processos = () => [
  { id: P1, cliente_nome: 'HAYASHIDA MARISA CRISTINA', arquivado: false, extras: { eventos: [
    { id: 'ev1', titulo: 'Buscar o Juminhyo', data: '2026-12-09T15:00:00.000Z' },  // 10/12 00:00 JST → dia inteiro
  ] } },
  { id: P2, cliente_nome: 'TANI KENJI', arquivado: false, extras: {} },
];
const etapas = () => [
  { id: 'e1', processo_id: P1, chave: 'vistoria', titulo: 'Fazer a vistoria', data_prevista: '2026-12-12T05:00:00.000Z', concluida_em: null },  // 14:00 JST
  { id: 'e2', processo_id: P2, chave: 'contrato_banco', titulo: 'Assinar com o banco', data_prevista: '2026-12-08T01:30:00.000Z', concluida_em: '2026-12-08T03:00:00Z' },
  { id: 'e3', processo_id: P2, chave: 'chaves', titulo: 'Receber as chaves', data_prevista: null, concluida_em: null },
  { id: 'e4', processo_id: P2, chave: 'proposta', titulo: 'Fazer a proposta', data_prevista: '2026-09-01T01:00:00.000Z', concluida_em: '2026-09-01T02:00:00Z' }, // antigo
];

describe('projeção', () => {
  test('título = etapa – SOBRENOME, e só isso', () => {
    assert.equal(sobrenomeDe('HAYASHIDA MARISA CRISTINA'), 'HAYASHIDA');
    assert.equal(sobrenomeDe('tani kenji'), 'TANI');
    assert.equal(sobrenomeDe('X Y', 'Hayashida-Silva'), 'HAYASHIDA-SILVA');
    assert.equal(tituloGoogle('Assinar com o banco', 'TANI KENJI'), 'Assinar com o banco – TANI');
  });

  test('etapas com data e compromissos avulsos; sem data fica de fora; concluída continua', () => {
    const ev = projetar({ processos: processos(), etapas: etapas() }, { agoraMs: AGORA });
    const origens = ev.map((e) => e.origem);
    assert.ok(origens.includes(`etapa:${P1}:e1`));
    assert.ok(origens.includes(`etapa:${P2}:e2`), 'etapa concluída mantém o evento (histórico)');
    assert.ok(origens.includes(`evento:${P1}:ev1`));
    assert.ok(!origens.some((o) => o.endsWith(':e3')), 'sem data não vai');
    assert.equal(ev.find((e) => e.origem.endsWith(':e4')).antigo, true);
  });

  test('processo arquivado não vai', () => {
    const ps = processos(); ps[1].arquivado = true;
    const ev = projetar({ processos: ps, etapas: etapas() }, { agoraMs: AGORA });
    assert.ok(!ev.some((e) => e.processo_id === P2));
  });

  test('meia-noite no Japão = dia inteiro, com fim exclusivo', () => {
    assert.equal(diaInteiro('2026-12-09T15:00:00.000Z'), true);
    assert.equal(diaInteiro('2026-12-12T05:00:00.000Z'), false);
    const ev = projetar({ processos: processos(), etapas: [] }, { agoraMs: AGORA })[0];
    const c = corpoGoogle(ev);
    assert.deepEqual(c.start, { date: '2026-12-10' });
    assert.deepEqual(c.end, { date: '2026-12-11' });
  });

  test('horário no fuso do Japão, duração por etapa', () => {
    const ev = projetar({ processos: processos(), etapas: etapas() }, { agoraMs: AGORA });
    const vist = corpoGoogle(ev.find((e) => e.origem.endsWith(':e1')));
    assert.deepEqual(vist.start, { dateTime: '2026-12-12T14:00:00+09:00', timeZone: 'Asia/Tokyo' });
    assert.deepEqual(vist.end, { dateTime: '2026-12-12T15:00:00+09:00', timeZone: 'Asia/Tokyo' });
    const banco = corpoGoogle(ev.find((e) => e.origem.endsWith(':e2')));
    assert.equal(banco.end.dateTime, '2026-12-08T12:00:00+09:00');   // 10:30 + 1h30
  });

  test('corpo sem dados do cliente, sem convidados, sem lembretes', () => {
    const c = corpoGoogle(projetar({ processos: processos(), etapas: etapas() }, { agoraMs: AGORA })[0]);
    assert.equal(c.description, 'Easy House');
    assert.ok(!('attendees' in c));
    assert.deepEqual(c.reminders, { useDefault: false, overrides: [] });
    assert.ok(!JSON.stringify(c).includes('MARISA'));
  });

  test('id estável e aceito pelo Google (a–v, 0–9)', () => {
    assert.equal(idGoogle('etapa:a:b'), idGoogle('etapa:a:b'));
    assert.notEqual(idGoogle('etapa:a:b'), idGoogle('etapa:a:c'));
    assert.match(idGoogle('x'), /^[a-v0-9]{5,1024}$/);
  });

  test('diferenças: novo/alterado/falha vão; igual não; sumido sai; antigo não sai', () => {
    const ev = projetar({ processos: processos(), etapas: etapas() }, { agoraMs: AGORA });
    const vist = ev.find((e) => e.origem.endsWith(':e1'));
    const regs = [
      { origem: vist.origem, hash: hashCorpo(corpoGoogle(vist)), status: 'sincronizado' },
      { origem: `etapa:${P2}:e4`, hash: 'antigo', status: 'sincronizado', google_id: 'g4' },
      { origem: `evento:${P1}:apagado`, hash: 'h', status: 'sincronizado', google_id: 'g9' },
      { origem: `etapa:${P2}:e2`, hash: 'velho', status: 'sincronizado' },
    ];
    const { enviar, remover } = diferencas(ev, regs);
    const env = enviar.map((x) => x.ev.origem);
    assert.ok(!env.includes(vist.origem), 'igual não reenvia');
    assert.ok(env.includes(`etapa:${P2}:e2`), 'mudou, reenvia');
    assert.ok(env.includes(`evento:${P1}:ev1`), 'novo vai');
    assert.deepEqual(remover.map((r) => r.origem), [`evento:${P1}:apagado`]);
  });
});

describe('google-agenda', () => {
  beforeEach(() => esquecerAcesso());

  test('refresh token cifrado e de volta; adulterado é recusado', () => {
    const c = cifrar('1//refresh-secreto', ENV);
    assert.ok(!c.includes('refresh-secreto'));
    assert.equal(decifrar(c, ENV), '1//refresh-secreto');
    const ruim = c.slice(0, -3) + (c.endsWith('a') ? 'bbb' : 'aaa');
    assert.throws(() => decifrar(ruim, ENV), ErroAgenda);
  });

  test('state amarrado a quem clicou e com validade', () => {
    const s = criarState('u1', 'trabalho', ENV, AGORA);
    assert.deepEqual(lerState(s, 'u1', ENV, AGORA + 1000), { destino: 'trabalho' });
    assert.equal(lerState(s, 'u2', ENV, AGORA), null);
    assert.equal(lerState(s, 'u1', ENV, AGORA + 11 * 60_000), null);
    assert.equal(lerState(`${s}x`, 'u1', ENV, AGORA), null);
  });

  test('URL de autorização: offline, só o escopo dos calendários do app', () => {
    const u = new URL(urlAutorizacao({ state: 's', redirectUri: 'https://easyhouse.homes/agenda-google/retorno', contaSugerida: 'yamanaka@easyhouse.homes', env: ENV }));
    assert.equal(u.searchParams.get('access_type'), 'offline');
    assert.ok(u.searchParams.get('scope').split(' ').includes(ESCOPO));
    assert.ok(!u.searchParams.get('scope').includes('auth/calendar '), 'nada de escopo amplo');
    assert.equal(u.searchParams.get('login_hint'), 'yamanaka@easyhouse.homes');
  });

  test('gravar: timeout depois de criar não duplica (409 vira atualização)', async () => {
    const chamadas = [];
    const fetchFn = async (url, op) => {
      chamadas.push(`${op.method} ${new URL(url).pathname.split('/').slice(-1)[0]}`);
      if (op.method === 'PUT' && chamadas.length === 1) return { ok: false, status: 404, json: async () => ({}) };
      if (op.method === 'POST') return { ok: false, status: 409, json: async () => ({ error: { message: 'duplicate' } }) };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const r = await gravarEvento('tok', 'cal', { id: 'ehabc', summary: 'x' }, { fetchFn });
    assert.equal(r, 'atualizado');
    assert.deepEqual(chamadas.map((c) => c.split(' ')[0]), ['PUT', 'POST', 'PUT']);
  });

  test('gravar evento novo: só o POST (a primeira carga cabe no tempo da função)', async () => {
    const chamadas = [];
    const fetchFn = async (url, op) => { chamadas.push(op.method); return { ok: true, status: 200, json: async () => ({}) }; };
    assert.equal(await gravarEvento('tok', 'cal', { id: 'ehabc', summary: 'x' }, { fetchFn, novo: true }), 'criado');
    assert.deepEqual(chamadas, ['POST']);
  });

  test('gravar "novo" que já existia apagado: 409 e PUT confirmado', async () => {
    const corpos = [];
    const fetchFn = async (url, op) => {
      corpos.push([op.method, op.body && JSON.parse(op.body).status]);
      if (op.method === 'POST') return { ok: false, status: 409, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    assert.equal(await gravarEvento('tok', 'cal', { id: 'ehabc', summary: 'x' }, { fetchFn, novo: true }), 'atualizado');
    assert.deepEqual(corpos, [['POST', undefined], ['PUT', 'confirmed']]);
  });
});

// ── sincronização com Supabase e Google falsos ─────────────────────────────

const D_ALAN = '00000000-0000-4000-8000-0000000000a1';
const D_LU = '00000000-0000-4000-8000-0000000000a2';
const D_NOVA = '00000000-0000-4000-8000-0000000000a3';

function mundo({ conexao = {}, regs = [], google = {}, equipe = [], apelidos = null } = {}) {
  const tabelas = {
    acomp_google_conexao: [{ destino: 'trabalho', ativo: true, refresh_cifrado: cifrar('rt', ENV), calendario_id: 'cal1', status: 'conectado', ...conexao }],
    acomp_agenda_sync: regs.map((r) => ({ destino: 'trabalho', tentativas: 0, ...r })),
    acomp_processo: processos(),
    acomp_etapa: etapas(),
    acomp_evento_equipe: equipe,
    acomp_usuario: [
      { user_id: D_ALAN, usuario: 'teste-alan', nome: 'Alan Teste', papel: 'corretor' },
      { user_id: D_LU, usuario: 'teste-lu', nome: 'Lu Teste', papel: 'corretor' },
      { user_id: D_NOVA, usuario: 'teste-nova', nome: 'Nova Pessoa', papel: 'corretor' },
    ],
    acomp_config: apelidos ? [{ chave: 'agenda_apelidos', valor: apelidos }] : [],
  };
  const sb = async (caminho, { method = 'GET', body } = {}) => {
    const [tab, qs] = caminho.split('?');
    const q = new URLSearchParams(qs || '');
    if (tab === 'acomp_agenda_sync' && method === 'POST') {
      const i = tabelas.acomp_agenda_sync.findIndex((r) => r.destino === body.destino && r.origem === body.origem);
      if (i >= 0) Object.assign(tabelas.acomp_agenda_sync[i], body); else tabelas.acomp_agenda_sync.push({ tentativas: 0, ...body });
      return null;
    }
    if (method === 'PATCH') {
      const [campo, val] = [...q.entries()][0];
      tabelas[tab].filter((r) => `eq.${r[campo]}` === val).forEach((r) => Object.assign(r, body));
      return null;
    }
    let linhas = [...tabelas[tab]];
    for (const [k, v] of q.entries()) {
      if (k === 'select' || k === 'order' || k === 'limit' || k === 'offset') continue;
      if (v.startsWith('like.')) { const pre = v.slice(5).replace(/\*$/, ''); linhas = linhas.filter((r) => String(r[k]).startsWith(pre)); }
      if (v.startsWith('eq.')) linhas = linhas.filter((r) => String(r[k]) === v.slice(3));
      if (v.startsWith('neq.')) linhas = linhas.filter((r) => String(r[k]) !== v.slice(4));
      if (v.startsWith('in.(')) { const ids = v.slice(4, -1).split(','); linhas = linhas.filter((r) => ids.includes(r[k])); }
      if (v === 'not.is.null') linhas = linhas.filter((r) => r[k] !== null && r[k] !== undefined);
    }
    return linhas;
  };
  const noGoogle = new Map();
  const log = [];
  const fetchFn = async (url, op = {}) => {
    const u = new URL(url);
    if (u.hostname === 'oauth2.googleapis.com') {
      if (google.token === 'revogado') return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
      return { ok: true, status: 200, json: async () => ({ access_token: 'at', expires_in: 3600 }) };
    }
    const id = u.pathname.split('/').pop();
    log.push(`${op.method} ${id}`);
    if (google.falhar && op.method !== 'DELETE') return { ok: false, status: 503, json: async () => ({ error: { message: 'backend' } }) };
    // Como o Google: apagar deixa o evento "cancelled" com o mesmo id; criar
    // de novo com esse id dá 409; PUT sem status mantém o status que estava.
    if (op.method === 'PUT') {
      if (!noGoogle.has(id)) return { ok: false, status: 404, json: async () => ({}) };
      const c = JSON.parse(op.body);
      noGoogle.set(id, { ...c, status: c.status || noGoogle.get(id).status }); return { ok: true, status: 200, json: async () => ({}) };
    }
    if (op.method === 'POST') {
      const c = JSON.parse(op.body);
      if (noGoogle.has(c.id)) return { ok: false, status: 409, json: async () => ({ error: { message: 'The requested identifier already exists.' } }) };
      noGoogle.set(c.id, { status: 'confirmed', ...c }); return { ok: true, status: 200, json: async () => c };
    }
    if (op.method === 'DELETE') {
      if (!noGoogle.has(id) || noGoogle.get(id).status === 'cancelled') return { ok: false, status: 410, json: async () => ({}) };
      noGoogle.get(id).status = 'cancelled'; return { ok: true, status: 204, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  /** O que aparece no calendário (apagado não conta). */
  const visiveis = () => [...noGoogle.values()].filter((c) => c.status !== 'cancelled');
  return { tabelas, sb, fetchFn, noGoogle, visiveis, log };
}

describe('sincronizar', () => {
  beforeEach(() => esquecerAcesso());
  const opc = (m, extra = {}) => ({ sb: m.sb, fetchFn: m.fetchFn, env: ENV, agoraMs: AGORA, pausaMs: 1, ...extra });

  test('primeira carga manda as datas atuais, não as antigas; repetir não chama o Google', async () => {
    const m = mundo();
    const r = await sincronizar(opc(m));
    assert.equal(r.enviados, 3);
    assert.equal(m.visiveis().length, 3);
    const titulos = m.visiveis().map((c) => c.summary).sort();
    assert.deepEqual(titulos, ['Assinar com o banco – TANI', 'Buscar o Juminhyo – HAYASHIDA', 'Fazer a vistoria – HAYASHIDA']);
    m.log.length = 0;
    const r2 = await sincronizar(opc(m));
    assert.equal(r2.enviados, 0);
    assert.deepEqual(m.log, []);
  });

  test('remarcar atualiza o MESMO evento; tirar a data remove', async () => {
    const m = mundo();
    await sincronizar(opc(m));
    const id = idGoogle(`etapa:${P1}:e1`);
    m.tabelas.acomp_etapa.find((e) => e.id === 'e1').data_prevista = '2026-12-13T06:00:00.000Z';
    await sincronizar(opc(m, { processoId: P1 }));
    assert.equal(m.noGoogle.get(id).start.dateTime, '2026-12-13T15:00:00+09:00');
    assert.equal(m.visiveis().length, 3, 'sem cópia extra');
    m.tabelas.acomp_etapa.find((e) => e.id === 'e1').data_prevista = null;
    const r = await sincronizar(opc(m, { processoId: P1 }));
    assert.equal(r.removidos, 1);
    assert.equal(m.noGoogle.get(id).status, 'cancelled');
    assert.equal(m.visiveis().length, 2);
  });

  test('tirar a data e marcar de novo: o MESMO evento volta a aparecer', async () => {
    const m = mundo();
    await sincronizar(opc(m));
    const id = idGoogle(`etapa:${P1}:e1`);
    const etapa = m.tabelas.acomp_etapa.find((e) => e.id === 'e1');
    etapa.data_prevista = null;
    await sincronizar(opc(m, { processoId: P1 }));
    assert.equal(m.noGoogle.get(id).status, 'cancelled');
    etapa.data_prevista = '2026-12-14T02:00:00.000Z';
    const r = await sincronizar(opc(m, { processoId: P1 }));
    assert.equal(r.enviados, 1);
    assert.equal(r.falhas, 0);
    assert.equal(m.noGoogle.get(id).status, 'confirmed');
    assert.equal(m.noGoogle.get(id).start.dateTime, '2026-12-14T11:00:00+09:00');
    assert.equal(m.visiveis().length, 3);
  });

  test('processo arquivado e desarquivado: as datas saem e voltam', async () => {
    const m = mundo();
    await sincronizar(opc(m));
    const p2 = m.tabelas.acomp_processo.find((p) => p.id === P2);
    p2.arquivado = true;
    await sincronizar(opc(m, { processoId: P2 }));
    assert.equal(m.visiveis().length, 2);
    p2.arquivado = false;
    await sincronizar(opc(m, { processoId: P2 }));
    assert.equal(m.visiveis().length, 3);
  });

  test('processo apagado: as datas dele saem; as de outro processo ficam', async () => {
    const m = mundo();
    await sincronizar(opc(m));
    m.tabelas.acomp_processo = m.tabelas.acomp_processo.filter((p) => p.id !== P2);
    m.tabelas.acomp_etapa = m.tabelas.acomp_etapa.filter((e) => e.processo_id !== P2);
    await sincronizar(opc(m, { processoId: P2 }));
    assert.equal(m.visiveis().length, 2);
  });

  test('pausada ou sem conexão: não chama o Google', async () => {
    const m = mundo({ conexao: { ativo: false } });
    assert.equal((await sincronizar(opc(m))).pulado, 'pausado');
    assert.deepEqual(m.log, []);
  });

  test('autorização revogada: pausa e pede reconexão, sem insistir', async () => {
    const m = mundo({ google: { token: 'revogado' } });
    const r = await sincronizar(opc(m));
    assert.ok(r.autorizacao);
    const c = m.tabelas.acomp_google_conexao[0];
    assert.equal(c.ativo, false);
    assert.equal(c.status, 'reconectar');
    assert.deepEqual(m.log, []);
  });

  test('Google fora do ar: marca falha e tenta de novo na próxima', async () => {
    const m = mundo({ google: { falhar: true } });
    const r = await sincronizar(opc(m));
    assert.equal(r.falhas, 3);
    assert.ok(m.tabelas.acomp_agenda_sync.every((x) => x.status === 'falha' && x.tentativas === 1));
    assert.ok(!JSON.stringify(m.tabelas.acomp_agenda_sync.map((x) => x.erro)).includes('MARISA'));
  });

  test('sem tempo: o resto fica pendente e a próxima rodada completa', async () => {
    const m = mundo();
    const r = await sincronizar(opc(m, { tempoMaxMs: -1 }));
    assert.equal(r.enviados, 0);
    assert.equal(r.pendentes, 3);
    const r2 = await sincronizar(opc(m));
    assert.equal(r2.enviados, 3);
  });

  test('prévia e estado não vazam o token', async () => {
    const m = mundo();
    const p = await previa({ sb: m.sb, agoraMs: AGORA });
    assert.equal(p.length, 3);
    const st = await estadoAgenda({ sb: m.sb, env: ENV });
    assert.ok(!JSON.stringify(st).includes('refresh'));
    assert.ok(!JSON.stringify(st).includes(m.tabelas.acomp_google_conexao[0].refresh_cifrado));
  });

  test('a prévia anuncia exatamente o que a primeira carga manda (inclusive os últimos 30 dias)', async () => {
    const m = mundo();
    // 12 dias antes de AGORA: dentro da janela, vai ao Google.
    m.tabelas.acomp_etapa.push({ id: 'e9', processo_id: P1, chave: 'proposta', titulo: 'Fazer a proposta', data_prevista: '2026-11-25T01:00:00.000Z', concluida_em: null });
    const p = await previa({ sb: m.sb, agoraMs: AGORA });
    assert.deepEqual(p.filter((e) => e.passado).map((e) => e.origem), [`etapa:${P1}:e9`]);
    assert.equal(p.length, 4);   // e1, e2, ev1 e e9; e4 (setembro) fica de fora
    const r = await sincronizar(opc(m));
    assert.equal(r.enviados, p.length);
    assert.deepEqual(new Set(m.visiveis().map((c) => c.extendedProperties.private.easyhouse_origem)), new Set(p.map((e) => e.origem)));
    // Primeira carga: tudo novo, um POST por evento e nenhum PUT perdido.
    assert.ok(m.log.every((l) => l.startsWith('POST')), m.log.join(','));
  });
});

describe('agenda própria da equipe no Google (decisão de 08/12/2026)', () => {
  beforeEach(() => esquecerAcesso());
  const opc = (m, extra = {}) => ({ sb: m.sb, fetchFn: m.fetchFn, env: ENV, agoraMs: AGORA, pausaMs: 1, ...extra });
  const APELIDOS = { 'teste-alan': 'Kou', 'teste-lu': 'Luh' };
  const eq = () => [
    { id: 'q1', dono_id: D_ALAN, titulo: 'Consulado brasileiro', data: '2026-12-08T00:45:00.000Z' },
    { id: 'q2', dono_id: D_LU, titulo: 'Apresentação Natal', data: '2026-12-11T01:00:00.000Z' },
    { id: 'q3', dono_id: D_NOVA, titulo: 'Curso', data: '2026-12-12T15:00:00.000Z' },   // 13/12 00:00 JST: dia inteiro
  ];
  const doGoogle = (m, origem) => m.noGoogle.get(idGoogle(origem));

  test('vai com o apelido de quem é; sem apelido, o primeiro nome; sem hora vira dia inteiro', async () => {
    const m = mundo({ equipe: eq(), apelidos: APELIDOS });
    const r = await sincronizar(opc(m));
    assert.equal(r.enviados, 6);   // 3 de processos + 3 da equipe
    assert.equal(doGoogle(m, 'equipe:q1').summary, 'Consulado brasileiro (Kou)');
    assert.equal(doGoogle(m, 'equipe:q1').start.dateTime, '2026-12-08T09:45:00+09:00');
    assert.equal(doGoogle(m, 'equipe:q2').summary, 'Apresentação Natal (Luh)');
    assert.equal(doGoogle(m, 'equipe:q3').summary, 'Curso (Nova)');
    assert.deepEqual(doGoogle(m, 'equipe:q3').start, { date: '2026-12-13' });
    assert.equal(doGoogle(m, 'equipe:q1').description, 'Easy House');
    const reg = m.tabelas.acomp_agenda_sync.find((x) => x.origem === 'equipe:q1');
    assert.equal(reg.processo_id, null);
  });

  test('só a equipe: remarcar e apagar mexem no MESMO evento, sem tocar nos processos', async () => {
    const m = mundo({ equipe: eq(), apelidos: APELIDOS });
    await sincronizar(opc(m));
    m.log.length = 0;
    m.tabelas.acomp_evento_equipe.find((e) => e.id === 'q1').data = '2026-12-09T05:00:00.000Z';
    m.tabelas.acomp_evento_equipe = m.tabelas.acomp_evento_equipe.filter((e) => e.id !== 'q2');
    const r = await sincronizar(opc(m, { soEquipe: true }));
    assert.equal(r.enviados, 1);
    assert.equal(r.removidos, 1);
    assert.equal(doGoogle(m, 'equipe:q1').start.dateTime, '2026-12-09T14:00:00+09:00');
    assert.equal(doGoogle(m, 'equipe:q2').status, 'cancelled');
    assert.equal(m.visiveis().length, 5, '3 de processos continuam lá');
    assert.ok(m.log.every((l) => !l.includes(idGoogle(`etapa:${P1}:e1`))));
  });

  test('sincronizar um processo não apaga a agenda da equipe; trocar o apelido renomeia', async () => {
    const m = mundo({ equipe: eq(), apelidos: APELIDOS });
    await sincronizar(opc(m));
    const r = await sincronizar(opc(m, { processoId: P1 }));
    assert.equal(r.removidos, 0);
    assert.equal(m.visiveis().length, 6);
    m.tabelas.acomp_config[0].valor = { ...APELIDOS, 'teste-alan': 'Alan' };
    await sincronizar(opc(m));
    assert.equal(doGoogle(m, 'equipe:q1').summary, 'Consulado brasileiro (Alan)');
  });

  test('a prévia mostra a agenda da equipe com o apelido', async () => {
    const m = mundo({ equipe: eq(), apelidos: APELIDOS });
    const p = await previa({ sb: m.sb, agoraMs: AGORA });
    assert.ok(p.some((e) => e.origem === 'equipe:q2' && e.titulo === 'Apresentação Natal (Luh)'));
  });

  test('sem a tabela da agenda da equipe: segue só com os processos', async () => {
    const m = mundo();
    delete m.tabelas.acomp_evento_equipe;
    const sbOriginal = m.sb;
    const sb = async (caminho, op) => {
      if (caminho.startsWith('acomp_evento_equipe')) throw new Error('banco 404: {"code":"PGRST205"}');
      return sbOriginal(caminho, op);
    };
    const r = await sincronizar({ ...opc(m), sb });
    assert.equal(r.enviados, 3);
  });
});

describe('leitura do banco', () => {
  test('lê todas as páginas: o Supabase corta em silêncio no limite', async () => {
    const linhas = Array.from({ length: 7 }, (_, i) => ({ i }));
    const pedidos = [];
    const sb = async (caminho) => {
      pedidos.push(caminho);
      const q = new URLSearchParams(caminho.split('?')[1]);
      const ini = Number(q.get('offset')); const lim = Number(q.get('limit'));
      return linhas.slice(ini, ini + lim);
    };
    const todas = await lerTudo(sb, 'acomp_agenda_sync?select=*&order=origem', { tamanho: 3 });
    assert.deepEqual(todas.map((l) => l.i), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(pedidos.length, 3);
    assert.ok(pedidos.every((c) => c.includes('order=origem')), 'ordem estável em toda página');
  });
});
