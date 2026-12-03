// Prueba el servidor de links de punta a punta contra `wrangler dev` (local).
// Uso:  (en otra terminal)  cd cloud && npx wrangler dev --port 8787 --local
//       node scripts/cloud-test.js <video.mp4> [miniatura.jpg]
const fs = require('fs');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const uploader = require('../src/main/uploader');

const baseUrl = process.env.BOOM_CLOUD_URL || 'http://127.0.0.1:8787';
const token = process.env.BOOM_CLOUD_TOKEN || 'token-de-prueba-local';
const [filePath, thumbPath] = process.argv.slice(2);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

(async () => {
  const original = fs.readFileSync(filePath);

  // 1. Sin token o con token malo no se puede subir.
  await assert.rejects(uploader.ping({ baseUrl, token: 'malo' }), /token no es válido/i);
  const anon = await fetch(baseUrl + '/api/videos', { method: 'POST' });
  assert.equal(anon.status, 401, 'sin token debe dar 401');
  await uploader.ping({ baseUrl, token });
  console.log('ok  el token protege la subida');

  // 2. Subida por partes.
  const seen = [];
  const res = await uploader.upload({
    filePath, thumbPath, baseUrl, token,
    meta: { title: 'Prueba <b>de</b> "Boom" & cía', durationSec: 20, width: 1920, height: 1080, createdAt: new Date().toISOString() },
    onProgress: (p) => seen.push(p),
  });
  assert.match(res.url, /\/v\/[A-Za-z0-9]{8,32}$/);
  assert.ok(seen.length >= 2 && seen[seen.length - 1] === 1, 'el progreso debe llegar a 100% en varias partes: ' + seen);
  console.log(`ok  subido en ${seen.length} partes -> ${res.url}`);

  // 3. La página del link.
  const page = await fetch(res.url);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /<video id="v" controls/);
  assert.ok(html.includes('Prueba &lt;b&gt;de&lt;/b&gt; &quot;Boom&quot; &amp; cía'), 'el título debe ir escapado');
  assert.ok(!html.includes('<b>de</b>'), 'no debe inyectarse HTML del título');
  for (const r of ['0.5', '0.75', '1', '1.25', '1.5', '1.75', '2']) assert.ok(html.includes(r), 'falta la velocidad ' + r);
  console.log('ok  la página tiene reproductor, velocidades y título escapado');

  // 4. El video baja idéntico al original.
  const media = `${baseUrl}/media/${res.id}.mp4`;
  const full = await fetch(media);
  const got = Buffer.from(await full.arrayBuffer());
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(got.length, original.length);
  assert.equal(sha(got), sha(original), 'el video descargado debe ser idéntico');
  console.log(`ok  el video se descarga idéntico (${got.length} bytes)`);

  // 5. Saltos dentro del video (Range), incluido uno que cruza el límite entre partes.
  const cut = 10 * 1024 * 1024;
  for (const [a, b] of [[0, 99], [cut - 50, cut + 49], [original.length - 100, original.length - 1]]) {
    const r = await fetch(media, { headers: { range: `bytes=${a}-${b}` } });
    const part = Buffer.from(await r.arrayBuffer());
    assert.equal(r.status, 206, `rango ${a}-${b} debe dar 206`);
    assert.equal(r.headers.get('content-range'), `bytes ${a}-${b}/${original.length}`);
    assert.ok(part.equals(original.subarray(a, b + 1)), `rango ${a}-${b} debe traer los bytes correctos`);
  }
  const open = await fetch(media, { headers: { range: 'bytes=1000-' } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), `bytes 1000-${original.length - 1}/${original.length}`);
  await open.body.cancel();
  console.log('ok  los saltos dentro del video funcionan');

  // 6. Miniatura y descarga.
  if (thumbPath) {
    const t = await fetch(`${baseUrl}/media/${res.id}.jpg`);
    assert.equal(t.status, 200);
    assert.equal(sha(Buffer.from(await t.arrayBuffer())), sha(fs.readFileSync(thumbPath)));
  }
  const dl = await fetch(media + '?dl=1', { headers: { range: 'bytes=0-0' } });
  assert.match(dl.headers.get('content-disposition') || '', /attachment/);
  await dl.body.cancel();
  console.log('ok  miniatura y descarga');

  // 7. Links que no existen.
  assert.equal((await fetch(`${baseUrl}/v/NoExiste1234`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/media/NoExiste1234.mp4`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/v/../api/ping`)).status, 401);

  // 7b. Edición: solo el dueño, el link muestra la versión editada, y el archivo armado reemplaza al original.
  await editTest(res, original);

  if (process.argv.includes('--keep')) { console.log('LINK', res.url); return; }

  // 8. Borrado: sin token no; con token desaparece todo.
  assert.equal((await fetch(`${baseUrl}/api/videos/${res.id}`, { method: 'DELETE' })).status, 401);
  assert.equal((await fetch(media, { headers: { range: 'bytes=0-0' } })).status, 206, 'sin token no debe borrarse');
  await uploader.remove({ id: res.id, baseUrl, token });
  assert.equal((await fetch(res.url)).status, 404);
  assert.equal((await fetch(media)).status, 404);
  console.log('ok  el borrado necesita token y elimina página y video');
  console.log('NUBE OK');
})().catch((err) => { console.error(err); process.exit(1); });

async function editTest(res, original) {
  const id = res.id;
  const E = require('../src/core/edits');
  const words = (t0, list) => list.map((w, i) => ({ start: t0 + i * 0.4, end: t0 + i * 0.4 + 0.35, word: w }));
  const cues = [
    { start: 0.5, end: 1.6, text: 'hola a todos', words: words(0.5, ['hola', 'a', 'todos']) },
    { start: 3, end: 4, text: 'esto se corta', words: words(3, ['esto', 'se', 'corta']) },
    { start: 6, end: 7, text: 'esto queda', words: words(6, ['esto', 'queda']) },
  ];
  await uploader.putCues({ id, cues, baseUrl, token });
  await uploader.putCaptions({ id, vtt: E.toVtt(cues), language: 'es', baseUrl, token });

  // Sin habilitar el navegador: ni botón, ni editor, ni API.
  let html = await (await fetch(res.url)).text();
  assert.ok(!html.includes('editBtn'), 'quien recibe el link no ve Editar');
  const ed = await fetch(`${res.url}/editar`, { redirect: 'manual' });
  assert.equal(ed.status, 302, 'el editor sin habilitar redirige al video');
  assert.equal((await fetch(`${baseUrl}/api/videos/${id}/edit`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/videos/${id}/edit`, { headers: { cookie: 'boom_owner=9999999999999.falsofalsofalsofalsofalso' } })).status, 401);
  console.log('ok  sin habilitar, nadie puede editar');

  // Link de un solo uso -> cookie del dueño.
  const { url: loginUrl } = await uploader.loginLink({ next: `/v/${id}/editar`, baseUrl, token });
  const lg = await fetch(loginUrl, { redirect: 'manual' });
  assert.equal(lg.status, 302);
  assert.equal(lg.headers.get('location'), `/v/${id}/editar`);
  const cookie = (lg.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /^boom_owner=\d+\.[\w-]+$/);
  assert.equal((await fetch(loginUrl, { redirect: 'manual' })).status, 410, 'el link sirve una sola vez');
  const own = { cookie };
  html = await (await fetch(res.url, { headers: own })).text();
  assert.ok(html.includes('editBtn'), 'el dueño ve Editar');
  const edPage = await fetch(`${res.url}/editar`, { headers: own });
  assert.equal(edPage.status, 200);
  assert.ok((await edPage.text()).includes('window.BOOM_EDITOR'));
  const js = await (await fetch(`${baseUrl}/_core/edits.js`)).text();
  const win = {};
  new Function('window', js)(win);
  assert.deepEqual(win.BoomEdits.keptRanges([[1, 2]], 3), [[0, 1], [2, 3]], 'la lógica compartida llega al navegador y anda');
  console.log('ok  el link de un solo uso habilita el navegador');

  // Guardar desde el navegador: necesita la cookie, el encabezado y el mismo origen.
  const body = JSON.stringify({ cuts: [[2, 5]], style: { preset: 'profesional', size: 1.3, x: 0.5, y: 0.7 }, cues: [{ ...cues[0], text: 'hola a todas' }, cues[1], cues[2]], baseRev: 0 });
  const put = (headers) => fetch(`${baseUrl}/api/videos/${id}/edit`, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body });
  assert.equal((await put(own)).status, 401, 'sin x-boom no');
  assert.equal((await put({ ...own, 'x-boom': '1', origin: 'https://otro-sitio.com' })).status, 401, 'desde otro sitio no');
  const saved = await (await put({ ...own, 'x-boom': '1', origin: baseUrl })).json();
  assert.equal(saved.rev, 1);
  assert.equal(saved.pending, true);
  assert.equal(saved.editedDuration, 17);
  assert.equal((await put({ ...own, 'x-boom': '1', origin: baseUrl })).status, 409, 'una edición vieja no pisa la nueva');
  const got = await uploader.getEdit({ id, baseUrl, token });
  assert.deepEqual(got.edit.cuts, [[2, 5]]);
  assert.equal(got.style.preset, 'profesional');
  assert.equal(got.edit.cues[0].text, 'hola a todas');
  assert.equal(got.cues[0].words.length, 3, 'los subtítulos originales guardan sus palabras');
  console.log('ok  el dueño guarda desde el navegador; otros sitios no pueden');

  // Mientras no está armado: el reproductor saltea, no hay descarga, el original solo para el dueño.
  html = await (await fetch(res.url)).text();
  assert.ok(html.includes('"skip":[[2,5]]'), 'el reproductor saltea lo cortado');
  assert.ok(!html.includes('?dl=1'), 'sin descarga hasta que esté armado');
  assert.ok(html.includes('0:17'), 'muestra la duración editada');
  assert.ok(html.includes('hola a todas') && !html.includes('esto se corta'), 'subtítulos corregidos y sin lo cortado');
  assert.equal((await fetch(`${baseUrl}/media/${id}.mp4?orig=1`)).status, 403);
  const o = await fetch(`${baseUrl}/media/${id}.mp4?orig=1`, { headers: { ...own, range: 'bytes=0-9' } });
  assert.equal(o.status, 206);
  await o.body.cancel();
  let vtt = await (await fetch(`${baseUrl}/media/${id}.vtt`)).text();
  assert.ok(!vtt.includes('esto se corta') && vtt.includes('00:00:06.000'), 'subtítulos en el tiempo original, sin lo cortado');
  const pend = await uploader.pending({ baseUrl, token });
  assert.deepEqual(pend.videos.map((v) => v.id), [id]);
  console.log('ok  antes de armarse: saltea lo cortado y protege el original');

  // La app sube el video ya armado.
  const cut = original.subarray(0, Math.floor(original.length / 2)); // para la prueba alcanza con otros bytes
  const tmp = require('path').join(require('os').tmpdir(), `boom-render-${id}.mp4`);
  fs.writeFileSync(tmp, cut);
  const stale = await uploader.uploadRender({ id, filePath: tmp, sig: '[[1,2]]', durationSec: 17, baseUrl, token });
  assert.equal(stale.stale, true, 'un archivo armado con cortes viejos se descarta');
  const done = await uploader.uploadRender({ id, filePath: tmp, sig: pend.videos[0].sig, durationSec: 17, baseUrl, token });
  assert.equal(done.ok, true);
  const served = Buffer.from(await (await fetch(`${baseUrl}/media/${id}.mp4`)).arrayBuffer());
  assert.equal(sha(served), sha(cut), 'el link sirve el video editado');
  html = await (await fetch(res.url)).text();
  assert.ok(html.includes('"skip":[]') && html.includes('?dl=1'), 'ya armado: sin saltos y con descarga');
  vtt = await (await fetch(`${baseUrl}/media/${id}.vtt`)).text();
  assert.ok(vtt.includes('00:00:03.000 --> 00:00:04.000\nesto queda'), 'subtítulos corridos al video editado');
  assert.deepEqual((await uploader.pending({ baseUrl, token })).videos, []);
  console.log('ok  el video armado reemplaza al original en el link');

  // Sin cortes vuelve el original, y la app se entera para volver a ponerlo en la PC.
  const back = await uploader.putEdit({ id, edit: { cuts: [], style: got.style, cues: null, baseRev: 1 }, baseUrl, token });
  assert.equal(back.pending, false);
  const again = Buffer.from(await (await fetch(`${baseUrl}/media/${id}.mp4`)).arrayBuffer());
  assert.equal(sha(again), sha(original), 'sin cortes, el link vuelve al original');
  const p2 = await uploader.pending({ baseUrl, token });
  assert.deepEqual(p2.videos.map((v) => [v.id, v.sig]), [[id, '']]);
  await uploader.donePending({ id, baseUrl, token });
  assert.deepEqual((await uploader.pending({ baseUrl, token })).videos, []);
  fs.rmSync(tmp, { force: true });
  console.log('ok  deshacer todos los cortes vuelve al original');
}
