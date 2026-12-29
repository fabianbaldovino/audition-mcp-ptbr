// runtime.jsx: one request in, one response out.
// The server sets $.global.__AUMCP = { request: <path>, response: <path> } and then evaluates engine.jsx.
var AuRuntime = (function () {
  var ops = {};

  function AuError(code, message, hint) {
    this.name = 'AuError'; this.code = code; this.message = message; this.hint = hint || '';
  }
  AuError.prototype = new Error();

  function fail(code, message, hint) { throw new AuError(code, message, hint); }

  /** Audition applies a change of active document only after the script ends; the server sends the request again. */
  function Retry(reason) { this.name = 'Retry'; this.reason = reason; }

  function retry(reason) { throw new Retry(reason); }

  function register(name, fn) { ops[name] = fn; }

  function readText(path) {
    var f = new File(path);
    f.encoding = 'UTF-8';
    if (!f.open('r')) { fail('IO', 'Cannot read ' + path); }
    var t = f.read();
    f.close();
    return t;
  }

  function writeText(path, text) {
    var f = new File(path), written;
    f.encoding = 'UTF-8';
    if (!f.open('w')) { return 'cannot open ' + path + ' for writing: ' + f.error; }
    written = f.write(text);
    if (!f.close() || !written) { return 'cannot write ' + path + ': ' + f.error; }
    return '';
  }

  /**
   * Writes the response next to its final name and renames it, so the server never reads half a file.
   * A rename can fail for a moment while a scanner holds the file, so it is tried again briefly. When the
   * answer cannot be delivered, a short .fail note says why, so the server reports the cause, not a timeout.
   */
  function writeAtomic(path, text) {
    var part = path + '.part', problem = writeText(part, text), tmp, i;
    if (!problem) {
      tmp = new File(part);
      for (i = 0; i < 10; i++) {
        if (tmp.rename(new File(path).name)) { return true; }
        $.sleep(50);
      }
      problem = 'cannot rename ' + part + ': ' + tmp.error;
      tmp.remove();
    }
    writeText(path + '.fail', problem);
    return false;
  }

  /** Whether any document is still working: Audition sets this while the script that started the work runs. */
  function anyBusy() {
    var i;
    try {
      for (i = 0; i < app.documents.length; i++) { if (app.documents[i].isBusy === true) { return true; } }
    } catch (e) { return false; }
    return false;
  }

  function run() {
    var io = $.global.__AUMCP, req, res, started = new Date().getTime();
    if (!io || !io.request || !io.response) { return; }
    // The server deletes a request it gave up on, so there is nothing left to do.
    if (!new File(io.request).exists) { return; }
    try {
      req = AuJSON.parse(readText(io.request));
      if (typeof req.expires === 'number' && started > req.expires) {
        res = { id: req.id, ok: false, error: { code: 'EXPIRED', message: 'The request expired before Audition ran it (a dialog was probably open). Nothing was done.' } };
      } else if (!ops.hasOwnProperty(req.op)) {
        res = { id: req.id, ok: false, error: { code: 'UNKNOWN_OP', message: 'Unknown operation ' + req.op } };
      } else {
        res = { id: req.id, ok: true, data: ops[req.op](req.args || {}) };
      }
    } catch (e) {
      if (e instanceof Retry) {
        res = { id: req && req.id, ok: false, retry: true, error: { code: 'RETRY', message: e.reason } };
      } else if (e instanceof AuError) {
        res = { id: req && req.id, ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
      } else {
        res = { id: req && req.id, ok: false, error: { code: 'SCRIPT_ERROR', message: String(e), line: e.line, source: e.fileName ? String(e.fileName) : undefined } };
      }
    }
    res.busy = anyBusy();
    res.ms = new Date().getTime() - started;
    writeAtomic(io.response, AuJSON.stringify(res));
  }

  return { register: register, fail: fail, retry: retry, run: run, AuError: AuError };
}());
