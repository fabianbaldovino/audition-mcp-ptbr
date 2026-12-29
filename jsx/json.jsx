// json.jsx: strict JSON for ExtendScript (ES3 has none).
var AuJSON = (function () {
  var ESC = { '"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

  function quote(s) {
    return '"' + String(s).replace(/[\\"\u0000-\u001f\u2028\u2029]/g, function (c) {
      if (ESC[c]) { return ESC[c]; }
      var h = c.charCodeAt(0).toString(16);
      return '\\u' + '0000'.substring(h.length) + h;
    }) + '"';
  }

  function stringify(v) {
    var t = typeof v, out, k, i;
    if (v === null || v === undefined || t === 'function') { return 'null'; }
    if (t === 'number') { return isFinite(v) ? String(v) : 'null'; }
    if (t === 'boolean') { return v ? 'true' : 'false'; }
    if (t === 'string') { return quote(v); }
    if (v instanceof Array) {
      out = [];
      for (i = 0; i < v.length; i++) { out.push(stringify(v[i])); }
      return '[' + out.join(',') + ']';
    }
    out = [];
    for (k in v) {
      if (v.hasOwnProperty(k) && v[k] !== undefined && typeof v[k] !== 'function') { out.push(quote(k) + ':' + stringify(v[k])); }
    }
    return '{' + out.join(',') + '}';
  }

  function parse(text) {
    var s = String(text), i = 0;
    if (s.charCodeAt(0) === 0xFEFF) { i = 1; }

    function fail(msg) { throw new Error('JSON: ' + msg + ' at ' + i); }
    function ws() { while (i < s.length && ' \t\n\r'.indexOf(s.charAt(i)) >= 0) { i++; } }
    function expect(word) { if (s.substr(i, word.length) !== word) { fail('expected ' + word); } i += word.length; }

    function str() {
      var out = '', c, h;
      i++;
      while (i < s.length) {
        c = s.charAt(i++);
        if (c === '"') { return out; }
        if (c === '\\') {
          c = s.charAt(i++);
          if (c === 'u') {
            h = s.substr(i, 4);
            if (!/^[0-9a-fA-F]{4}$/.test(h)) { fail('bad \\u escape'); }
            out += String.fromCharCode(parseInt(h, 16)); i += 4;
          } else if ('"\\/bfnrt'.indexOf(c) >= 0) {
            out += { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[c];
          } else { fail('bad escape'); }
        } else if (c.charCodeAt(0) < 0x20) { fail('control character in string'); }
        else { out += c; }
      }
      fail('unterminated string');
    }

    function number() {
      var m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(s.substring(i));
      if (!m) { fail('bad number'); }
      i += m[0].length;
      return Number(m[0]);
    }

    function value() {
      var c, arr, obj, k;
      ws();
      c = s.charAt(i);
      if (c === '"') { return str(); }
      if (c === '{') {
        obj = {}; i++; ws();
        if (s.charAt(i) === '}') { i++; return obj; }
        for (;;) {
          ws(); if (s.charAt(i) !== '"') { fail('expected key'); }
          k = str(); ws(); expect(':');
          obj[k] = value(); ws();
          c = s.charAt(i++);
          if (c === '}') { return obj; }
          if (c !== ',') { fail('expected , or }'); }
        }
      }
      if (c === '[') {
        arr = []; i++; ws();
        if (s.charAt(i) === ']') { i++; return arr; }
        for (;;) {
          arr.push(value()); ws();
          c = s.charAt(i++);
          if (c === ']') { return arr; }
          if (c !== ',') { fail('expected , or ]'); }
        }
      }
      if (c === 't') { expect('true'); return true; }
      if (c === 'f') { expect('false'); return false; }
      if (c === 'n') { expect('null'); return null; }
      return number();
    }

    var v = value(); ws();
    if (i !== s.length) { fail('trailing characters'); }
    return v;
  }

  return { stringify: stringify, parse: parse };
}());
