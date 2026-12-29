// dom-dump.jsx: maps Adobe Audition's live ExtendScript DOM to JSON.
// Runs inside Audition (ExtendScript, ES3). Reads $.global.__AUMCP_DUMP = { out, open[] }.
(function () {
  var cfg = $.global.__AUMCP_DUMP || {};
  var MAX_DEPTH = 6;
  var MAX_ITEMS = 3;

  function quote(s) {
    return '"' + String(s).replace(/[\\"\u0000-\u001f\u2028\u2029]/g, function (c) {
      var map = { '"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
      if (map[c]) { return map[c]; }
      var h = c.charCodeAt(0).toString(16);
      return '\\u' + '0000'.substring(h.length) + h;
    }) + '"';
  }

  function toJSON(v) {
    var t = typeof v, out, k, i;
    if (v === null || v === undefined) { return 'null'; }
    if (t === 'number') { return isFinite(v) ? String(v) : 'null'; }
    if (t === 'boolean') { return v ? 'true' : 'false'; }
    if (t === 'string') { return quote(v); }
    if (v instanceof Array) {
      out = [];
      for (i = 0; i < v.length; i++) { out.push(toJSON(v[i])); }
      return '[' + out.join(',') + ']';
    }
    out = [];
    for (k in v) { if (v.hasOwnProperty(k)) { out.push(quote(k) + ':' + toJSON(v[k])); } }
    return '{' + out.join(',') + '}';
  }

  function safe(fn, fallback) { try { return fn(); } catch (e) { return fallback; } }

  function scalar(v) {
    var t = typeof v;
    if (v === null || v === undefined || t === 'number' || t === 'boolean' || t === 'string') { return v; }
    return undefined;
  }

  function argInfo(a) {
    return {
      name: safe(function () { return String(a.name); }, ''),
      dataType: safe(function () { return String(a.dataType); }, ''),
      description: safe(function () { return String(a.description || ''); }, ''),
      defaultValue: safe(function () { return scalar(a.defaultValue); }, null)
    };
  }

  function memberInfo(m, isMethod) {
    var o = {
      name: safe(function () { return String(m.name); }, ''),
      type: safe(function () { return String(m.type); }, ''),
      dataType: safe(function () { return String(m.dataType); }, ''),
      description: safe(function () { return String(m.description || ''); }, ''),
      help: safe(function () { return String(m.help || ''); }, '')
    };
    if (isMethod) {
      o.arguments = [];
      safe(function () { for (var i = 0; i < m.arguments.length; i++) { o.arguments.push(argInfo(m.arguments[i])); } }, null);
    } else {
      o.min = safe(function () { return scalar(m.min); }, null);
      o.max = safe(function () { return scalar(m.max); }, null);
      o.defaultValue = safe(function () { return scalar(m.defaultValue); }, null);
    }
    return o;
  }

  function describe(r) {
    var d = { name: safe(function () { return String(r.name); }, ''), description: safe(function () { return String(r.description || ''); }, ''), properties: [], methods: [] };
    safe(function () { for (var i = 0; i < r.properties.length; i++) { d.properties.push(memberInfo(r.properties[i], false)); } }, null);
    safe(function () { for (var j = 0; j < r.methods.length; j++) { d.methods.push(memberInfo(r.methods[j], true)); } }, null);
    return d;
  }

  var result = {
    tool: 'dom-dump', format: 1,
    started: new Date().toString(),
    engine: { version: $.version, build: $.build, os: $.os, locale: $.locale },
    app: {}, globals: [], classes: {}, instances: {}, commands: [], samples: {}, errors: []
  };

  result.app = {
    name: safe(function () { return String(app.name); }, ''),
    version: safe(function () { return String(app.version); }, ''),
    buildNumber: safe(function () { return String(app.buildNumber); }, '')
  };

  // Open the requested media so waveform and multitrack instances exist for the walk.
  safe(function () {
    var files = cfg.open || [];
    for (var i = 0; i < files.length; i++) {
      try { app.openDocument(new DocumentOpenParameter(files[i])); }
      catch (e) { result.errors.push('open ' + files[i] + ': ' + e); }
    }
  }, null);

  // Global names the engine reports.
  safe(function () {
    var p = $.global.reflect.properties;
    for (var i = 0; i < p.length; i++) { result.globals.push(String(p[i].name)); }
  }, null);
  safe(function () { for (var k in $.global) { result.globals.push(String(k)); } }, null);

  // Class (static) reflection, following every data type mentioned anywhere.
  var queue = ['Application'], seen = {};
  function enqueue(type) {
    var n = String(type || '').replace(/\[\]$/, '');
    if (n && !seen[n] && /^[A-Z][A-Za-z0-9_]*$/.test(n)) { queue.push(n); }
  }
  function enqueueFrom(d) {
    var i, j;
    for (i = 0; i < d.properties.length; i++) { enqueue(d.properties[i].dataType); }
    for (i = 0; i < d.methods.length; i++) {
      enqueue(d.methods[i].dataType);
      for (j = 0; j < d.methods[i].arguments.length; j++) { enqueue(d.methods[i].arguments[j].dataType); }
    }
  }

  function walkClasses() {
    while (queue.length) {
      var name = queue.shift();
      if (seen[name]) { continue; }
      seen[name] = true;
      var ctor = safe(function () { return $.global[name]; }, undefined);
      if (!ctor) { continue; }
      var d = safe(function () { return describe(ctor.reflect); }, null);
      if (!d) { continue; }
      result.classes[name] = d;
      enqueueFrom(d);
    }
  }

  // Instance reflection: walk the live object graph from app.
  var visited = [];
  function walkObject(obj, path, depth) {
    if (!obj || typeof obj !== 'object' || depth > MAX_DEPTH) { return; }
    for (var v = 0; v < visited.length; v++) { if (visited[v] === obj) { return; } }
    visited.push(obj);
    var r = safe(function () { return obj.reflect; }, null);
    if (!r) { return; }
    var cls = safe(function () { return String(r.name); }, '');
    if (!cls) { return; }
    if (!result.instances[cls]) {
      result.instances[cls] = describe(r);
      result.instances[cls].firstPath = path;
      enqueueFrom(result.instances[cls]);
    }
    var sample = {};
    var props = result.instances[cls].properties;
    for (var i = 0; i < props.length; i++) {
      var pn = props[i].name;
      if (!pn || pn === 'reflect' || pn === '__proto__') { continue; }
      var val = safe(function () { return obj[pn]; }, undefined);
      var s = scalar(val);
      if (s !== undefined) { sample[pn] = s; }
      else if (val && typeof val === 'object') { walkObject(val, path + '.' + pn, depth + 1); }
    }
    var len = safe(function () { return obj.length; }, undefined);
    if (typeof len === 'number') {
      sample.length = len;
      for (var k = 0; k < len && k < MAX_ITEMS; k++) {
        walkObject(safe(function () { return obj[k]; }, null), path + '[' + k + ']', depth + 1);
      }
    }
    if (!result.samples[cls]) { result.samples[cls] = { path: path, values: sample }; }
  }

  walkClasses();
  safe(function () { walkObject(app, 'app', 0); }, null);
  walkClasses();

  // Every COMMAND_* constant on Application, with whether it is enabled right now.
  safe(function () {
    var p = Application.reflect.properties;
    for (var i = 0; i < p.length; i++) {
      var n = String(p[i].name);
      if (n.indexOf('COMMAND_') !== 0) { continue; }
      var id = safe(function () { return String(Application[n]); }, '');
      result.commands.push({ constant: n, id: id, enabled: safe(function () { return !!app.isCommandEnabled(id); }, null) });
    }
  }, null);

  result.finished = new Date().toString();
  var f = new File(cfg.out);
  f.encoding = 'UTF-8';
  f.open('w');
  f.write(toJSON(result));
  f.close();
}());
