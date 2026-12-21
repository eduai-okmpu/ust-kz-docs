/* ҚМЖ Каталог — статический клиент.
 * Сайт не обращается к ust.kz: читает data/catalog.json, собранный GitHub Actions.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const LS = {
    theme: 'ustkz.theme.v1',
    favorites: 'ustkz.favorites.v1',
    downloaded: 'ustkz.downloaded.v1',
    snapshot: 'ustkz.snapshot.v1',
    selected: 'ustkz.selected.v1',
    delay: 'ustkz.delay.v1',
  };
  const FORMAT_LABELS = { docx: 'DOCX', pptx: 'PPTX', doc: 'DOC', ppt: 'PPT', pdf: 'PDF' };
  const DEFAULT_DELAY = 2500;

  const state = {
    catalog: null,
    docs: [],
    docByKey: new Map(),
    subjectsById: new Map(),
    subjectId: 'all',
    grade: '',
    quarter: '',
    format: '',
    query: '',
    favOnly: false,
    newOnly: false,
    hideDownloaded: false,
    sort: 'structure',
    subjectSearch: '',
    collapsed: false,
    favorites: loadSet(LS.favorites),
    downloaded: loadObject(LS.downloaded),
    newIds: new Set(),
    selected: loadSet(LS.selected),
    delay: clampDelay(parseInt(localStorage.getItem(LS.delay) || '', 10) || DEFAULT_DELAY),
    visible: [],
    queue: {
      items: [], index: 0, total: 0, running: false, paused: false, cancelled: false, waitLeft: 0,
    },
  };

  let searchTimer = null;
  let toastTimer = null;
  let modalResolver = null;

  // ───────────────────────── storage helpers ─────────────────────────
  function loadSet(key) {
    try {
      const raw = JSON.parse(localStorage.getItem(key) || '[]');
      return new Set(Array.isArray(raw) ? raw.map(String) : []);
    } catch { return new Set(); }
  }
  function saveSet(key, set) {
    try { localStorage.setItem(key, JSON.stringify([...set])); } catch { /* ignore */ }
  }
  function loadObject(key) {
    try {
      const raw = JSON.parse(localStorage.getItem(key) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function saveObject(key, obj) {
    try { localStorage.setItem(key, JSON.stringify(obj)); } catch { /* ignore */ }
  }
  function clampDelay(v) {
    return Math.max(1000, Math.min(15000, Number.isFinite(v) ? v : DEFAULT_DELAY));
  }

  // ───────────────────────── utils ─────────────────────────
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
  }
  function plural(n, forms) {
    const abs = Math.abs(n) % 100;
    const last = abs % 10;
    if (abs > 10 && abs < 20) return forms[2];
    if (last > 1 && last < 5) return forms[1];
    if (last === 1) return forms[0];
    return forms[2];
  }
  const nf = new Intl.NumberFormat('ru-RU');
  function formatDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    try {
      return new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Asia/Almaty', day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit',
      }).format(d) + ' (Алматы)';
    } catch { return d.toLocaleString('ru-RU'); }
  }
  function formatLabel(fmt) {
    return FORMAT_LABELS[String(fmt || '').toLowerCase()] || String(fmt || 'FILE').toUpperCase();
  }
  function gradeSortValue(label, docs) {
    const fromDoc = docs && docs[0] && Number(docs[0].grade_num);
    if (Number.isFinite(fromDoc)) return fromDoc;
    const m = String(label).match(/\d+/);
    return m ? Number(m[0]) : 999;
  }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  async function copyText(text, okMessage = 'Скопировано') {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast(okMessage);
    } catch {
      toast('Не удалось скопировать');
    }
  }

  // ───────────────────────── theme ─────────────────────────
  function preferredTheme() {
    const saved = localStorage.getItem(LS.theme) || 'auto';
    if (saved === 'dark' || saved === 'light') return saved;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function applyTheme() {
    const theme = preferredTheme();
    document.documentElement.dataset.theme = theme;
    const btn = $('themeBtn');
    btn.textContent = theme === 'dark' ? '☀️' : '🌙';
    btn.title = theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему';
  }
  function toggleTheme() {
    const next = preferredTheme() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(LS.theme, next); } catch { /* ignore */ }
    applyTheme();
  }

  // ───────────────────────── data load ─────────────────────────
  async function loadCatalog() {
    $('pendingWrap').classList.add('hidden');
    $('errorWrap').classList.add('hidden');
    $('updatedBadge').textContent = 'Загрузка…';

    try {
      const res = await fetch(`data/catalog.json?ts=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.catalog = data;

      if (!data || data.status !== 'ready' || !Array.isArray(data.subjects) || data.subjects.length === 0) {
        showPending(data || {});
        return;
      }

      buildIndex(data);
      showMain();
      populateFilters();
      detectNew(data);
      restoreFromHash();
      syncControls();
      renderAll();
    } catch (err) {
      showError(err && err.message ? err.message : String(err));
    }
  }

  function showPending(data) {
    $('mainLayout').classList.add('hidden');
    $('errorWrap').classList.add('hidden');
    $('pendingWrap').classList.remove('hidden');
    $('updatedBadge').textContent = 'Ожидает первого сбора';
    $('updatedBadge').title = 'Каталог ещё не собран';
    if (data.message) $('pendingMessage').textContent = data.message;
  }

  function showError(message) {
    $('mainLayout').classList.add('hidden');
    $('pendingWrap').classList.add('hidden');
    $('errorWrap').classList.remove('hidden');
    $('updatedBadge').textContent = 'Ошибка загрузки';
    $('errorMessage').textContent = `Не удалось загрузить data/catalog.json (${message}). Проверьте подключение и попробуйте ещё раз.`;
  }

  function showMain() {
    $('pendingWrap').classList.add('hidden');
    $('errorWrap').classList.add('hidden');
    $('mainLayout').classList.remove('hidden');
    const badge = $('updatedBadge');
    badge.textContent = `Обновлён ${formatDate(state.catalog.generated_at)}`;
    badge.title = `Структура собрана ${formatDate(state.catalog.generated_at)}; источник: ${state.catalog.source || 'ust.kz/qmg'}`;
  }

  function buildIndex(data) {
    state.docs = [];
    state.docByKey = new Map();
    state.subjectsById = new Map();

    data.subjects.forEach((subject, idx) => {
      const sid = String(subject.id ?? `subject-${idx}`);
      subject._key = sid;
      state.subjectsById.set(sid, subject);
      (subject.docs || []).forEach((doc) => {
        const key = String(doc.id);
        const enriched = Object.assign({}, doc, {
          _key: key,
          _subjectId: sid,
          _subjectName: subject.name,
          _subjectUrl: subject.url,
        });
        state.docs.push(enriched);
        state.docByKey.set(key, enriched);
      });
    });

    // чистим выбор от исчезнувших документов
    let changed = false;
    for (const key of [...state.selected]) {
      if (!state.docByKey.has(key)) { state.selected.delete(key); changed = true; }
    }
    if (changed) saveSet(LS.selected, state.selected);
  }

  function populateFilters() {
    const stats = state.catalog.stats || {};
    const gradeSelect = $('gradeFilter');
    const grades = Object.keys(stats.grades || {}).sort((a, b) => gradeSortValue(a) - gradeSortValue(b));
    gradeSelect.innerHTML = '<option value="">Все классы</option>' + grades.map((g) =>
      `<option value="${escapeHtml(g)}">${escapeHtml(g)} (${nf.format(stats.grades[g])})</option>`
    ).join('');

    const quarterSelect = $('quarterFilter');
    const quarters = Object.keys(stats.quarters || {}).filter((q) => /^\d+$/.test(q)).sort((a, b) => Number(a) - Number(b));
    quarterSelect.innerHTML = '<option value="">Все четверти</option>' + quarters.map((q) =>
      `<option value="${escapeHtml(q)}">${escapeHtml(q)}-тоқсан (${nf.format(stats.quarters[q])})</option>`
    ).join('');

    const formatSelect = $('formatFilter');
    const formats = Object.keys(stats.formats || {});
    formatSelect.innerHTML = '<option value="">Все форматы</option>' + formats.map((f) =>
      `<option value="${escapeHtml(f)}">${escapeHtml(formatLabel(f))} (${nf.format(stats.formats[f])})</option>`
    ).join('');

    $('subjectCountBadge').textContent = nf.format(stats.subjects || state.catalog.subjects.length);
    $('delaySelect').value = String(state.delay);
    if (!$('delaySelect').value) $('delaySelect').value = String(DEFAULT_DELAY);
  }

  function detectNew(data) {
    const catalogKey = data.generated_at || data.generated_date || '';
    let snapshot = null;
    try { snapshot = JSON.parse(localStorage.getItem(LS.snapshot) || 'null'); } catch { snapshot = null; }

    state.newIds = new Set();
    if (snapshot && snapshot.catalogKey && snapshot.catalogKey !== catalogKey && Array.isArray(snapshot.ids)) {
      const oldIds = new Set(snapshot.ids.map(String));
      state.docs.forEach((d) => { if (!oldIds.has(d._key)) state.newIds.add(d._key); });
    }
    try {
      localStorage.setItem(LS.snapshot, JSON.stringify({
        catalogKey,
        ids: state.docs.map((d) => d._key),
      }));
    } catch { /* ignore */ }

    const badge = $('newCountBadge');
    badge.textContent = nf.format(state.newIds.size);
    badge.classList.toggle('hidden', state.newIds.size === 0);
  }

  // ───────────────────────── URL hash state ─────────────────────────
  function restoreFromHash() {
    const raw = location.hash.replace(/^#/, '');
    if (!raw) return;
    const p = new URLSearchParams(raw);
    if (![...p.keys()].length) return;

    const subject = p.get('subject') || 'all';
    state.subjectId = subject === 'all' || state.subjectsById.has(subject) ? subject : 'all';
    state.grade = p.get('grade') || '';
    state.quarter = p.get('quarter') || '';
    state.format = p.get('format') || '';
    state.query = p.get('q') || '';
    state.favOnly = p.get('fav') === '1';
    state.newOnly = p.get('new') === '1';
    state.hideDownloaded = p.get('hide') === '1';
    state.sort = ['structure', 'title', 'newest'].includes(p.get('sort')) ? p.get('sort') : 'structure';

    if (!$('gradeFilter').querySelector(`option[value="${CSS.escape(state.grade)}"]`)) state.grade = '';
    if (!$('quarterFilter').querySelector(`option[value="${CSS.escape(state.quarter)}"]`)) state.quarter = '';
    if (!$('formatFilter').querySelector(`option[value="${CSS.escape(state.format)}"]`)) state.format = '';
  }

  function syncControls() {
    $('searchInput').value = state.query;
    $('gradeFilter').value = state.grade;
    $('quarterFilter').value = state.quarter;
    $('formatFilter').value = state.format;
    $('favOnly').checked = state.favOnly;
    $('newOnly').checked = state.newOnly;
    $('hideDownloaded').checked = state.hideDownloaded;
    $('sortSelect').value = state.sort;
    $('clearSearchBtn').classList.toggle('hidden', !state.query);
  }

  function updateHash() {
    const p = new URLSearchParams();
    if (state.subjectId !== 'all') p.set('subject', state.subjectId);
    if (state.grade) p.set('grade', state.grade);
    if (state.quarter) p.set('quarter', state.quarter);
    if (state.format) p.set('format', state.format);
    if (state.query.trim()) p.set('q', state.query.trim());
    if (state.favOnly) p.set('fav', '1');
    if (state.newOnly) p.set('new', '1');
    if (state.hideDownloaded) p.set('hide', '1');
    if (state.sort !== 'structure') p.set('sort', state.sort);
    const qs = p.toString();
    const base = location.pathname + location.search;
    try { history.replaceState(null, '', qs ? `${base}#${qs}` : base); } catch { /* ignore */ }
  }

  function resetFilters() {
    state.subjectId = 'all';
    state.grade = '';
    state.quarter = '';
    state.format = '';
    state.query = '';
    state.favOnly = false;
    state.newOnly = false;
    state.hideDownloaded = false;
    state.sort = 'structure';
    syncControls();
    renderAll();
  }

  // ───────────────────────── filtering / grouping ─────────────────────────
  function getFilteredDocs() {
    const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return state.docs.filter((d) => {
      if (state.subjectId !== 'all' && d._subjectId !== state.subjectId) return false;
      if (state.grade && d.grade !== state.grade) return false;
      if (state.quarter && String(d.quarter) !== state.quarter) return false;
      if (state.format && d.format !== state.format) return false;
      if (state.favOnly && !state.favorites.has(d._key)) return false;
      if (state.newOnly && !state.newIds.has(d._key)) return false;
      if (state.hideDownloaded && state.downloaded[d._key]) return false;
      if (terms.length) {
        const blob = `${d.title} ${d.name} ${d._subjectName} ${d.grade} ${d.quarter}-тоқсан ${d.format} ${d.path}`.toLowerCase();
        if (!terms.every((t) => blob.includes(t))) return false;
      }
      return true;
    });
  }

  function sortDocs(list) {
    if (state.sort === 'title') {
      return list.slice().sort((a, b) => String(a.title).localeCompare(String(b.title), 'ru'));
    }
    if (state.sort === 'newest') {
      return list.slice().sort((a, b) => {
        const na = Number(a.id), nb = Number(b.id);
        if (Number.isFinite(na) && Number.isFinite(nb)) return nb - na;
        return String(b.id).localeCompare(String(a.id));
      });
    }
    return list;
  }

  // ───────────────────────── rendering ─────────────────────────
  function renderAll() {
    const visible = getFilteredDocs();
    state.visible = visible;
    renderSubjectNav();
    renderStats(visible);
    renderCatalog(visible);
    updateCounts(visible);
    updateHash();
  }

  function renderSubjectNav() {
    const nav = $('subjectNav');
    const needle = state.subjectSearch.trim().toLowerCase();
    const totalDocs = state.catalog.stats ? state.catalog.stats.docs : state.docs.length;
    let html = `<button type="button" class="subject-item ${state.subjectId === 'all' ? 'active' : ''}" data-subject-id="all">
      <span class="s-name">Все предметы</span><span class="s-count">${nf.format(totalDocs)}</span></button>`;

    let shown = 0;
    for (const subject of state.catalog.subjects) {
      if (needle && !subject.name.toLowerCase().includes(needle)) continue;
      shown += 1;
      const sid = subject._key;
      html += `<button type="button" class="subject-item ${state.subjectId === sid ? 'active' : ''}" data-subject-id="${escapeHtml(sid)}" title="${escapeHtml(subject.name)}">
        <span class="s-name">${escapeHtml(subject.name)}</span><span class="s-count">${nf.format(subject.total)}</span></button>`;
    }
    if (!shown) html += '<div class="subject-empty">Предметы не найдены</div>';
    nav.innerHTML = html;
  }

  function renderStats(visible) {
    const stats = state.catalog.stats || {};
    const formats = stats.formats || {};
    const downloadedCount = countDownloaded();
    const cards = [
      { label: 'Предметов', value: nf.format(stats.subjects || state.catalog.subjects.length), sub: 'в структуре ust.kz/qmg' },
      { label: 'Документов', value: nf.format(stats.docs || state.docs.length), sub: `найдено сейчас: ${nf.format(visible.length)}` },
      { label: 'Форматы', value: nf.format(Object.keys(formats).length), sub: `${nf.format(formats.docx || 0)} DOCX · ${nf.format(formats.pptx || 0)} PPTX` },
      { label: 'Скачано', value: nf.format(downloadedCount), sub: `выбрано: ${nf.format(state.selected.size)}` },
    ];
    $('stats').innerHTML = cards.map((c) => `
      <div class="stat-card">
        <div class="stat-label">${escapeHtml(c.label)}</div>
        <div class="stat-value">${escapeHtml(c.value)}</div>
        <div class="stat-sub">${escapeHtml(c.sub)}</div>
      </div>`).join('');
  }

  function countDownloaded() {
    let n = 0;
    for (const key of Object.keys(state.downloaded)) {
      if (state.docByKey.has(key)) n += 1;
    }
    return n;
  }

  function renderCatalog(visible) {
    const catalogEl = $('catalog');
    const emptyEl = $('emptyState');

    if (!visible.length) {
      catalogEl.innerHTML = '';
      emptyEl.classList.remove('hidden');
      return;
    }
    emptyEl.classList.add('hidden');

    // subject → grade → quarter → docs
    const grouped = new Map();
    for (const d of visible) {
      if (!grouped.has(d._subjectId)) grouped.set(d._subjectId, new Map());
      const grades = grouped.get(d._subjectId);
      const gradeKey = d.grade || 'Без класса';
      if (!grades.has(gradeKey)) grades.set(gradeKey, new Map());
      const quarters = grades.get(gradeKey);
      const qKey = d.quarter === null || d.quarter === undefined || d.quarter === '' ? 'none' : String(d.quarter);
      if (!quarters.has(qKey)) quarters.set(qKey, []);
      quarters.get(qKey).push(d);
    }

    let html = '';
    for (const subject of state.catalog.subjects) {
      const grades = grouped.get(subject._key);
      if (!grades) continue;

      const gradeKeys = [...grades.keys()].sort((a, b) => {
        const da = grades.get(a).values().next().value;
        const db = grades.get(b).values().next().value;
        return gradeSortValue(a, da) - gradeSortValue(b, db) || String(a).localeCompare(String(b), 'ru');
      });

      let subjectCount = 0;
      const quarterSet = new Set();
      let gradesHtml = '';
      for (const gradeKey of gradeKeys) {
        const quarters = grades.get(gradeKey);
        const qKeys = [...quarters.keys()].sort((a, b) => {
          if (a === 'none') return 1;
          if (b === 'none') return -1;
          return Number(a) - Number(b);
        });
        let gradeCount = 0;
        let quartersHtml = '';
        for (const qKey of qKeys) {
          const docs = sortDocs(quarters.get(qKey));
          gradeCount += docs.length;
          subjectCount += docs.length;
          quarterSet.add(qKey);
          const qTitle = qKey === 'none' ? 'Четверть не указана' : `${qKey}-тоқсан`;
          quartersHtml += `<div class="quarter-block">
            <div class="quarter-title"><span>${escapeHtml(qTitle)}</span><span class="quarter-count">${nf.format(docs.length)} ${plural(docs.length, ['файл', 'файла', 'файлов'])}</span></div>
            ${docs.map(docRowHtml).join('')}
          </div>`;
        }
        gradesHtml += `<details class="grade-group" ${state.collapsed ? '' : 'open'}>
          <summary class="grade-summary">
            <span>${escapeHtml(gradeKey)}</span>
            <span class="grade-count">${nf.format(gradeCount)} ${plural(gradeCount, ['файл', 'файла', 'файлов'])}</span>
          </summary>
          <div class="grade-body">${quartersHtml}</div>
        </details>`;
      }

      const initial = (subject.name || '?').trim().charAt(0).toUpperCase() || '?';
      const subLine = `Классов: ${gradeKeys.length} · Четвертей: ${quarterSet.size}${subject.grades_text ? ` · ${subject.grades_text}` : ''}`;
      html += `<section class="subject-block" id="subject-${escapeHtml(subject._key)}">
        <div class="subject-head">
          <div class="subject-avatar" aria-hidden="true">${escapeHtml(initial)}</div>
          <div class="subject-title-wrap">
            <h2 class="subject-title">${escapeHtml(subject.name)}</h2>
            <div class="subject-sub">${escapeHtml(subLine)}</div>
          </div>
          <div class="subject-head-right">
            <span class="subject-total">${nf.format(subjectCount)} ${plural(subjectCount, ['файл', 'файла', 'файлов'])}</span>
            ${subject.url ? `<a class="subject-link" href="${escapeHtml(subject.url)}" target="_blank" rel="noopener" title="Открыть страницу предмета на ust.kz">Страница ↗</a>` : ''}
          </div>
        </div>
        ${gradesHtml}
      </section>`;
    }

    catalogEl.innerHTML = html;
    $('toggleAllGroupsBtn').textContent = state.collapsed ? 'Развернуть всё' : 'Свернуть всё';
  }

  function docRowHtml(d) {
    const key = d._key;
    const selected = state.selected.has(key);
    const fav = state.favorites.has(key);
    const downloaded = Boolean(state.downloaded[key]);
    const isNew = state.newIds.has(key);
    const fmt = String(d.format || 'other').toLowerCase();
    const badges = [];
    if (isNew) badges.push('<span class="badge-new">новый</span>');
    if (downloaded) badges.push('<span class="badge-done">скачан</span>');
    return `<div class="doc-row${selected ? ' selected' : ''}${downloaded ? ' downloaded' : ''}" data-doc-key="${escapeHtml(key)}">
      <input class="doc-check" type="checkbox" data-action="select" ${selected ? 'checked' : ''} aria-label="Выбрать: ${escapeHtml(d.title)}">
      <span class="fmt fmt-${escapeHtml(fmt)}">${escapeHtml(formatLabel(d.format))}</span>
      <div class="doc-main">
        <div class="doc-title">${escapeHtml(d.title)}<span class="doc-badges">${badges.join('')}</span></div>
        <div class="doc-meta" title="${escapeHtml(d.name)}">${escapeHtml(d.name)}</div>
      </div>
      <div class="doc-actions">
        <button class="doc-btn fav${fav ? ' active' : ''}" type="button" data-action="fav" title="${fav ? 'Убрать из избранного' : 'В избранное'}" aria-label="${fav ? 'Убрать из избранного' : 'В избранное'}">${fav ? '★' : '☆'}</button>
        <button class="doc-btn" type="button" data-action="copy" title="Копировать прямую ссылку" aria-label="Копировать прямую ссылку">⧉</button>
        <a class="doc-btn dl" href="${escapeHtml(d.file_url)}" download="${escapeHtml(d.name)}" data-action="download" title="Скачать файл напрямую с ust.kz">⬇ Скачать</a>
      </div>
    </div>`;
  }

  function updateCounts(visible) {
    const list = visible || state.visible;
    $('foundCount').textContent = nf.format(list.length);
    $('selectedCount').textContent = nf.format(state.selected.size);
    $('downloadedCount').textContent = nf.format(countDownloaded());
    updateActionButtons(list);
  }

  function updateActionButtons(visible) {
    const list = visible || state.visible;
    const selCount = state.selected.size;
    const queueRunning = state.queue.running;
    $('downloadSelectedBtn').disabled = selCount === 0 || queueRunning;
    $('downloadFilteredBtn').disabled = list.length === 0 || queueRunning;
    $('clearSelectedBtn').disabled = selCount === 0;
    $('selectFilteredBtn').disabled = list.length === 0;
    $('exportLinksBtn').disabled = (selCount === 0 && list.length === 0) || queueRunning;
    $('delaySelect').disabled = queueRunning;
  }

  // ───────────────────────── selection / favorites / download mark ─────────────────────────
  function setSelection(key, checked) {
    if (checked) state.selected.add(key); else state.selected.delete(key);
    saveSet(LS.selected, state.selected);
    const row = document.querySelector(`.doc-row[data-doc-key="${CSS.escape(key)}"]`);
    if (row) {
      row.classList.toggle('selected', checked);
      const cb = row.querySelector('.doc-check');
      if (cb) cb.checked = checked;
    }
    $('selectedCount').textContent = nf.format(state.selected.size);
    const cardSub = $('stats').querySelectorAll('.stat-card')[3]?.querySelector('.stat-sub');
    if (cardSub) cardSub.textContent = `выбрано: ${nf.format(state.selected.size)}`;
    updateActionButtons();
  }

  function toggleSelectAllFiltered() {
    if (!state.visible.length) return;
    state.visible.forEach((d) => state.selected.add(d._key));
    saveSet(LS.selected, state.selected);
    renderCatalog(state.visible);
    updateCounts(state.visible);
    toast(`Выбрано файлов: ${nf.format(state.selected.size)}`);
  }

  function clearSelection() {
    state.selected.clear();
    saveSet(LS.selected, state.selected);
    renderCatalog(state.visible);
    updateCounts(state.visible);
  }

  function toggleFavorite(key) {
    const included = state.favorites.has(key);
    if (included) state.favorites.delete(key); else state.favorites.add(key);
    saveSet(LS.favorites, state.favorites);
    const row = document.querySelector(`.doc-row[data-doc-key="${CSS.escape(key)}"]`);
    const btn = row && row.querySelector('[data-action="fav"]');
    if (btn) {
      btn.classList.toggle('active', !included);
      btn.textContent = included ? '☆' : '★';
      btn.title = included ? 'В избранное' : 'Убрать из избранного';
      btn.setAttribute('aria-label', btn.title);
    }
    if (state.favOnly && included) renderAll();
  }

  function markDownloaded(key) {
    if (!key || state.downloaded[key]) return;
    state.downloaded[key] = new Date().toISOString();
    saveObject(LS.downloaded, state.downloaded);
    const row = document.querySelector(`.doc-row[data-doc-key="${CSS.escape(key)}"]`);
    if (row) {
      row.classList.add('downloaded');
      const badges = row.querySelector('.doc-badges');
      if (badges && !badges.querySelector('.badge-done')) {
        const b = document.createElement('span');
        b.className = 'badge-done';
        b.textContent = 'скачан';
        badges.appendChild(b);
      }
    }
    $('downloadedCount').textContent = nf.format(countDownloaded());
    const card = $('stats').querySelectorAll('.stat-card')[3];
    if (card) {
      const val = card.querySelector('.stat-value');
      if (val) val.textContent = nf.format(countDownloaded());
    }
  }

  // ───────────────────────── queue ─────────────────────────
  function triggerDownload(item) {
    const a = document.createElement('a');
    a.href = item.file_url;
    a.download = item.name || '';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
  }

  function startQueue(docs) {
    if (state.queue.running) { toast('Очередь уже запущена'); return; }
    if (!docs.length) { toast('Нет файлов для скачивания'); return; }
    state.queue = {
      items: docs.map((d) => ({ key: d._key, title: d.title, name: d.name, file_url: d.file_url })),
      index: 0,
      total: docs.length,
      running: true,
      paused: false,
      cancelled: false,
      waitLeft: 0,
    };
    const dock = $('queueDock');
    dock.classList.remove('hidden');
    $('queuePauseBtn').disabled = false;
    $('queuePauseBtn').textContent = 'Пауза';
    $('queueCancelBtn').textContent = 'Остановить';
    $('queueCancelBtn').disabled = false;
    updateQueueUI();
    updateActionButtons();
    runQueue();
  }

  async function runQueue() {
    const q = state.queue;
    while (q.index < q.items.length && !q.cancelled) {
      while (q.paused && !q.cancelled) await sleep(150);
      if (q.cancelled) break;

      const item = q.items[q.index];
      triggerDownload(item);
      markDownloaded(item.key);
      q.index += 1;
      updateQueueUI();

      if (q.index < q.items.length) {
        q.waitLeft = state.delay + Math.floor(Math.random() * 350);
        while (q.waitLeft > 0 && !q.cancelled) {
          if (q.paused) { await sleep(150); continue; }
          const step = Math.min(200, q.waitLeft);
          await sleep(step);
          q.waitLeft -= step;
          updateQueueUI();
        }
      }
      await sleep(80);
    }

    if (q.cancelled) finishQueue('stopped');
    else finishQueue('done');
  }

  function updateQueueUI() {
    const q = state.queue;
    $('queueCounter').textContent = `${nf.format(Math.min(q.index, q.total))} / ${nf.format(q.total)}`;
    const pct = q.total ? Math.round((q.index / q.total) * 100) : 0;
    $('queueProgressBar').style.width = `${pct}%`;

    const currentEl = $('queueCurrent');
    const hintEl = $('queueHint');

    if (q.running) {
      if (q.index < q.total) {
        currentEl.textContent = `Сейчас: ${q.items[q.index].title}`;
      } else {
        currentEl.textContent = 'Все файлы запущены';
      }
      if (q.paused) {
        hintEl.textContent = 'Пауза — нажмите «Продолжить»';
      } else if (q.index < q.total) {
        if (q.waitLeft > 0) {
          hintEl.textContent = `Следующий файл через ${(q.waitLeft / 1000).toFixed(1)} с…`;
        } else {
          hintEl.textContent = 'Запускаю следующий файл…';
        }
      } else {
        hintEl.textContent = 'Завершаю…';
      }
    }
  }

  function finishQueue(reason) {
    const q = state.queue;
    q.running = false;
    q.paused = false;
    $('queuePauseBtn').disabled = true;
    $('queuePauseBtn').textContent = 'Пауза';
    $('queueCancelBtn').disabled = false;
    $('queueCancelBtn').textContent = 'Закрыть';
    $('queueCurrent').textContent = reason === 'done' ? 'Очередь завершена' : 'Очередь остановлена';
    $('queueHint').textContent = `Запущено файлов: ${nf.format(q.index)} из ${nf.format(q.total)}. Проверьте папку загрузок браузера.`;
    updateActionButtons();
  }

  function toggleQueuePause() {
    const q = state.queue;
    if (!q.running) return;
    q.paused = !q.paused;
    $('queuePauseBtn').textContent = q.paused ? 'Продолжить' : 'Пауза';
    updateQueueUI();
  }

  function stopOrCloseQueue() {
    const q = state.queue;
    if (q.running) {
      q.cancelled = true;
      q.paused = false;
    } else {
      $('queueDock').classList.add('hidden');
      q.items = [];
      q.total = 0;
      q.index = 0;
    }
  }

  async function requestBatch(docs, opts = {}) {
    if (state.queue.running) { toast('Дождитесь окончания текущей очереди или остановите её'); return; }
    if (!docs.length) { toast('Нет файлов для скачивания'); return; }
    if (opts.confirm) {
      const sec = (state.delay / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
      const total = docs.length;
      const ok = await confirmModal({
        title: opts.title || 'Пакетная загрузка',
        text: `Будет запущено ${nf.format(total)} ${plural(total, ['файл', 'файла', 'файлов'])} по одному с паузой ${sec} с.\n\nФайлы скачиваются браузером напрямую с ust.kz. Если браузер спросит разрешение на несколько загрузок — разрешите. Не закрывайте вкладку до завершения очереди.`,
        okText: 'Запустить',
      });
      if (!ok) return;
    }
    startQueue(docs);
  }

  // ───────────────────────── modal ─────────────────────────
  function confirmModal({ title, text, okText = 'Продолжить' }) {
    return new Promise((resolve) => {
      modalResolver = resolve;
      $('modalTitle').textContent = title;
      $('modalText').textContent = text;
      $('modalOkBtn').textContent = okText;
      $('modalCancelBtn').textContent = 'Отмена';
      $('modal').classList.remove('hidden');
    });
  }
  function closeModal(ok) {
    $('modal').classList.add('hidden');
    if (modalResolver) {
      const resolve = modalResolver;
      modalResolver = null;
      resolve(ok);
    }
  }

  // ───────────────────────── export links ─────────────────────────
  function exportLinks() {
    const selectedDocs = state.docs.filter((d) => state.selected.has(d._key));
    const docs = selectedDocs.length ? selectedDocs : state.visible;
    if (!docs.length) { toast('Нечего экспортировать'); return; }
    const text = docs.map((d) => d.file_url).join('\n') + '\n';
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(new Date());
    a.download = `ust-kz-links-${date}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast(`Сохранено ссылок: ${nf.format(docs.length)}`);
  }

  // ───────────────────────── events ─────────────────────────
  function bindEvents() {
    $('themeBtn').addEventListener('click', toggleTheme);
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        const saved = localStorage.getItem(LS.theme) || 'auto';
        if (saved === 'auto') applyTheme();
      });
    }

    $('retryBtn').addEventListener('click', loadCatalog);
    $('brandLink').addEventListener('click', (e) => {
      e.preventDefault();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // sidebar
    $('subjectNav').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-subject-id]');
      if (!btn) return;
      state.subjectId = btn.dataset.subjectId;
      renderAll();
      if (window.innerWidth <= 880) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });
    $('subjectSearch').addEventListener('input', (e) => {
      state.subjectSearch = e.target.value;
      renderSubjectNav();
    });

    // search
    $('searchInput').addEventListener('input', (e) => {
      const value = e.target.value;
      $('clearSearchBtn').classList.toggle('hidden', !value);
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.query = value;
        renderAll();
      }, 150);
    });
    $('clearSearchBtn').addEventListener('click', () => {
      $('searchInput').value = '';
      state.query = '';
      $('clearSearchBtn').classList.add('hidden');
      renderAll();
      $('searchInput').focus();
    });

    // filters
    $('gradeFilter').addEventListener('change', (e) => { state.grade = e.target.value; renderAll(); });
    $('quarterFilter').addEventListener('change', (e) => { state.quarter = e.target.value; renderAll(); });
    $('formatFilter').addEventListener('change', (e) => { state.format = e.target.value; renderAll(); });
    $('sortSelect').addEventListener('change', (e) => { state.sort = e.target.value; renderAll(); });
    $('favOnly').addEventListener('change', (e) => { state.favOnly = e.target.checked; renderAll(); });
    $('newOnly').addEventListener('change', (e) => { state.newOnly = e.target.checked; renderAll(); });
    $('hideDownloaded').addEventListener('change', (e) => { state.hideDownloaded = e.target.checked; renderAll(); });
    $('resetFiltersBtn').addEventListener('click', resetFilters);
    $('emptyResetBtn').addEventListener('click', resetFilters);

    // toolbar
    $('copyViewBtn').addEventListener('click', () => copyText(location.href, 'Ссылка на выборку скопирована'));
    $('selectFilteredBtn').addEventListener('click', toggleSelectAllFiltered);
    $('clearSelectedBtn').addEventListener('click', clearSelection);
    $('downloadSelectedBtn').addEventListener('click', () => {
      const docs = state.docs.filter((d) => state.selected.has(d._key));
      requestBatch(docs, { confirm: docs.length > 10, title: 'Скачать выбранные файлы' });
    });
    $('downloadFilteredBtn').addEventListener('click', () => {
      requestBatch(state.visible, { confirm: true, title: 'Скачать все найденные файлы' });
    });
    $('exportLinksBtn').addEventListener('click', exportLinks);
    $('toggleAllGroupsBtn').addEventListener('click', () => {
      state.collapsed = !state.collapsed;
      document.querySelectorAll('#catalog details.grade-group').forEach((el) => { el.open = !state.collapsed; });
      $('toggleAllGroupsBtn').textContent = state.collapsed ? 'Развернуть всё' : 'Свернуть всё';
    });
    $('delaySelect').addEventListener('change', (e) => {
      state.delay = clampDelay(parseInt(e.target.value, 10));
      try { localStorage.setItem(LS.delay, String(state.delay)); } catch { /* ignore */ }
    });

    // catalog delegation
    $('catalog').addEventListener('change', (e) => {
      if (e.target.matches('input.doc-check')) {
        const row = e.target.closest('.doc-row');
        if (row) setSelection(row.dataset.docKey, e.target.checked);
      }
    });
    $('catalog').addEventListener('click', (e) => {
      const row = e.target.closest('.doc-row');
      if (!row) return;
      const key = row.dataset.docKey;
      const doc = state.docByKey.get(key);
      const actionEl = e.target.closest('[data-action]');
      if (actionEl) {
        const action = actionEl.dataset.action;
        if (action === 'fav') { e.preventDefault(); toggleFavorite(key); return; }
        if (action === 'copy') {
          e.preventDefault();
          if (doc) copyText(doc.file_url, 'Прямая ссылка скопирована');
          return;
        }
        if (action === 'download') {
          markDownloaded(key);
          return; // даём браузеру скачать файл напрямую
        }
      }
      if (e.target.closest('a, button, input, label')) return;
      setSelection(key, !state.selected.has(key));
    });

    // queue
    $('queuePauseBtn').addEventListener('click', toggleQueuePause);
    $('queueCancelBtn').addEventListener('click', stopOrCloseQueue);

    // modal
    $('modalOkBtn').addEventListener('click', () => closeModal(true));
    $('modalCancelBtn').addEventListener('click', () => closeModal(false));
    $('modal').querySelector('[data-modal-close]').addEventListener('click', () => closeModal(false));

    // keyboard
    document.addEventListener('keydown', (e) => {
      const modalOpen = !$('modal').classList.contains('hidden');
      if (e.key === 'Escape') {
        if (modalOpen) { closeModal(false); return; }
        if (document.activeElement === $('searchInput') && $('searchInput').value) {
          $('clearSearchBtn').click();
        }
        return;
      }
      const tag = (e.target.tagName || '').toLowerCase();
      const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
      if (e.key === '/' && !typing && !modalOpen) {
        e.preventDefault();
        $('searchInput').focus();
        $('searchInput').select();
      }
    });
  }

  // ───────────────────────── boot ─────────────────────────
  applyTheme();
  bindEvents();
  loadCatalog();
})();
