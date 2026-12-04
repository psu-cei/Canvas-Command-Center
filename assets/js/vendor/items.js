/*
 * CEI Course Toolkit, Compare section: turns comparison results into reviewable change items.
 * Each item is one thing an instructional designer marks Updated or Ignored.
 * Depends on CourseCompare (compare-core.js) for diffLines/renderDiff.
 */
(function (root) {
  'use strict';
  const CC = root.CourseCompare || (typeof require === 'function' ? require('./compare-core.js') : null);

  const GROUPS = ['1 Content', '2 Settings', '3 Modules', '4 Files', '5 Formatting only'];
  const NOUN = { pages: 'page', assignments: 'assignment', discussions: 'discussion', quizzes: 'quiz', banks: 'question bank' };
  const AREA = { pages: 'Pages', assignments: 'Assignments', discussions: 'Discussions', quizzes: 'Quizzes', banks: 'Question banks' };

  // ---------------------------------------------------------------- rules
  const SOLUTION_NAME = /solution|answer|key\b|soln/i;

  // ---------------------------------------------------------------- links
  function courseBase(url) {
    const m = (url || '').trim().match(/^(https?:\/\/[^/]+\/courses\/\d+)/i);
    return m ? m[1] : '';
  }
  function makeLinks(urls) {
    const base = { blueprint: courseBase(urls.blueprint), previous: courseBase(urls.previous), upcoming: courseBase(urls.upcoming) };
    const slug = (file) => (file || '').replace(/\.html$/, '');
    const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
    function one(b, kind, ref) {
      if (!b) return '';
      switch (kind) {
        case 'page': return ref ? b + '/pages/' + slug(ref) : b + '/pages';
        case 'syllabus': return b + '/assignments/syllabus';
        case 'assignment': return b + '/assignments';
        case 'quiz': return b + '/quizzes';
        case 'discussion': return b + '/discussion_topics';
        case 'question bank': return b + '/question_banks';
        case 'module': return b + '/modules';
        case 'file': { const dir = (ref || '').split('/').slice(0, -1).join('/'); return dir ? b + '/files/folder/' + enc(dir) : b + '/files'; }
        default: return b;
      }
    }
    // refs: {blueprint, previous}; upcoming follows the blueprint copy
    return function (kind, refs) {
      refs = refs || {};
      const bp = refs.blueprint, pv = refs.previous;
      return {
        blueprint: (bp !== null) ? one(base.blueprint, kind, bp) : '',
        previous: (pv !== null) ? one(base.previous, kind, pv) : '',
        upcoming: one(base.upcoming, kind, bp !== null && bp !== undefined ? bp : pv)
      };
    };
  }

  // ---------------------------------------------------------------- helpers
  function emailValue(field, v) {
    if (/allowed attempts/i.test(field) && v === '-1') return 'unlimited';
    if (v === 'true') return 'on'; if (v === 'false') return 'off';
    return v;
  }
  function fieldName(f) { return f.replace(/ \(.*\)$/, ''); }
  function settingsPhrases(sd) {
    return sd.map(r => { const f = fieldName(r.field); return f.charAt(0).toLowerCase() + f.slice(1) + ' changed from ' + emailValue(r.field, r.before) + ' to ' + emailValue(r.field, r.after); });
  }
  function settingsText(sd) { return sd.map(r => r.field + ': ' + r.before + ' → ' + r.after).join('\n'); }
  function countOps(ops) { return { add: ops.filter(o => o.t === '+').length, del: ops.filter(o => o.t === '-').length }; }
  function lineFlags(ops) {
    const f = new Set();
    ops.forEach(o => {
      if (o.t !== '+') return;
      if (/no alt text\]/.test(o.s)) f.add('Image missing alt text');
      if (/\]\(http:\/\//.test(o.s) || /\[Embedded: http:\/\//.test(o.s)) f.add('Insecure http link');
      // Course numbers of the compared courses are replaced before this point, so any number left is another course.
      if (/\/courses\/\d+/.test(o.s)) f.add('Links to another course');
    });
    return Array.from(f);
  }
  // Short "Was/Now" lines centered on the part of each line that changed
  function excerpt(ops) {
    const minus = ops.filter(o => o.t === '-').map(o => o.s), plus = ops.filter(o => o.t === '+').map(o => o.s);
    const out = [];
    const cut = (s, from, to) => (from > 0 ? '…' : '') + s.slice(from, to) + (to < s.length ? '…' : '');
    const k = Math.max(minus.length, plus.length);
    for (let i = 0; i < k; i++) {
      const a = minus[i], b = plus[i];
      if (a !== undefined && b !== undefined) {
        let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
        let q = 0; while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
        const from = Math.max(0, p - 70);
        out.push('Was: ' + cut(a, from, Math.min(a.length, a.length - q + 70)));
        out.push('Now: ' + cut(b, from, Math.min(b.length, b.length - q + 70)));
      } else if (a !== undefined) out.push('Removed: ' + cut(a, 0, 240));
      else out.push('Added: ' + cut(b, 0, 240));
    }
    return out;
  }
  // ---------------------------------------------------------------- quiz questions
  // Canvas hides question details on long quizzes, so say which questions a change is in. Questions are counted
  // from the top of each export: A = blueprint numbers with removed lines, B = previous offering numbers with
  // added lines, other = a change above the first question, head[i] = index of the "Q…" line that op i sits under.
  function questionSpots(ops) {
    const num = (s) => { const m = /^Q(\d+) \[/.exec(s || ''); return m ? +m[1] : 0; };
    let qa = 0, qb = 0, ha, hb, other = false; const A = [], B = [], head = [];
    const add = (list, n) => { if (!list.includes(n)) list.push(n); };
    ops.forEach((o, i) => {
      if (o.t !== '+' && num(o.s)) { qa = num(o.s); ha = i; }
      if (o.t === '+' && num(o.s)) { qb = num(o.s); hb = i; }
      if (o.t === ' ' && num(o.sb || o.s)) { qb = num(o.sb || o.s); hb = i; }
      if (o.t === '-') { head[i] = ha; if (qa) add(A, qa); else other = true; }
      if (o.t === '+') { head[i] = hb; if (qb) add(B, qb); else other = true; }
    });
    return { A, B, other, head };
  }
  function questionList(a) {
    a = a.slice().sort((x, y) => x - y);
    const more = a.length > 12 ? a.length - 12 : 0; if (more) a = a.slice(0, 12);
    const s = a.length === 1 ? String(a[0]) : a.slice(0, -1).join(', ') + (more ? ', ' : ' and ') + a[a.length - 1];
    return (a.length === 1 && !more ? 'question ' : 'questions ') + s + (more ? ' and ' + more + ' more' : '');
  }
  function questionWhere(sp, bank) {
    const same = sp.A.length === sp.B.length && sp.A.every(n => sp.B.includes(n));
    const parts = [];
    if (sp.A.length && same) parts.push(questionList(sp.A));
    else { if (sp.A.length) parts.push('blueprint ' + questionList(sp.A)); if (sp.B.length) parts.push('previous offering ' + questionList(sp.B)); }
    if (sp.other) parts.push(bank ? 'the lines above the first question' : 'the instructions or question groups');
    if (!parts.length) return '';
    const numbered = sp.A.length || sp.B.length ? ' Questions are counted from the top of the ' + (bank ? 'bank' : 'quiz') +
      (sp.A.length && sp.B.length && !same ? '; the two courses number them differently because a question was added or removed' : '') + '.' : '';
    return 'Where: ' + parts.join('; ') + '.' + numbered;
  }
  // Like CourseCompare.renderDiff (one line of context, 80 lines), plus the "Q…" line a change sits under when
  // that line would otherwise be cut out of view (a changed answer far below its question).
  function quizDetails(ops, head) {
    const keep = ops.map(() => false);
    ops.forEach((o, i) => { if (o.t !== ' ') for (let k = i - 1; k <= i + 1; k++) if (k >= 0 && k < ops.length) keep[k] = true; });
    const cut = (s) => s.length > 600 ? s.slice(0, 600) + ' …[line truncated]' : s;
    const out = [], at = new Set(); let gap = false, shown = 0, hidden = 0;
    ops.forEach((o, i) => {
      if (!keep[i]) { gap = true; return; }
      if (shown >= 80) { if (o.t !== ' ') hidden++; return; }
      if (gap && out.length) out.push('  …'); gap = false;
      const k = o.t === ' ' && i + 1 < ops.length && ops[i + 1].t !== ' ' ? i + 1 : i, h = head[k];
      if (ops[k].t !== ' ' && h !== undefined && h < i && !at.has(h)) { out.push('  ' + cut(ops[h].s)); at.add(h); if (h + 1 < i) out.push('  …'); }
      out.push(o.t + ' ' + cut(o.s)); at.add(i); shown++;
    });
    if (hidden) out.push('  … plus ' + hidden + ' more changed line(s) not shown');
    return out.join('\n');
  }
  function truncated(d) { return /more changed line\(s\) not shown|line truncated/.test(d || ''); }

  // ---------------------------------------------------------------- build
  function buildItems(cmp, opts) {
    opts = opts || {};
    const R = cmp.results, A = cmp.A, B = cmp.B;
    const link = makeLinks(opts.urls || {});
    const items = [];
    const push = (o) => { o.flags = Array.from(new Set(o.flags || [])); items.push(o); };

    // --- pages, assignments, discussions, quizzes
    ['pages', 'assignments', 'discussions', 'quizzes', 'banks'].forEach(key => {
      const r = R[key], noun = NOUN[key], area = AREA[key];
      if (!r) return;
      const kind = noun === 'page' ? 'page' : noun;
      r.changed.forEach(c => {
        const a = c.a, b = c.b;
        const quiz = key === 'quizzes' || key === 'banks';
        const ops = (a.lines.join('\n') === b.lines.join('\n')) ? [] : quiz ? CC.diffQuizLines(a.lines, b.lines) : CC.diffLines(a.lines, b.lines);
        const n = countOps(ops), spots = quiz && ops.length ? questionSpots(ops) : null;
        const diffText = spots ? quizDetails(ops, spots.head) : c.diff;
        const parts = [], email = [];
        if (c.renamed) { parts.push('Renamed from "' + a.title + '"'); email.push('renamed from "' + a.title + '"'); }
        if (c.sd.length) { parts.push(settingsText(c.sd)); email.push.apply(email, settingsPhrases(c.sd)); }
        if (ops.length) {
          parts.push('Content changed (' + n.add + ' line(s) added, ' + n.del + ' removed)');
          const where = spots ? questionWhere(spots, key === 'banks') : '';
          if (where) parts.push(where);
          if (n.add + n.del <= 4) excerpt(ops).forEach(l => parts.push(l));
          const qs = spots ? (spots.B.length ? spots.B : spots.A) : [];
          email.push('updated the content' + (qs.length ? ' (' + questionList(qs) + ')' : ''));
        }
        const flags = lineFlags(ops);
        if (c.a11yDiff) {
          parts.push('Accessibility markup changed (table headers, captions, labels, language or titles). See details.');
          email.push('updated the accessibility markup'); flags.push('Accessibility markup changed');
        }
        if ((a.modules || []).length && !(b.modules || []).length) flags.push('Removed from Modules');
        if (truncated(diffText)) flags.push('Check by hand');
        const group = ops.length || c.a11yDiff ? '1 Content' : c.sd.length ? '2 Settings' : '1 Content';
        const details = [c.sd.length ? settingsText(c.sd) : '', diffText || '', c.a11yDiff ? 'Accessibility markup:\n' + c.a11yDiff : ''].filter(Boolean).join('\n\n');
        push({
          group, area, changeType: c.renamed ? 'Renamed' : (ops.length || c.a11yDiff ? 'Changed' : 'Settings'),
          item: b.title, title: cap(noun) + ' changed: ' + b.title,
          summary: parts.join('\n'),
          emailLine: b.title + ' (' + noun + '): ' + email.join('; '),
          details, flags,
          location: locText(b, a),
          links: link(kind, kind === 'page' ? { blueprint: a.file || null, previous: b.file || null } : {})
        });
      });
      r.added.forEach(x => {
        push({
          group: '1 Content', area, changeType: 'Added', item: x.title,
          title: cap(noun) + ' added: ' + x.title,
          summary: 'New ' + noun + ' in the previous offering, not in the blueprint.',
          emailLine: 'Added ' + noun + ' "' + x.title + '"',
          details: x.lines.slice(0, 200).join('\n'), flags: lineFlags(x.lines.map(s => ({ t: '+', s }))),
          location: locText(x),
          links: link(kind, kind === 'page' ? { blueprint: null, previous: x.file || null } : { blueprint: null })
        });
      });
      r.removed.forEach(x => {
        push({
          group: '1 Content', area, changeType: 'Removed', item: x.title,
          title: cap(noun) + ' removed: ' + x.title,
          summary: 'In the blueprint but deleted from the previous offering.',
          emailLine: 'Removed ' + noun + ' "' + x.title + '"',
          details: '', flags: [], location: 'Blueprint: ' + locText(x),
          links: link(kind, kind === 'page' ? { blueprint: x.file || null, previous: null } : { previous: null })
        });
      });
      if (r.markupOnly.length) {
        r.markupOnly.forEach(t => push({
          group: '5 Formatting only', area, changeType: 'Formatting', item: t, title: cap(noun) + ' formatting only: ' + t,
          summary: 'Text is identical; only the HTML formatting changed.',
          emailLine: 'Adjusted formatting on "' + t + '"', details: '', flags: [], location: '',
          links: link(kind, (() => { const p = (B[key] || []).find(z => z.title === t); return { blueprint: p ? p.file || null : null, previous: p ? p.file || null : null }; })())
        }));
      }
    });

    // --- assignment groups (weights and drop rules)
    if (R.assignmentGroups) {
      push({ group: '2 Settings', area: 'Assignments', changeType: 'Settings', item: 'Assignment groups', title: 'Assignment groups changed',
        summary: 'Assignment group weights or drop rules changed. See details.', emailLine: 'Updated the assignment group weights or drop rules',
        details: R.assignmentGroups.diff, flags: [], location: '', links: link('assignment', {}) });
    }

    // --- syllabus that exists in only one export, and syllabus accessibility markup
    if (R.syllabus && (R.syllabus.added || R.syllabus.removed)) {
      const added = R.syllabus.added;
      push({ group: '1 Content', area: 'Syllabus', changeType: added ? 'Added' : 'Removed', item: 'Syllabus',
        title: 'Syllabus ' + (added ? 'added' : 'removed'),
        summary: added ? 'The previous offering has a syllabus; the blueprint has none.' : 'The blueprint has a syllabus; the previous offering has none.',
        emailLine: added ? 'Added a syllabus' : 'Removed the syllabus',
        details: added ? B.syllabus.lines.slice(0, 200).join('\n') : '', flags: added ? lineFlags(B.syllabus.lines.map(s => ({ t: '+', s }))) : [],
        location: '', links: link('syllabus', {}) });
    }
    if (R.syllabus && R.syllabus.a11yDiff) {
      push({ group: '1 Content', area: 'Syllabus', changeType: 'Changed', item: 'Syllabus: accessibility markup',
        title: 'Syllabus accessibility markup changed', summary: 'Table headers, captions, labels, language or titles changed in the syllabus. See details.',
        emailLine: 'Syllabus: updated the accessibility markup', details: 'Accessibility markup:\n' + R.syllabus.a11yDiff,
        flags: ['Accessibility markup changed'], location: '', links: link('syllabus', {}) });
    }

    // --- syllabus: one item per changed block, labeled by its heading
    if (A.syllabus && B.syllabus && R.syllabus && R.syllabus.changed) {
      const ops = CC.diffLines(A.syllabus.lines, B.syllabus.lines);
      const hunks = []; let heading = 'Top of syllabus', cur = null;
      ops.forEach((o, i) => {
        if (o.t === ' ' && /^#+ /.test(o.s)) heading = o.s.replace(/^#+ /, '');
        if (o.t !== ' ') {
          if (!cur) { cur = { heading, ops: [] }; for (let k = Math.max(0, i - 1); k < i; k++) cur.ops.push(ops[k]); hunks.push(cur); }
          cur.ops.push(o);
          if (/^#+ /.test(o.s) && o.t === '+') heading = o.s.replace(/^#+ /, '');
        } else if (cur) { cur.ops.push(o); cur = null; }
      });
      hunks.forEach(h => {
        const changed = h.ops.filter(o => o.t !== ' ');
        const n = countOps(h.ops);
        push({
          group: '1 Content', area: 'Syllabus', changeType: 'Changed', item: 'Syllabus: ' + h.heading,
          title: 'Syllabus changed: ' + h.heading,
          summary: 'Syllabus section "' + h.heading + '": ' + n.add + ' line(s) added, ' + n.del + ' removed.',
          emailLine: 'Syllabus (' + h.heading + '): updated',
          details: CC.renderDiff(h.ops, 80, 1), flags: lineFlags(h.ops), location: '',
          links: link('syllabus', {})
        });
      });
    }

    // --- modules
    const M = R.modules;
    if (M.orderChanged) {
      push({ group: '3 Modules', area: 'Modules', changeType: 'Moved', item: 'Module order', title: 'Module order changed',
        summary: 'Before: ' + M.orderChanged.before.join(' | ') + '\nAfter: ' + M.orderChanged.after.join(' | '),
        emailLine: 'Reordered the modules', details: CC.renderDiff(CC.diffLines(M.orderChanged.before, M.orderChanged.after), 100, 50),
        flags: [], location: '', links: link('module', {}) });
    }
    M.added.forEach(m => push({ group: '3 Modules', area: 'Modules', changeType: 'Added', item: m.title,
      title: 'Module added: ' + m.title,
      summary: m.items.length + ' item(s): ' + m.items.map(i => i.title).join(', '),
      emailLine: 'Added the module "' + m.title + '"', details: m.items.map(i => '- ' + i.type + ': ' + i.title).join('\n'),
      flags: [], location: '', links: link('module', {}) }));
    M.renamed.forEach(r => push({ group: '3 Modules', area: 'Modules', changeType: 'Renamed', item: r.to,
      title: 'Module renamed: ' + r.from + ' → ' + r.to,
      summary: 'Was "' + r.from + '", now "' + r.to + '". Treated as the same module because ' + r.shared + ' of its ' + r.total + ' items match.',
      emailLine: 'Renamed the module "' + r.from + '" to "' + r.to + '"', details: '', flags: [], location: '', links: link('module', {}) }));
    M.removed.forEach(t => push({ group: '3 Modules', area: 'Modules', changeType: 'Removed', item: t, title: 'Module removed: ' + t,
      summary: 'In the blueprint but deleted from the previous offering.', emailLine: 'Removed the module "' + t + '"',
      details: '', flags: [], location: '', links: link('module', {}) }));
    M.settings.forEach(s => push({ group: '3 Modules', area: 'Modules', changeType: 'Settings', item: s.module,
      title: 'Module settings changed: ' + s.module,
      summary: settingsText(s.sd), emailLine: 'Module "' + s.module + '": ' + settingsPhrases(s.sd).join('; '),
      details: settingsText(s.sd), flags: [], location: '', links: link('module', {}) }));
    // group indent-only changes per module into one item; everything else one item each
    M.items.forEach(s => {
      const indents = s.changes.filter(c => c.kind === 'Indent');
      const rest = s.changes.filter(c => c.kind !== 'Indent');
      rest.forEach(c => {
        const t = c.itemType.toLowerCase(), q = '"' + c.itemTitle + '"';
        const email = {
          Added: 'Added ' + t + ' ' + q + ' to ' + s.module + (c.extra.movedFrom ? ' (moved from ' + c.extra.movedFrom.join(', ') + ')' : ''),
          Removed: 'Removed ' + t + ' ' + q + ' from ' + s.module + (c.extra.movedTo ? ' (moved to ' + c.extra.movedTo.join(', ') + ')' : ''),
          Moved: 'Moved ' + t + ' ' + q + ' within ' + s.module,
          Renamed: 'Renamed ' + t + ' "' + c.extra.before + '" to "' + c.extra.after + '" in ' + s.module,
          Availability: (c.extra.after === 'published' ? 'Published ' : 'Unpublished ') + t + ' ' + q + ' in ' + s.module,
          'Link URL': 'Updated the link for ' + q + ' in ' + s.module,
          'New tab': 'Changed how ' + q + ' opens in ' + s.module
        }[c.kind] || c.text;
        const kind = c.itemType === 'Page' ? 'page' : 'module';
        push({ group: '3 Modules', area: 'Modules', changeType: c.kind === 'Availability' ? 'Availability' : c.kind,
          item: c.itemTitle, title: s.module + ': ' + c.text,
          summary: c.text, emailLine: email, details: '', flags: [], location: 'Module: ' + s.module,
          links: kind === 'page' ? link('page', { blueprint: c.kind === 'Added' ? null : (c.prevRef || c.ref), previous: c.kind === 'Removed' ? null : c.ref }) : link('module', {}) });
      });
      if (indents.length) push({ group: '3 Modules', area: 'Modules', changeType: 'Indent', item: s.module,
        title: s.module + ': indent changed on ' + indents.length + ' item(s)',
        summary: indents.map(c => c.text).join('\n'), emailLine: 'Adjusted indentation of ' + indents.length + ' item(s) in ' + s.module,
        details: indents.map(c => c.text).join('\n'), flags: [], location: 'Module: ' + s.module, links: link('module', {}) });
    });

    // --- files
    const F = R.files;
    F.added.forEach(f => {
      const flags = []; if (SOLUTION_NAME.test(f.path) && f.flags === 'not hidden or locked') flags.push('Solution file visible to students?');
      push({ group: '4 Files', area: 'Files', changeType: 'Added', item: f.path, title: 'File added: ' + f.path,
        summary: 'New file (' + kbs(f.size) + ', ' + f.flags + ').', emailLine: 'Added the file "' + baseName(f.path) + '"',
        details: '', flags, location: '', links: link('file', { blueprint: null, previous: f.path }) });
    });
    F.removed.forEach(f => push({ group: '4 Files', area: 'Files', changeType: 'Removed', item: f.path, title: 'File removed: ' + f.path,
      summary: 'In the blueprint but deleted from the previous offering.', emailLine: 'Removed the file "' + baseName(f.path) + '"',
      details: '', flags: [], location: '', links: link('file', { blueprint: f.path, previous: null }) }));
    F.moved.forEach(f => push({ group: '4 Files', area: 'Files', changeType: 'Renamed', item: f.to, title: 'File renamed or moved: ' + f.from + ' → ' + f.to,
      summary: 'Same file content under a new name or folder.', emailLine: 'Renamed the file "' + baseName(f.from) + '" to "' + baseName(f.to) + '"',
      details: f.from + ' → ' + f.to, flags: [], location: '', links: link('file', { blueprint: f.from, previous: f.to }) }));
    F.changed.forEach(f => {
      const flags = [];
      if (/^Binary/.test(f.detail) || /^Text identical/.test(f.detail) || truncated(f.detail)) flags.push('Check by hand');
      push({ group: '4 Files', area: 'Files', changeType: 'Changed', item: f.path, title: 'File changed: ' + f.path,
        summary: 'Size ' + kbs(f.sizeBefore) + ' → ' + kbs(f.sizeAfter) + '. ' + (/^(Binary|Text identical)/.test(f.detail) ? f.detail : 'Text changed (see details).'),
        emailLine: 'Updated the file "' + baseName(f.path) + '"', details: f.detail, flags, location: '', links: link('file', { blueprint: f.path, previous: f.path }) });
    });
    F.availability.forEach(f => push({ group: '4 Files', area: 'Files', changeType: 'Availability', item: f.path, title: 'File visibility changed: ' + f.path,
      summary: f.before + ' → ' + f.after, emailLine: 'Changed the visibility of "' + baseName(f.path) + '"', details: '', flags: [], location: '',
      links: link('file', { blueprint: f.path, previous: f.path }) }));

    // order: group, then area order, then as found
    const areaOrder = ['Syllabus', 'Assignments', 'Discussions', 'Quizzes', 'Question banks', 'Pages', 'Modules', 'Files'];
    items.forEach((it, i) => { it._i = i; });
    items.sort((x, y) => GROUPS.indexOf(x.group) - GROUPS.indexOf(y.group) || areaOrder.indexOf(x.area) - areaOrder.indexOf(y.area) || x._i - y._i);
    items.forEach((it, i) => { it.seq = i + 1; delete it._i; });
    const counts = {}; GROUPS.forEach(g => { counts[g] = items.filter(i => i.group === g).length; });
    return { items, counts, groups: GROUPS };

    function locText(x, prev) {
      const f = (o) => o && o.modules ? (o.modules.length ? o.modules.join(', ') : 'not in any module') : '';
      if (prev && f(prev) !== f(x)) return 'Module: ' + f(x) + ' (blueprint: ' + f(prev) + ')';
      return f(x) ? 'Module: ' + f(x) : '';
    }
  }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function baseName(p) { return p.slice(p.lastIndexOf('/') + 1); }
  function kbs(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }

  // ---------------------------------------------------------------- offerings (synced from CEI World)
  // Field values may arrive as arrays (multi-select/lookup), arrays of {name} (collaborators) or comma text (sync).
  const asList = (v) => v == null ? [] : Array.isArray(v) ? v.map(x => (x && typeof x === 'object') ? (x.name || x.email || '') : String(x)) : [String(v)];
  function emailsOf(f) {
    const out = [];
    // plain addresses only: no "?", "&", "#" or other extras that a mail link would carry as parameters
    asList(f['Instructor Email']).forEach(s => s.split(/[\s,;]+/).forEach(e => { e = e.trim(); if (/^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(e) && !out.includes(e)) out.push(e); }));
    return out;
  }
  function instructorsOf(f) {
    const raw = f.Instructor;
    if (Array.isArray(raw)) return asList(raw).map(unquote).filter(Boolean);
    if (raw == null || raw === '') return [];
    // Airtable writes linked-record names as CSV: a name with a comma ("Emanuele Jr., George") is wrapped in quotes
    if (String(raw).includes('"')) return csvFields(String(raw));
    // one comma-joined string of "Last, First" names: pair the pieces up
    const parts = String(raw).split(/\s*,\s*/).filter(Boolean);
    const n = emailsOf(f).length;
    if (parts.length % 2 === 0 && (n === 0 || parts.length === 2 * n)) { const o = []; for (let i = 0; i < parts.length; i += 2) o.push(parts[i] + ', ' + parts[i + 1]); return o; }
    return [String(raw).trim()];
  }
  // '"Emanuele Jr., George", "Smith, Jane"' -> ['Emanuele Jr., George', 'Smith, Jane']
  function csvFields(t) {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out.map(x => x.trim()).filter(Boolean);
  }
  function unquote(n) { n = String(n).trim(); const m = n.match(/^"(.*)"$/s); return (m ? m[1].replace(/""/g, '"') : n).trim(); }
  function displayName(n) { n = unquote(n); const m = n.match(/^([^,]+),\s*(.+)$/); return m ? m[2].trim() + ' ' + m[1].trim() : n; }
  function termOf(f) {
    const t = String(f.Offering || '').match(/\b(spring|summer|fall|winter)\s+(\d{4})\b/i);
    if (t) return t[1].charAt(0).toUpperCase() + t[1].slice(1).toLowerCase() + ' ' + t[2];
    return String(f.Offering || '').replace(/^.*?\bsec\s+\S+\s*/i, '').trim();
  }
  function courseOf(f) {
    const c = asList(f.Course)[0];
    return (c || String(f.Offering || '').split(/\s+sec\s+/i)[0] || '').trim();
  }
  function joinNames(a) { return a.length <= 1 ? (a[0] || '') : a.length === 2 ? a[0] + ' & ' + a[1] : a.slice(0, -1).join(', ') + ' & ' + a[a.length - 1]; }
  const uniq = (a) => a.filter((x, i) => x && a.indexOf(x) === i);
  // "ENGL 101 Spring 2027 - John Smith" from one or more offering records' fields
  function offeringTitle(list) {
    if (!list.length) return '';
    const courses = uniq(list.map(courseOf)), terms = uniq(list.map(termOf));
    const names = uniq([].concat.apply([], list.map(f => instructorsOf(f).map(displayName))));
    return (courses.join(' / ') + ' ' + terms.join(' / ')).trim() + (names.length ? ' - ' + joinNames(names) : '');
  }
  function offeringPeople(list) {
    return { names: uniq([].concat.apply([], list.map(f => instructorsOf(f).map(displayName)))), emails: uniq([].concat.apply([], list.map(emailsOf))) };
  }

  const api = { buildItems, GROUPS, courseBase, offeringTitle, offeringPeople, instructorsOf, emailsOf, displayName, courseOf, termOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.CourseItems = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
