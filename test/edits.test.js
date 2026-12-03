const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/core/edits');
const { cutArgs } = require('../src/core/ffargs');

test('los cortes se ordenan, se juntan y se recortan al largo del video', () => {
  assert.deepEqual(E.normalizeCuts([[50, 55], [10, 20], [18, 25], [99, 120], [3, 3.01], ['x', 2]], 100),
    [[10, 25], [50, 55], [99, 100]]);
  assert.deepEqual(E.normalizeCuts(null, 10), []);
});

test('lo que queda entre cortes y cuánto dura', () => {
  const cuts = [[0, 2], [5, 6]];
  assert.deepEqual(E.keptRanges(cuts, 10), [[2, 5], [6, 10]]);
  assert.equal(E.editedDuration(cuts, 10), 7);
  assert.deepEqual(E.keptRanges([], 10), [[0, 10]]);
  assert.deepEqual(E.keptRanges([[0, 10]], 10), []);
});

test('pasar tiempos del original al editado y de vuelta', () => {
  const cuts = [[2, 4], [6, 7]];
  assert.equal(E.toEdited(1, cuts), 1);
  assert.equal(E.toEdited(3, cuts), 2); // dentro de un corte: donde empieza
  assert.equal(E.toEdited(5, cuts), 3);
  assert.equal(E.toEdited(9, cuts), 6);
  assert.equal(E.toOriginal(3, cuts, 10), 5);
  assert.equal(E.toOriginal(6, cuts, 10), 9);
  assert.deepEqual(E.cutAt(6.5, cuts), [6, 7]);
  assert.equal(E.cutAt(7, cuts), null);
});

test('la firma de los cortes cambia solo si cambian los cortes', () => {
  assert.equal(E.cutsSignature([], 10), '');
  assert.equal(E.cutsSignature([[1, 2]], 10), E.cutsSignature([[1, 1.5], [1.5, 2]], 10));
  assert.notEqual(E.cutsSignature([[1, 2]], 10), E.cutsSignature([[1, 3]], 10));
});

test('el estilo se limita a valores razonables', () => {
  assert.deepEqual(E.normalizeStyle({ preset: 'raro', size: 9, x: -1, y: 0.5 }), { preset: 'clasico', size: 2, x: 0.05, y: 0.5 });
  assert.deepEqual(E.normalizeStyle(null), E.DEFAULT_STYLE);
  assert.equal(E.normalizeStyle({ preset: 'profesional' }).preset, 'profesional');
});

test('los subtítulos se limpian y las palabras se descartan si cambió el texto', () => {
  const words = [{ start: 1, end: 1.5, word: 'hola' }, { start: 1.5, end: 2, word: 'che' }];
  const c = E.normalizeCues([
    { start: 5, end: 6, text: '  segundo  ' },
    { start: 1, end: 2, text: 'hola che', words },
    { start: 3, end: 2, text: 'al revés' },
    { start: 7, end: 8, text: '' },
    { start: 2, end: 3, text: 'hola chau', words },
  ], 10);
  assert.deepEqual(c.map((x) => x.text), ['hola che', 'hola chau', 'segundo']);
  assert.equal(c[0].words.length, 2);
  assert.equal(c[1].words, undefined);
});

test('al cortar, los subtítulos se corren y se van los de las partes cortadas', () => {
  const cues = [
    { start: 0, end: 1, text: 'antes' },
    { start: 2, end: 3, text: 'cortado' },
    { start: 5, end: 6, text: 'despues' },
    { start: 3.5, end: 5, text: 'uno dos tres', words: [
      { start: 3.5, end: 4, word: 'uno' }, { start: 4, end: 4.5, word: 'dos' }, { start: 4.5, end: 5, word: 'tres' }] },
  ];
  const out = E.remapCues(E.normalizeCues(cues, 10), [[2, 4]]);
  assert.deepEqual(out.map((c) => [c.text, c.start, c.end]), [['antes', 0, 1], ['dos tres', 2, 3], ['despues', 3, 4]]);
  assert.deepEqual(out[1].words.map((w) => w.start), [2, 2.5]);
});

test('el subtítulo activo y las palabras repartidas', () => {
  const cues = [{ start: 0, end: 1, text: 'a' }, { start: 2, end: 4, text: 'b c' }];
  assert.equal(E.activeCue(cues, 0.5).text, 'a');
  assert.equal(E.activeCue(cues, 1.5), null);
  assert.equal(E.activeCue(cues, 3).text, 'b c');
  assert.deepEqual(E.wordsOf(cues[1]).map((w) => [w.word, w.start]), [['b', 2], ['c', 3]]);
});

test('WebVTT de ida y vuelta', () => {
  const cues = [{ start: 1.5, end: 3, text: 'hola che' }, { start: 3661.25, end: 3662, text: 'una hora después' }];
  const vtt = E.toVtt(cues);
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /01:01:01\.250 --> 01:01:02\.000/);
  assert.deepEqual(E.parseVtt(vtt), cues);
});

test('el código se puede mandar al navegador', () => {
  const api = new Function('return ' + E.source)();
  assert.deepEqual(api.keptRanges([[1, 2]], 3), [[0, 1], [2, 3]]);
});

test('ffmpeg arma el video con los tramos que quedan', () => {
  const a = cutArgs({ inPath: 'in.mp4', outPath: 'out.mp4', kept: [[0, 2], [5, 9.5]], hasAudio: true });
  const fc = a[a.indexOf('-filter_complex') + 1];
  assert.match(fc, /\[0:v:0\]trim=start=0\.000:end=2\.000,setpts=PTS-STARTPTS\[v0\]/);
  assert.match(fc, /\[0:a:0\]atrim=start=5\.000:end=9\.500,asetpts=PTS-STARTPTS\[a1\]/);
  assert.match(fc, /\[v0\]\[a0\]\[v1\]\[a1\]concat=n=2:v=1:a=1\[v\]\[a\]$/);
  const mute = cutArgs({ inPath: 'in.mp4', outPath: 'out.mp4', kept: [[0, 2]], hasAudio: false });
  assert.ok(mute.includes('-an'));
  assert.throws(() => cutArgs({ inPath: 'a', outPath: 'b', kept: [], hasAudio: true }));
});
