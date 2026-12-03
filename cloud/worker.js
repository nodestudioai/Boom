// Boom en la nube — guarda videos en R2 y sirve la página de cada link.
//
// Con token (solo la app de Boom):
//   GET    /api/ping
//   POST   /api/videos                      -> { id, uploadId }
//   PUT    /api/videos/:id/parts/:n?uploadId=...[&render=n]   (cuerpo: bytes de la parte)
//   POST   /api/videos/:id/complete         { uploadId, parts, meta }
//   PUT    /api/videos/:id/thumb            (cuerpo: JPEG)
//   PATCH  /api/videos/:id                  { title }  cambia el nombre que se ve en el link
//   POST   /api/videos/:id/transcribe       { audio (base64), language? } -> { segments, language }
//   PUT    /api/videos/:id/captions?lang=es (cuerpo: WebVTT)
//   PUT    /api/videos/:id/cues             (cuerpo: JSON con los subtítulos y sus palabras)
//   DELETE /api/videos/:id/captions
//   DELETE /api/videos/:id
//   GET    /api/pending                     videos editados cuyo archivo final falta armar
//   DELETE /api/pending/:id                 ya se aplicó en la PC una edición sin cortes
//   POST   /api/videos/:id/render           { sig } -> { uploadId, n }  subir el video ya editado
//   POST   /api/videos/:id/render/complete  { uploadId, n, parts, sig, durationSec }
//   POST   /api/login-link                  { next } -> { url }  link de un solo uso para editar en un navegador
// Con token o desde el navegador del dueño (cookie que deja /login):
//   GET    /api/videos/:id/edit             la edición actual y los subtítulos
//   PUT    /api/videos/:id/edit             { cuts, style, cues, baseRev }
// Público (quien tenga el link):
//   GET /v/:id            página con el reproductor (al dueño le muestra "Editar")
//   GET /v/:id/editar     el editor (solo el dueño)
//   GET /media/:id.mp4    el video, ya editado (admite saltos con Range)
//   GET /media/:id.jpg    la miniatura
//   GET /media/:id.vtt    los subtítulos
//   GET /_core/edits.js   la lógica de cortes y subtítulos, para el navegador
//   GET /login?c=...      habilita este navegador para editar · GET /logout
//   GET /logo.png         el logo de Boom

import edits from '../src/core/edits.js';
import EDITOR_HTML from '../src/renderer/editor.html';
import { page, simplePage, logoResponse } from './page.js';

const ID = /^[A-Za-z0-9]{8,32}$/;
const RENDER_N = /^[a-z0-9]{4,16}$/;
const videoKey = (id) => `videos/${id}.mp4`;
const renderKey = (id, n) => `videos/${id}.r${n}.mp4`;
const thumbKey = (id) => `thumbs/${id}.jpg`;
const metaKey = (id) => `meta/${id}.json`;
const captionsKey = (id) => `captions/${id}.vtt`;
const cuesKey = (id) => `cues/${id}.json`;
const editKey = (id) => `edits/${id}.json`;
const pendingKey = (id) => `pending/${id}`;
const STYLE_KEY = 'config/style.json';
const codeKey = (code) => `auth/codes/${code}`;
const WHISPER = '@cf/openai/whisper-large-v3-turbo';
const COOKIE = 'boom_owner';
const SESSION_DAYS = 365;
const CODE_MINUTES = 15;

const getJson = async (env, key) => {
  const obj = await env.BUCKET.get(key);
  return obj ? obj.json().catch(() => null) : null;
};
const putJson = (env, key, data) =>
  env.BUCKET.put(key, JSON.stringify(data), { httpMetadata: { contentType: 'application/json' } });
const readMeta = (env, id) => getJson(env, metaKey(id));
const writeMeta = (env, meta) => putJson(env, metaKey(meta.id), meta);

// Pasa un pedazo de audio por Whisper (Workers AI) y devuelve frases con sus tiempos.
async function transcribe(env, body) {
  const audio = body && typeof body.audio === 'string' ? body.audio : '';
  if (!audio || audio.length > 12 * 1024 * 1024) throw Object.assign(new Error('Audio inválido'), { status: 400 });
  const input = { audio, task: 'transcribe', vad_filter: true };
  if (body.language && /^[a-z]{2}$/.test(body.language)) input.language = body.language;
  if (body.prompt) input.initial_prompt = String(body.prompt).slice(0, 500);
  const out = await env.AI.run(WHISPER, input);
  const segments = (out.segments || []).map((s) => ({
    start: Number(s.start) || 0,
    end: Number(s.end) || 0,
    text: String(s.text || '').trim(),
    words: Array.isArray(s.words)
      ? s.words.map((w) => ({ start: Number(w.start) || 0, end: Number(w.end) || 0, word: String(w.word || '') }))
      : undefined,
  })).filter((s) => s.text);
  return { segments, language: (out.transcription_info && out.transcription_info.language) || input.language || null };
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });

function randomId(n = 12) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map((b) => abc[b % abc.length]).join('');
}

// ---------- Quién es quién ----------
const enc = new TextEncoder();

// Comparación en tiempo constante, para no filtrar secretos por tiempos de respuesta.
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(String(s)))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

async function hasToken(request, env) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return !!env.TOKEN && !!token && sameSecret(token, env.TOKEN);
}

// La cookie del dueño va firmada con una clave que sale del token: si cambiás el token,
// todos los navegadores habilitados dejan de poder editar.
async function sign(env, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode('boom-owner:' + env.TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function readCookie(request, name) {
  const all = request.headers.get('cookie') || '';
  for (const part of all.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

async function isOwner(request, env) {
  if (!env.TOKEN) return false;
  const value = readCookie(request, COOKIE);
  const m = /^(\d{10,13})\.([A-Za-z0-9_-]{20,})$/.exec(value);
  if (!m || Number(m[1]) < Date.now()) return false;
  return sameSecret(m[2], await sign(env, 'owner.' + m[1]));
}

async function ownerCookie(env, url) {
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${exp}.${await sign(env, 'owner.' + exp)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax${secure}`;
}

// Pedidos del editor en el navegador: con la cookie del dueño y desde esta misma página.
async function ownerRequest(request, env, url) {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return false;
  if (request.method !== 'GET' && (request.headers.get('x-boom') !== '1' || origin !== url.origin)) return false;
  return isOwner(request, env);
}

const safeNext = (next) => (/^\/v\/[A-Za-z0-9]{8,32}(\/editar)?$/.test(String(next || '')) ? next : '/');

async function login(request, env, url) {
  const code = url.searchParams.get('c') || '';
  if (!/^[A-Za-z0-9]{24,64}$/.test(code)) return simplePage('Link inválido', 'Pedí un link nuevo desde la app de Boom.', 400);
  const obj = await env.BUCKET.get(codeKey(code));
  if (obj) await env.BUCKET.delete(codeKey(code)); // sirve una sola vez
  const info = obj ? await obj.json().catch(() => null) : null;
  if (!info || Number(info.exp) < Date.now()) {
    return simplePage('Este link ya se usó o venció', 'Pedí uno nuevo desde la app de Boom (dura 15 minutos y sirve una sola vez).', 410);
  }
  return new Response(null, {
    status: 302,
    headers: { location: safeNext(info.next), 'set-cookie': await ownerCookie(env, url), 'cache-control': 'no-store' },
  });
}

// ---------- Ediciones ----------
async function baseCues(env, id, meta) {
  if (!meta.captions) return null;
  const stored = await getJson(env, cuesKey(id));
  if (Array.isArray(stored)) return stored;
  const vtt = await env.BUCKET.get(captionsKey(id));
  return vtt ? edits.parseVtt(await vtt.text()) : null;
}

// ¿El archivo ya editado está al día con los cortes?
const renderedNow = (meta) => !!(meta.cutsSig && meta.renderedKey && meta.renderedCuts === meta.cutsSig);

async function dropRendered(env, meta) {
  if (meta.renderedKey) await env.BUCKET.delete(meta.renderedKey);
  delete meta.renderedKey; delete meta.renderedCuts; delete meta.renderedSize; delete meta.renderedDuration;
}

async function getEdit(env, id) {
  const meta = await readMeta(env, id);
  if (!meta) return json({ error: 'No existe' }, 404);
  const [edit, cues, style] = await Promise.all([getJson(env, editKey(id)), baseCues(env, id, meta), getJson(env, STYLE_KEY)]);
  return json({
    meta: { id, title: meta.title, durationSec: meta.durationSec, width: meta.width, height: meta.height, captions: !!meta.captions },
    edit: edit || null,
    cues: cues || null,
    style: edits.normalizeStyle((edit && edit.style) || meta.style || style),
    pending: !!meta.cutsSig && !renderedNow(meta),
  });
}

async function putEdit(request, env, id) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'Faltan datos' }, 400);
  const meta = await readMeta(env, id);
  if (!meta) return json({ error: 'No existe' }, 404);
  const old = await getJson(env, editKey(id));
  const rev = (old && old.rev) || 0;
  if (body.baseRev != null && Number(body.baseRev) !== rev) {
    return json({ error: 'Este video se editó en otro lado mientras tanto. Recargá la página para ver la última versión.', rev }, 409);
  }
  const D = meta.durationSec;
  const cuts = edits.normalizeCuts(body.cuts, D);
  if (D && edits.editedDuration(cuts, D) < 0.5) return json({ error: 'No podés cortar todo el video' }, 400);
  if (Array.isArray(body.cues) && body.cues.length > 20000) return json({ error: 'Demasiados subtítulos' }, 400);
  const style = edits.normalizeStyle(body.style);
  const edit = {
    rev: rev + 1,
    cuts,
    style,
    cues: Array.isArray(body.cues) ? edits.normalizeCues(body.cues, D) : null,
    updatedAt: new Date().toISOString(),
  };
  await putJson(env, editKey(id), edit);
  await putJson(env, STYLE_KEY, style); // el último estilo queda para los videos nuevos

  const sig = edits.cutsSignature(cuts, D);
  meta.cutsSig = sig;
  meta.editedDuration = D ? edits.editedDuration(cuts, D) : 0;
  meta.style = style;
  meta.editedAt = edit.updatedAt;
  if (!sig) {
    // Sin cortes: vuelve el original. Si antes había cortes, la app tiene que volver a poner el original en la PC.
    const had = !!meta.renderedKey || !!(old && old.cuts && old.cuts.length);
    await dropRendered(env, meta);
    if (had) await env.BUCKET.put(pendingKey(id), '');
    else await env.BUCKET.delete(pendingKey(id));
  } else if (meta.renderedCuts === sig) {
    await env.BUCKET.delete(pendingKey(id));
  } else {
    await env.BUCKET.put(pendingKey(id), sig);
  }
  await writeMeta(env, meta);
  return json({ rev: edit.rev, pending: !!sig && !renderedNow(meta), editedDuration: meta.editedDuration });
}

// Subtítulos para el reproductor, en el tiempo del video que se está sirviendo.
async function captionsVtt(env, id) {
  const meta = await readMeta(env, id);
  if (!meta || !meta.captions) return new Response('No encontrado', { status: 404 });
  const edit = await getJson(env, editKey(id));
  const cues = edits.normalizeCues((edit && edit.cues) || (await baseCues(env, id, meta)) || [], meta.durationSec);
  const cuts = (edit && edit.cuts) || [];
  const out = renderedNow(meta)
    ? edits.remapCues(cues, cuts)
    : cues.filter((c) => !edits.cutAt((c.start + c.end) / 2, cuts));
  return new Response(edits.toVtt(out), { headers: { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'no-cache' } });
}

// Todo lo que necesita la página del link para mostrar el video tal como quedó editado.
async function viewOf(env, meta) {
  const id = meta.id;
  const edit = meta.cutsSig || meta.editedAt ? await getJson(env, editKey(id)) : null;
  const cuts = (edit && edit.cuts) || [];
  const rendered = renderedNow(meta);
  let cues = null;
  if (meta.captions) {
    const all = edits.normalizeCues((edit && edit.cues) || (await baseCues(env, id, meta)) || [], meta.durationSec);
    cues = rendered ? edits.remapCues(all, cuts) : all.filter((c) => !edits.cutAt((c.start + c.end) / 2, cuts));
  }
  return {
    cues,
    skip: rendered ? [] : cuts, // mientras no esté armado el archivo editado, el reproductor salta los cortes
    pending: !!meta.cutsSig && !rendered,
    durationSec: meta.cutsSig ? meta.editedDuration : meta.durationSec,
    style: edits.normalizeStyle((edit && edit.style) || meta.style),
    rev: (edit && edit.rev) || 0,
  };
}

async function api(request, env, url) {
  if (!env.TOKEN) return json({ error: 'Falta configurar el secreto TOKEN en el Worker' }, 500);
  const parts = url.pathname.split('/').filter(Boolean); // ['api', 'videos', id, ...]
  const method = request.method;

  // El editor del navegador usa la cookie del dueño; todo lo demás, el token de la app.
  const editRoute = parts[1] === 'videos' && parts[3] === 'edit' && parts.length === 4;
  const token = await hasToken(request, env);
  if (!token && !(editRoute && (await ownerRequest(request, env, url)))) return json({ error: 'Token inválido' }, 401);

  if (parts[1] === 'ping' && method === 'GET') return json({ ok: true });

  if (parts[1] === 'login-link' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const code = randomId(32);
    await putJson(env, codeKey(code), { exp: Date.now() + CODE_MINUTES * 60e3, next: safeNext(body && body.next) });
    return json({ url: `${url.origin}/login?c=${code}`, minutes: CODE_MINUTES });
  }

  if (parts[1] === 'pending' && method === 'GET') {
    const list = await env.BUCKET.list({ prefix: 'pending/', limit: 1000 });
    const out = [];
    for (const o of list.objects) {
      const id = o.key.slice('pending/'.length);
      const [meta, edit] = await Promise.all([readMeta(env, id), getJson(env, editKey(id))]);
      if (!meta || !edit || renderedNow(meta)) { await env.BUCKET.delete(o.key); continue; }
      out.push({ id, rev: edit.rev, cuts: meta.cutsSig ? edit.cuts : [], sig: meta.cutsSig || '', durationSec: meta.durationSec });
    }
    return json({ videos: out });
  }

  if (parts[1] === 'pending' && method === 'DELETE' && ID.test(parts[2] || '')) {
    const meta = await readMeta(env, parts[2]);
    if (!meta || !meta.cutsSig) await env.BUCKET.delete(pendingKey(parts[2])); // solo si de verdad no hay nada que armar
    return json({ ok: true });
  }

  if (parts[1] !== 'videos') return json({ error: 'No existe' }, 404);

  if (parts.length === 2 && method === 'POST') {
    const id = randomId();
    const mpu = await env.BUCKET.createMultipartUpload(videoKey(id), { httpMetadata: { contentType: 'video/mp4' } });
    return json({ id, uploadId: mpu.uploadId });
  }

  const id = parts[2];
  if (!ID.test(id || '')) return json({ error: 'Identificador inválido' }, 400);

  if (editRoute && method === 'GET') return getEdit(env, id);
  if (editRoute && method === 'PUT') return putEdit(request, env, id);

  if (parts[3] === 'parts' && method === 'PUT') {
    const n = Number(parts[4]);
    const uploadId = url.searchParams.get('uploadId');
    const render = url.searchParams.get('render');
    if (!Number.isInteger(n) || n < 1 || n > 10000 || !uploadId) return json({ error: 'Parte inválida' }, 400);
    if (render && !RENDER_N.test(render)) return json({ error: 'Parte inválida' }, 400);
    const body = await request.arrayBuffer();
    if (!body.byteLength) return json({ error: 'La parte está vacía' }, 400);
    const mpu = env.BUCKET.resumeMultipartUpload(render ? renderKey(id, render) : videoKey(id), uploadId);
    const part = await mpu.uploadPart(n, body);
    return json({ partNumber: part.partNumber, etag: part.etag });
  }

  if (parts[3] === 'complete' && method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body || !body.uploadId || !Array.isArray(body.parts) || !body.parts.length) return json({ error: 'Faltan datos' }, 400);
    const mpu = env.BUCKET.resumeMultipartUpload(videoKey(id), body.uploadId);
    const obj = await mpu.complete(body.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })));
    const m = body.meta || {};
    const style = await getJson(env, STYLE_KEY);
    const meta = {
      id,
      title: String(m.title || 'Video').slice(0, 200),
      durationSec: Number(m.durationSec) || 0,
      width: Number(m.width) || 0,
      height: Number(m.height) || 0,
      createdAt: String(m.createdAt || new Date().toISOString()).slice(0, 40),
      size: obj.size,
      ...(style ? { style: edits.normalizeStyle(style) } : {}),
    };
    await writeMeta(env, meta);
    return json({ id, url: `${url.origin}/v/${id}`, size: obj.size });
  }

  if (parts[3] === 'render' && parts.length === 4 && method === 'POST') {
    const meta = await readMeta(env, id);
    if (!meta) return json({ error: 'No existe' }, 404);
    const n = Date.now().toString(36);
    const mpu = await env.BUCKET.createMultipartUpload(renderKey(id, n), { httpMetadata: { contentType: 'video/mp4' } });
    return json({ uploadId: mpu.uploadId, n });
  }

  if (parts[3] === 'render' && parts[4] === 'complete' && method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body || !body.uploadId || !RENDER_N.test(String(body.n || '')) || !Array.isArray(body.parts) || !body.parts.length) {
      return json({ error: 'Faltan datos' }, 400);
    }
    const key = renderKey(id, body.n);
    const mpu = env.BUCKET.resumeMultipartUpload(key, body.uploadId);
    const obj = await mpu.complete(body.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })));
    const meta = await readMeta(env, id);
    // Si mientras se armaba se volvió a editar, este archivo ya no sirve: queda pendiente el nuevo.
    if (!meta || !meta.cutsSig || String(body.sig || '') !== meta.cutsSig) {
      await env.BUCKET.delete(key);
      return json({ ok: false, stale: true });
    }
    if (meta.renderedKey && meta.renderedKey !== key) await env.BUCKET.delete(meta.renderedKey);
    meta.renderedKey = key;
    meta.renderedCuts = meta.cutsSig;
    meta.renderedSize = obj.size;
    meta.renderedDuration = Number(body.durationSec) || meta.editedDuration;
    await writeMeta(env, meta);
    await env.BUCKET.delete(pendingKey(id));
    return json({ ok: true, size: obj.size });
  }

  if (parts[3] === 'thumb' && method === 'PUT') {
    const body = await request.arrayBuffer();
    if (!body.byteLength || body.byteLength > 5 * 1024 * 1024) return json({ error: 'Miniatura inválida' }, 400);
    await env.BUCKET.put(thumbKey(id), body, { httpMetadata: { contentType: 'image/jpeg' } });
    return json({ ok: true });
  }

  if (parts.length === 3 && method === 'GET') {
    const meta = await readMeta(env, id);
    return meta ? json(meta) : json({ error: 'No existe' }, 404);
  }

  if (parts.length === 3 && method === 'PATCH') {
    const body = await request.json().catch(() => null);
    const meta = await readMeta(env, id);
    if (!meta) return json({ error: 'No existe' }, 404);
    const title = body && String(body.title || '').trim().slice(0, 200);
    if (!title) return json({ error: 'Falta el nombre' }, 400);
    meta.title = title;
    await writeMeta(env, meta);
    return json(meta);
  }

  if (parts[3] === 'transcribe' && method === 'POST') {
    if (!env.AI) return json({ error: 'Falta activar Workers AI en el Worker (binding "AI")' }, 501);
    try {
      return json(await transcribe(env, await request.json().catch(() => null)));
    } catch (err) {
      return json({ error: 'No pude transcribir: ' + ((err && err.message) || err) }, err.status || 502);
    }
  }

  if (parts[3] === 'cues' && method === 'PUT') {
    const meta = await readMeta(env, id);
    if (!meta) return json({ error: 'No existe' }, 404);
    const body = await request.json().catch(() => null);
    if (!Array.isArray(body) || body.length > 20000) return json({ error: 'Subtítulos inválidos' }, 400);
    await putJson(env, cuesKey(id), edits.normalizeCues(body, meta.durationSec));
    // Subtítulos nuevos: las correcciones de texto que había quedan atrás.
    const edit = await getJson(env, editKey(id));
    if (edit && edit.cues) { edit.cues = null; await putJson(env, editKey(id), edit); }
    return json({ ok: true });
  }

  if (parts[3] === 'captions' && (method === 'PUT' || method === 'DELETE')) {
    const meta = await readMeta(env, id);
    if (!meta) return json({ error: 'No existe' }, 404);
    if (method === 'DELETE') {
      await env.BUCKET.delete([captionsKey(id), cuesKey(id)]);
      meta.captions = false;
    } else {
      const text = await request.text();
      if (!text.startsWith('WEBVTT') || text.length > 3 * 1024 * 1024) return json({ error: 'Subtítulos inválidos' }, 400);
      await env.BUCKET.put(captionsKey(id), text, { httpMetadata: { contentType: 'text/vtt; charset=utf-8' } });
      meta.captions = true;
      const lang = url.searchParams.get('lang');
      meta.captionsLang = lang && /^[a-z]{2}$/.test(lang) ? lang : null;
      meta.captionsAt = Date.now();
    }
    await writeMeta(env, meta);
    return json({ ok: true, captions: meta.captions });
  }

  if (parts.length === 3 && method === 'DELETE') {
    const renders = await env.BUCKET.list({ prefix: `videos/${id}.r` });
    await env.BUCKET.delete([
      videoKey(id), thumbKey(id), metaKey(id), captionsKey(id), cuesKey(id), editKey(id), pendingKey(id),
      ...renders.objects.map((o) => o.key),
    ]);
    return json({ ok: true });
  }

  return json({ error: 'No existe' }, 404);
}

// Sirve un objeto de R2 respetando Range (para poder saltar dentro del video).
async function media(request, env, key, { download, filename, cache = 'public, max-age=3600' } = {}) {
  const wantsRange = request.headers.has('range');
  let obj;
  try {
    obj = await env.BUCKET.get(key, { range: request.headers, onlyIf: request.headers });
  } catch {
    return new Response('Rango inválido', { status: 416 });
  }
  if (!obj) return new Response('No encontrado', { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');
  headers.set('cache-control', cache);
  if (download) headers.set('content-disposition', `attachment; filename="${filename}"`);
  if (!obj.body) return new Response(null, { status: 304, headers }); // no cambió

  if (wantsRange && obj.range && obj.range.length != null) {
    const start = obj.range.offset || 0;
    const end = start + obj.range.length - 1;
    headers.set('content-range', `bytes ${start}-${end}/${obj.size}`);
    headers.set('content-length', String(obj.range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

// El video: el ya editado si está armado. El original (con las partes cortadas) solo lo ve el dueño.
async function videoMedia(request, env, url, id) {
  const meta = await readMeta(env, id);
  if (!meta) return new Response('No encontrado', { status: 404 });
  const download = url.searchParams.has('dl');
  const filename = `boom-${id}.mp4`;
  if (url.searchParams.has('orig')) {
    if (meta.cutsSig && !(await isOwner(request, env))) return new Response('No autorizado', { status: 403 });
    return media(request, env, videoKey(id), { download, filename, cache: 'private, max-age=3600' });
  }
  // Mientras cambia la edición, el navegador no tiene que guardar una versión vieja.
  const cache = meta.editedAt ? 'public, max-age=60' : 'public, max-age=3600';
  return media(request, env, renderedNow(meta) ? meta.renderedKey : videoKey(id), { download, filename, cache });
}

const editsScript = () =>
  // wrangler agrega llamadas a __name(...) dentro de las funciones al empaquetar: acá no existe.
  new Response(`window.BoomEdits = (function () { var __name = function (f) { return f; };\nreturn ${edits.source}; })();\n`, {
    headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=60' },
  });

// El editor es el mismo archivo que usa la app; acá se le agrega con qué video trabajar.
function editorPage(meta, origin) {
  const cfg = {
    mode: 'web', id: meta.id, title: meta.title, origin,
    videoUrl: `/media/${meta.id}.mp4?orig=1`, backUrl: `/v/${meta.id}`,
  };
  const head = `<script>window.BOOM_EDITOR = ${JSON.stringify(cfg).replace(/</g, '\\u003c')};</script>`;
  return new Response(EDITOR_HTML.replace('<!--BOOM_CONFIG-->', head), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(request, env, url);
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Método no permitido', { status: 405 });

      let m = /^\/v\/([A-Za-z0-9]{8,32})(\/editar)?\/?$/.exec(url.pathname);
      if (m) {
        const meta = await readMeta(env, m[1]);
        if (!meta) return simplePage('Este video no existe', 'Puede que el link esté mal o que lo hayan borrado.', 404);
        const owner = await isOwner(request, env);
        if (m[2]) {
          if (!owner) return new Response(null, { status: 302, headers: { location: `/v/${m[1]}` } });
          return editorPage(meta, url.origin);
        }
        return new Response(page(meta, await viewOf(env, meta), url.origin, { owner }), {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache' },
        });
      }
      m = /^\/media\/([A-Za-z0-9]{8,32})\.(mp4|jpg|vtt)$/.exec(url.pathname);
      if (m) {
        if (m[2] === 'jpg') return await media(request, env, thumbKey(m[1]), { cache: 'public, max-age=300' });
        if (m[2] === 'vtt') return await captionsVtt(env, m[1]);
        return await videoMedia(request, env, url, m[1]);
      }
      if (url.pathname === '/_core/edits.js') return editsScript();
      if (url.pathname === '/login') return await login(request, env, url);
      if (url.pathname === '/logout') {
        return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` } });
      }
      if (url.pathname === '/logo.png' || url.pathname === '/favicon.ico') return logoResponse();
      if (url.pathname === '/') return simplePage('Boom', 'Acá viven los videos compartidos con Boom.', 200);
      return simplePage('No encontrado', 'Esa dirección no existe.', 404);
    } catch (err) {
      return json({ error: (err && err.message) || 'Error interno' }, 500);
    }
  },
};
