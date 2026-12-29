// ops.jsx: the operations the server may request. Times cross the boundary in seconds.
(function () {
  var fail = AuRuntime.fail, retry = AuRuntime.retry, op = AuRuntime.register;

  // ---- documents ----

  function className(o) { try { return String(o.reflect.name); } catch (e) { return ''; } }

  function kind(doc) {
    var n = className(doc);
    if (n === 'WaveDocument') { return 'waveform'; }
    if (n === 'MultitrackDocument') { return 'multitrack'; }
    return 'other';
  }

  function find(id, wanted) {
    var docs = app.documents, doc = null, i;
    if (id) {
      for (i = 0; i < docs.length; i++) { if (docs[i].id === id) { doc = docs[i]; } }
      if (!doc) { fail('NOT_FOUND', 'No open document has the id ' + id + '.', 'Call audition_status for the open documents.'); }
    } else {
      doc = app.activeDocument;
      if (!doc) { fail('NO_DOCUMENT', 'No document is open in Audition.'); }
    }
    if (wanted && kind(doc) !== wanted) { fail('WRONG_KIND', 'This needs a ' + wanted + ' document; "' + doc.displayName + '" is ' + kind(doc) + '.'); }
    if (doc.isBusy === true) { retry('The document is busy.'); }
    return doc;
  }

  /** Commands act on the active document. A switch takes effect only after the script ends, hence the retry. */
  function active(id, wanted) {
    var doc = find(id, wanted);
    if (!app.activeDocument || app.activeDocument.id !== doc.id) { doc.activate(); retry('Switching documents.'); }
    return doc;
  }

  function samples(doc, seconds) { return Math.round(seconds * doc.sampleRate); }
  function seconds(doc, n) { return n / doc.sampleRate; }

  function summary(doc) {
    var k = kind(doc), out = {
      id: doc.id, name: doc.displayName, kind: k, path: doc.path || null, dirty: !!doc.dirty,
      active: !!app.activeDocument && app.activeDocument.id === doc.id
    };
    if (k === 'other') { return out; }
    out.sampleRate = doc.sampleRate;
    out.duration = seconds(doc, doc.duration);
    out.playhead = seconds(doc, doc.playheadPosition);
    if (k === 'waveform') {
      out.bitDepth = doc.audioFormat.bitDepth;
      out.channels = doc.audioFormat.channelLayout.length;
      out.format = doc.fileFormat ? doc.fileFormat.title : null;
      out.busy = !!doc.isBusy;
    }
    return out;
  }

  function command(id) {
    if (!app.isCommandEnabled(id)) { fail('COMMAND_DISABLED', 'Audition does not allow ' + id + ' right now.', 'It may need a selection, another document type, or an open dialog to be closed.'); }
    if (app.invokeCommand(id) === false) { fail('COMMAND_FAILED', 'Audition refused ' + id + '.'); }
  }

  function selectRange(doc, start, end) {
    var length = seconds(doc, doc.duration);
    var from = start === undefined ? 0 : start, to = end === undefined ? length : end;
    if (from < 0 || to <= from) { fail('BAD_RANGE', 'The range ' + from + ' to ' + to + ' s is empty or negative.'); }
    if (kind(doc) === 'waveform' && to > length + 0.001) { fail('BAD_RANGE', 'The range ends after the audio, which is ' + length + ' s long.'); }
    doc.playheadPosition = samples(doc, from);
    command('Edit.SetInPointToCTI');
    doc.playheadPosition = Math.min(samples(doc, to), kind(doc) === 'waveform' ? doc.duration : samples(doc, to));
    command('Edit.SetOutPointToCTI');
  }

  // ---- formats ----

  // The names of these constants follow the language of Audition, so only their stable part is matched.
  var FORMATS = { wav: /WAV$|WAVE_PCM/, mp3: /MP3/, flac: /FLAC/, aiff: /AIFF/, ogg: /OGG/, aac: /AAC/, wma: /WMA$/, mp2: /MP2/, ape: /APE$/ };

  function fileFormat(name) {
    var props = AudioFileFormat.reflect.properties, i, n;
    if (!FORMATS[name]) { fail('BAD_FORMAT', 'Unknown format ' + name + '.'); }
    for (i = 0; i < props.length; i++) {
      n = String(props[i].name);
      if (n.indexOf('FORMAT_') === 0 && FORMATS[name].test(n)) { return new AudioFileFormat(AudioFileFormat[n]); }
    }
    return fail('BAD_FORMAT', 'This Audition has no ' + name + ' format.');
  }

  /** Audition replaces an extension its format does not use, so the file would land under another name. */
  function checkExtension(path, format) {
    var ext = String(path).replace(/^.*[\\\/]/, '').replace(/^[^.]*$|^.*\./, '').toLowerCase(), list = format.extensions, names = [], i;
    for (i = 0; i < list.length; i++) {
      names.push('.' + String(list[i]).toLowerCase());
      if (names[i] === '.' + ext) { return; }
    }
    fail('BAD_PATH', 'Audition writes ' + format.title + ' files only as ' + names.join(', ') + '.', 'End the path in ' + names[0] + '.');
  }

  function channelLayout(channels) {
    var layouts = {
      1: AudioChannelLayout.CHANNELLAYOUT_MONO,
      2: AudioChannelLayout.CHANNELLAYOUT_STEREO,
      6: AudioChannelLayout.CHANNELLAYOUT_51
    };
    if (layouts[channels] === undefined) { fail('BAD_CHANNELS', 'Channels must be 1, 2 or 6.'); }
    return AudioChannelLayout.createCommonAudioChannelLayout(layouts[channels]);
  }

  /** Save and export report a failure as false or as an object with error flags. */
  function checkWritten(result) {
    var flags = ['error', 'fileReadOnly', 'folderReadOnly', 'internal', 'invalidFilename', 'invalidSampleType', 'invalidSettings', 'missingPath', 'openDocument', 'subDocument'];
    var set = [], i;
    if (result && typeof result === 'object') {
      for (i = 0; i < flags.length; i++) { if (result[flags[i]] === true) { set.push(flags[i]); } }
    }
    if (result === false || set.length) { fail('WRITE_FAILED', 'Audition did not write the file' + (set.length ? ' (' + set.join(', ') + ')' : '') + '.'); }
  }

  // ---- tracks and clips ----

  function trackKind(track) {
    if (track.type === AudioTrack.AUDIOTRACKTYPE_CLIP) { return 'audio'; }
    if (track.type === AudioTrack.AUDIOTRACKTYPE_BUS) { return 'bus'; }
    if (track.type === AudioTrack.AUDIOTRACKTYPE_MIX) { return 'mix'; }
    return 'unknown';
  }

  function clipInfo(doc, clip) {
    return { id: clip.id, name: clip.name, start: seconds(doc, clip.startTime), duration: seconds(doc, clip.duration), selected: !!clip.selected };
  }

  function trackInfo(doc, track) {
    var out = { id: track.id, name: track.name, kind: trackKind(track), mute: track.mute, solo: track.solo, armed: track.armed }, i;
    if (out.kind === 'audio') {
      out.clips = [];
      for (i = 0; i < track.audioClips.length; i++) { out.clips.push(clipInfo(doc, track.audioClips[i])); }
    }
    return out;
  }

  function findTrack(doc, id) {
    var tracks = doc.audioTracks, i;
    for (i = 0; i < tracks.length; i++) { if (tracks[i].id === id) { return tracks[i]; } }
    return fail('NOT_FOUND', 'The session has no track with the id ' + id + '.');
  }

  function findClip(doc, id) {
    var tracks = doc.audioTracks.audioClipTracks, i, j;
    for (i = 0; i < tracks.length; i++) {
      for (j = 0; j < tracks[i].audioClips.length; j++) {
        if (tracks[i].audioClips[j].id === id) { return { track: tracks[i], clip: tracks[i].audioClips[j] }; }
      }
    }
    return fail('NOT_FOUND', 'The session has no clip with the id ' + id + '.');
  }

  function setTrack(track, a) {
    if (a.name !== undefined) { track.name = a.name; }
    if (a.mute !== undefined) { track.mute = a.mute; }
    if (a.solo !== undefined) { track.solo = a.solo; }
    if (a.armed !== undefined) { track.armed = a.armed; }
  }

  // ---- script results ----

  /** Copies any value into plain data. Host objects become their scalar properties. */
  function plain(v, depth) {
    var t = typeof v, name, out, props, i, item, k;
    if (v === null || v === undefined || t === 'number' || t === 'boolean' || t === 'string') { return v; }
    if (t === 'function') { return '[function]'; }
    if (depth > 5) { return '[' + className(v) + ']'; }
    if (v instanceof Array) {
      out = [];
      for (i = 0; i < v.length; i++) { out.push(plain(v[i], depth + 1)); }
      return out;
    }
    name = className(v);
    out = {};
    if (name === 'Object' || v.constructor === Object) {
      for (k in v) { if (v.hasOwnProperty(k)) { out[k] = plain(v[k], depth + 1); } }
      return out;
    }
    out['class'] = name;
    try { props = v.reflect.properties; } catch (e) { return String(v); }
    for (i = 0; i < props.length; i++) {
      k = String(props[i].name);
      try { item = v[k]; } catch (e2) { continue; }
      t = typeof item;
      if (item === null || t === 'number' || t === 'boolean' || t === 'string') { out[k] = item; }
    }
    return out;
  }

  // ---- operations ----

  op('status', function () {
    var docs = [], i;
    for (i = 0; i < app.documents.length; i++) { docs.push(summary(app.documents[i])); }
    return {
      version: app.version, build: app.buildNumber, language: $.locale, documents: docs,
      transport: { playing: app.transport.isPlaying, paused: app.transport.isPaused, recording: app.transport.isRecording, loop: app.transport.loop }
    };
  });

  op('document', function (a) {
    var doc = find(a.document), out = summary(doc), i, m;
    if (out.kind === 'other') { return out; }
    out.markers = [];
    for (i = 0; i < doc.markers.length; i++) {
      m = doc.markers[i];
      out.markers.push({ name: m.name, start: seconds(doc, m.start), duration: seconds(doc, m.length), type: m.type, description: m.description });
    }
    if (out.kind === 'multitrack') {
      out.tracks = [];
      for (i = 0; i < doc.audioTracks.length; i++) { out.tracks.push(trackInfo(doc, doc.audioTracks[i])); }
    }
    return out;
  });

  op('open', function (a) {
    var doc = app.openDocument(new DocumentOpenParameter(a.path));
    if (!doc) { fail('OPEN_FAILED', 'Audition could not open ' + a.path + '.'); }
    return summary(doc);
  });

  op('activate', function (a) { return summary(active(a.document)); });

  op('save', function (a) {
    var doc = find(a.document), session = kind(doc) === 'multitrack', params;
    if (!a.path && !doc.path) { fail('NO_PATH', 'This document was never saved. Give a path.'); }
    if (!a.path) { checkWritten(session ? doc.saveDocument(new MultitrackSaveParameter()) : doc.saveDocument()); }
    else if (session) { checkWritten(doc.saveAsDocument(a.path, new MultitrackSaveAsParameter())); }
    else {
      params = new WaveDocumentSaveAsParameters();
      if (a.format) { params.fileFormat = fileFormat(a.format); checkExtension(a.path, params.fileFormat); }
      checkWritten(doc.saveAsDocument(a.path, params));
    }
    return { id: doc.id };
  });

  op('export', function (a) {
    var doc = find(a.document, 'waveform'), params = new WaveDocumentExportParameters(), type;
    params.fileFormat = fileFormat(a.format);
    checkExtension(a.path, params.fileFormat);
    if (a.sampleRate || a.bitDepth || a.channels) {
      type = new SampleTypeConvertParameters();
      type.sampleRate = a.sampleRate || doc.sampleRate;
      type.bitDepth = a.bitDepth || doc.audioFormat.bitDepth;
      type.channelLayout = a.channels ? channelLayout(a.channels) : doc.audioFormat.channelLayout;
      params.sampleTypeConversion = type;
    }
    checkWritten(doc.exportDocument(a.path, params));
    return { id: doc.id };
  });

  /** The open session with a clip of this waveform, if any: Audition keeps such a waveform open. */
  function usedBy(doc) {
    var docs = app.documents, tracks, i, j, k;
    for (i = 0; i < docs.length; i++) {
      if (kind(docs[i]) !== 'multitrack') { continue; }
      tracks = docs[i].audioTracks.audioClipTracks;
      for (j = 0; j < tracks.length; j++) {
        for (k = 0; k < tracks[j].audioClips.length; k++) {
          if (tracks[j].audioClips[k].link && tracks[j].audioClips[k].link.id === doc.id) { return docs[i]; }
        }
      }
    }
    return null;
  }

  op('close', function (a) {
    var doc = find(a.document), session = kind(doc) === 'waveform' ? usedBy(doc) : null;
    if (session) { fail('IN_USE', '"' + doc.displayName + '" has clips in the session "' + session.displayName + '".', 'Close that session first.'); }
    if (doc.dirty && !a.discard) { fail('UNSAVED', '"' + doc.displayName + '" has unsaved changes.', 'Save it first, or pass discard: true to lose them.'); }
    if (doc.dirty) { doc.dirty = false; }
    if (!doc.closeDocument()) { retry('Audition cannot close the document yet.'); }
    return {};
  });

  op('select', function (a) {
    selectRange(active(a.document), a.start, a.end);
    return {};
  });

  op('invoke', function (a) {
    var doc = a.document ? active(a.document) : null, i;
    if (a.start !== undefined || a.end !== undefined) { selectRange(doc || active(), a.start, a.end); }
    for (i = 0; i < a.commands.length; i++) { command(a.commands[i]); }
    return { invoked: a.commands };
  });

  op('commands', function (a) {
    var props = Application.reflect.properties, out = [], i, n, id, on, needle = String(a.search || '').toLowerCase();
    for (i = 0; i < props.length; i++) {
      n = String(props[i].name);
      if (n.indexOf('COMMAND_') !== 0) { continue; }
      id = String(Application[n]);
      if (needle && id.toLowerCase().indexOf(needle) < 0) { continue; }
      on = !!app.isCommandEnabled(id);
      if (a.enabledOnly && !on) { continue; }
      out.push({ id: id, enabled: on, checked: !!app.isCommandChecked(id) });
    }
    return out;
  });

  op('marker.add', function (a) {
    var doc = find(a.document);
    if (!doc.addMarker(samples(doc, a.start), samples(doc, a.duration || 0), a.name, a.type || 'Cue', a.description || '')) { fail('MARKER_FAILED', 'Audition did not add the marker.'); }
    return {};
  });

  op('transport', function (a) {
    var doc, t = app.transport;
    if (a.position !== undefined) { doc = active(a.document); doc.playheadPosition = samples(doc, a.position); }
    if (a.loop !== undefined) { t.loop = a.loop; }
    if (a.action) { t[a.action](); }
    return {};
  });

  op('favorite', function (a) {
    var doc = active(a.document, 'waveform');
    selectRange(doc, a.start, a.end);
    if (!doc.applyFavorite(a.name)) { fail('NOT_FOUND', 'Audition has no favorite named "' + a.name + '".'); }
    return {};
  });

  op('track.add', function (a) {
    var doc = find(a.document, 'multitrack');
    var track = doc.audioTracks.add(channelLayout(a.channels || 2), a.kind === 'bus' ? AudioTrack.AUDIOTRACKTYPE_BUS : AudioTrack.AUDIOTRACKTYPE_CLIP);
    if (!track) { fail('TRACK_FAILED', 'Audition did not add the track.'); }
    setTrack(track, a);
    return trackInfo(doc, track);
  });

  op('track.update', function (a) {
    var doc = find(a.document, 'multitrack'), track = findTrack(doc, a.track);
    setTrack(track, a);
    return trackInfo(doc, track);
  });

  op('track.remove', function (a) {
    var doc = find(a.document, 'multitrack');
    if (!doc.audioTracks.remove(findTrack(doc, a.track))) { fail('TRACK_FAILED', 'Audition did not remove the track.'); }
    return {};
  });

  op('clip.add', function (a) {
    var doc = find(a.document, 'multitrack'), track = findTrack(doc, a.track), source = find(a.source, 'waveform'), clip;
    if (source.sampleRate !== doc.sampleRate) { fail('SAMPLE_RATE', 'The audio is ' + source.sampleRate + ' Hz and the session ' + doc.sampleRate + ' Hz.', 'Export the audio at the session rate and use that file.'); }
    clip = track.audioClips.add(source);
    if (!clip) { fail('CLIP_FAILED', 'Audition did not add the clip.'); }
    clip.startTime = samples(doc, a.start || 0);
    return clipInfo(doc, clip);
  });

  op('clip.move', function (a) {
    var doc = find(a.document, 'multitrack'), clip = findClip(doc, a.clip).clip;
    clip.startTime = samples(doc, a.start);
    return clipInfo(doc, clip);
  });

  op('clip.remove', function (a) {
    var doc = find(a.document, 'multitrack'), hit = findClip(doc, a.clip);
    if (!hit.track.audioClips.remove(hit.clip)) { fail('CLIP_FAILED', 'Audition did not remove the clip.'); }
    return {};
  });

  /** Runs clip commands on one clip, with the playhead at a session time inside it. */
  op('clip.at', function (a) {
    var doc = active(a.document, 'multitrack'), hit = findClip(doc, a.clip), at = samples(doc, a.position);
    if (at <= hit.clip.startTime || at >= hit.clip.startTime + hit.clip.duration) { fail('BAD_POSITION', 'The position must lie inside the clip.'); }
    doc.audioClipSelection.clear();
    doc.audioClipSelection.add(hit.clip);
    doc.playheadPosition = at;
    command(a.command);
    return trackInfo(doc, hit.track);
  });

  /**
   * In a session, an effect command adds the effect to the rack of the selected track and opens its window.
   * The hide command is enabled only while a rack effect window is open, so when it was off before, the only
   * window open now is the new one, and hiding it touches none of the user's.
   */
  op('effect.add', function (a) {
    var doc = active(a.document, 'multitrack'), track = findTrack(doc, a.track), tracks = doc.audioTracks, i;
    var HIDE = 'View.HideAllRackEffectWindows', userWindows = !!app.isCommandEnabled(HIDE), hidden = false;
    if (a.effect.indexOf('Effects.') !== 0) { fail('BAD_EFFECT', a.effect + ' is not an effect command.'); }
    doc.audioClipSelection.clear();
    for (i = 0; i < tracks.length; i++) { tracks[i].selected = tracks[i].id === track.id; }
    command(a.effect);
    if (!userWindows && app.isCommandEnabled(HIDE)) { hidden = app.invokeCommand(HIDE) !== false; }
    return { track: track.id, effect: a.effect, windowHidden: hidden };
  });

  op('script', function (a) {
    return plain((new Function('args', a.code))(a.args || {}), 0);
  });
}());
