/*
 * CEI Course Toolkit (formerly Canvas Course Compare) — comparison core engine
 * Compares two Canvas .imscc exports (blueprint vs. taught copy) and produces a
 * Markdown change report. Runs entirely locally (browser or Node). Needs JSZip.
 *
 * What it compares: Modules (order, publish state, items), Syllabus, Pages,
 * Assignments, Discussions, Quizzes (content + settings), Files.
 * What it ignores on purpose: all due/lock/unlock/available dates, announcements,
 * course-level settings, internal Canvas IDs, course numbers inside links.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- helpers
  const NAMED = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
    rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', bull: '•', copy: '©',
    reg: '®', trade: '™', deg: '°', times: '×', divide: '÷', middot: '·', laquo: '«',
    raquo: '»', eacute: 'é', egrave: 'è', aacute: 'á', agrave: 'à', iacute: 'í', oacute: 'ó',
    uacute: 'ú', ntilde: 'ñ', ccedil: 'ç', uuml: 'ü', ouml: 'ö', auml: 'ä', sect: '§',
    para: '¶', frac12: '½', frac14: '¼', frac34: '¾', plusmn: '±', le: '≤', ge: '≥',
    ne: '≠', rarr: '→', larr: '←', dollar: '$', cent: '¢', pound: '£', euro: '€', shy: '',
    zwj: '', zwnj: '', thinsp: ' ', ensp: ' ', emsp: ' ', check: '✓', minus: '−'
  };
  function decode(s) {
    if (!s) return '';
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(n); } catch (_) { return m; }
      }
      const v = NAMED[e.toLowerCase()];
      return v === undefined ? m : v;
    });
  }
  // decode twice for XML fields that hold escaped HTML (&lt;p&gt;)
  function xmlText(s) { return decode(s || ''); }

  function normNum(v) {
    if (typeof v !== 'string' || !/^-?\d+\.\d+$/.test(v.trim())) return v;
    const n = Number(v); return String(+n.toPrecision(12));
  }
  function esc(re) { return re.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function tag(xml, name) {
    if (!xml) return '';
    const m = xml.match(new RegExp('<' + esc(name) + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + esc(name) + '>'));
    return m ? m[1] : '';
  }
  function tags(xml, name) {
    if (!xml) return [];
    const re = new RegExp('<' + esc(name) + '(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</' + esc(name) + '>)', 'g');
    const out = []; let m;
    while ((m = re.exec(xml))) out.push({ full: m[0], inner: m[1] || '', open: m[0].slice(0, m[0].indexOf('>') + 1) });
    return out;
  }
  function attr(str, name) {
    if (!str) return '';
    const m = str.match(new RegExp('\\s' + esc(name) + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i'));
    return m ? decode(m[2] !== undefined ? m[2] : m[3]) : '';
  }
  function stripTags(s) { return (s || '').replace(/<[^>]*>/g, ''); }
  function baseName(p) { p = (p || '').split('?')[0]; return p.slice(p.lastIndexOf('/') + 1); }
  function safeDecodeURI(s) { try { return decodeURIComponent(s); } catch (_) { return s; } }
  const ID_RE = /\bg[0-9a-f]{32}\b/g;

  // Leaf <tag>value</tag> pairs, in document order, for settings comparison.
  function leafFields(xml) {
    const out = {}; const re = /<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([^<]*)<\/\1>|<([A-Za-z_][\w.-]*)(?:\s[^>]*)?\/>/g;
    let m;
    while ((m = re.exec(xml))) {
      const k = m[1] || m[3]; const v = m[1] ? normNum(decode(m[2]).trim()) : '';
      let key = k, i = 2;
      while (key in out) key = k + ' (' + i++ + ')';
      out[key] = v;
    }
    return out;
  }

  // Settings we never compare: dates, IDs, ordering inside gradebook groups, noise.
  // lockdown_browser_settings: a JSON blob Canvas adds or drops on copy (Jon, 2026-12-02: always noise).
  // The real quiz toggle, require_lockdown_browser, is still compared.
  const IGNORE_FIELD = /(_at$|_at \(|date|identifier|identifierref|^position|time_zone|^title|^description|^text|lti_context_id|^migration_id|^external_tool_url|^resource_link_lookup|^module_locked|could_be_locked|^lock_at|^unlock_at|^all_day|^assignment_overrides|^freeze_on_copy|^post_to_sis|^integration|^sis_|lockdown_browser_settings)/i;
  const FIELD_LABEL = {
    points_possible: 'Points', grading_type: 'Grading type', submission_types: 'Submission types',
    allowed_extensions: 'Allowed file types', allowed_attempts: 'Allowed attempts (-1 = unlimited)',
    workflow_state: 'Published state', peer_reviews: 'Peer reviews', peer_review_count: 'Peer review count',
    automatic_peer_reviews: 'Automatic peer reviews', anonymous_peer_reviews: 'Anonymous peer reviews',
    has_group_category: 'Group assignment', turnitin_enabled: 'Turnitin', omit_from_final_grade: 'Omit from final grade',
    hide_in_gradebook: 'Hide in gradebook', moderated_grading: 'Moderated grading', anonymous_grading: 'Anonymous grading',
    only_visible_to_overrides: 'Only visible to assigned sections/students', time_limit: 'Time limit (min)',
    scoring_policy: 'Scoring policy', shuffle_answers: 'Shuffle answers', show_correct_answers: 'Show correct answers',
    one_question_at_a_time: 'One question at a time', cant_go_back: 'Lock questions after answering',
    require_lockdown_browser: 'Require LockDown Browser', quiz_type: 'Quiz type', hide_results: 'Hide results',
    access_code: 'Access code', ip_filter: 'IP filter', discussion_type: 'Discussion type',
    require_initial_post: 'Must post before seeing replies', allow_rating: 'Allow liking',
    assignment_group: 'Assignment group', rubric: 'Rubric', grading_standard: 'Grading scheme',
    one_time_results: 'Show results only once', anonymous_submissions: 'Anonymous submissions'
  };
  function label(k) { const b = k.replace(/ \(\d+\)$/, ''); return FIELD_LABEL[b] || b.replace(/_/g, ' '); }

  // -------------------------------------------------------- link + text normalization
  function makeNormUrl(ctx) {
    return function normUrl(u) {
      if (!u) return '';
      u = decode(u).trim();
      // LTI embeds (Kaltura etc.) placed through the course external_tools route
      const look = u.match(/resource_link_lookup_uuid=([\w-]+)/);
      if (look && ctx.lti[look[1]]) return ctx.lti[look[1]];
      const inner = u.match(/[?&]url=([^&]+)/);
      if (/external_tools\/retrieve/.test(u) && inner) u = safeDecodeURI(inner[1]);
      const entry = u.match(/entryid\/([0-9]_[0-9a-z]+)/i) || u.match(/entry_?id=([0-9]_[0-9a-z]+)/i);
      if (entry) return 'kaltura-media:' + entry[1];
      if (look) return 'lti-embed';
      u = u.replace('$IMS-CC-FILEBASE$', 'file:').replace(/^file:\/?/, 'file:/');
      u = u.replace(/\$WIKI_REFERENCE\$\/pages\//, 'page:');
      u = u.replace(/\$CANVAS_OBJECT_REFERENCE\$\/(\w+)\/(g[0-9a-f]{32})/, (m, t, id) =>
        t + ':' + (ctx.titles[id] || '[unknown]'));
      u = u.replace(/\$CANVAS_COURSE_REFERENCE\$/, 'course:');
      // Course numbers of the courses being compared (from the URLs the ID entered) are treated as "this course",
      // because Canvas changes them on every copy. Any other course number is kept, so a link left pointing at an
      // old section shows up as a change. With no URLs entered, every course number is treated as this course.
      const own = (num) => !ctx.own || !ctx.own.size || ctx.own.has(num);
      u = u.replace(/https?:\/\/psu\.instructure\.com\/courses\/(\d+)/i, (m, num) => own(num) ? 'course:' : m);
      u = u.replace(/\/courses\/(\d+)/g, (m, num) => own(num) ? '/courses/[course]' : m).replace(/\/files\/\d+/g, '/files/[file]');
      u = u.replace(/([?&])(canvas_download|canvas_qs_wrap|wrap|verifier|download_frd|embedded|module_item_id)=[^&]*/g, '$1')
        .replace(/[?&]+$/, '').replace(/\?&+/, '?');
      if (u.startsWith('file:')) u = safeDecodeURI(u);
      u = u.replace(ID_RE, (id) => ctx.titles[id] ? '[' + ctx.titles[id] + ']' : '[id]');
      return u;
    };
  }

  function htmlToText(html, normUrl) {
    let s = html || '';
    s = s.replace(/<head[\s\S]*?<\/head>/i, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
    s = s.replace(/<!--[\s\S]*?-->/g, '');
    // HTML source whitespace (line breaks, indentation) isn't meaningful; Canvas re-indents HTML on import,
    // so collapse it the way a browser does. <pre> blocks keep their line breaks.
    const pres = [];
    s = s.replace(/<pre\b[\s\S]*?<\/pre>/gi, (m) => { pres.push(m.replace(/\n/g, '<br>')); return '\u0000' + (pres.length - 1) + '\u0000'; });
    s = s.replace(/\s+/g, ' ').replace(/\u0000(\d+)\u0000/g, (m, i) => pres[+i]);
    s = s.replace(/<iframe\b([^>]*)>[\s\S]*?<\/iframe>|<iframe\b([^>]*)\/?>/gi, (m, a, b) => {
      const at = a || b; return '\n[Embedded: ' + (normUrl(attr(at, 'src')) || attr(at, 'title') || 'iframe') + ']\n';
    });
    // Video and audio: every source and caption track, so a swapped recording or missing captions is a content change
    s = s.replace(/<(video|audio)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (m, t, a, inner) => {
      const srcs = [attr(a, 'src')].concat((inner.match(/<source\b[^>]*>/gi) || []).map(x => attr(x, 'src'))).filter(Boolean).map(u => safeDecodeURI(normUrl(u)));
      const tracks = (inner.match(/<track\b[^>]*>/gi) || []).map(x => (attr(x, 'kind') || 'track') + ' ' + safeDecodeURI(normUrl(attr(x, 'src'))) + (attr(x, 'srclang') ? ' (' + attr(x, 'srclang') + ')' : ''));
      return '\n[' + (t.toLowerCase() === 'video' ? 'Video' : 'Audio') + ': ' + (srcs.join(' | ') || 'no source') + (tracks.length ? ' | ' + tracks.join(' | ') : ' | no captions track') + ']\n';
    });
    s = s.replace(/<(embed|object)\b([^>]*)>/gi, (m, t, a) => { const u = attr(a, 'src') || attr(a, 'data'); return u ? '\n[Embedded: ' + normUrl(u) + ']\n' : m; });
    // Images: the full path, so the same file name in another folder counts as a different image
    s = s.replace(/<img\b([^>]*)>/gi, (m, a) => {
      const alt = attr(a, 'alt'); const src = normUrl(attr(a, 'src'));
      return '[Image: ' + (src ? safeDecodeURI(src) : '?') + (alt ? ' | alt="' + alt + '"' : ' | no alt text') + ']';
    });
    s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (m, a, t) => {
      const href = normUrl(attr(a, 'href')); const text = decode(stripTags(t)).replace(/\s+/g, ' ').trim();
      if (!href) return t;
      return '[' + (text || '(no link text)') + '](' + href + ')';
    });
    s = s.replace(/<h([1-6])\b[^>]*>/gi, (m, n) => '\n' + '#'.repeat(+n) + ' ');
    // Numbered lists keep their numbering style ("1."), so switching between bullets and numbers is a content change
    s = s.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (m, inner) => '<ol>' + inner.replace(/<li\b[^>]*>/gi, '\n1. ').replace(/<\/li>/gi, '') + '</ol>');
    s = s.replace(/<li\b[^>]*>/gi, '\n- ');
    s = s.replace(/<(td|th)\b[^>]*>/gi, ' | ');
    s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<hr\b[^>]*>/gi, '\n');
    s = s.replace(/<\/?(p|div|h[1-6]|ul|ol|li|tr|table|thead|tbody|blockquote|section|article|header|footer|details|summary|figure|figcaption|pre|dl|dt|dd)\b[^>]*>/gi, '\n');
    s = decode(stripTags(s));
    return s.split('\n').map(l => l.replace(/[\s\u00a0\u200b]+/g, ' ').trim())
      .filter(l => l && !/^[|\s]+$/.test(l) && l !== '-' && !/^#+$/.test(l));
  }
  // Markup fingerprint (to tell "formatting-only" edits from no change at all)
  function markupKey(html) {
    return (html || '').replace(/<head[\s\S]*?<\/head>/i, '').replace(ID_RE, '').replace(/\s*(<[^>]+>)\s*/g, '$1')
      .replace(/data-api-endpoint="[^"]*"/g, '').replace(/\/courses\/\d+/g, '').replace(/\/files\/\d+/g, '')
      .replace(/\s+/g, ' ').trim();
  }

  // Accessibility fingerprint: the markup that changes what assistive technology reports even when the visible text
  // is the same (table header cells and their scope, captions, aria-label, aria-hidden, role, lang, title).
  // Alt text is already part of the text lines.
  function a11yKey(html) {
    const s = (html || '').replace(/<head[\s\S]*?<\/head>/i, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
    const val = (v) => v.replace(/\s+/g, ' ').trim().replace(ID_RE, '[id]').replace(/\/courses\/\d+/g, '/courses/[course]');
    const out = []; let m;
    const cap = /<caption\b[^>]*>([\s\S]*?)<\/caption>/gi;
    while ((m = cap.exec(s))) out.push('table caption: ' + val(decode(stripTags(m[1]))));
    const tagRe = /<([a-z][a-z0-9]*)\b([^>]*)>/gi;
    while ((m = tagRe.exec(s))) {
      const t = m[1].toLowerCase(), at = m[2];
      if (t === 'th') out.push('header cell' + (attr(at, 'scope') ? ' (scope ' + attr(at, 'scope').toLowerCase() + ')' : ''));
      ['aria-label', 'aria-hidden', 'role', 'lang', 'title'].forEach(k => { const v = attr(at, k); if (v) out.push(t + ' ' + k + '="' + val(v) + '"'); });
    }
    return out;
  }

  // ------------------------------------------------------------------ diff
  function diffLines(a, b) {
    // returns [{t:' '|'-'|'+', s}]
    let start = 0; while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let ea = a.length, eb = b.length;
    while (ea > start && eb > start && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
    const A = a.slice(start, ea), B = b.slice(start, eb);
    const ops = [];
    for (let i = 0; i < start; i++) ops.push({ t: ' ', s: a[i] });
    if (A.length * B.length > 6e6) {
      const sb = new Set(B), sa = new Set(A);
      A.forEach(s => { if (!sb.has(s)) ops.push({ t: '-', s }); });
      B.forEach(s => { if (!sa.has(s)) ops.push({ t: '+', s }); });
    } else {
      const n = A.length, m = B.length; const W = m + 1;
      const L = new Uint32Array((n + 1) * W);
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        L[i * W + j] = A[i] === B[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
      let i = 0, j = 0;
      while (i < n && j < m) {
        if (A[i] === B[j]) { ops.push({ t: ' ', s: A[i] }); i++; j++; }
        else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) ops.push({ t: '-', s: A[i++] });
        else ops.push({ t: '+', s: B[j++] });
      }
      while (i < n) ops.push({ t: '-', s: A[i++] });
      while (j < m) ops.push({ t: '+', s: B[j++] });
    }
    for (let i = ea; i < a.length; i++) ops.push({ t: ' ', s: a[i] });
    return ops;
  }
  function renderDiff(ops, maxLines, ctxLines) {
    maxLines = maxLines || 80; ctxLines = ctxLines === undefined ? 1 : ctxLines;
    const keep = new Array(ops.length).fill(false);
    ops.forEach((o, i) => { if (o.t !== ' ') for (let k = i - ctxLines; k <= i + ctxLines; k++) if (k >= 0 && k < ops.length) keep[k] = true; });
    const out = []; let gap = false, shown = 0, hidden = 0;
    ops.forEach((o, i) => {
      if (!keep[i]) { gap = true; return; }
      if (shown >= maxLines) { if (o.t !== ' ') hidden++; return; }
      if (gap && out.length) out.push('  …'); gap = false;
      const s = o.s.length > 600 ? o.s.slice(0, 600) + ' …[line truncated]' : o.s;
      out.push(o.t + ' ' + s); shown++;
    });
    if (hidden) out.push('  … plus ' + hidden + ' more changed line(s) not shown');
    return out.join('\n');
  }
  // Quiz and question bank lines start each question with "Q<n> [type, pts]:". Match those lines without the number,
  // so adding or removing one question doesn't mark every later question as changed. Unchanged lines keep the
  // blueprint's text in s and carry the previous offering's in sb (the two can differ by the number only).
  const QHEAD = /^Q(\d+) \[/;
  function diffQuizLines(a, b) {
    if (!a.some(s => QHEAD.test(s)) && !b.some(s => QHEAD.test(s))) return diffLines(a, b);
    const strip = (s) => s.replace(QHEAD, 'Q [');
    let i = 0, j = 0;
    const out = diffLines(a.map(strip), b.map(strip)).map(o => o.t === ' ' ? { t: ' ', s: a[i++], sb: b[j++] } : o.t === '-' ? { t: '-', s: a[i++] } : { t: '+', s: b[j++] });
    return i === a.length && j === b.length ? out : diffLines(a, b); // very large inputs take diffLines' shortcut, which can't be walked this way
  }
  function similarity(a, b) {
    const wa = new Set(a.join(' ').toLowerCase().split(/\W+/).filter(Boolean));
    const wb = new Set(b.join(' ').toLowerCase().split(/\W+/).filter(Boolean));
    if (!wa.size && !wb.size) return 1;
    let inter = 0; wa.forEach(w => { if (wb.has(w)) inter++; });
    return inter / (wa.size + wb.size - inter);
  }

  // ---------------------------------------------------------- office files
  async function officeText(zipLib, data, ext) {
    try {
      const z = await zipLib.loadAsync(data);
      const read = async (p) => { const f = z.file(p); return f ? f.async('string') : ''; };
      if (ext === 'docx') {
        const x = await read('word/document.xml');
        return tags(x, 'w:p').map(p => decode(tags(p.inner, 'w:t').map(t => t.inner).join('')).trim()).filter(Boolean);
      }
      if (ext === 'pptx') {
        const names = Object.keys(z.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
          .sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]);
        const out = [];
        for (const n of names) {
          out.push('## Slide ' + n.match(/\d+/)[0]);
          const x = await read(n);
          tags(x, 'a:p').forEach(p => { const t = decode(tags(p.inner, 'a:t').map(t => t.inner).join('')).trim(); if (t) out.push(t); });
        }
        return out;
      }
      if (ext === 'xlsx' || ext === 'xlsm') {
        const ss = tags(await read('xl/sharedStrings.xml'), 'si').map(si => decode(tags(si.inner, 't').map(t => t.inner).join('')));
        const wb = await read('xl/workbook.xml');
        const sheetNames = tags(wb, 'sheet').map(s => attr(s.open, 'name'));
        const names = Object.keys(z.files).filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
          .sort((a, b) => +a.match(/(\d+)\.xml/)[1] - +b.match(/(\d+)\.xml/)[1]);
        const out = [];
        for (let i = 0; i < names.length; i++) {
          const sn = sheetNames[i] || ('Sheet' + (i + 1));
          const x = await read(names[i]);
          const re = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g; let m;
          while ((m = re.exec(x))) {
            const ref = attr(m[1], 'r'), t = attr(m[1], 't'), body = m[2] || '';
            const f = tag(body, 'f'), v = tag(body, 'v');
            let val = t === 's' ? (ss[+v] || '') : t === 'inlineStr' ? tags(body, 't').map(q => q.inner).join('') : v;
            val = normNum(decode(val));
            if (!f && val === '') continue;
            out.push(sn + '!' + ref + ': ' + (f ? '=' + decode(f) + (val !== '' ? '  → ' + val : '') : val));
            if (out.length > 20000) { out.push('[stopped after 20,000 cells]'); return out; }
          }
        }
        return out;
      }
    } catch (e) { return null; }
    return null;
  }

  async function sha256(bytes) {
    let c = (root.crypto && root.crypto.subtle) ? root.crypto : null;
    if (!c && typeof require === 'function') { try { c = require('crypto').webcrypto; } catch (_) {} }
    if (!c || !c.subtle) { // fallback (e.g. page opened from disk in a browser without WebCrypto)
      let h1 = 0x811c9dc5, h2 = 0x01000193 ^ bytes.length;
      for (let i = 0; i < bytes.length; i++) { h1 = Math.imul(h1 ^ bytes[i], 16777619); h2 = Math.imul(h2 ^ bytes[i], 2246822519) ^ (h2 >>> 13); }
      return (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16) + bytes.length.toString(16);
    }
    const h = await c.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  // ------------------------------------------------------------ parse course
  // A problem the ID can fix themselves; the page shows e.message as is.
  function userError(msg) { const e = new Error(msg); e.userFacing = true; return e; }
  async function parseCourse(zipLib, data, progress, opts) {
    opts = opts || {};
    const label = opts.label || 'That file';
    let z;
    try { z = await zipLib.loadAsync(data); }
    catch (e) { throw userError(label + ' isn\'t a zip file, so it can\'t be a Canvas course export (.imscc). In Canvas, use Settings, Export Course Content, Course, then choose the downloaded .imscc file.'); }
    if (!z.file('imsmanifest.xml')) throw userError(label + ' is a zip file but not a Canvas course export (it has no imsmanifest.xml). In Canvas, use Settings, Export Course Content, Course, then choose the downloaded .imscc file.');
    const names = Object.keys(z.files).filter(n => !z.files[n].dir);
    const has = (p) => !!z.file(p);
    const read = async (p) => { const f = z.file(p); return f ? f.async('string') : ''; };
    progress && progress('Reading manifest');
    const manifest = await read('imsmanifest.xml');
    const C = { pages: [], assignments: [], discussions: [], quizzes: [], banks: [], modules: [], files: [], syllabus: null, courseTitle: '', counts: {} };
    const ctx = { titles: {}, lti: {}, own: new Set((opts.ownCourseIds || []).filter(Boolean).map(String)) };

    // course title (for the report header only)
    const cs = await read('course_settings/course_settings.xml');
    C.courseTitle = xmlText(tag(cs, 'title'));

    // resources: id -> {type, href, files[]}
    const resources = {};
    tags(manifest, 'resource').forEach(r => {
      const id = attr(r.open, 'identifier');
      resources[id] = { type: attr(r.open, 'type'), href: attr(r.open, 'href'), files: tags(r.full, 'file').map(f => attr(f.open, 'href')) };
    });

    // LTI resource links (Kaltura embeds etc.): uuid -> readable label
    for (const n of names.filter(n => n.startsWith('lti_resource_links/'))) {
      const x = await read(n);
      const uuid = (x.match(/<lticm:property name="lookup_uuid">([^<]*)</) || [])[1];
      if (!uuid) continue;
      const url = decode((x.match(/<blti:(?:secure_)?launch_url>([^<]*)</) || [])[1] || '');
      const entry = x.match(/entryid\/([0-9]_[0-9a-z]+)/i) || x.match(/entry_?id[^>]*>([0-9]_[0-9a-z]+)/i);
      const tool = decode((x.match(/<blti:title>([^<]*)</) || [])[1] || 'LTI tool');
      ctx.lti[uuid] = entry ? 'kaltura-media:' + entry[1] : tool + ' link: ' + url.replace(/\/courses\/\d+/g, '/courses/[course]');
    }

    // files: path -> id, availability flags
    const fileIdByPath = {}, filePathById = {};
    Object.entries(resources).forEach(([id, r]) => {
      if (r.type === 'webcontent' && r.href && r.href.startsWith('web_resources/')) {
        fileIdByPath[r.href] = id; filePathById[id] = r.href.slice('web_resources/'.length);
        ctx.titles[id] = filePathById[id];
      }
    });
    const fm = await read('course_settings/files_meta.xml');
    const fileFlags = {}; const hiddenFolders = [];
    tags(tag(fm, 'folders'), 'folder').forEach(f => {
      const fl = leafFields(f.inner); const flags = [];
      if (fl.hidden === 'true') flags.push('hidden'); if (fl.locked === 'true') flags.push('locked');
      if (flags.length) hiddenFolders.push({ path: attr(f.open, 'path'), flags });
    });
    tags(tag(fm, 'files'), 'file').forEach(f => {
      const id = attr(f.open, 'identifier'); const fl = leafFields(f.inner); const flags = [];
      if (fl.hidden === 'true') flags.push('hidden'); if (fl.locked === 'true') flags.push('locked');
      if (fl.lock_at || fl.unlock_at) flags.push('has availability dates');
      fileFlags[id] = { flags, display_name: fl.display_name || '' };
    });

    // titles for every module item target (used to turn links into readable names)
    const mm = await read('course_settings/module_meta.xml');
    tags(mm, 'item').forEach(it => { const r = tag(it.inner, 'identifierref'); const t = xmlText(tag(it.inner, 'title')).trim(); if (r && t) ctx.titles[r] = t; });

    // assignment groups + rubrics
    const ag = await read('course_settings/assignment_groups.xml');
    const groups = {};
    tags(ag, 'assignmentGroup').forEach(g => { groups[attr(g.open, 'identifier')] = xmlText(tag(g.inner, 'title')) + (tag(g.inner, 'group_weight') ? ' (weight ' + tag(g.inner, 'group_weight') + ')' : ''); });
    // Assignment groups as a whole: weight and drop rules (drop lowest / highest / never drop), one line per group
    C.assignmentGroups = tags(ag, 'assignmentGroup').map(g => {
      const rules = tags(tag(g.inner, 'rules'), 'rule').map(r => {
        const t = tag(r.inner, 'drop_type'), c = tag(r.inner, 'drop_count'), it = tag(r.inner, 'identifierref');
        return t === 'never_drop' ? 'never drop "' + (ctx.titles[it] || '?') + '"' : t.replace('_', ' ') + ' ' + c;
      });
      return xmlText(tag(g.inner, 'title')).trim() + ': weight ' + normNum(tag(g.inner, 'group_weight') || '0') + (rules.length ? '; ' + rules.join('; ') : '');
    });
    const rb = await read('course_settings/rubrics.xml');
    const rubrics = {};
    tags(rb, 'rubric').forEach(r => {
      const lines = ['Rubric: ' + xmlText(tag(r.inner, 'title')) + ' (' + tag(r.inner, 'points_possible') + ' pts)'];
      tags(r.inner, 'criterion').forEach(c => {
        lines.push('Criterion: ' + xmlText(tag(c.inner, 'description')) + ' — ' + tag(c.inner, 'points') + ' pts');
        const ld = xmlText(tag(c.inner, 'long_description')); if (ld) lines.push('  ' + ld.replace(/\s+/g, ' '));
        tags(c.inner, 'rating').forEach(rt => lines.push('  Rating: ' + xmlText(tag(rt.inner, 'description')) + ' = ' + tag(rt.inner, 'points') +
          (xmlText(tag(rt.inner, 'long_description')) ? ' — ' + xmlText(tag(rt.inner, 'long_description')).replace(/\s+/g, ' ') : '')));
      });
      rubrics[attr(r.open, 'identifier')] = lines;
    });

    // wiki page titles first (for link resolution)
    const pageFiles = names.filter(n => /^wiki_content\/[^/]+\.html$/.test(n));
    const pageHtml = {};
    for (const n of pageFiles) {
      const h = await read(n); pageHtml[n] = h;
      const id = (h.match(/<meta name="identifier" content="([^"]+)"/) || [])[1];
      const t = decode(tag(h, 'title')).trim();
      if (id) ctx.titles[id] = t;
      const r = Object.entries(resources).find(([, v]) => v.href === n); if (r) ctx.titles[r[0]] = t;
    }
    const normUrl = makeNormUrl(ctx);

    progress && progress('Reading pages');
    for (const n of pageFiles) {
      const h = pageHtml[n];
      const metas = {}; (h.match(/<meta name="[^"]+" content="[^"]*"\/?>/g) || []).forEach(m => { metas[attr(m, 'name')] = attr(m, 'content'); });
      const settings = {};
      if (metas.workflow_state) settings.workflow_state = metas.workflow_state;
      if (metas.editing_roles) settings.editing_roles = metas.editing_roles;
      if (metas.front_page) settings.front_page = metas.front_page;
      C.pages.push({ title: decode(tag(h, 'title')).trim(), file: baseName(n), ref: baseName(n), settings, lines: htmlToText(h, normUrl), markup: markupKey(h), a11y: a11yKey(h) });
    }

    // syllabus
    if (has('course_settings/syllabus.html')) {
      const h = await read('course_settings/syllabus.html');
      C.syllabus = { title: 'Syllabus', lines: htmlToText(h, normUrl), markup: markupKey(h), a11y: a11yKey(h), settings: {} };
    }

    // assignments, quizzes (folder per item)
    progress && progress('Reading assignments and quizzes');
    const dirs = {}, quizDirs = new Set();
    names.forEach(n => { const m = n.match(/^(g[0-9a-f]{32})\/(.+)$/); if (m) (dirs[m[1]] = dirs[m[1]] || []).push(m[2]); });
    // non_cc_assessments hold the full Canvas quiz (question groups/banks)
    for (const [d, fl] of Object.entries(dirs)) {
      if (fl.includes('assignment_settings.xml')) {
        const x = await read(d + '/assignment_settings.xml');
        const htmlName = fl.find(f => f.endsWith('.html'));
        const html = htmlName ? await read(d + '/' + htmlName) : '';
        const settings = filterSettings(leafFields(x));
        const g = tag(x, 'assignment_group_identifierref'); if (g) settings.assignment_group = groups[g] || '(unknown group)';
        const rid = tag(x, 'rubric_identifierref');
        const extra = rid && rubrics[rid] ? rubrics[rid] : [];
        settings.rubric = rid ? (rubrics[rid] ? rubrics[rid][0].replace(/^Rubric: /, '') : 'yes') : 'none';
        const title = xmlText(tag(x, 'title')).trim();
        ctx.titles[d] = title;
        const ext = tag(x, 'external_tool_url');
        C.assignments.push({ title, ref: d, settings, lines: htmlToText(html, normUrl).concat(extra.length ? ['', '— Rubric —'].concat(extra) : []).concat(ext ? ['[External tool: ' + normUrl(ext) + ']'] : []), markup: markupKey(html), a11y: a11yKey(html) });
      } else if (fl.includes('assessment_meta.xml')) {
        const x = await read(d + '/assessment_meta.xml');
        const title = xmlText(tag(x, 'title')).trim();
        const qx = has('non_cc_assessments/' + d + '.xml.qti') ? await read('non_cc_assessments/' + d + '.xml.qti') : await read(d + '/assessment_qti.xml');
        const settings = filterSettings(leafFields(x.replace(/<assignment\b[\s\S]*<\/assignment>/, '')));
        const asg = tag(x, 'assignment');
        if (asg) {
          const af = filterSettings(leafFields(asg));
          ['workflow_state', 'points_possible', 'omit_from_final_grade', 'only_visible_to_overrides'].forEach(k => { if (af[k] !== undefined) settings['gradebook ' + k] = af[k]; });
          const g = tag(asg, 'assignment_group_identifierref'); if (g) settings.assignment_group = groups[g] || '(unknown group)';
        }
        if (tag(x, 'access_code')) settings.access_code = 'set'; else delete settings.access_code;
        const descLines = htmlToText(xmlText(tag(x, 'description')), normUrl);
        C.quizzes.push({ title, ref: d, settings, lines: ['— Instructions —'].concat(descLines, ['', '— Questions —'], qtiToLines(qx, normUrl)), markup: '', a11y: a11yKey(xmlText(tag(x, 'description'))) });
        quizDirs.add(d);
      }
    }

    // R2: question banks (quizzes that draw questions from a bank only reference it; the questions live here).
    // A bank is a non_cc_assessments file that isn't a quiz's own file and holds an <objectbank>.
    progress && progress('Reading question banks');
    for (const n of names.filter(n => /^non_cc_assessments\/g[0-9a-f]{32}\.xml\.qti$/.test(n))) {
      const id = n.slice('non_cc_assessments/'.length, -'.xml.qti'.length);
      if (quizDirs.has(id)) continue;
      const x = await read(n);
      const bank = tags(x, 'objectbank')[0]; if (!bank) continue;
      let title = '';
      tags(tag(bank.inner, 'qtimetadata'), 'qtimetadatafield').forEach(f => { if (tag(f.inner, 'fieldlabel') === 'bank_title') title = xmlText(tag(f.inner, 'fieldentry')).trim(); });
      title = title || 'Untitled bank';
      ctx.titles[id] = title;
      C.banks.push({ title, ref: id, settings: {}, lines: qtiToLines(x, normUrl), markup: '' });
    }

    // discussions (top-level topic xml + topicMeta)
    progress && progress('Reading discussions');
    const metaByTopic = {};
    for (const n of names.filter(n => /^g[0-9a-f]{32}\.xml$/.test(n))) {
      const x = await read(n);
      if (x.includes('<topicMeta')) metaByTopic[tag(x, 'topic_id')] = x;
    }
    for (const n of names.filter(n => /^g[0-9a-f]{32}\.xml$/.test(n))) {
      const x = await read(n);
      if (!/<topic[\s>]/.test(x)) continue;
      const id = n.replace('.xml', ''); const meta = metaByTopic[id] || '';
      if (/<type>announcement<\/type>/.test(meta)) continue; // announcements excluded
      const title = xmlText(tag(x, 'title')).trim();
      const html = xmlText(tag(x, 'text'));
      const settings = filterSettings(leafFields(meta.replace(/<assignment\b[\s\S]*<\/assignment>/, '')));
      delete settings.type; delete settings.topic_id;
      const asg = tag(meta, 'assignment');
      settings.graded = asg ? 'yes' : 'no';
      if (asg) {
        const af = filterSettings(leafFields(asg));
        Object.keys(af).forEach(k => { settings['grading ' + k] = af[k]; });
        const g = tag(asg, 'assignment_group_identifierref'); if (g) settings.assignment_group = groups[g] || '(unknown group)';
        const rid = tag(asg, 'rubric_identifierref'); settings.rubric = rid ? (rubrics[rid] ? rubrics[rid][0] : 'yes') : 'none';
      }
      ctx.titles[id] = title;
      C.discussions.push({ title, ref: id, settings, lines: htmlToText(html, normUrl), markup: markupKey(html), a11y: a11yKey(html) });
    }

    // modules
    progress && progress('Reading modules');
    tags(mm, 'module').forEach(m => {
      const head = m.inner.replace(/<items>[\s\S]*<\/items>/, '');
      const s = {
        workflow_state: tag(head, 'workflow_state'),
        require_sequential_progress: tag(head, 'require_sequential_progress') || 'false',
        locked: tag(head, 'locked') || 'false',
        unlock_date: tag(head, 'unlock_at') ? 'yes' : 'no',
        prerequisites: tags(tag(head, 'prerequisites'), 'prerequisite').map(p => xmlText(tag(p.inner, 'title'))).join('; ') || 'none',
        completion_requirements: tags(tag(head, 'completionRequirements'), 'completionRequirement').map(c => attr(c.open, 'type') + (tag(c.inner, 'min_score') ? ' (minimum score ' + normNum(tag(c.inner, 'min_score').trim()) + ')' : '') + ' → ' + (ctx.titles[tag(c.inner, 'identifierref')] || '?')).join('; ') || 'none'
      };
      const items = tags(tag(m.inner, 'items'), 'item').map(it => ({
        ref: (() => { const r = tag(it.inner, 'identifierref'); return r && resources[r] && resources[r].href && resources[r].href.startsWith('wiki_content/') ? baseName(resources[r].href) : r; })(),
        type: prettyType(tag(it.inner, 'content_type')),
        title: xmlText(tag(it.inner, 'title')).trim(),
        state: tag(it.inner, 'workflow_state'),
        indent: tag(it.inner, 'indent') || '0',
        url: tag(it.inner, 'url') ? normUrl(xmlText(tag(it.inner, 'url'))) : '',
        new_tab: tag(it.inner, 'new_tab')
      }));
      C.modules.push({ title: xmlText(tag(m.inner, 'title')).trim(), settings: s, items });
    });

    // files
    progress && progress('Fingerprinting files');
    const fileNames = names.filter(n => n.startsWith('web_resources/'));
    let k = 0;
    const maxBytes = opts.maxFileBytes || 300 * 1048576; // larger files aren't unpacked (memory); see compareFiles
    for (const n of fileNames) {
      const id = fileIdByPath[n]; const flagsObj = id ? fileFlags[id] : null;
      const path = n.slice('web_resources/'.length);
      const fflags = (flagsObj ? flagsObj.flags.slice() : []);
      hiddenFolders.forEach(h => { if (path.startsWith(h.path + '/')) h.flags.forEach(f => fflags.push('in ' + f + ' folder')); });
      const zf = z.file(n), info = zf._data || {};
      if (info.uncompressedSize > maxBytes) {
        C.files.push({ path, size: info.uncompressedSize, hash: 'large:' + info.uncompressedSize + ':' + (info.crc32 >>> 0), large: true, flags: fflags.join(', ') || 'not hidden or locked' });
        continue;
      }
      const bytes = await zf.async('uint8array');
      C.files.push({ path, size: bytes.length, hash: await sha256(bytes), load: () => z.file(n).async('uint8array'), flags: fflags.join(', ') || 'not hidden or locked' });
      if (progress && ++k % 25 === 0) progress('Fingerprinting files (' + k + '/' + fileNames.length + ')');
    }
    // where each item lives in Modules (for the report)
    const loc = {};
    C.modules.forEach(m => m.items.forEach(it => { if (!it.ref) return; (loc[it.ref] = loc[it.ref] || []).includes(m.title) || loc[it.ref].push(m.title); }));
    const setLoc = (list) => list.forEach(x => { x.modules = loc[x.ref] || []; });
    setLoc(C.pages, 'Page'); setLoc(C.assignments, 'Assignment'); setLoc(C.discussions, 'Discussion'); setLoc(C.quizzes, 'Quiz');
    C.counts = { pages: C.pages.length, assignments: C.assignments.length, discussions: C.discussions.length, quizzes: C.quizzes.length, banks: C.banks.length, modules: C.modules.length, moduleItems: C.modules.reduce((a, m) => a + m.items.length, 0), files: C.files.length };
    return C;
  }

  function filterSettings(f) {
    const o = {};
    Object.keys(f).forEach(k => { if (!IGNORE_FIELD.test(k)) o[k] = f[k]; });
    return o;
  }
  function pubState(v) { return ({ active: 'published', published: 'published', unpublished: 'unpublished', deleted: 'deleted' })[v] || v; }
  function prettyType(t) {
    return ({ WikiPage: 'Page', Attachment: 'File', 'Quizzes::Quiz': 'Quiz', DiscussionTopic: 'Discussion', Assignment: 'Assignment', ExternalUrl: 'External link', ContextModuleSubHeader: 'Text header', ContextExternalTool: 'External tool' })[t] || t;
  }

  function qtiToLines(x, normUrl) {
    const out = [];
    // question groups pulling from banks
    tags(x, 'section').forEach(sec => {
      const sel = tag(sec.inner, 'selection_number');
      if (sel) {
        const bank = tag(sec.inner, 'sourcebank_ref');
        out.push('[Question group "' + attr(sec.open, 'title') + '": pick ' + sel + (bank ? ' from a question bank' : '') +
          ', ' + (tag(sec.inner, 'points_per_item') || '?') + ' pts each]');
      }
    });
    let q = 0;
    tags(x, 'item').forEach(it => {
      q++;
      const meta = {};
      tags(it.inner, 'qtimetadatafield').forEach(f => { meta[tag(f.inner, 'fieldlabel')] = tag(f.inner, 'fieldentry'); });
      const type = (meta.question_type || meta.cc_profile || '').replace(/^cc\./, '').replace(/\.v0p1$/, '');
      const pres = tag(it.inner, 'presentation');
      const qtext = htmlToText(xmlText(tag(tag(pres, 'material'), 'mattext')), normUrl).join(' ');
      out.push('Q' + q + ' [' + type + (meta.points_possible ? ', ' + normNum(meta.points_possible) + ' pts' : '') + ']: ' + qtext);
      // correct answers, including numeric ranges (Canvas stores "between X and Y" as vargte/varlte pairs)
      const correct = new Set(), ranges = [];
      tags(tag(it.inner, 'resprocessing'), 'respcondition').forEach(rc => {
        const sv = tag(rc.inner, 'setvar'); if (!(+sv > 0)) return;
        tags(rc.inner, 'varequal').forEach(v => correct.add(v.inner.trim()));
        const lo = tags(rc.inner, 'vargte').map(v => normNum(v.inner.trim())), hi = tags(rc.inner, 'varlte').map(v => normNum(v.inner.trim()));
        for (let k = 0; k < Math.max(lo.length, hi.length); k++) ranges.push((lo[k] !== undefined ? lo[k] : 'any') + ' to ' + (hi[k] !== undefined ? hi[k] : 'any'));
      });
      tags(pres, 'response_label').forEach(rl => {
        const id = attr(rl.open, 'ident');
        const t = htmlToText(xmlText(tag(rl.inner, 'mattext')), normUrl).join(' ');
        out.push('   ' + (correct.has(id) ? '✓ ' : '• ') + t);
      });
      if (!tags(pres, 'response_label').length && correct.size) out.push('   ✓ accepted: ' + Array.from(correct).map(decode).join(' | '));
      if (ranges.length) out.push('   ✓ accepted range: ' + ranges.join(' | '));
      // formula (calculated) questions: formula, decimal places, tolerance and each variable's range
      const calc = tag(tag(it.inner, 'itemproc_extension'), 'calculated');
      if (calc) {
        const fm = tags(calc, 'formulas')[0];
        tags(calc, 'formula').forEach(f => out.push('   formula: ' + decode(f.inner.trim())));
        if (fm && attr(fm.open, 'decimal_places')) out.push('   decimal places: ' + attr(fm.open, 'decimal_places'));
        if (tag(calc, 'answer_tolerance')) out.push('   tolerance: ' + normNum(tag(calc, 'answer_tolerance').trim()));
        tags(tag(calc, 'vars'), 'var').forEach(v => out.push('   variable ' + attr(v.open, 'name') + ': ' + normNum(tag(v.inner, 'min').trim()) + ' to ' + normNum(tag(v.inner, 'max').trim()) + ' (' + (attr(v.open, 'scale') || '0') + ' decimal places)'));
        const sets = tags(tag(calc, 'var_sets'), 'var_set').length;
        if (sets) out.push('   generated answer sets: ' + sets);
      }
      const fb = tags(it.inner, 'itemfeedback').map(f => htmlToText(xmlText(tag(f.inner, 'mattext')), normUrl).join(' ')).filter(Boolean);
      fb.forEach(f => out.push('   feedback: ' + f));
    });
    return out;
  }

  // ---------------------------------------------------------------- compare
  function keyed(list) {
    const map = new Map(); const seen = {};
    list.forEach(x => { let k = x.title.toLowerCase(); seen[k] = (seen[k] || 0) + 1; if (seen[k] > 1) k += ' #' + seen[k]; map.set(k, x); });
    return map;
  }
  function settingsDiff(a, b) {
    const keys = Array.from(new Set(Object.keys(a || {}).concat(Object.keys(b || {}))));
    const pv = (k, v) => /workflow_state/.test(k) && v ? pubState(v) : v;
    a = Object.assign({}, a); b = Object.assign({}, b);
    keys.forEach(k => { if (a[k] !== undefined) a[k] = pv(k, a[k]); if (b[k] !== undefined) b[k] = pv(k, b[k]); });
    return keys.filter(k => (a[k] || '') !== (b[k] || '')).map(k => ({ field: label(k), before: a[k] === undefined ? '—' : a[k] || '(blank)', after: b[k] === undefined ? '—' : b[k] || '(blank)' }));
  }
  function compareCollection(A, B) {
    const res = { added: [], removed: [], renamed: [], changed: [], markupOnly: [], unchanged: 0 };
    const onlyA = A.slice(), onlyB = B.slice();
    const nt = (x) => x.title.trim().toLowerCase();
    // Matching passes, strongest first: same title + same page address, same title, same address
    const passes = [
      (a, b) => nt(a) === nt(b) && a.file && a.file === b.file,
      (a, b) => nt(a) === nt(b),
      (a, b) => a.file && a.file === b.file
    ];
    passes.forEach(test => {
      onlyA.slice().forEach(a => {
        // several candidates happen when a course reuses a title (e.g. weekly "Reflection" assignments):
        // take the one whose wording is closest, not whichever comes first in the export
        const cands = onlyB.filter(x => test(a, x)); if (!cands.length) return;
        let b = cands[0];
        if (cands.length > 1) { let bs = -1; cands.forEach(x => { const sc = similarity(a.lines, x.lines); if (sc > bs) { bs = sc; b = x; } }); }
        onlyA.splice(onlyA.indexOf(a), 1); onlyB.splice(onlyB.indexOf(b), 1);
        if (nt(a) === nt(b)) cmp(a, b);
        else { res.renamed.push({ from: a.title, to: b.title, fromFile: a.file, toFile: b.file, similarity: Math.round(similarity(a.lines, b.lines) * 100) }); cmp(a, b, true); }
      });
    });
    // rename detection by content similarity
    onlyA.slice().forEach(a => {
      let best = null, bs = 0;
      onlyB.forEach(b => { const s = similarity(a.lines, b.lines); if (s > bs) { bs = s; best = b; } });
      if (best && bs >= 0.6 && a.lines.length + best.lines.length > 2) {
        onlyA.splice(onlyA.indexOf(a), 1); onlyB.splice(onlyB.indexOf(best), 1);
        res.renamed.push({ from: a.title, to: best.title, fromFile: a.file, toFile: best.file, similarity: Math.round(bs * 100) });
        cmp(a, best, true);
      }
    });
    res.removed = onlyA; res.added = onlyB;
    function cmp(a, b, renamed) {
      const sd = settingsDiff(a.settings || {}, b.settings || {});
      const same = a.lines.join('\n') === b.lines.join('\n');
      const aa = a.a11y || [], ba = b.a11y || [];
      const a11yDiff = aa.join('\n') === ba.join('\n') ? '' : renderDiff(diffLines(aa, ba), 40);
      if (same && !sd.length && !a11yDiff) { if (a.markup && b.markup && a.markup !== b.markup && !renamed) res.markupOnly.push(b.title); else if (!renamed) res.unchanged++; if (renamed) res.changed.push({ a, b, sd, diff: '', renamed }); return; }
      res.changed.push({ a, b, sd, diff: same ? '' : renderDiff(diffQuizLines(a.lines, b.lines), 80), renamed, a11yDiff });
    }
    return res;
  }

  function compareModules(A, B, pageRename, titleRename) {
    pageRename = pageRename || {}; titleRename = titleRename || {};
    const out = { orderChanged: null, added: [], removed: [], renamed: [], settings: [], items: [] };
    // Item identity: pages by page address (follows page renames); others by type + title (follows renames found
    // in Assignments/Quizzes/Discussions). B-side keys are translated back to their blueprint names.
    const ikey = (it, side) => {
      if (it.type === 'Page' && it.ref) return 'Page|' + (side === 'B' && pageRename[it.ref] ? pageRename[it.ref] : it.ref);
      if (it.type === 'External link' && it.url) return 'External link|' + it.url;
      const k = it.type + '|' + it.title.toLowerCase();
      return side === 'B' && titleRename[k] ? titleRename[k] : k;
    };
    const viaRename = (it) => it.type !== 'External link' && ((it.type === 'Page' && it.ref && pageRename[it.ref]) || (it.type !== 'Page' && titleRename[it.type + '|' + it.title.toLowerCase()]));
    // --- pair modules: same title first, then by what's inside (a renamed module keeps its items)
    const pairs = []; const freeA = A.slice(), freeB = B.slice();
    A.forEach(ma => { const mb = freeB.find(m => m.title.trim().toLowerCase() === ma.title.trim().toLowerCase()); if (mb) { pairs.push({ ma, mb }); freeA.splice(freeA.indexOf(ma), 1); freeB.splice(freeB.indexOf(mb), 1); } });
    const keysOf = (m, side) => new Set(m.items.filter(it => it.type !== 'Text header' || it.title).map(it => ikey(it, side)));
    const cands = [];
    freeA.forEach(ma => freeB.forEach(mb => {
      const ka2 = keysOf(ma, 'A'), kb2 = keysOf(mb, 'B'); let shared = 0; ka2.forEach(k => { if (kb2.has(k)) shared++; });
      if (!shared) return;
      const jac = shared / (ka2.size + kb2.size - shared), cont = shared / Math.min(ka2.size, kb2.size);
      if (jac >= 0.5 || (shared >= 2 && cont >= 0.8)) cands.push({ ma, mb, score: jac, shared, total: ka2.size });
    }));
    cands.sort((x, y) => y.score - x.score);
    cands.forEach(c => {
      if (!freeA.includes(c.ma) || !freeB.includes(c.mb)) return;
      freeA.splice(freeA.indexOf(c.ma), 1); freeB.splice(freeB.indexOf(c.mb), 1);
      pairs.push({ ma: c.ma, mb: c.mb, renamed: true });
      out.renamed.push({ from: c.ma.title, to: c.mb.title, shared: c.shared, total: c.total, similarity: Math.round(c.score * 100) });
    });
    out.removed = freeA.map(m => m.title);
    out.added = freeB.map(m => ({ title: m.title, items: m.items }));
    // --- order: compare paired modules only, using blueprint names
    const toA = new Map(pairs.map(p => [p.mb, p.ma.title]));
    const ordA = A.filter(m => pairs.some(p => p.ma === m)).map(m => m.title);
    const ordB = B.filter(m => toA.has(m)).map(m => toA.get(m));
    if (ordA.join('\n') !== ordB.join('\n')) out.orderChanged = { before: A.map(m => m.title), after: B.map(m => m.title) };
    // locate every item (for "moved between modules")
    const whereA = {}, whereB = {};
    A.forEach(m => m.items.forEach(it => (whereA[ikey(it, 'A')] = whereA[ikey(it, 'A')] || []).push(m.title)));
    B.forEach(m => m.items.forEach(it => (whereB[ikey(it, 'B')] = whereB[ikey(it, 'B')] || []).push(m.title)));
    pairs.forEach(({ ma, mb }) => {
      const sd = settingsDiff(ma.settings, mb.settings); if (sd.length) out.settings.push({ module: mb.title, sd });
      const occ = (list, side) => { const seen = {}; return list.map(it => { const k2 = ikey(it, side); seen[k2] = (seen[k2] || 0) + 1; return k2 + (seen[k2] > 1 ? '#' + seen[k2] : ''); }); };
      const la = occ(ma.items, 'A'), lb = occ(mb.items, 'B');
      const changes = [];
      const mch = (kind, it, prev, extra, text) => ({ kind, itemType: it.type, itemTitle: it.title, ref: it.ref, prevRef: prev ? prev.ref : null, state: it.state, extra: extra || {}, text });
      const sa = new Set(la), sb = new Set(lb);
      la.forEach((k2, i) => { if (!sb.has(k2)) { const it = ma.items[i]; const elsewhere = (whereB[ikey(it, 'A')] || []).filter(t => t !== ma.title); changes.push(mch('Removed', it, null, elsewhere.length ? { movedTo: elsewhere } : null, 'Removed: ' + it.type + ' "' + it.title + '"' + (elsewhere.length ? ' (now in module "' + elsewhere.join('", "') + '")' : ''))); } });
      lb.forEach((k2, i) => { if (!sa.has(k2)) { const it = mb.items[i]; const was = (whereA[ikey(it, 'B')] || []).filter(t => t !== mb.title); changes.push(mch('Added', it, null, { position: i + 1, movedFrom: was.length ? was : null }, 'Added: ' + it.type + ' "' + it.title + '" at position ' + (i + 1) + (was.length ? ' (moved from module "' + was.join('", "') + '")' : '') + (it.state === 'unpublished' ? ' [unpublished]' : ''))); } });
      // order among shared items
      const ca = la.filter(x => sb.has(x)), cb = lb.filter(x => sa.has(x));
      if (ca.join('\n') !== cb.join('\n')) {
        const ops = diffLines(ca, cb); const moved = new Set(ops.filter(o => o.t === '+').map(o => o.s));
        moved.forEach(mk => { const i = lb.indexOf(mk); const it = mb.items[i]; changes.push(mch('Moved', it, null, { from: la.indexOf(mk) + 1, to: i + 1 }, 'Moved within module: ' + it.type + ' "' + it.title + '" (was #' + (la.indexOf(mk) + 1) + ', now #' + (i + 1) + ')')); });
      }
      // per-item state/indent/url
      la.forEach((k2, i) => {
        const j = lb.indexOf(k2); if (j < 0) return; const x = ma.items[i], y = mb.items[j];
        if (x.title !== y.title && !viaRename(y)) changes.push(mch('Renamed', y, x, { before: x.title, after: y.title }, 'Renamed: ' + x.type + ' "' + x.title + '" → "' + y.title + '"'));
        if (x.state !== y.state) changes.push(mch('Availability', y, x, { before: pubState(x.state), after: pubState(y.state) }, 'Availability: ' + x.type + ' "' + x.title + '" ' + pubState(x.state) + ' → ' + pubState(y.state)));
        if (x.indent !== y.indent) changes.push(mch('Indent', y, x, { before: x.indent, after: y.indent }, 'Indent: ' + x.type + ' "' + x.title + '" ' + x.indent + ' → ' + y.indent));
        if (x.url !== y.url) changes.push(mch('Link URL', y, x, { before: x.url, after: y.url }, 'Link URL: "' + x.title + '" ' + (x.url || '(none)') + ' → ' + (y.url || '(none)')));
        if (x.new_tab !== y.new_tab && x.type === 'External link') changes.push(mch('New tab', y, x, { before: x.new_tab, after: y.new_tab }, 'Open in new tab: "' + x.title + '" ' + x.new_tab + ' → ' + y.new_tab));
      });
      if (changes.length) out.items.push({ module: mb.title, changes });
    });
    return out;
  }

  async function compareFiles(zipLib, A, B) {
    const ma = new Map(A.map(f => [f.path, f])), mb = new Map(B.map(f => [f.path, f]));
    const res = { added: [], removed: [], moved: [], changed: [], availability: [], unchanged: 0 };
    const onlyA = A.filter(f => !mb.has(f.path)), onlyB = B.filter(f => !ma.has(f.path));
    // moved/renamed: identical content at a new path
    onlyA.slice().forEach(a => {
      const b = onlyB.find(x => x.hash === a.hash);
      if (b) { onlyA.splice(onlyA.indexOf(a), 1); onlyB.splice(onlyB.indexOf(b), 1); res.moved.push({ from: a.path, to: b.path }); }
    });
    res.removed = onlyA.map(f => ({ path: f.path, size: f.size }));
    for (const b of onlyB) {
      // possible replacement of a removed file with the same name in another folder
      res.added.push({ path: b.path, size: b.size, flags: b.flags });
    }
    for (const [p, a] of ma) {
      const b = mb.get(p); if (!b) continue;
      if (a.flags !== b.flags) res.availability.push({ path: p, before: a.flags, after: b.flags });
      if (a.hash === b.hash) { res.unchanged++; continue; }
      const ext = (p.split('.').pop() || '').toLowerCase();
      if (a.large || b.large) { res.changed.push({ path: p, sizeBefore: a.size, sizeAfter: b.size, detail: 'Binary file too large to compare here (over ' + kb(Math.max(a.size, b.size)) + '): open both versions to review.' }); continue; }
      let detail = '';
      if (['docx', 'pptx', 'xlsx', 'xlsm'].includes(ext)) {
        const ta = await officeText(zipLib, await a.load(), ext), tb = await officeText(zipLib, await b.load(), ext);
        if (ta && tb) detail = ta.join('\n') === tb.join('\n') ? 'Text identical — file was re-saved or only formatting/images changed.' : renderDiff(diffLines(ta, tb), 60);
      } else if (['html', 'htm', 'txt', 'csv', 'md', 'xml', 'json'].includes(ext)) {
        const dec = (u) => new TextDecoder().decode(u);
        detail = renderDiff(diffLines(htmlToText(dec(await a.load()), (x) => x), htmlToText(dec(await b.load()), (x) => x)), 60);
      } else detail = 'Binary file (' + ext + ') — content changed; open both versions to review.';
      res.changed.push({ path: p, sizeBefore: a.size, sizeAfter: b.size, detail });
    }
    return res;
  }

  // ------------------------------------------------------------------ report
  function kb(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  // A code block whose fence is longer than any run of backticks in its text, so course content can't close it early.
  function block(p, lang, text) {
    const runs = String(text).match(/`+/g) || [];
    const f = '`'.repeat(Math.max(3, ...runs.map(r => r.length + 1)));
    p(f + lang); p(text); p(f);
  }
  const mdInline = (s) => String(s).replace(/[\\`*_\[\]<>]/g, '\\$&');
  function mdEsc(s) { return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' '); }
  function settingsTable(sd) {
    return ['| Setting | Blueprint | Taught copy |', '|---|---|---|'].concat(sd.map(r => '| ' + mdEsc(r.field) + ' | ' + mdEsc(r.before) + ' | ' + mdEsc(r.after) + ' |')).join('\n');
  }

  function buildReport(meta, A, B, R) {
    const L = [];
    const p = (s) => L.push(s === undefined ? '' : s);
    p('# Canvas Course Comparison Report');
    p();
    p('- **Blueprint (master):** ' + mdInline(meta.blueprintName) + (A.courseTitle ? ', "' + mdInline(A.courseTitle) + '"' : ''));
    p('- **Taught copy:** ' + mdInline(meta.taughtName) + (B.courseTitle ? ', "' + mdInline(B.courseTitle) + '"' : ''));
    p('- **Generated:** ' + meta.date + ' by CEI Course Toolkit v' + VERSION);
    p();
    p('> How to read this: each section lists what is different in the **taught copy** compared with the **blueprint**. In text diffs, lines starting with `-` are in the blueprint only, lines starting with `+` are in the taught copy only, and unmarked lines are unchanged context. Links are shown as `[link text](target)`; course numbers and internal Canvas IDs are removed so only real changes show up.');
    p();
    p('> **Not compared on purpose:** due, available-from and until dates; announcements; course-level settings; Kaltura/LTI tool configuration; internal Canvas IDs.');
    p();
    // summary
    const cnt = (r) => r.added.length + r.removed.length + r.changed.length;
    p('## Summary');
    p();
    p('| Area | Added | Removed | Changed | Formatting only | Unchanged |');
    p('|---|---|---|---|---|---|');
    [['Pages', R.pages], ['Assignments', R.assignments], ['Discussions', R.discussions], ['Quizzes', R.quizzes], ['Question banks', R.banks]].forEach(([n, r]) =>
      p('| ' + n + ' | ' + r.added.length + ' | ' + r.removed.length + ' | ' + r.changed.length + ' | ' + r.markupOnly.length + ' | ' + r.unchanged + ' |'));
    p('| Syllabus | – | – | ' + (R.syllabus && R.syllabus.changed ? 1 : 0) + ' | ' + (R.syllabus && R.syllabus.markupOnly ? 1 : 0) + ' | ' + (R.syllabus && !R.syllabus.changed && !R.syllabus.markupOnly ? 1 : 0) + ' |');
    p('| Files | ' + R.files.added.length + ' | ' + R.files.removed.length + ' | ' + (R.files.changed.length + R.files.moved.length) + ' | – | ' + R.files.unchanged + ' |');
    p('| Modules | ' + R.modules.added.length + ' | ' + R.modules.removed.length + ' | ' + (R.modules.items.length + R.modules.settings.length) + ' modules with item changes | – | – |');
    p();
    p('Item counts — blueprint: ' + fmtCounts(A.counts) + '. Taught copy: ' + fmtCounts(B.counts) + '.');
    p();

    // 1 modules
    p('## 1. Modules (structure, order, availability)');
    p();
    const M = R.modules;
    if (!M.orderChanged && !M.added.length && !M.removed.length && !M.renamed.length && !M.settings.length && !M.items.length) p('No changes to modules.');
    if (M.orderChanged) {
      p('### Module order changed'); p();
      const n = Math.max(M.orderChanged.before.length, M.orderChanged.after.length);
      p('| # | Blueprint | Taught copy |'); p('|---|---|---|');
      for (let i = 0; i < n; i++) { const b = M.orderChanged.before[i] || '', a = M.orderChanged.after[i] || ''; p('| ' + (i + 1) + ' | ' + mdEsc(b) + ' | ' + (a !== b ? '**' + mdEsc(a) + '**' : mdEsc(a)) + ' |'); }
      p();
    }
    M.renamed.forEach(r => { p('### Module renamed: "' + r.from + '" → "' + r.to + '"'); p(); p(r.shared + ' of its ' + r.total + ' items match, so this is treated as the same module.'); p(); });
    M.removed.forEach(t => { p('### Module removed: "' + t + '"'); p(); });
    M.added.forEach(m => { p('### Module added: "' + m.title + '"'); p(); m.items.forEach(it => p('- ' + it.type + ': ' + it.title + (it.state === 'unpublished' ? ' [unpublished]' : ''))); p(); });
    M.settings.forEach(s => { p('### Module settings changed: "' + s.module + '"'); p(); p(settingsTable(s.sd)); p(); });
    M.items.forEach(s => { p('### Items changed in module: "' + s.module + '"'); p(); s.changes.forEach(c => p('- ' + c.text)); p(); });

    // 2 syllabus
    p('## 2. Syllabus'); p();
    if (!R.syllabus) p('No syllabus in either export.');
    else if (R.syllabus.added) p('The taught copy has a syllabus; the blueprint has none.');
    else if (R.syllabus.removed) p('The blueprint has a syllabus; the taught copy has none.');
    else if (R.syllabus.changed) { block(p, 'diff', R.syllabus.diff); }
    else if (R.syllabus.markupOnly) p('Text is identical; only formatting/HTML changed.');
    else if (!R.syllabus.a11yDiff) p('No changes.');
    if (R.syllabus && R.syllabus.a11yDiff) { p(); p('Accessibility markup changed:'); block(p, 'diff', R.syllabus.a11yDiff); }
    p();

    collectionSection(p, '3. Pages', 'Page', R.pages);
    collectionSection(p, '4. Assignments', 'Assignment', R.assignments);
    collectionSection(p, '5. Discussions', 'Discussion', R.discussions);
    collectionSection(p, '6. Quizzes', 'Quiz', R.quizzes);
    collectionSection(p, '7. Question banks', 'Question bank', R.banks);

    // 7 files
    p('## 8. Files'); p();
    const F = R.files;
    if (!F.added.length && !F.removed.length && !F.changed.length && !F.moved.length && !F.availability.length) p('No changes to files.');
    if (F.added.length) { p('### Files added in taught copy'); p(); F.added.forEach(f => p('- `' + f.path + '` (' + kb(f.size) + ', ' + f.flags + ')')); p(); }
    if (F.removed.length) { p('### Files removed from taught copy'); p(); F.removed.forEach(f => p('- `' + f.path + '` (' + kb(f.size) + ')')); p(); }
    if (F.moved.length) { p('### Files moved or renamed (content identical)'); p(); F.moved.forEach(f => p('- `' + f.from + '` → `' + f.to + '`')); p(); }
    if (F.availability.length) { p('### File visibility changed'); p(); F.availability.forEach(f => p('- `' + f.path + '`: ' + f.before + ' → ' + f.after)); p(); }
    F.changed.forEach(f => {
      p('### File changed: `' + f.path + '`'); p();
      p('Size: ' + kb(f.sizeBefore) + ' → ' + kb(f.sizeAfter)); p();
      if (f.detail.startsWith('Binary') || f.detail.startsWith('Text identical')) p(f.detail);
      else { block(p, 'diff', f.detail); }
      p();
    });
    p('---'); p('End of report.');
    // Titles and paths come from the export; escape the characters that would make them render as links or HTML
    // in a Markdown viewer. Code blocks and `code spans` are left alone (they already show text literally).
    let fence = false; const from = L.indexOf('## Summary');
    return L.map((line, i) => {
      const fm = line.match(/^(`{3,})/);
      if (fm && (!fence || line === fence)) { fence = fence ? false : fm[1]; return line; }
      if (fence || i < from || !/^(### |- |\| )/.test(line)) return line;
      return line.split(/(`[^`]*`)/).map((seg, j) => j % 2 ? seg : seg.replace(/[\\<>\[\]]/g, '\\$&')).join('');
    }).join('\n');
  }
  function where(b, a) {
    const f = (x) => x && x.modules ? (x.modules.length ? 'module "' + x.modules.join('", "') + '"' : 'not in any module') : '?';
    if (a && f(a) !== f(b)) return '_Location: ' + f(b) + ' (blueprint: ' + f(a) + ')_';
    return '_Location: ' + f(b) + '_';
  }
  function fmtCounts(c) { return c.modules + ' modules / ' + c.moduleItems + ' module items, ' + c.pages + ' pages, ' + c.assignments + ' assignments, ' + c.discussions + ' discussions, ' + c.quizzes + ' quizzes, ' + (c.banks || 0) + ' question banks, ' + c.files + ' files'; }
  function collectionSection(p, heading, noun, r) {
    p('## ' + heading); p();
    if (!r.added.length && !r.removed.length && !r.changed.length && !r.markupOnly.length) { p('No changes.'); p(); return; }
    r.renamed.forEach(x => { p('- Renamed: "' + x.from + '" → "' + x.to + '" (' + x.similarity + '% same wording)'); });
    if (r.renamed.length) p();
    r.removed.forEach(x => { p('### ' + noun + ' removed: "' + x.title + '"'); p(); p('Present in blueprint, missing from taught copy. ' + where(x).replace('Location', 'Blueprint location')); p(); });
    r.added.forEach(x => {
      p('### ' + noun + ' added: "' + x.title + '"'); p(); p(where(x)); p();
      const s = Object.entries(x.settings || {}).filter(([k]) => /workflow_state|points_possible|allowed_attempts|submission_types|assignment_group/.test(k));
      if (s.length) { p(s.map(([k, v]) => label(k) + ': ' + v).join(' · ')); p(); }
      block(p, '', x.lines.slice(0, 60).join('\n') + (x.lines.length > 60 ? '\n… (' + (x.lines.length - 60) + ' more lines)' : '')); p();
    });
    r.changed.forEach(c => {
      p('### ' + noun + ' changed: "' + c.b.title + '"' + (c.renamed ? ' (was "' + c.a.title + '")' : '')); p(); p(where(c.b, c.a)); p();
      if (c.sd.length) { p(settingsTable(c.sd)); p(); }
      if (c.diff) { block(p, 'diff', c.diff); p(); }
      if (c.a11yDiff) { p('Accessibility markup changed:'); block(p, 'diff', c.a11yDiff); p(); }
      else if (!c.sd.length && c.renamed) { p('Title changed only.'); p(); }
    });
    if (r.markupOnly.length) { p('Formatting/HTML-only changes (text identical): ' + r.markupOnly.map(t => '"' + t + '"').join(', ')); p(); }
  }

  const VERSION = '1.9';
  async function compareCourses(zipLib, blueprintData, taughtData, opts) {
    opts = opts || {};
    const progress = opts.progress || function () {};
    progress('Opening blueprint export');
    const pc = { ownCourseIds: opts.ownCourseIds || [], maxFileBytes: opts.maxFileBytes };
    const A = await parseCourse(zipLib, blueprintData, (m) => progress('Blueprint: ' + m), Object.assign({ label: 'The blueprint file' }, pc));
    progress('Opening taught-copy export');
    const B = await parseCourse(zipLib, taughtData, (m) => progress('Taught copy: ' + m), Object.assign({ label: 'The previous offering file' }, pc));
    progress('Comparing');
    const pages = compareCollection(A.pages, B.pages);
    const pageRename = {}; pages.renamed.forEach(r => { if (r.fromFile && r.toFile) pageRename[r.toFile] = r.fromFile; });
    const assignments = compareCollection(A.assignments, B.assignments), discussions = compareCollection(A.discussions, B.discussions), quizzes = compareCollection(A.quizzes, B.quizzes);
    const banks = compareCollection(A.banks, B.banks);
    const ga = (A.assignmentGroups || []).join('\n'), gb = (B.assignmentGroups || []).join('\n');
    const titleRename = {};
    [['Assignment', assignments], ['Discussion', discussions], ['Quiz', quizzes]].forEach(([t, r]) => r.renamed.forEach(x => { titleRename[t + '|' + x.to.toLowerCase()] = t + '|' + x.from.toLowerCase(); }));
    const R = {
      pages,
      assignments, discussions, quizzes, banks,
      assignmentGroups: ga === gb ? null : { before: A.assignmentGroups, after: B.assignmentGroups, diff: renderDiff(diffLines(A.assignmentGroups, B.assignmentGroups), 60) },
      modules: compareModules(A.modules, B.modules, pageRename, titleRename)
    };
    if (A.syllabus && B.syllabus) {
      const same = A.syllabus.lines.join('\n') === B.syllabus.lines.join('\n');
      const a11yDiff = A.syllabus.a11y.join('\n') === B.syllabus.a11y.join('\n') ? '' : renderDiff(diffLines(A.syllabus.a11y, B.syllabus.a11y), 40);
      R.syllabus = { changed: !same, markupOnly: same && !a11yDiff && A.syllabus.markup !== B.syllabus.markup, diff: same ? '' : renderDiff(diffLines(A.syllabus.lines, B.syllabus.lines), 150), a11yDiff };
    } else if (A.syllabus || B.syllabus) {
      R.syllabus = { added: !A.syllabus, removed: !B.syllabus, changed: false, markupOnly: false, diff: '', a11yDiff: '' };
    }
    progress('Comparing files');
    R.files = await compareFiles(zipLib, A.files, B.files);
    progress('Writing report');
    const report = buildReport({ blueprintName: opts.blueprintName || 'blueprint.imscc', taughtName: opts.taughtName || 'taught.imscc', date: opts.date || new Date().toISOString().slice(0, 10) }, A, B, R);
    return { report, results: R, A, B };
  }

  const api = { compareCourses, htmlToText, diffLines, diffQuizLines, renderDiff, a11yKey, VERSION };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.CourseCompare = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
