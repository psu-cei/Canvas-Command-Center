/* File: assets/js/compare.js
 * READ ONLY. Compares two Canvas courses by their .imscc course exports.
 *
 * The comparison engine is the CEI Course Toolkit's, vendored unchanged in
 * assets/js/vendor/ (compare-core.js + items.js, with jszip). Nothing in the
 * toolkit repo is modified; this file only drives it.
 *
 * HOW IT GETS THE EXPORTS
 *   Canvas keeps an export RECORD forever but deletes the .imscc after a few
 *   weeks, so an existing export usually cannot be relied on. This asks Canvas
 *   to build a fresh one (POST /create-export/:course_id, the proxy's single
 *   write route), polls until it is ready, then downloads it. An export under
 *   an hour old is reused instead, so repeated comparisons do not pile up
 *   exports in the course.
 */
(function () {
  'use strict';

  // Canvas returns every export ever made for a course, in any state and of any
  // type. Only a FINISHED common cartridge with a file still attached can be
  // compared: Canvas keeps the export RECORD forever but deletes the .imscc
  // after a few weeks, leaving attachment: null. Filtering on state alone would
  // show a 2020 export as usable and then fail at download time.
  function usableExports(list) {
    return (list || [])
      .filter((e) => e.workflow_state === 'exported'
        && e.export_type === 'common_cartridge'
        && e.attachment && e.attachment.url)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  }

  // Records whose file Canvas has already deleted — worth telling the user
  // apart from "you never made one".
  const expiredExports = (list) => (list || []).filter((e) =>
    e.workflow_state === 'exported' && e.export_type === 'common_cartridge' && !(e.attachment && e.attachment.url));

  const FRESH_MS = 60 * 60 * 1000;       // reuse an export younger than this
  const POLL_MS = 3000;
  const POLL_TIMEOUT_MS = 10 * 60 * 1000; // a big course can take minutes

  const json = async (url, init) => {
    const r = await fetch(url, init);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    return body;
  };

  // Returns a finished export for this course, creating one if needed.
  async function ensureExport(courseId, label, onProgress) {
    const say = (m) => onProgress?.(`${label}: ${m}`);
    const list = await json(`/api/v1/courses/${courseId}/content_exports?per_page=100&all=1`);
    const fresh = usableExports(list).find((e) => Date.now() - Date.parse(e.created_at) < FRESH_MS);
    if (fresh) {
      say(`reusing the export built at ${new Date(fresh.created_at).toLocaleTimeString()}`);
      return fresh;
    }
    say('asking Canvas to build an export');
    const created = await json(`/create-export/${courseId}`, { method: 'POST' });
    if (!created || !created.id) throw new Error(`${label}: Canvas did not return an export id.`);
    return pollExport(courseId, created.id, label, onProgress);
  }

  async function pollExport(courseId, exportId, label, onProgress) {
    const started = Date.now();
    const deadline = started + POLL_TIMEOUT_MS;
    let first = true;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, first ? 1500 : POLL_MS));
      first = false;
      const e = await json(`/api/v1/courses/${courseId}/content_exports/${exportId}`);
      if (e.workflow_state === 'exported') { onProgress?.(`${label}: export ready`); return e; }
      if (e.workflow_state === 'failed') throw new Error(`${label}: Canvas failed to build the export.`);
      onProgress?.(`${label}: Canvas is building the export (${Math.round((Date.now() - started) / 1000)}s)`);
    }
    throw new Error(`${label}: the export was still not ready after 10 minutes. It may finish later — try Compare again.`);
  }

  async function fetchExportBytes(courseId, exportId, onProgress) {
    onProgress?.(`Downloading export for course ${courseId}`);
    const res = await fetch(`/export/${courseId}/${exportId}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Could not download the export (HTTP ${res.status})`);
    }
    return res.arrayBuffer();
  }

  /**
   * a / b: { courseId, exportId, name, url }
   * a is treated as the blueprint side, b as the previous offering, matching
   * the toolkit's vocabulary so its engine and item builder behave identically.
   */
  async function run(a, b, onProgress) {
    if (!window.JSZip || !window.CourseCompare || !window.CourseItems) {
      throw new Error('The comparison engine did not load. Check assets/js/vendor/.');
    }
    // Both courses are built at the same time, so the wait is one export, not two.
    const [expA, expB] = await Promise.all([
      ensureExport(a.courseId, a.label || 'Course', onProgress),
      ensureExport(b.courseId, b.label || 'Compare course', onProgress),
    ]);
    const [bytesA, bytesB] = await Promise.all([
      fetchExportBytes(a.courseId, expA.id, onProgress),
      fetchExportBytes(b.courseId, expB.id, onProgress),
    ]);

    const cmp = await window.CourseCompare.compareCourses(window.JSZip, bytesA, bytesB, {
      blueprintName: a.name,
      taughtName: b.name,
      progress: onProgress,
      // Lets the engine flag links that point at a different Canvas course.
      ownCourseIds: [String(a.courseId), String(b.courseId)],
    });

    onProgress?.('Building the change list');
    // buildItems returns { items, counts, groups }
    const built = window.CourseItems.buildItems(cmp, {
      urls: { blueprint: a.url, previous: b.url, upcoming: '' },
    });
    return { items: built.items, counts: built.counts, groups: built.groups, cmp, exports: { a: expA, b: expB } };
  }

  window.CCC_Compare = { usableExports, expiredExports, ensureExport, fetchExportBytes, run };
})();
