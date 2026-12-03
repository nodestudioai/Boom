// Ediciones de un video: partes cortadas, subtítulos corregidos y su estilo.
// Todos los tiempos están en segundos del video ORIGINAL (el que se grabó), así siempre se
// puede volver atrás. Este archivo lo usan la app (Node), el Worker (lo empaqueta wrangler) y el
// navegador (el editor y la página del link), por eso no depende de nada.
(function () {
  function factory() {
    var MIN_CUT = 0.05;       // un corte más corto que esto no cuenta
    var MAX_CUES = 20000;
    var MAX_TEXT = 300;
    var LINE_CHARS = 42;
    var PRESETS = ['clasico', 'minimo', 'profesional'];
    var DEFAULT_STYLE = { preset: 'clasico', size: 1, x: 0.5, y: 0.86 };

    function r3(n) { return Math.round(n * 1000) / 1000; }
    function num(v, def) { var n = Number(v); return isFinite(n) ? n : def; }
    function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

    // Ordena, junta los que se pisan y descarta los que no tienen sentido.
    function normalizeCuts(cuts, duration) {
      var D = num(duration, 0) > 0 ? num(duration, 0) : Infinity;
      var list = (Array.isArray(cuts) ? cuts : [])
        .filter(function (c) { return Array.isArray(c) && c.length >= 2; })
        .map(function (c) { return [Math.max(0, num(c[0], NaN)), Math.min(D, num(c[1], NaN))]; })
        .filter(function (c) { return isFinite(c[0]) && isFinite(c[1]) && c[1] - c[0] >= MIN_CUT; })
        .sort(function (a, b) { return a[0] - b[0]; });
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var last = out[out.length - 1];
        if (last && list[i][0] <= last[1] + 0.001) last[1] = Math.max(last[1], list[i][1]);
        else out.push([list[i][0], list[i][1]]);
      }
      return out.map(function (c) { return [r3(c[0]), r3(c[1])]; });
    }

    // Lo que queda del video: los tramos entre cortes.
    function keptRanges(cuts, duration) {
      var D = num(duration, 0);
      var cs = normalizeCuts(cuts, D);
      var out = [];
      var from = 0;
      for (var i = 0; i < cs.length; i++) {
        if (cs[i][0] - from >= MIN_CUT) out.push([r3(from), cs[i][0]]);
        from = cs[i][1];
      }
      if (D - from >= MIN_CUT) out.push([r3(from), r3(D)]);
      return out;
    }

    function editedDuration(cuts, duration) {
      return r3(keptRanges(cuts, duration).reduce(function (n, k) { return n + k[1] - k[0]; }, 0));
    }

    // El corte en el que cae el segundo t, o null.
    function cutAt(t, cuts) {
      for (var i = 0; i < cuts.length; i++) {
        if (t >= cuts[i][0] && t < cuts[i][1]) return cuts[i];
        if (cuts[i][0] > t) break;
      }
      return null;
    }

    // Segundo del original -> segundo del video editado. Dentro de un corte, cae donde empieza.
    function toEdited(t, cuts) {
      var gone = 0;
      for (var i = 0; i < cuts.length; i++) {
        var a = cuts[i][0], b = cuts[i][1];
        if (t >= b) gone += b - a;
        else if (t > a) { gone += t - a; break; }
        else break;
      }
      return r3(Math.max(0, t - gone));
    }

    // Segundo del video editado -> segundo del original.
    function toOriginal(te, cuts, duration) {
      var kept = keptRanges(cuts, duration);
      var acc = 0;
      for (var i = 0; i < kept.length; i++) {
        var len = kept[i][1] - kept[i][0];
        if (te <= acc + len) return r3(kept[i][0] + Math.max(0, te - acc));
        acc += len;
      }
      return kept.length ? kept[kept.length - 1][1] : 0;
    }

    function cutsSignature(cuts, duration) {
      var cs = normalizeCuts(cuts, duration);
      return cs.length ? JSON.stringify(cs) : '';
    }

    function normalizeStyle(s) {
      s = s || {};
      return {
        preset: PRESETS.indexOf(s.preset) >= 0 ? s.preset : DEFAULT_STYLE.preset,
        size: r3(clamp(num(s.size, DEFAULT_STYLE.size), 0.5, 2)),
        x: r3(clamp(num(s.x, DEFAULT_STYLE.x), 0.05, 0.95)),
        y: r3(clamp(num(s.y, DEFAULT_STYLE.y), 0.05, 0.95)),
      };
    }

    // Subtítulos válidos, ordenados y sin textos gigantes.
    function normalizeCues(cues, duration) {
      var D = num(duration, 0) > 0 ? num(duration, 0) : Infinity;
      return (Array.isArray(cues) ? cues : []).slice(0, MAX_CUES).map(function (c) {
        var start = clamp(num(c && c.start, NaN), 0, D);
        var end = clamp(num(c && c.end, NaN), 0, D);
        var text = String((c && c.text) || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
        var out = { start: r3(start), end: r3(end), text: text };
        if (c && Array.isArray(c.words) && c.words.length) {
          var words = c.words.slice(0, 200).map(function (w) {
            return { start: r3(num(w && w.start, start)), end: r3(num(w && w.end, end)), word: String((w && w.word) || '').trim().slice(0, 60) };
          }).filter(function (w) { return w.word; });
          // Las palabras solo sirven si siguen siendo el mismo texto.
          if (words.length && words.map(function (w) { return w.word; }).join(' ') === text) out.words = words;
        }
        return out;
      }).filter(function (c) { return isFinite(c.start) && isFinite(c.end) && c.end > c.start && c.text; })
        .sort(function (a, b) { return a.start - b.start; });
    }

    // Los subtítulos pasados al video editado: se van los que caen en partes cortadas.
    function remapCues(cues, cuts) {
      var out = [];
      for (var i = 0; i < cues.length; i++) {
        var c = cues[i];
        var text = c.text;
        var words = null;
        if (c.words && c.words.length) {
          words = c.words.filter(function (w) { return !cutAt((w.start + w.end) / 2, cuts); });
          if (!words.length) continue;
          if (words.length !== c.words.length) text = words.map(function (w) { return w.word; }).join(' ');
        }
        var a = toEdited(c.start, cuts), b = toEdited(c.end, cuts);
        if (!words) {
          var orig = c.end - c.start;
          if (b - a < Math.min(0.3, orig * 0.4)) continue; // casi todo cortado
        }
        if (b - a < 0.05) continue;
        var cue = { start: a, end: b, text: text };
        if (words) {
          cue.words = words.map(function (w) { return { start: toEdited(w.start, cuts), end: toEdited(w.end, cuts), word: w.word }; });
        }
        out.push(cue);
      }
      return out;
    }

    // Las palabras de un subtítulo con su tiempo (si no las tiene, se reparte el tiempo parejo).
    function wordsOf(cue) {
      if (cue.words && cue.words.length) return cue.words;
      var parts = String(cue.text || '').split(/\s+/).filter(Boolean);
      var step = (cue.end - cue.start) / (parts.length || 1);
      return parts.map(function (word, i) { return { start: cue.start + i * step, end: cue.start + (i + 1) * step, word: word }; });
    }

    // El subtítulo que se ve en el segundo t (búsqueda binaria), o null.
    function activeCue(cues, t) {
      var lo = 0, hi = cues.length - 1, found = -1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (cues[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return found >= 0 && t < cues[found].end ? cues[found] : null;
    }

    function parseTime(s) {
      var p = String(s).trim().split(':').map(Number);
      if (p.some(function (n) { return !isFinite(n); })) return NaN;
      return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
    }

    // Lee un WebVTT (el formato que ya usaba Boom).
    function parseVtt(text) {
      var blocks = String(text || '').replace(/\r/g, '').split(/\n\n+/);
      var cues = [];
      for (var i = 0; i < blocks.length; i++) {
        var lines = blocks[i].split('\n');
        var k = lines.findIndex(function (l) { return l.indexOf('-->') >= 0; });
        if (k < 0) continue;
        var m = /([\d:.]+)\s*-->\s*([\d:.]+)/.exec(lines[k]);
        if (!m) continue;
        var t = lines.slice(k + 1).join(' ').replace(/\s+/g, ' ').trim();
        var a = parseTime(m[1]), b = parseTime(m[2]);
        if (t && isFinite(a) && isFinite(b) && b > a) cues.push({ start: r3(a), end: r3(b), text: t });
      }
      return cues;
    }

    // Parte un texto largo en dos renglones parejos.
    function wrap(text) {
      if (text.length <= LINE_CHARS) return text;
      var mid = text.length / 2;
      var best = -1;
      for (var i = 0; i < text.length; i++) {
        if (text[i] === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
      }
      return best < 0 ? text : text.slice(0, best) + '\n' + text.slice(best + 1);
    }

    function vttTime(sec) {
      var ms = Math.max(0, Math.round(sec * 1000));
      var h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000);
      var p = function (n, w) { return String(n).padStart(w || 2, '0'); };
      return p(h) + ':' + p(m) + ':' + p(s) + '.' + p(ms % 1000, 3);
    }

    function toVtt(cues) {
      var body = cues.map(function (c, i) {
        return (i + 1) + '\n' + vttTime(c.start) + ' --> ' + vttTime(c.end) + '\n' + wrap(c.text.replace(/-->/g, '→')) + '\n';
      });
      return 'WEBVTT\n\n' + body.join('\n');
    }

    // ---------- Cómo se ven los subtítulos (página del link y editor) ----------
    // El contenedor tiene que tener "container-type: inline-size": el tamaño sigue al ancho del video.
    var SUBS_CSS = [
      '.boom-subs{position:absolute;left:50%;top:86%;transform:translate(-50%,-50%);width:max-content;max-width:92%;',
      'text-align:center;pointer-events:none;color:#fff;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--s:1}',
      '.boom-subs:empty,.boom-subs.off{display:none}',
      '.boom-subs.clasico{background:rgba(0,0,0,.78);border-radius:.4em;padding:.25em .6em .3em;white-space:pre-line;',
      'font-weight:600;font-size:calc(var(--s)*clamp(10px,3.1cqw,28px));line-height:1.3}',
      '.boom-subs.minimo{white-space:pre-line;font-weight:500;font-size:calc(var(--s)*clamp(9px,2.4cqw,22px));line-height:1.3;',
      'text-shadow:0 1px 3px rgba(0,0,0,.95),0 0 1px rgba(0,0,0,.95)}',
      '.boom-subs.profesional{max-width:80%;font-weight:800;letter-spacing:-.01em;font-size:calc(var(--s)*clamp(11px,3.6cqw,34px));',
      'line-height:1.35;text-shadow:0 2px 8px rgba(0,0,0,.75),0 0 2px rgba(0,0,0,.9)}',
      '.boom-subs.profesional span{padding:0 .08em;border-radius:.18em}',
      '.boom-subs.profesional span.on{background:#2068D7;box-shadow:0 0 0 .1em #2068D7;text-shadow:none}',
    ].join('');

    function esc(s) {
      return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
    }

    // Lugar, tamaño y estilo de la caja de subtítulos.
    function placeSubs(el, style) {
      var s = normalizeStyle(style);
      el.classList.remove.apply(el.classList, PRESETS);
      el.classList.add('boom-subs', s.preset);
      el.style.left = (s.x * 100) + '%';
      el.style.top = (s.y * 100) + '%';
      el.style.setProperty('--s', String(s.size));
      el.__boomKey = null; // que se vuelva a dibujar
    }

    // Dibuja el subtítulo del segundo t. Solo toca el DOM cuando cambia algo.
    function paintSubs(el, cues, t, preset) {
      var cue = cues && cues.length ? activeCue(cues, t) : null;
      if (!cue) { if (el.__boomKey !== '') { el.innerHTML = ''; el.__boomKey = ''; } return; }
      var key, html;
      if (preset === 'profesional') {
        var words = wordsOf(cue);
        var at = -1;
        for (var i = 0; i < words.length; i++) if (words[i].start <= t) at = i;
        key = cue.start + '|' + cue.text + '|' + at;
        if (key === el.__boomKey) return;
        html = words.map(function (w, j) { return '<span' + (j === at ? ' class="on"' : '') + '>' + esc(w.word) + '</span>'; }).join(' ');
      } else {
        key = cue.start + '|' + cue.text;
        if (key === el.__boomKey) return;
        html = esc(wrap(cue.text));
      }
      el.innerHTML = html;
      el.__boomKey = key;
    }

    return {
      SUBS_CSS: SUBS_CSS, placeSubs: placeSubs, paintSubs: paintSubs, esc: esc,
      MIN_CUT: MIN_CUT, PRESETS: PRESETS, DEFAULT_STYLE: DEFAULT_STYLE,
      normalizeCuts: normalizeCuts, keptRanges: keptRanges, editedDuration: editedDuration, cutAt: cutAt,
      toEdited: toEdited, toOriginal: toOriginal, cutsSignature: cutsSignature, normalizeStyle: normalizeStyle,
      normalizeCues: normalizeCues, remapCues: remapCues, wordsOf: wordsOf, activeCue: activeCue,
      parseVtt: parseVtt, wrap: wrap, vttTime: vttTime, toVtt: toVtt,
    };
  }

  var api = factory();
  // El Worker le manda este mismo código al navegador (no puede leer el archivo, sí la función).
  api.source = '(' + factory.toString() + ')()';
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.BoomEdits = api;
})();
