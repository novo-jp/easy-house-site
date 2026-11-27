/**
 * Google de mentira, em memória: troca do token (STS + iamcredentials) e o
 * pedaço do Drive que o painel usa — files.get, files.list (q= com nome,
 * pasta-mãe, mimeType e trashed), criar pasta, upload multipart, upload
 * resumable (sessão + PUT, criar ou nova versão) e PATCH (renomear, lixeira).
 * Nada sai da máquina.
 *
 *   const g = criarGoogleFalso({ raiz: 'raiz-1' });
 *   g.arquivos  → { id: { name, mimeType, parents, trashed, bytes } }
 *   g.falhar    → { upload: 503 } faz a próxima chamada daquele tipo falhar
 */

export const PASTA = 'application/vnd.google-apps.folder';

export function criarGoogleFalso({ raiz = 'raiz-1', drive = 'drive-1', conta = 'leitor@teste-123.iam.gserviceaccount.com' } = {}) {
  let seq = 0;
  const arquivos = { [raiz]: { name: 'Processos', mimeType: PASTA, parents: [drive], trashed: false, driveId: drive } };
  const chamadas = [];
  const falhar = {};

  const novoId = () => `g${(seq += 1).toString().padStart(4, '0')}`;
  const sessoes = new Map();   // upload resumable: upload_id → { meta, alvo }
  const resp = (status, corpo, tipo = 'application/json', extra = {}) => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? tipo : extra[k.toLowerCase()] ?? null) },
    json: async () => corpo, text: async () => JSON.stringify(corpo),
    arrayBuffer: async () => (Buffer.isBuffer(corpo) ? corpo : Buffer.from(JSON.stringify(corpo))),
  });
  const MINIATURA = Buffer.from([0xFF, 0xD8, 0xFF, 0xDB, 0x00, 0x01]);
  const consumirFalha = (tipo) => {
    const s = falhar[tipo];
    if (!s) return null;
    if (Array.isArray(s)) { const v = s.shift(); if (!s.length) delete falhar[tipo]; return v; }
    delete falhar[tipo];
    return s;
  };
  const des = (s) => s.replace(/\\(.)/g, '$1');

  function casaQ(f, q) {
    const nomes = [...q.matchAll(/name = '((?:[^'\\]|\\.)*)'/g)].map((m) => des(m[1]));
    const pais = [...q.matchAll(/'((?:[^'\\]|\\.)*)' in parents/g)].map((m) => des(m[1]));
    if (nomes.length && !nomes.includes(f.name)) return false;
    if (pais.length && !pais.some((p) => f.parents.includes(p))) return false;
    if (/mimeType = 'application\/vnd\.google-apps\.folder'/.test(q) && f.mimeType !== PASTA) return false;
    if (/mimeType != 'application\/vnd\.google-apps\.folder'/.test(q) && f.mimeType === PASTA) return false;
    if (/trashed = false/.test(q) && f.trashed) return false;
    return true;
  }

  function multipart(op) {
    const corpo = Buffer.from(op.body);
    const fronteira = String(op.headers['Content-Type']).match(/boundary=(.+)$/)[1];
    const partes = corpo.toString('latin1').split(`--${fronteira}`);
    const meta = JSON.parse(Buffer.from(partes[1].split('\r\n\r\n')[1].replace(/\r\n$/, ''), 'latin1').toString('utf8'));
    const ini = corpo.indexOf('\r\n\r\n', corpo.indexOf(`--${fronteira}`, 10)) + 4;
    const fim = corpo.lastIndexOf(`\r\n--${fronteira}--`);
    return { meta, bytes: corpo.subarray(ini, fim) };
  }

  async function fetch(url, op = {}) {
    const u = new URL(url);
    const metodo = op.method || 'GET';
    chamadas.push({ metodo, url: u });
    if (u.href === 'https://sts.googleapis.com/v1/token') return resp(200, { access_token: 'fed-1', expires_in: 3600 });
    if (u.hostname === 'iamcredentials.googleapis.com') {
      if (!u.pathname.includes(conta)) return resp(403, { error: { message: 'conta errada' } });
      return resp(200, { accessToken: 'tok-1', expireTime: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (op.headers?.Authorization !== 'Bearer tok-1') return resp(401, { error: { message: 'sem token' } });
    if (u.hostname === 'lh3.googleusercontent.com') {
      const s = consumirFalha('miniatura');
      if (s) return resp(s, { error: { message: 'falha simulada' } });
      const fid = u.pathname.match(/^\/drive-thumb\/([^=]+)=s\d+$/)?.[1];
      return arquivos[fid] ? resp(200, MINIATURA, 'image/jpeg') : resp(404, { error: { message: 'sem miniatura' } });
    }
    // a URL da sessão resumable é do Google (upload_id) e já vale para o Drive compartilhado
    if (u.searchParams.get('supportsAllDrives') !== 'true' && !u.searchParams.get('upload_id')) return resp(404, { error: { message: 'sem supportsAllDrives' } });

    // upload resumable: 1) abre a sessão (POST cria, PATCH /files/ID = nova versão); 2) PUT com o arquivo
    if (u.pathname.startsWith('/upload/drive/v3/files') && u.searchParams.get('uploadType') === 'resumable') {
      if (metodo === 'PUT') {
        const s = consumirFalha('envio');
        if (s) return resp(s, { error: { message: 'falha simulada' } });
        const sessao = sessoes.get(u.searchParams.get('upload_id'));
        if (!sessao) return resp(404, { error: { message: 'sessão não encontrada' } });
        sessoes.delete(u.searchParams.get('upload_id'));
        const bytes = Buffer.from(op.body);
        if (sessao.alvo) {
          const f = arquivos[sessao.alvo];
          f.bytes = bytes; f.versoes = (f.versoes || 1) + 1;
          return resp(200, { id: sessao.alvo, name: f.name });
        }
        const pai = arquivos[sessao.meta.parents?.[0]];
        if (!pai || pai.mimeType !== PASTA) return resp(404, { error: { message: 'pasta não encontrada' } });
        const id = novoId();
        arquivos[id] = { name: sessao.meta.name, mimeType: sessao.meta.mimeType, parents: sessao.meta.parents, trashed: false, bytes, versoes: 1 };
        return resp(200, { id, name: sessao.meta.name });
      }
      const s = consumirFalha('sessao');
      if (s) return resp(s, { error: { message: 'falha simulada' } });
      const alvo = u.pathname.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/)?.[1];
      if (alvo && (metodo !== 'PATCH' || !arquivos[decodeURIComponent(alvo)])) return resp(404, { error: { message: 'File not found' } });
      if (!alvo && metodo !== 'POST') return resp(405, { error: { message: 'método não imitado' } });
      const uid = `s${(seq += 1)}`;
      sessoes.set(uid, { meta: JSON.parse(op.body || '{}'), alvo: alvo ? decodeURIComponent(alvo) : null });
      return resp(200, {}, 'application/json', {
        location: falhar.sessaoFora ? `https://evil.example.com/up?upload_id=${uid}` : `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${uid}`,
      });
    }
    if (u.pathname === '/upload/drive/v3/files' && metodo === 'POST') {
      const s = consumirFalha('upload');
      if (s) return resp(s, { error: { message: 'falha simulada' } });
      const { meta, bytes } = multipart(op);
      const pai = arquivos[meta.parents?.[0]];
      if (!pai || pai.mimeType !== PASTA) return resp(404, { error: { message: 'pasta não encontrada' } });
      const id = novoId();
      arquivos[id] = { name: meta.name, mimeType: meta.mimeType, parents: meta.parents, trashed: false, bytes };
      return resp(200, { id, name: meta.name });
    }
    const m = u.pathname.match(/^\/drive\/v3\/files(?:\/([^/]+))?$/);
    if (!m) return resp(404, { error: { message: `não imitado: ${u.pathname}` } });
    const id = m[1] ? decodeURIComponent(m[1]) : null;

    if (!id && metodo === 'GET') {
      const s = consumirFalha('listar');
      if (s) return resp(s, { error: { message: 'falha simulada' } });
      assertTodosOsDrives(u);
      const q = u.searchParams.get('q') || '';
      const files = Object.entries(arquivos).filter(([, f]) => casaQ(f, q)).map(([fid, f]) => ({ id: fid, name: f.name, parents: f.parents }));
      return resp(200, { files });
    }
    if (!id && metodo === 'POST') {
      const s = consumirFalha('criar');
      if (s) return resp(s, { error: { message: 'falha simulada' } });
      const c = JSON.parse(op.body);
      const novo = novoId();
      arquivos[novo] = { name: c.name, mimeType: c.mimeType, parents: c.parents, trashed: false };
      return resp(200, { id: novo, name: c.name });
    }
    const f = arquivos[id];
    if (!f) return resp(404, { error: { message: 'File not found' } });
    if (metodo === 'GET' && u.searchParams.get('alt') === 'media') {
      const s = consumirFalha('baixar');
      if (s) return resp(s, { error: { message: 'falha simulada' } });
      return f.bytes ? resp(200, f.bytes, f.mimeType) : resp(403, { error: { message: 'não é arquivo' } });
    }
    if (metodo === 'GET') {
      return resp(200, {
        id, name: f.name, mimeType: f.mimeType, trashed: f.trashed, driveId: drive, size: f.bytes ? String(f.bytes.length) : undefined,
        thumbnailLink: f.bytes && f.miniatura !== false ? `https://lh3.googleusercontent.com/drive-thumb/${id}=s220` : undefined,
      });
    }
    if (metodo === 'PATCH') {
      const s = consumirFalha('patch');
      if (s) return resp(s, { error: { message: 'falha simulada' } });
      const c = JSON.parse(op.body);
      if ('name' in c) f.name = c.name;
      if ('trashed' in c) f.trashed = c.trashed;
      return resp(200, { id, name: f.name, trashed: f.trashed });
    }
    return resp(405, { error: { message: 'método não imitado' } });
  }

  function assertTodosOsDrives(u) {
    // A conta não é membro do Drive compartilhado: lista só com corpora=allDrives.
    if (u.searchParams.get('corpora') !== 'allDrives' || u.searchParams.get('includeItemsFromAllDrives') !== 'true') {
      throw new Error('lista do Drive sem corpora=allDrives/includeItemsFromAllDrives');
    }
  }

  return { arquivos, chamadas, falhar, fetch, raiz, drive, conta };
}
