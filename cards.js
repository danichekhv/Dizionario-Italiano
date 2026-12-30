// ── Le Carte: колоды, карточки и интервальные повторения ─────────────────────
// Данные живут в Supabase (таблицы decks / notes / cards), поэтому прогресс общий
// на всех устройствах. Одна заметка (слово) порождает две карточки: с итальянской
// и с русской лицевой стороной; оборот у обеих одинаковый.
(function () {
  const DAY = 86400000, MIN = 60000;
  const LEARN_STEPS = [1, 10];     // минуты: шаги заучивания новой карточки
  const RELEARN_STEPS = [10];      // минуты: после ошибки на выученной карточке
  const GRADUATE_DAYS = 1, EASY_DAYS = 4, LEARN_AHEAD_MIN = 20;
  const NEW_PER_DAY_KEY = 'dizionario_cards_new_per_day';

  const S = {
    decks: [], notes: [], cards: [],
    view: 'decks', deckId: null, tagFilter: '', folder: null,
    queue: [], current: null, revealed: false, undo: null,
    loaded: false, missingTables: false,
    build: null, browseSelected: new Set(), browseQuery: '',
    drill: null, reviews: [], reviewsMissing: false, shownAt: 0, statsDeckId: null, hasAlt: true, hasSource: false, hasLang: false
  };

  // ── Supabase REST ────────────────────────────────────────────────────────────
  let _localMutSeq = 0, _cacheSaveTimer = 0, _loadInflight = null, _syncedOnce = false;
  function markDirty() {
    _localMutSeq++;
    if (typeof clearTimeout === 'function') clearTimeout(_cacheSaveTimer);
    if (typeof setTimeout === 'function') _cacheSaveTimer = setTimeout(() => { saveCache(); }, 250);
  }
  async function sbRaw(path, opts = {}) {
    const method = opts.method || 'GET';
    if (window.Auth && Auth.user && Auth.user() && Auth.ensureFresh) await Auth.ensureFresh();
    const headers = { ...SB_H, ...(opts.headers || {}) };
    if ((method === 'POST' || method === 'PATCH') && !headers['Prefer']) headers['Prefer'] = 'return=representation';
    if (method !== 'GET') markDirty();
    const res = await fetch(`${SB_URL}/rest/v1/${path}`, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    if (res.status === 401 && !opts._retried && window.Auth && Auth.user && Auth.user() && Auth.forceRefresh) {
      await Auth.forceRefresh();
      return sbRaw(path, { ...opts, _retried: true });
    }
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) {}
    if (!res.ok) {
      const err = new Error((data && (data.message || data.hint)) || `HTTP ${res.status}`);
      err.code = data && data.code; err.status = res.status; throw err;
    }
    return { data, headers: res.headers };
  }
  async function sb(path, opts = {}) { return (await sbRaw(path, opts)).data; }
  // Supabase по умолчанию отдаёт не больше 1000 строк за запрос. На первой странице просим
  // count=exact, чтобы сразу узнать общее число строк и загрузить остальные страницы параллельно.
  const SB_PAGE = 1000;
  async function sbAll(path) {
    const sep = path.includes('?') ? '&' : '?';
    const first = await sbRaw(`${path}${sep}limit=${SB_PAGE}&offset=0`, { headers: { Prefer: 'count=exact' } });
    const rows0 = first.data || [];
    if (rows0.length < SB_PAGE) return rows0;
    const range = first.headers && typeof first.headers.get === 'function' ? first.headers.get('content-range') : '';
    const m = range && range.match(/\/(\d+)$/);
    const total = m ? parseInt(m[1], 10) : 0;
    if (total > SB_PAGE) {
      const offsets = [];
      for (let off = SB_PAGE; off < total; off += SB_PAGE) offsets.push(off);
      const rest = await Promise.all(offsets.map(off => sb(`${path}${sep}limit=${SB_PAGE}&offset=${off}`)));
      return rows0.concat(...rest.map(r => r || []));
    }
    const all = rows0.slice();
    for (let offset = SB_PAGE; ; offset += SB_PAGE) {
      const rows = await sb(`${path}${sep}limit=${SB_PAGE}&offset=${offset}`);
      all.push(...(rows || []));
      if (!rows || rows.length < SB_PAGE) return all;
    }
  }
  const isMissingTable = e => e && (e.code === 'PGRST205' || e.code === '42P01' || /Could not find the table|does not exist/i.test(e.message || ''));

  // ── Локальный снимок в IndexedDB: мгновенное открытие колод до ответа сети ───
  const IDB_NAME = 'dizionario_cards_cache', IDB_STORE = 'snapshots';
  function currentUserId() {
    if (window.Auth && Auth.user && Auth.user()) return Auth.user().id;
    try { const s = JSON.parse(localStorage.getItem('dizionario_session') || 'null'); return s && s.user && s.user.id || null; } catch (e) { return null; }
  }
  function openIdb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise(resolve => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) { resolve(null); }
    });
  }
  async function readCache(uid) {
    if (!uid) return null;
    const db = await openIdb(); if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(uid);
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); resolve(null); };
      } catch (e) { try { db.close(); } catch (_) {} resolve(null); }
    });
  }
  async function saveCache() {
    const uid = currentUserId();
    if (!uid || !S.loaded || S.missingTables) return;
    const db = await openIdb(); if (!db) return;
    const snap = {
      uid, savedAt: Date.now(),
      decks: S.decks, notes: S.notes, cards: S.cards, reviews: S.reviews,
      hasAlt: S.hasAlt, hasLang: S.hasLang, hasSource: S.hasSource, reviewsMissing: S.reviewsMissing
    };
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(snap, uid);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); resolve(); };
      } catch (e) { try { db.close(); } catch (_) {} resolve(); }
    });
  }
  async function clearCache() {
    const db = await openIdb(); if (!db) return;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); resolve(); };
      } catch (e) { try { db.close(); } catch (_) {} resolve(); }
    });
  }
  let _hydratePromise = null;
  function hydrateFromCache() {
    if (S.loaded) return Promise.resolve(true);
    if (_hydratePromise) return _hydratePromise;
    const uid = currentUserId();
    if (!uid) return Promise.resolve(false);
    _hydratePromise = readCache(uid).then(snap => {
      if (!snap || snap.uid !== currentUserId() || S.loaded) return S.loaded;
      S.decks = snap.decks || [];
      S.notes = snap.notes || [];
      S.cards = (snap.cards || []).map(normalizeCard);
      S.reviews = (snap.reviews || []).map(r => ({ ...r, atMs: r.atMs || Date.parse(r.reviewed_at) || 0 }));
      S.hasAlt = snap.hasAlt !== undefined ? snap.hasAlt : true;
      S.hasLang = !!snap.hasLang;
      S.hasSource = !!snap.hasSource;
      S.reviewsMissing = !!snap.reviewsMissing;
      S.loaded = true;
      S.missingTables = false;
      if (_currentState === 'cards' && S.view !== 'study' && S.view !== 'drill') render();
      else if (_currentState === 'initial' && window.renderHome) renderHome();
      else if (_currentState === 'result' && window.updateDictDeckIndicator) updateDictDeckIndicator(currentDictWord);
      resumeSession();
      return true;
    }).catch(() => false).finally(() => { _hydratePromise = null; });
    return _hydratePromise;
  }

  // ── Слово карточки и его варианты ────────────────────────────────────────────
  // «imprenditore, uomo d'affari» — одно значение с синонимами, а не выражение. Главное слово
  // остаётся в word (по нему ищется статья, транскрипция и пропуск в примере), остальные — в alt.
  // Режем, только если каждый кусок короткий: у пословицы «Chi dorme, non piglia pesci» запятая
  // внутри самой фразы, и разваливать её нельзя.
  function splitWord(raw) {
    const s = cleanQuery(raw);
    const parts = s.split(/[,;/]/).map(x => x.trim()).filter(Boolean);
    if (parts.length < 2 || parts.some(p => p.split(/\s+/).length > 2)) return { word: s, alt: [] };
    return { word: parts[0], alt: parts.slice(1) };
  }
  // Строка «синонимы»: другие итальянские слова того же значения. clickable — кнопки в свои статьи
  // (в учёбе после ответа), иначе простой текст: в Карточках нажатие переворачивает карточку
  const altHtml = (n, clickable) => (n.alt || []).length ? `<div class="study-alt">синонимы: ${n.alt.map(a => clickable && inDict(n)
    ? `<button type="button" data-alt-w="${esc(a)}">${esc(a)}</button>` : esc(a)).join(', ')}</div>` : '';
  const wordVariants = n => [n.word, ...(n.alt || [])].map(w => String(w || '').trim()).filter(Boolean);
  // Колонки alt может ещё не быть: её добавляют разовым SQL. Молча выбросить синонимы нельзя —
  // человек их только что напечатал, пусть знает, почему они не сохранились
  const noteBody = o => {
    if (S.hasAlt) return o;
    const { alt, ...rest } = o;
    if ((alt || []).length) showToast('⚠ Синонимы не сохранятся: выполните SQL из настроек');
    return rest;
  };

  const SETUP_SQL = `-- Выполните один раз в Supabase: SQL Editor → New query → Run
create table if not exists decks (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  parent_id uuid references decks(id) on delete cascade,
  created_at timestamptz default now()
);
create table if not exists notes (
  id uuid primary key default gen_random_uuid(),
  deck_id uuid references decks(id) on delete cascade,
  word text not null,
  translation text default '',
  phonetic text default '',
  example text default '',
  meaning text default '',
  pos text default '',
  tags text[] default '{}',
  created_at timestamptz default now()
);
create table if not exists cards (
  id uuid primary key default gen_random_uuid(),
  note_id uuid references notes(id) on delete cascade,
  direction text not null check (direction in ('it','ru')),
  state text default 'new',
  step int default 0,
  due timestamptz default now(),
  interval_days real default 0,
  ease real default 2.5,
  reps int default 0,
  lapses int default 0,
  created_at timestamptz default now()
);
create index if not exists cards_note_idx on cards(note_id);
-- Одно направление одного слова может существовать только в одном экземпляре.
-- Если старая версия сайта уже создала копии, сначала запустите cleanup_card_duplicates.sql.
do $$
begin
  if exists (select 1 from cards group by note_id, direction having count(*) > 1 limit 1) then
    raise warning 'В cards есть дубликаты: уникальный индекс не создан. Сначала запустите cleanup_card_duplicates.sql';
  else
    create unique index if not exists cards_note_direction_uidx on cards(note_id, direction);
  end if;
end;
$$;
create index if not exists notes_deck_idx on notes(deck_id);
-- История ответов для статистики
create table if not exists reviews (
  id uuid primary key default gen_random_uuid(),
  card_id uuid references cards(id) on delete cascade,
  note_id uuid references notes(id) on delete cascade,
  deck_id uuid,
  rating int not null,
  prev_state text,
  new_state text,
  prev_interval real default 0,
  interval_days real default 0,
  took_ms int default 0,
  reviewed_at timestamptz default now()
);
create index if not exists reviews_at_idx on reviews(reviewed_at);
-- Откуда ответ: srs — обычное повторение, learn / test / flash / match — тренировка; applied — сдвинул ли он расписание
alter table reviews add column if not exists source text default 'srs';
alter table reviews add column if not exists applied boolean default false;`;

  async function loadAll(opts = {}) {
    if (_loadInflight && !opts.force) return _loadInflight;
    const background = !!opts.background;
    const startMut = _localMutSeq;
    const run = (async () => {
      try {
        const [decks, notes, cards] = await Promise.all([
          sbAll('decks?select=*&order=created_at,id'),
          sbAll('notes?select=*&order=created_at,id'),
          sbAll('cards?select=*&order=created_at,id')
        ]);
        // Если за время фоновой синхронизации пользователь уже ответил на карточку или что-то
        // изменил локально, не перезаписываем более свежее состояние
        if (background && _localMutSeq !== startMut) return;
        S.decks = decks || []; S.notes = notes || [];
        S.cards = (cards || []).map(normalizeCard);
        // Слова и карточки раньше записывались двумя независимыми запросами. Если второй
        // не проходил, слово оставалось без очереди и выглядело как полностью выученная колода.
        // Восстанавливаем только отсутствующие направления, существующий прогресс не меняем.
        try {
          const restored = await ensureCards();
          if (restored.length) showToast(`✓ Восстановлено ${restored.length} ${pluralRu(restored.length, 'карточку', 'карточки', 'карточек')}`);
        } catch (e) {
          console.error('cards repair:', e);
          showToast('⚠ Не удалось восстановить недостающие карточки: ' + e.message);
        }
        S.loaded = true; S.missingTables = false; _syncedOnce = true;
      } catch (e) {
        if (isMissingTable(e)) { S.missingTables = true; S.loaded = true; }
        else if (!background) { console.error('cards load:', e); showToast('⚠ Не удалось загрузить колоды: ' + e.message); }
        else { console.warn('cards background sync:', e); return; }
      }
      if (!S.missingTables) {
        if (S.notes.length) S.hasAlt = 'alt' in S.notes[0];
        else { try { await sb('notes?select=alt&limit=1'); S.hasAlt = true; } catch (e) { S.hasAlt = false; } }
        if (S.decks.length) S.hasLang = 'lang' in S.decks[0];
        else { try { await sb('decks?select=lang&limit=1'); S.hasLang = true; } catch (e) { S.hasLang = false; } }
      }
      if (_currentState === 'cards' && S.view !== 'study' && S.view !== 'drill') render();
      else if (_currentState === 'result' && window.updateDictDeckIndicator) updateDictDeckIndicator(currentDictWord);
      resumeSession();
      // История ответов отдельно: её таблица могла появиться позже остальных
      if (!S.missingTables) {
        try {
          const rv = await sbAll('reviews?select=*&order=reviewed_at,id');
          if (!background || _localMutSeq === startMut) {
            S.reviews = (rv || []).map(r => ({ ...r, atMs: Date.parse(r.reviewed_at) || 0 }));
            S.reviewsMissing = false;
            if (S.reviews.length) S.hasSource = 'source' in S.reviews[0] && 'applied' in S.reviews[0];
            else { try { await sb('reviews?select=source,applied&limit=1'); S.hasSource = true; } catch (e) { S.hasSource = false; } }
          }
        } catch (e) { if (isMissingTable(e)) S.reviewsMissing = true; else console.warn('reviews load:', e); }
      }
      await migrateAltOnce();
      await saveCache();
      if (_currentState === 'cards' && S.view !== 'study' && S.view !== 'drill') render();
      if (background && window.refreshHomeDue) refreshHomeDue();
    })();
    _loadInflight = run;
    run.finally(() => { if (_loadInflight === run) _loadInflight = null; });
    return run;
  }

  // Разовый перенос старых карточек: там, где синонимы записаны в само слово через запятую,
  // раскладываем их по колонкам. Иначе такая карточка ищется в словаре как выражение целиком,
  // и модель дописывает ей пример на несуществующую идиому.
  async function migrateAltOnce() {
    if (!S.hasAlt || S.missingTables) return;
    const stale = S.notes.filter(n => !(n.alt || []).length && splitWord(n.word).alt.length);
    if (!stale.length) return;
    let done = 0;
    for (const n of stale) {
      const { word, alt } = splitWord(n.word);
      try { await sb(`notes?id=eq.${n.id}`, { method: 'PATCH', body: { word, alt } }); n.word = word; n.alt = alt; done++; }
      catch (e) { console.warn('alt migrate:', e); break; }
    }
    if (!done) return;
    showToast(`Разложил ${done} ${pluralRu(done, 'карточку', 'карточки', 'карточек')} с несколькими вариантами`);
    if (_currentState === 'cards') render();
  }

  // ── Дерево колод ─────────────────────────────────────────────────────────────
  const childrenOf = pid => S.decks.filter(d => (d.parent_id || null) === (pid || null)).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  function subtreeIds(id) { const out = [id]; childrenOf(id).forEach(c => out.push(...subtreeIds(c.id))); return out; }
  const deckById = id => S.decks.find(d => d.id === id);
  function deckPath(id) { const parts = []; let d = deckById(id); while (d) { parts.unshift(d.name); d = d.parent_id ? deckById(d.parent_id) : null; } return parts.join(' › '); }
  const notesInDeck = id => { const ids = new Set(subtreeIds(id)); return S.notes.filter(n => ids.has(n.deck_id)); };
  const cardsOfNotes = notes => { const ids = new Set(notes.map(n => n.id)); return S.cards.filter(c => ids.has(c.note_id)); };
  const noteById = id => S.notes.find(n => n.id === id);
  const normalizeCard = c => ({ ...c, dueMs: Date.parse(c.due) || 0 });

  // У каждого слова должно быть ровно по карточке обоих направлений. Проверка идемпотентна:
  // её можно звать после добавления и при каждой загрузке, не создавая дублей.
  async function ensureCards(notes = S.notes) {
    const have = new Set(S.cards.map(c => `${c.note_id}:${c.direction}`));
    const missing = notes.flatMap(n => ['it', 'ru']
      .filter(direction => !have.has(`${n.id}:${direction}`))
      .map(direction => ({ note_id: n.id, direction })));
    if (!missing.length) return [];
    let created;
    try {
      // Уникальный индекс делает восстановление безопасным даже при одновременной работе вкладок.
      created = await sb('cards?on_conflict=note_id,direction', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=ignore-duplicates,return=representation' },
        body: missing
      });
    } catch (e) {
      // До применения SQL-миграции индекса ещё нет: сохраняем совместимость со старой схемой.
      if (e.code !== '42P10' && !/unique|constraint|on_conflict/i.test(e.message || '')) throw e;
      created = await sb('cards', { method: 'POST', body: missing });
    }
    const cards = (created || []).map(normalizeCard);
    S.cards.push(...cards);
    return cards;
  }

  // Заметки сразу попадают в локальное состояние: если создание карточек временно не удалось,
  // повторное нажатие «Сохранить» не добавит те же слова ещё раз. Загрузка дозавершит пару.
  async function insertNotes(rows) {
    const notes = await sb('notes', { method: 'POST', body: rows });
    S.notes.push(...notes);
    let cards = [], error = null;
    try { cards = await ensureCards(notes); } catch (e) { error = e; }
    return { notes, cards, error };
  }

  function counts(cards) {
    const now = Date.now(); const c = { new: 0, learn: 0, due: 0 };
    cards.forEach(k => {
      if (k.state === 'new') c.new++;
      else if (k.state === 'learning' || k.state === 'relearning') { if (k.dueMs <= now) c.learn++; }
      else if (k.dueMs <= now) c.due++;
    });
    return c;
  }
  // Новые на сегодня: лимит считается в словах, а не в карточках. У слова две карточки (IT→RU и RU→IT),
  // и при счёте по карточкам «+5 в день» давало два-три новых слова. Порядок — по дате добавления
  function freshCards(cards) {
    const fresh = cards.filter(c => c.state === 'new').sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const limit = newPerDay(), notes = new Set();
    for (const c of fresh) { if (notes.size >= limit) break; notes.add(c.note_id); }
    return fresh.filter(c => notes.has(c.note_id));
  }
  const newPerDay = () => { try { return parseInt(localStorage.getItem(NEW_PER_DAY_KEY)) || 20; } catch (e) { return 20; } };

  // ── Расписание (SM-2 в духе Anki) ────────────────────────────────────────────
  function schedule(card, rating) {
    const now = Date.now(); const c = { ...card };
    const learning = c.state === 'new' || c.state === 'learning' || c.state === 'relearning';
    if (learning) {
      const steps = c.state === 'relearning' ? RELEARN_STEPS : LEARN_STEPS;
      const stateName = c.state === 'relearning' ? 'relearning' : 'learning';
      if (rating === 1) { c.state = stateName; c.step = 0; c.dueMs = now + steps[0] * MIN; }
      else if (rating === 2) { c.state = stateName; c.step = c.step || 0; c.dueMs = now + Math.max(steps[c.step] || steps[0], 5) * MIN; }
      else if (rating === 3) {
        const next = (c.step || 0) + 1;
        if (next >= steps.length) { c.state = 'review'; c.interval_days = Math.max(GRADUATE_DAYS, c.interval_days || 0); c.dueMs = now + c.interval_days * DAY; c.step = 0; }
        else { c.state = stateName; c.step = next; c.dueMs = now + steps[next] * MIN; }
      } else { c.state = 'review'; c.interval_days = Math.max(EASY_DAYS, c.interval_days || 0); c.dueMs = now + c.interval_days * DAY; c.step = 0; }
    } else {
      const iv = Math.max(1, c.interval_days || 1);
      if (rating === 1) { c.lapses = (c.lapses || 0) + 1; c.ease = Math.max(1.3, (c.ease || 2.5) - 0.2); c.state = 'relearning'; c.step = 0; c.interval_days = Math.max(1, Math.round(iv * 0.5)); c.dueMs = now + RELEARN_STEPS[0] * MIN; }
      else if (rating === 2) { c.interval_days = Math.max(iv + 1, Math.round(iv * 1.2)); c.ease = Math.max(1.3, (c.ease || 2.5) - 0.15); c.dueMs = now + c.interval_days * DAY; }
      else if (rating === 3) { c.interval_days = Math.max(iv + 1, Math.round(iv * (c.ease || 2.5))); c.dueMs = now + c.interval_days * DAY; }
      else { c.interval_days = Math.max(iv + 1, Math.round(iv * (c.ease || 2.5) * 1.3)); c.ease = (c.ease || 2.5) + 0.15; c.dueMs = now + c.interval_days * DAY; }
      c.interval_days = Math.min(c.interval_days, 36500);
    }
    c.reps = (c.reps || 0) + 1;
    c.due = new Date(c.dueMs).toISOString();
    return c;
  }
  function fmtInterval(ms) {
    const m = ms / MIN, h = ms / 3600000, d = ms / DAY;
    if (m < 60) return `<${Math.max(1, Math.round(m))} мин`;
    if (h < 24) return `${Math.round(h)} ч`;
    if (d < 30) return `${Math.round(d)} дн.`;
    if (d < 365) return `${(d / 30).toFixed(1).replace('.0', '')} мес.`;
    return `${(d / 365).toFixed(1).replace('.0', '')} г.`;
  }
  const previewLabel = (card, r) => fmtInterval(schedule(card, r).dueMs - Date.now());
  const pluralRu = (n, one, few, many) => { const m = n % 10, h = n % 100; return (m === 1 && h !== 11) ? one : (m >= 2 && m <= 4 && (h < 10 || h >= 20)) ? few : many; };

  // ── Очередь на сегодня ───────────────────────────────────────────────────────
  function buildQueue() {
    let notes = notesInDeck(S.deckId);
    if (S.tagFilter) notes = notes.filter(n => (n.tags || []).includes(S.tagFilter));
    const cards = cardsOfNotes(notes); const now = Date.now();
    const learn = cards.filter(c => (c.state === 'learning' || c.state === 'relearning') && c.dueMs <= now).sort((a, b) => a.dueMs - b.dueMs);
    const review = cards.filter(c => c.state === 'review' && c.dueMs <= now).sort((a, b) => a.dueMs - b.dueMs);
    const fresh = freshCards(cards);
    // Парные карточки одного слова разводим: сначала все итальянские, потом русские,
    // чтобы ответ на первую не подсказывал вторую через минуту
    const freshOrdered = [...fresh.filter(c => c.direction === 'it'), ...fresh.filter(c => c.direction !== 'it')];
    S.queue = [...learn, ...review, ...freshOrdered];
  }
  function nextCard() {
    const now = Date.now();
    if (!S.queue.length) {
      // Карточки, которые подойдут в ближайшие минуты, показываем сразу, как в Anki
      let scope = notesInDeck(S.deckId); if (S.tagFilter) scope = scope.filter(n => (n.tags || []).includes(S.tagFilter));
      const soon = cardsOfNotes(scope).filter(c => (c.state === 'learning' || c.state === 'relearning') && c.dueMs <= now + LEARN_AHEAD_MIN * MIN).sort((a, b) => a.dueMs - b.dueMs);
      if (soon.length) S.queue = soon;
    }
    S.current = S.queue.shift() || null; S.revealed = false; S.check = null; S.shownAt = Date.now();
  }

  // ── Рендер ───────────────────────────────────────────────────────────────────
  const esc = s => escapeHtml(s == null ? '' : String(s));
  // ── Фраза на карточке ────────────────────────────────────────────────────────
  // Карточка «fare la spesa» про всю фразу, но слова внутри учат по отдельности, и каждое значимое
  // слово ведёт в свою статью. Служебные не даём: у артикля и предлога статьи нет, а попадание
  // пальцем по «la» вместо «spesa» — всегда промах. Апостроф разделяет: в «l'azienda» кликается
  // azienda, а не вся слипшаяся форма.
  const IT_FUNCTION_WORDS = new Set(('il lo la l i gli le un uno una ' +
    'di a da in con su per tra fra ' +
    'del dello della dell dei degli delle al allo alla all ai agli alle ' +
    'dal dallo dalla dall dai dagli dalle nel nello nella nell nei negli nelle ' +
    'col coi collo colla cogli colle sul sullo sulla sull sui sugli sulle ' +
    'e ed o od ma se che come anche ne né ci vi mi ti si non').split(' '));
  const isFunctionWord = w => IT_FUNCTION_WORDS.has(String(w || '').toLowerCase());
  const isPhraseWord = w => w.length >= 3 && !isFunctionWord(w); // короче трёх букв шторка не открывает
  // Разметка через split с захватом: на чётных местах разделители, на нечётных — слова,
  // и экранируется то и другое, иначе кавычка в примере разнесла бы вёрстку
  function phraseHtml(text) {
    return String(text == null ? '' : text).split(/([A-Za-zÀ-öø-ÿ]+)/).map((part, i) =>
      i % 2 && isPhraseWord(part)
        ? `<span class="clickable-word" data-word="${esc(part)}">${esc(part)}</span>`
        : esc(part)).join('');
  }
  // Кнопка «открыть статью» у фразы. Статья про саму фразу есть — открываем её. Нет — уходим в
  // самое редкое значимое слово: в «fare la spesa» смысл несёт spesa, а fare стоит в первой сотне
  // частотного списка и своей статьёй фразу не объяснит. Слово, которого в списке 30 000 нет,
  // берём только если других нет вовсе: это не «редкое», а незнакомое списку.
  async function phraseTarget(phrase) {
    const key = String(phrase || '').trim().toLowerCase();
    try { const have = await getArticle(key); if (have && have.word) return phrase; } catch (e) {}
    const words = String(phrase || '').split(/[^A-Za-zÀ-öø-ÿ]+/).filter(isPhraseWord);
    if (!words.length || typeof freqRank !== 'function') return words[words.length - 1] || phrase;
    const ranked = await Promise.all(words.map(async w => [w, await freqRank(w)]));
    const known = ranked.filter(r => isFinite(r[1]));
    return (known.length ? known : ranked).reduce((best, cur) => cur[1] > best[1] ? cur : best)[0];
  }
  const root = () => $('cardsScreen');
  // Экран учёбы живёт в отдельном слое поверх страницы (как в Anki), остальное — внутри вкладки
  function overlay() {
    let o = document.getElementById('studyOverlay');
    if (!o) { o = document.createElement('div'); o.id = 'studyOverlay'; o.className = 'study-overlay'; document.body.appendChild(o); }
    return o;
  }
  function closeOverlay() { const o = document.getElementById('studyOverlay'); if (o) { o.classList.remove('open'); o.innerHTML = ''; } document.body.classList.remove('study-open'); }
  function render() {
    const el = root(); if (!el) return;
    hideStatTip();
    if (!S.loaded) { el.innerHTML = `<div class="cards-empty">Загрузка колод…</div>`; return; }
    if (S.missingTables) { closeOverlay(); renderSetup(el); return; }
    if (S.view === 'drill' && !S.drill) S.view = 'decks';
    if (S.view === 'study' || S.view === 'drill') { renderDecks(el); const o = overlay(); (S.view === 'study' ? renderStudy : renderDrill)(o); o.classList.add('open'); document.body.classList.add('study-open'); return; }
    closeOverlay();
    if (S.view === 'sql') { renderSetup(el); return; }
    ({ decks: renderDecks, add: renderAdd, browse: renderBrowse, stats: renderStats })[S.view](el);
    syncTabs();
  }
  // Переход на внутренний экран с записью в историю: «Назад» вернёт прежний вид.
  // Уровень колод (S.folder) — тоже экран: спуск в подколоду и подъём обратно идут через историю
  function pushView(view, folder = S.folder) {
    const prev = { view: S.view, deckId: S.deckId, tagFilter: S.tagFilter, folder: S.folder };
    if (prev.view === view && prev.folder === folder) return;
    pushHistory(() => { S.view = prev.view; S.deckId = prev.deckId; S.tagFilter = prev.tagFilter; S.folder = prev.folder; S.build = null; S.browseSelected.clear(); render(); });
  }

  // SQL показываем только владельцу сайта (см. ADMIN_EMAILS в auth.js); остальным — просьба подождать
  const isAdmin = () => !!(window.Auth && Auth.isAdmin && Auth.isAdmin());
  function renderSetup(el) {
    const body = isAdmin() ? `
        <p>Для карточек нужны три таблицы в Supabase. Скопируйте SQL, вставьте в SQL Editor вашего проекта и нажмите Run, затем вернитесь сюда.</p>
        <pre class="cards-sql" id="cardsSql">${esc(window.DIZ_SETUP_SQL || SETUP_SQL)}</pre>
        <div class="cards-actions">
          <button class="cards-btn primary" onclick="Cards.copySql()">Скопировать SQL</button>
          <button class="cards-btn" onclick="Cards.reload()">Проверить снова</button>
        </div>` : `
        <p>Карточки ещё не настроены: в базе нет нужных таблиц. Обратитесь к владельцу сайта и попробуйте позже.</p>
        <div class="cards-actions"><button class="cards-btn" onclick="Cards.reload()">Проверить снова</button></div>`;
    el.innerHTML = `
      <div class="cards-head"><div class="cards-title">Le Carte${S.missingTables ? '' : ' · SQL'}</div></div>
      <div class="cards-setup">${body}
      </div>`;
  }

  // ── Экран колод: плитки, уровень за уровнем ─────────────────────────────────
  // S.folder — колода, внутри которой стоим (null — корень). Плитка ведёт внутрь колоды, где та же
  // сетка: сводка по её словам, действия с ней и плитки подколод. ▶ на плитке учит колоду сразу.
  const learnedPct = cards => cards.length ? Math.round(cards.filter(c => c.state === 'review').length / cards.length * 100) : 0;
  function crumbsHtml(id) {
    const chain = []; let d = id ? deckById(id) : null;
    while (d) { chain.unshift(d); d = d.parent_id ? deckById(d.parent_id) : null; }
    if (!chain.length) return ''; // в корне путь показывать нечего: заголовок и так «Le Carte»
    const parts = [`<button onclick="Cards.openDeck(null)">Le Carte</button>`,
      ...chain.map((x, i) => i === chain.length - 1 ? `<span class="cur">${esc(x.name)}</span>` : `<button onclick="Cards.openDeck('${x.id}')">${esc(x.name)}</button>`)];
    return `<div class="crumbs">${parts.join('<span class="sep">›</span>')}</div>`;
  }
  function deckStatusHtml(cards, notesCount) {
    if (!notesCount) return '<span class="deck-status is-empty">Пустая колода</span>';
    const c = counts(cards), repeat = c.learn + c.due, fresh = freshCards(cards).length;
    if (repeat > 0) {
      return `<span class="deck-status is-due">${repeat} к повторению</span>${fresh ? `<span class="deck-status-sep">·</span><span class="deck-status is-fresh">${fresh} новых</span>` : ''}`;
    }
    if (fresh > 0) return `<span class="deck-status is-fresh">${fresh} новых</span>`;
    return '<span class="deck-status is-done">Всё повторено</span>';
  }
  function deckTile(d) {
    const kids = childrenOf(d.id).length, notes = notesInDeck(d.id), cards = cardsOfNotes(notes), pct = learnedPct(cards);
    return `
      <div class="tile link deck-tile" role="button" tabindex="0" onclick="Cards.openDeck('${d.id}')" onkeydown="if(event.key==='Enter')Cards.openDeck('${d.id}')">
        <div class="tile-head"><div class="tile-icon">${svgIcon(kids ? 'folder' : 'deck')}</div>
          <button class="deck-play" onclick="event.stopPropagation();Cards.study('${d.id}')" title="Учить">${svgIcon('play')}</button></div>
        <div class="tile-title">${esc(d.name)}</div>
        <div class="tile-sub">${deckLang(d.id) === 'it' ? '' : `${LANGS[deckLang(d.id)].name} · `}${notes.length} ${pluralRu(notes.length, 'слово', 'слова', 'слов')}${kids ? ` · ${kids} ${pluralRu(kids, 'подколода', 'подколоды', 'подколод')}` : ''}</div>
        <div class="tile-foot deck-status-row">${deckStatusHtml(cards, notes.length)}</div>
        <div class="tile-bar" title="выучено ${pct}%"><i style="width:${pct}%"></i></div>
      </div>`;
  }
  // ── Шапка колоды: название, меню «⋯» и вкладки Учить / Слова / Статистика ─────
  // Управление колодой убрано с первого экрана: учёба — вкладка по умолчанию, список слов
  // и статистика — соседние вкладки, а переименовать, поделиться и удалить — в меню.
  // Вкладки переключаются без записи в историю: «Назад» из любой ведёт к родительской колоде.
  function deckHeader(id, tab) {
    const d = deckById(id), n = notesInDeck(id).length;
    const tabBtn = (key, label) => `<button class="deck-tab${tab === key ? ' on' : ''}" onclick="Cards.deckTab('${key}')">${label}</button>`;
    return `${crumbsHtml(id)}
      <div class="cards-head deck-head">
        <div class="cards-title">${esc(d.name)}</div>
        <div class="deck-menu-wrap">
          <button class="deck-more" onclick="event.stopPropagation();Cards.deckMenu()" title="Действия с колодой" aria-label="Действия с колодой">${svgIcon('more')}</button>
          <div class="deck-menu" id="deckMenu">
            <button onclick="Cards.deckMenu(false);Cards.openAdd('${id}')">${svgIcon('plus')} Добавить слова</button>
            <button onclick="Cards.deckMenu(false);Cards.newDeck('${id}')">${svgIcon('folder')} Новая подколода</button>
            <button onclick="Cards.deckMenu(false);Cards.shareDeck('${id}')">${svgIcon('link')} Поделиться</button>
            <button onclick="Cards.deckMenu(false);Cards.renameDeck('${id}')">${svgIcon('edit')} Переименовать</button>
            ${S.hasLang ? `<button onclick="Cards.deckMenu(false);Cards.setDeckLang('${id}')">${svgIcon('globe')} Язык: ${LANGS[deckLang(id)].name.toLowerCase()}</button>` : ''}
            <hr>
            <button class="danger" onclick="Cards.deckMenu(false);Cards.deleteDeck('${id}')">${svgIcon('trash')} Удалить колоду</button>
          </div>
        </div>
      </div>
      <div class="deck-tabs">${tabBtn('learn', 'Учить')}${tabBtn('words', `Слова<b>${n}</b>`)}${tabBtn('stats', 'Статистика')}<i class="deck-tab-ink"></i></div>`;
  }
  const currentDeckId = () => S.view === 'browse' ? S.deckId : S.view === 'stats' ? S.statsDeckId : S.folder;
  const DECK_TABS = ['learn', 'words', 'stats'];
  const tabOf = () => S.view === 'browse' ? 'words' : S.view === 'stats' ? 'stats' : 'learn';
  function deckTab(tab) {
    const id = currentDeckId(); if (!id) return;
    const from = DECK_TABS.indexOf(tabOf()), to = DECK_TABS.indexOf(tab);
    if (from === to) return;
    // Запоминаем, где стояла полоска, и куда листаем — syncTabs проиграет переход после перерисовки
    const on = document.querySelector('#cardsScreen .deck-tab.on');
    S.tabFx = { dir: to > from ? 1 : -1, ink: on ? { left: on.offsetLeft, width: on.offsetWidth } : null };
    S.browseSelected.clear();
    if (tab === 'learn') { S.view = 'decks'; S.folder = id; }
    if (tab === 'words') { S.view = 'browse'; S.deckId = id; S.tagFilter = ''; S.browseQuery = ''; }
    if (tab === 'stats') { S.view = 'stats'; S.statsDeckId = id; S.statsMonth = 0; }
    render();
  }
  function deckMenu(open) {
    const m = document.getElementById('deckMenu'); if (!m) return;
    m.classList.toggle('open', open === undefined ? !m.classList.contains('open') : open);
  }
  document.addEventListener('click', e => { if (!e.target.closest('.deck-menu-wrap')) deckMenu(false); });
  // После перерисовки: полоска встаёт под активную вкладку (при переключении — переезжает со старого
  // места), а содержимое под вкладками въезжает с той стороны, куда листнули
  function syncTabs() {
    const fx = S.tabFx; S.tabFx = null;
    const tabs = document.querySelector('#cardsScreen .deck-tabs'); if (!tabs) return;
    const on = tabs.querySelector('.deck-tab.on'), ink = tabs.querySelector('.deck-tab-ink');
    if (on && ink) {
      if (fx && fx.ink) { ink.style.transition = 'none'; ink.style.transform = `translateX(${fx.ink.left}px)`; ink.style.width = fx.ink.width + 'px'; ink.getBoundingClientRect(); ink.style.transition = ''; }
      else ink.style.transition = 'none';
      ink.style.transform = `translateX(${on.offsetLeft}px)`; ink.style.width = on.offsetWidth + 'px';
      if (!fx) { ink.getBoundingClientRect(); ink.style.transition = ''; }
    }
    if (!fx) return;
    for (let n = tabs.nextElementSibling; n; n = n.nextElementSibling) n.classList.add(fx.dir > 0 ? 'tab-in-next' : 'tab-in-prev');
  }
  // Свайп по экрану колоды на телефоне листает вкладки: влево — следующая, вправо — предыдущая.
  // Только уверенный горизонтальный жест: короткий, быстрый и в полтора раза шире, чем выше,
  // чтобы не путать с прокруткой. Поля ввода и открытое меню жест не ловят
  let swipe0 = null;
  document.addEventListener('touchstart', e => {
    swipe0 = null;
    if (_currentState !== 'cards' || e.touches.length !== 1 || S.view === 'study' || S.view === 'drill') return;
    if (!e.target.closest('#cardsScreen') || !document.querySelector('#cardsScreen .deck-tabs')) return;
    if (e.target.closest('input, textarea, select, .deck-menu.open')) return;
    const t = e.touches[0]; swipe0 = { x: t.clientX, y: t.clientY, at: Date.now() };
  }, { passive: true });
  document.addEventListener('touchend', e => {
    if (!swipe0) return;
    const t = e.changedTouches[0], dx = t.clientX - swipe0.x, dy = t.clientY - swipe0.y, dt = Date.now() - swipe0.at;
    swipe0 = null;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5 || dt > 700) return;
    const j = DECK_TABS.indexOf(tabOf()) + (dx < 0 ? 1 : -1);
    if (j >= 0 && j < DECK_TABS.length) deckTab(DECK_TABS[j]);
  }, { passive: true });

  // Режимы тренировки на словах этой колоды (в корне — на всех словах): плашки «иконка + название»,
  // описание режима — во всплывающей подсказке, чтобы блок не съедал полэкрана
  function drillTiles(id, notes) {
    if (!notes.some(n => n.word && n.translation)) return '';
    const arg = id ? `'${id}'` : 'null', best = lsGet(MATCH_BEST_KEY, {})[matchKey(id)];
    return `<div class="bento-label">Тренировка</div>
      <div class="bento drill-modes">${DRILL_MODES.map(m => `
        <button class="tile link drill-mode" onclick="Cards.drill('${m.key}', ${arg})" title="${m.key === 'match' && best ? `Рекорд ${fmtSec(best)}` : m.sub}">
          <span class="tile-icon">${svgIcon(m.icon)}</span><span class="drill-mode-name">${m.name}</span>
        </button>`).join('')}
      </div>`;
  }
  function renderDecks(el) {
    const id = S.folder || null, d = id ? deckById(id) : null;
    if (id && !d) { S.folder = null; renderDecks(el); return; } // колоду удалили или её нет в этом аккаунте
    const kids = childrenOf(id);
    const notes = id ? notesInDeck(id) : S.notes, cards = id ? cardsOfNotes(notes) : S.cards;
    const c = counts(cards), t = todayStats(id), pct = learnedPct(cards);
    const fresh = freshCards(cards).length, repeat = c.learn + c.due, due = repeat + fresh;
    const parts = [repeat ? `${repeat} к повторению` : '', fresh ? `${fresh} новых` : ''].filter(Boolean).join(' · ');
    const head = (icon, label) => `<div class="tile-head"><div class="tile-icon">${svgIcon(icon)}</div><span class="tile-label">${label}</span></div>`;
    // Внутри колоды — шапка с вкладками; на вкладке «Учить» только учёба и подколоды
    if (id) {
      el.innerHTML = `${deckHeader(id, 'learn')}
      <div class="bento"><div class="tile w6 today-tile">${todayHero(id)}</div></div>
      ${drillTiles(id, notes)}
      <div class="bento-label bento-label-row">
        <span>Подколоды</span>
        <button class="bento-add-btn" type="button" onclick="Cards.newDeck('${id}')">${svgIcon('plus')} Подколода</button>
      </div>
      <div class="bento">
        ${kids.map(deckTile).join('')}
        ${kids.length ? '' : `<button class="tile dashed link" onclick="Cards.newDeck('${id}')">${svgIcon('plus')} Подколода</button>`}
      </div>`;
      return;
    }
    el.innerHTML = `
      ${crumbsHtml(id)}
      <div class="bento">
        <div class="tile w4 h2 today-tile">${todayHero(id, id ? '' : `<div class="tile-setting" title="Сколько новых слов добавлять в повторение каждый день"><button class="step" onclick="Cards.setNewPerDay(${Math.max(0, newPerDay() - 5)})" ${newPerDay() ? '' : 'disabled'} aria-label="Меньше">−</button><span><b>${newPerDay()}</b> новых в день</span><button class="step" onclick="Cards.setNewPerDay(${Math.min(500, newPerDay() + 5)})" aria-label="Больше">+</button></div>`)}</div>
        <button class="tile link" onclick="Cards.stats(${id ? `'${id}'` : 'null'})" title="Календарь, прогноз повторений, ответы">
          ${head('trending-up', 'Серия')}
          <div class="tile-big">${t.streak}</div>
          <div class="tile-sub">${pluralRu(t.streak, 'день', 'дня', 'дней')} · сегодня ${t.count} ${pluralRu(t.count, 'повторение', 'повторения', 'повторений')}${t.correct !== null ? `, ${t.correct}% верно` : ''}</div>
          <div class="tile-foot tile-more">Статистика ${svgIcon('chevron-right')}</div>
        </button>
        <div class="tile">
          ${head('book', 'Слова')}
          <div class="tile-big">${notes.length}</div>
          <div class="tile-sub">выучено ${pct}%</div>
          <div class="tile-bar"><i style="width:${pct}%"></i></div>
        </div>
      </div>
      ${drillTiles(id, notes)}
      <div class="bento-label bento-label-row">
        <span>Колоды${kids.length ? ` · ${kids.length}` : ''}</span>
        <button class="bento-add-btn" type="button" onclick="Cards.newDeck(null)">${svgIcon('plus')} Новая колода</button>
      </div>
      <div class="bento">
        ${kids.map(deckTile).join('')}
        ${kids.length ? '' : `<button class="tile dashed link" onclick="Cards.newDeck(null)">${svgIcon('plus')} Новая колода</button>`}
      </div>`;
  }

  // ── Статистика ───────────────────────────────────────────────────────────────
  // Подсказки: нажатие на столбик, день, долю ответов или сводку выделяет элемент, приглушает
  // соседей по группе (data-tip-group) и показывает объяснение над ним. Повторное нажатие или
  // нажатие мимо — снимает. Одна плавающая подсказка на всю страницу, позиция — от элемента.
  function statTipEl() {
    let t = document.getElementById('statTip');
    if (!t) { t = document.createElement('div'); t.id = 'statTip'; t.className = 'stat-tip'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    return t;
  }
  function hideStatTip() {
    const t = document.getElementById('statTip'); if (t) t.classList.remove('show');
    document.querySelectorAll('.tip-sel').forEach(x => x.classList.remove('tip-sel'));
    document.querySelectorAll('.has-sel').forEach(x => x.classList.remove('has-sel'));
  }
  document.addEventListener('click', e => {
    const target = e.target.closest('#cardsScreen [data-tip]');
    const again = target && target.classList.contains('tip-sel');
    hideStatTip();
    if (!target || again) return;
    target.classList.add('tip-sel');
    const group = target.closest('[data-tip-group]'); if (group) group.classList.add('has-sel');
    // Сначала в угол: на прежнем месте у края подсказка сузилась бы и перенеслась в другое число строк
    const t = statTipEl(); t.style.left = '0px'; t.style.top = '0px'; t.style.width = ''; t.textContent = target.dataset.tip; t.classList.add('show');
    // Ширину фиксируем по замеру: у правого края округление пикселей иначе переносило строку
    t.style.width = Math.ceil(t.getBoundingClientRect().width) + 'px';
    // У столбика подсказка встаёт над его верхом, а не над всей колонкой
    const r = (target.querySelector('.bar-fill') || target).getBoundingClientRect(), tw = t.offsetWidth, th = t.offsetHeight;
    const x = Math.max(8, Math.min(innerWidth - tw - 8, r.left + r.width / 2 - tw / 2));
    const y = r.top - th - 8 >= 8 ? r.top - th - 8 : r.bottom + 8;
    t.style.left = x + 'px'; t.style.top = y + 'px';
  });
  window.addEventListener('scroll', hideStatTip, { passive: true });

  const dayKey = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const startOfDay = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const scopeNotes = deckId => deckId ? notesInDeck(deckId) : S.notes;
  function scopeReviews(deckId) {
    if (!deckId) return S.reviews;
    const ids = new Set(scopeNotes(deckId).map(n => n.id));
    return S.reviews.filter(r => ids.has(r.note_id));
  }
  // Графики и счётчики повторений — только обычное повторение: тренировка их не раздувает.
  // Серия и трудные слова — по всем занятиям (см. streak, hardNotes)
  const isSrs = r => (r.source || 'srs') === 'srs';
  const srsReviews = deckId => scopeReviews(deckId).filter(isSrs);
  function streak(deckId) {
    const days = new Set(scopeReviews(deckId).map(r => dayKey(r.atMs)));
    let n = 0, d = startOfDay(Date.now());
    if (!days.has(dayKey(d))) d -= DAY; // сегодня ещё не занимались — серия считается до вчера
    while (days.has(dayKey(d))) { n++; d -= DAY; }
    return n;
  }
  function todayStats(deckId) {
    const t0 = startOfDay(Date.now());
    const rs = srsReviews(deckId).filter(r => r.atMs >= t0);
    const again = rs.filter(r => r.rating === 1).length;
    const time = rs.reduce((s, r) => s + Math.min(r.took_ms || 0, 60000), 0);
    return { count: rs.length, again, correct: rs.length ? Math.round((1 - again / rs.length) * 100) : null,
      learned: rs.filter(r => r.prev_state === 'new').length, timeMin: Math.round(time / 6000) / 10, streak: streak(deckId) };
  }
  function cardStates(deckId) {
    const s = { new: 0, learning: 0, young: 0, mature: 0 };
    cardsOfNotes(scopeNotes(deckId)).forEach(c => { if (c.state === 'new') s.new++; else if (c.state !== 'review') s.learning++; else if ((c.interval_days || 0) < 21) s.young++; else s.mature++; });
    return s;
  }
  function forecastItems(deckId, daysN = 30) {
    const t0 = startOfDay(Date.now()); const b = new Array(daysN).fill(0);
    cardsOfNotes(scopeNotes(deckId)).filter(c => c.state !== 'new').forEach(c => { const d = Math.max(0, Math.floor((c.dueMs - t0) / DAY)); if (d < daysN) b[d]++; });
    const cardsWord = v => pluralRu(v, 'карточка', 'карточки', 'карточек');
    return b.map((v, i) => ({ label: i === 0 ? 'сег.' : (i % 5 === 0 ? String(i) : ''), value: v,
      tip: i === 0 ? `Сегодня и просроченные: ${v} ${cardsWord(v)}` : `Через ${i} ${pluralRu(i, 'день', 'дня', 'дней')}: ${v} ${cardsWord(v)} к повторению` }));
  }
  // Плитка «Сегодня»: слева крупная кнопка, справа кольцо «сделано / повторить / новые»
  function todayHero(deckId, extra = '') {
    const notes = scopeNotes(deckId), c = counts(cardsOfNotes(notes)), done = todayStats(deckId).count;
    const repeat = c.learn + c.due, fresh = freshCards(cardsOfNotes(notes)).length, left = repeat + fresh;
    const rs = srsReviews(deckId).slice(-200); // темп — по последним ответам, иначе ~8 секунд на карточку
    const avgMs = rs.length ? rs.reduce((sum, r) => sum + Math.min(r.took_ms || 8000, 60000), 0) / rs.length : 8000;
    const mins = Math.max(1, Math.round(left * avgMs / 60000));
    const go = deckId ? `Cards.study('${deckId}')` : 'Cards.studyAll()';
    // Когда срочной очереди нет, обычный study сразу показывал бы финиш. Дополнительное
    // занятие идёт в режиме заучивания: слова доступны сразу, а интервалы SRS не портятся.
    const extraGo = `Cards.drill('learn',${deckId ? `'${deckId}'` : 'null'})`;
    const title = left ? 'Повторение слов' : notes.length ? 'На сегодня всё' : 'Слов пока нет';
    const sub = left ? `${left} ${pluralRu(left, 'карточка', 'карточки', 'карточек')} · ≈ ${mins} мин`
      : notes.length ? 'Всё повторено — можно пройти ещё раз' : 'Добавьте слова из статьи или списком';
    // Одна иконка — треугольник «играть»: стрелка справа дублировала его и только шумела
    const play = '<svg class="icon play" viewBox="0 0 24 24"><path d="M7 5l12 7-12 7z"/></svg>';
    const btn = left ? `<button class="today-go" onclick="${go}">${play}Начать повторение</button>`
      : notes.length ? `<button class="today-go quiet" onclick="${extraGo}">${play}Учить всё равно</button>`
      : deckId ? `<button class="today-go" onclick="Cards.openAdd('${deckId}')">${svgIcon('plus')}Добавить слова</button>`
      : `<button class="today-go" onclick="Cards.newDeck(null)">${svgIcon('plus')}Создать колоду</button>`;
    // Новые слова лучше сначала разобрать заучиванием, чем встретить вслепую в повторении
    const newWords = new Set(newCardsToday(deckId).map(c => c.note_id)).size;
    const learnBtn = newWords ? `<button class="today-go alt" onclick="Cards.learnNew(${deckId ? `'${deckId}'` : 'null'})">${svgIcon('plus')}Новые слова<b>${newWords}</b></button>` : '';
    const segs = [[done, 'var(--sage)', 'сделано'], [repeat, 'var(--accent)', 'повторить'], [fresh, 'rgba(var(--stone-rgb), .3)', 'новые']];
    const tot = done + left, R = 64, C = 2 * Math.PI * R, gap = segs.filter(x => x[0]).length > 1 ? 3 : 0;
    let off = 0;
    const arcs = tot ? segs.filter(x => x[0]).map(([v, col]) => {
      const len = C * v / tot;
      const el = `<circle cx="75" cy="75" r="${R}" stroke="${col}" stroke-dasharray="${Math.max(0, len - gap).toFixed(1)} ${C.toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}"/>`;
      off += len; return el;
    }).join('') : `<circle cx="75" cy="75" r="${R}" stroke="rgba(var(--stone-rgb), .15)"/>`;
    return `<div class="today-body">
      <div class="today-hero"><div class="today-kick">Сегодня</div><div class="today-title">${title}</div><div class="today-sub">${sub}</div><div class="today-foot${learnBtn ? ' two' : ''}">${btn}${learnBtn}</div></div>
      <div class="today-sep"></div>
      <div class="today-side">
        <div class="today-ring"><svg viewBox="0 0 150 150">${arcs}</svg><div class="today-ring-t"><b>${left}</b><span>${left ? 'осталось' : 'готово'}</span></div></div>
        <div class="today-leg">${segs.map(([v, col, l]) => `<span><i style="background:${col}"></i>${l}</span><b>${v}</b>`).join('')}</div>
        ${extra}
      </div>
    </div>`;
  }
  function reviewsPerDay(deckId, daysN = 30) {
    const t0 = startOfDay(Date.now()) - (daysN - 1) * DAY; const b = new Array(daysN).fill(0);
    srsReviews(deckId).forEach(r => { const i = Math.floor((r.atMs - t0) / DAY); if (i >= 0 && i < daysN) b[i]++; });
    return b.map((v, i) => { const d = new Date(t0 + i * DAY); return { label: (daysN - 1 - i) % 5 === 0 ? `${d.getDate()}.${d.getMonth() + 1}` : '', value: v,
      tip: `${dayName(d)}: ${v ? `${v} ${pluralRu(v, 'повторение', 'повторения', 'повторений')}` : 'без повторений'}` }; });
  }
  const WEEKDAYS_RU = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  function weekActivity(deckId = null) {
    const t0 = startOfDay(Date.now()) - 6 * DAY;
    const b = new Array(7).fill(0);
    srsReviews(deckId).forEach(r => { const i = Math.floor((r.atMs - t0) / DAY); if (i >= 0 && i < 7) b[i]++; });
    return b.map((count, i) => {
      const d = new Date(t0 + i * DAY);
      return { day: WEEKDAYS_RU[d.getDay()], date: dayName(d), count, today: i === 6 };
    });
  }
  function pickRecall(excludeId = null) {
    const pool = S.notes.filter(n => inDict(n) && n.word && n.translation);
    if (!pool.length) return null;
    const byNote = new Map();
    S.cards.forEach(c => {
      const st = byNote.get(c.note_id) || { seen: false, lapses: 0 };
      if (c.state !== 'new' || c.reps > 0) st.seen = true;
      st.lapses += c.lapses || 0;
      byNote.set(c.note_id, st);
    });
    // Приоритет словам, которые пользователь уже встречал (выученные или с ошибками);
    // если таких ещё мало — берём из всех итальянских слов в колодах
    const seen = pool.filter(n => { const st = byNote.get(n.id); return st && st.seen; });
    const base = seen.length >= 2 ? seen : pool;
    const candidates = excludeId && base.length > 1 ? base.filter(n => n.id !== excludeId) : base;
    const n = candidates[Math.floor(Math.random() * candidates.length)];
    if (!n) return null;
    const d = deckById(n.deck_id);
    return {
      id: n.id,
      word: n.word,
      phonetic: n.phonetic || '',
      translation: n.translation || '',
      example: n.example || '',
      pos: n.pos || '',
      deck: d ? d.name : ''
    };
  }
  function intervalItems(deckId) {
    const edges = [1, 3, 7, 14, 30, 90, 180, 365, Infinity], labels = ['1 д', '2–3', '4–7', '8–14', '15–30', '1–3 м', '3–6 м', '6–12 м', '> 1 г'];
    const b = new Array(labels.length).fill(0);
    cardsOfNotes(scopeNotes(deckId)).filter(c => c.state === 'review').forEach(c => { const i = edges.findIndex(e => (c.interval_days || 0) <= e); b[i === -1 ? b.length - 1 : i]++; });
    const long = ['1 день', '2–3 дня', '4–7 дней', '8–14 дней', '15–30 дней', '1–3 месяца', '3–6 месяцев', '6–12 месяцев', 'больше года'];
    return b.map((v, i) => ({ label: labels[i], value: v,
      tip: `Интервал ${long[i]}: ${v} ${pluralRu(v, 'карточка', 'карточки', 'карточек')}\nСтолько пройдёт до их следующего показа` }));
  }
  // Трудные слова: сколько раз на слове нажали «Снова» по истории ответов плюс срывы выученных карточек
  // (на случай, если истории нет). Вместо графика лёгкости: из него не понять, что делать, а из списка — понятно
  function hardNotes(deckId, limit = 8) {
    const again = {};
    scopeReviews(deckId).forEach(r => { if (r.rating === 1 && r.source !== 'flash') again[r.note_id] = (again[r.note_id] || 0) + 1; });
    const lapses = {};
    cardsOfNotes(scopeNotes(deckId)).forEach(c => { if (c.lapses) lapses[c.note_id] = (lapses[c.note_id] || 0) + c.lapses; });
    return scopeNotes(deckId).map(n => ({ n, misses: Math.max(again[n.id] || 0, lapses[n.id] || 0) }))
      .filter(x => x.misses > 0).sort((x, y) => y.misses - x.misses).slice(0, limit);
  }
  function buttonStats(deckId) {
    const g = { learning: [0, 0, 0, 0], young: [0, 0, 0, 0], mature: [0, 0, 0, 0] };
    srsReviews(deckId).forEach(r => { const k = r.prev_state === 'review' ? ((r.prev_interval || 0) >= 21 ? 'mature' : 'young') : 'learning'; g[k][Math.min(4, Math.max(1, r.rating || 3)) - 1]++; });
    return g;
  }
  // Столбчатая диаграмма вёрсткой, а не SVG: растянутый по ширине SVG сплющивал подписи на телефоне.
  // Каждый столбик — кнопка с data-tip: нажатие выделяет его и показывает подсказку (см. statTip)
  const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const dayName = d => `${d.getDate()} ${MONTHS_GEN[d.getMonth()]}`;
  function barChart(items, opts = {}) {
    const { color = 'var(--terracotta)' } = opts;
    const max = Math.max(1, ...items.map(i => i.value));
    const ticks = [...new Set([max, Math.round(max / 2), 0])];
    return `<div class="bars" data-tip-group style="--bar:${color}">
      <div class="bars-axis">${ticks.map(v => `<span style="bottom:${v / max * 100}%">${v}</span>`).join('')}</div>
      <div class="bars-plot">${ticks.map(v => `<i class="bars-gl" style="bottom:${v / max * 100}%"></i>`).join('')}${items.map(it =>
        `<button type="button" class="bar" data-tip="${esc(it.tip || `${it.label}: ${it.value}`)}"><span class="bar-fill" style="height:${it.value / max * 100}%"></span>${it.label ? `<span class="bar-lbl">${esc(it.label)}</span>` : ''}</button>`).join('')}</div>
    </div>`;
  }
  // Календарь активности по месяцам: листается стрелками, в клетке число и количество повторений
  function calendarHtml(deckId) {
    const counts = {}; srsReviews(deckId).forEach(r => { const k = dayKey(r.atMs); counts[k] = (counts[k] || 0) + 1; });
    const now = new Date(), off = S.statsMonth || 0;
    const first = new Date(now.getFullYear(), now.getMonth() + off, 1);
    const y = first.getFullYear(), m = first.getMonth(), daysIn = new Date(y, m + 1, 0).getDate();
    const lead = (first.getDay() + 6) % 7; // неделя с понедельника
    const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
    const todayKey = dayKey(Date.now());
    let cells = ''; for (let i = 0; i < lead; i++) cells += '<div class="cal-cell empty"></div>';
    let total = 0, active = 0;
    for (let d = 1; d <= daysIn; d++) {
      const ms = new Date(y, m, d).getTime(), k = dayKey(ms), c = counts[k] || 0;
      if (c) { total += c; active++; }
      const lvl = c === 0 ? 0 : c < 10 ? 1 : c < 30 ? 2 : c < 60 ? 3 : 4;
      const tip = ms > Date.now() ? '' : ` data-tip="${d} ${MONTHS_GEN[m]}: ${c ? `${c} ${pluralRu(c, 'повторение', 'повторения', 'повторений')}` : 'без повторений'}"`;
      cells += `<div class="cal-cell l${lvl}${k === todayKey ? ' today' : ''}${ms > Date.now() ? ' future' : ''}"${tip}>${d}${c ? `<small>${c}</small>` : ''}</div>`;
    }
    return `<div class="cal-head">
        <button class="cards-btn" onclick="Cards.statsMonth(-1)" title="Предыдущий месяц">${svgIcon('chevron-left')}</button>
        <div class="cal-title">${MONTHS[m]} ${y}</div>
        <button class="cards-btn" onclick="Cards.statsMonth(1)" ${off >= 0 ? 'disabled' : ''} title="Следующий месяц">${svgIcon('chevron-right')}</button>
      </div>
      <div class="cal-week">${['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'].map(d => `<span>${d}</span>`).join('')}</div>
      <div class="cal-grid" data-tip-group>${cells}</div>
      <div class="cards-p">${total} повторений за месяц · ${active} активных дней · текущая серия ${streak(deckId)} дн.</div>`;
  }
  function renderStats(el) {
    const deckId = S.statsDeckId; const title = deckId ? deckPath(deckId) : 'Все колоды';
    const t = todayStats(deckId), st = cardStates(deckId), rs = srsReviews(deckId);
    const totalCards = st.new + st.learning + st.young + st.mature;
    const activeDays = new Set(rs.map(r => dayKey(r.atMs))).size;
    const btn = buttonStats(deckId);
    const btnRow = (name, arr) => {
      const s = arr.reduce((a, b) => a + b, 0); const p = s ? arr.map(v => Math.round(v / s * 100)) : [0, 0, 0, 0];
      const names = ['Снова', 'Трудно', 'Хорошо', 'Легко'], cls = ['again', 'hard', 'good', 'easy'];
      return `<div class="btn-row"><div class="btn-row-name" data-tip="${esc(GROUP_TIP[name])}">${name} <small>${s}</small></div><div class="btn-bar" data-tip-group>${arr.map((v, i) => v ? `<span class="${cls[i]}" style="width:${p[i]}%" data-tip="${name} · «${names[i]}»: ${v} ${pluralRu(v, 'ответ', 'ответа', 'ответов')} (${p[i]}%)">${p[i] >= 10 ? p[i] + '%' : ''}</span>` : '').join('')}</div></div>`;
    };
    const GROUP_TIP = { 'Заучивание': 'Ответы на новые и ещё не выученные карточки', 'Молодые': 'Выученные карточки с интервалом до 21 дня', 'Зрелые': 'Выученные карточки с интервалом от 21 дня' };
    const hard = hardNotes(deckId);
    el.innerHTML = `
      ${deckId && deckById(deckId) ? deckHeader(deckId, 'stats') : `<div class="cards-head"><div class="cards-title small">Статистика</div><div class="cards-head-deck">${esc(title)}</div></div>`}
      ${!S.reviewsMissing && !S.hasSource && isAdmin() ? '<div class="cards-note">Тренировка пока не пишется в историю: в таблице <b>reviews</b> нет колонки source. Выполните SQL ещё раз. <button class="cards-btn" onclick="Cards.showSql()">Показать SQL</button></div>' : ''}
      ${S.reviewsMissing ? `<div class="cards-note">История ответов не пишется: в Supabase нет таблицы <b>reviews</b>. ${isAdmin() ? 'Выполните SQL ещё раз, он добавит только недостающее. <button class="cards-btn" onclick="Cards.showSql()">Показать SQL</button>' : 'Обратитесь к владельцу сайта.'}</div>` : ''}
      <div class="stats-grid" data-tip-group>
        <div class="stat-card" data-tip="Сколько карточек вы повторили сегодня, сколько минут это заняло и какая доля ответов не «Снова»"><div class="stat-label">Сегодня</div><div class="stat-big">${t.count}</div><div class="stat-sub">повторений · ${t.timeMin} мин${t.correct !== null ? ` · ${t.correct}% верно` : ''} · новых ${t.learned}</div></div>
        <div class="stat-card" data-tip="Сколько дней подряд вы повторяли хотя бы одну карточку. Пропуск дня обнуляет серию"><div class="stat-label">Серия</div><div class="stat-big">${t.streak}</div><div class="stat-sub">дней подряд · активных дней ${activeDays}</div></div>
        <div class="stat-card" data-tip="Новые ещё ни разу не показывались, учатся — на шагах заучивания, молодые выучены с интервалом до 21 дня, зрелые — от 21 дня"><div class="stat-label">Карточки</div><div class="stat-big">${totalCards}</div><div class="stat-sub"><span class="c-new">${st.new} новых</span> · <span class="c-learn">${st.learning} учатся</span> · ${st.young} молодых · ${st.mature} зрелых</div></div>
        <div class="stat-card" data-tip="Все ответы за всё время и среднее число повторений в день, когда вы занимались"><div class="stat-label">Всего повторений</div><div class="stat-big">${rs.length}</div><div class="stat-sub">${activeDays ? Math.round(rs.length / activeDays) : 0} в активный день</div></div>
      </div>
      <div class="stat-section"><div class="stat-title">Активность</div>${calendarHtml(deckId)}</div>
      <div class="stat-section"><div class="stat-title">Повторения за 30 дней</div>${barChart(reviewsPerDay(deckId))}</div>
      <div class="stat-section"><div class="stat-title">Прогноз на 30 дней: сколько карточек подойдёт к повторению</div>${barChart(forecastItems(deckId), { color: 'var(--sage)' })}</div>
      <div class="stat-section"><div class="stat-title">Кнопки ответов</div>${btnRow('Заучивание', btn.learning)}${btnRow('Молодые', btn.young)}${btnRow('Зрелые', btn.mature)}<div class="cards-p">Молодые — выученные карточки с интервалом до 21 дня, зрелые — от 21 дня.</div></div>
      <div class="stat-section"><div class="stat-title">Интервалы выученных карточек</div>${barChart(intervalItems(deckId), { color: '#3b64b4' })}</div>
      <div class="stat-section"><div class="stat-title">Трудные слова</div>${hard.length ? `
        <div class="hard-list">${hard.map(x => `<button type="button" class="hard-row" onclick="Cards.editNote('${x.n.id}')"><b>${esc(x.n.word)}</b><span>${esc(mainRu(x.n))}</span><i>${x.misses} ${pluralRu(x.misses, 'ошибка', 'ошибки', 'ошибок')}</i></button>`).join('')}</div>
        <div class="drill-actions"><button class="cards-btn primary" onclick="Cards.drillHard(${deckId ? `'${deckId}'` : 'null'})">Учить их сейчас</button></div>`
        : '<div class="cards-empty">Пока ни одной ошибки — так держать</div>'}</div>`;
  }

  function cardFaces(card) {
    const n = noteById(card.note_id) || {};
    const mainRu = trVariants(n.translation)[0] || ''; // скобку с пояснением на лицо карточки не выносим
    const front = card.direction === 'it' ? n.word : (mainRu || n.word);
    const answer = card.direction === 'it' ? (n.translation || '—') : n.word;
    return { n, front, answer };
  }

  // ── Cloze: пример с пропуском и проверка введённого ответа ───────────────────
  // Слово в примере стоит в какой-то форме (cercare → cercando), поэтому ищем по основе:
  // отбрасываем окончание леммы и берём токены, начинающиеся с неё.
  // Ударения снимаем только с латиницы: в кириллице «й» раскладывается на «и» + значок, а это разные буквы
  const stripAccents = s => String(s || '').replace(/[A-Za-zÀ-ÿ]+/g, w => w.normalize('NFD').replace(/[̀-ͯ]/g, ''));
  const normAns = s => stripAccents(String(s || '').toLowerCase().replace(/ё/g, 'е')).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const IT_ARTICLE = /^(il|lo|la|l|i|gli|le|un|uno|una)\s+/;
  // ── Язык колоды ──────────────────────────────────────────────────────────────
  // Перевод всегда русский, а изучаемый язык — свойство колоды; у подколоды без своего языка он от родителя.
  // Итальянский связан со словарём сайта. Другие языки собирает только модель, и в словарь они не ходят
  // ни за данными, ни по ссылкам: иначе английское слово получило бы итальянскую статью в общей базе.
  // Направление карточки в базе остаётся 'it': там это значит «изучаемый язык → русский».
  const LANGS = {
    it: { code: 'IT', name: 'Итальянский', adv: 'по-итальянски', adj: 'итальянское', art: IT_ARTICLE, sample: 'frigorifero&#10;caffettiera&#10;tovagliolo; салфетка&#10;…' },
    en: { code: 'EN', name: 'Английский', adv: 'по-английски', adj: 'английское', art: /^(the|a|an|to)\s+/, sample: 'fridge&#10;teapot&#10;napkin; салфетка&#10;…' },
    de: { code: 'DE', name: 'Немецкий', adv: 'по-немецки', adj: 'немецкое', art: /^(der|die|das|den|dem|des|ein|eine|einen|einem|einer)\s+/, sample: 'Kühlschrank&#10;Teekanne&#10;Serviette; салфетка&#10;…' },
    fr: { code: 'FR', name: 'Французский', adv: 'по-французски', adj: 'французское', art: /^(le|la|les|l|un|une|des)\s+/, sample: 'réfrigérateur&#10;théière&#10;serviette; салфетка&#10;…' },
    es: { code: 'ES', name: 'Испанский', adv: 'по-испански', adj: 'испанское', art: /^(el|la|los|las|un|una|unos|unas)\s+/, sample: 'nevera&#10;tetera&#10;servilleta; салфетка&#10;…' }
  };
  // Флаги рисуем сами: эмодзи-флагов в Windows нет, вместо них показались бы буквы «IT» и «GB»
  const stripes = (dir, colors) => colors.map((c, i) => dir === 'v'
    ? `<rect x="${i * 20}" width="20" height="40" fill="${c}"/>`
    : `<rect y="${(i * 40 / 3).toFixed(2)}" width="60" height="13.4" fill="${c}"/>`).join('');
  const FLAGS = {
    it: stripes('v', ['#009246', '#fff', '#ce2b37']),
    en: '<rect width="60" height="40" fill="#012169"/><path d="M0 0L60 40M60 0L0 40" stroke="#fff" stroke-width="8"/><path d="M0 0L60 40M60 0L0 40" stroke="#c8102e" stroke-width="3"/><path d="M30 0V40M0 20H60" stroke="#fff" stroke-width="13"/><path d="M30 0V40M0 20H60" stroke="#c8102e" stroke-width="8"/>',
    de: stripes('h', ['#000', '#dd0000', '#ffce00']),
    fr: stripes('v', ['#0055a4', '#fff', '#ef4135']),
    es: '<rect width="60" height="40" fill="#aa151b"/><rect y="10" width="60" height="20" fill="#f1bf00"/>'
  };
  const flagSvg = k => `<svg viewBox="0 0 60 40" aria-hidden="true">${FLAGS[k]}</svg>`;
  function deckLang(id) {
    let d = id ? deckById(id) : null;
    while (d) { if (d.lang) return LANGS[d.lang] ? d.lang : 'it'; d = d.parent_id ? deckById(d.parent_id) : null; }
    return 'it';
  }
  const langOf = n => LANGS[deckLang(n.deck_id)];
  const inDict = n => deckLang(n.deck_id) === 'it';
  function itStem(word) {
    const w = normAns(word);
    const s = w.replace(/(arsi|ersi|irsi|are|ere|ire|zione|mente)$/, '').replace(/[aeio]$/, '');
    return s.length >= 3 ? s : w;
  }
  // Разбивает пример на токены и помечает те, что относятся к слову карточки
  function clozeTokens(n) {
    const example = n.example, word = n.word;
    if (!example || !word) return null;
    const parts = normAns(word).split(' ').filter(w => w.length > 1);
    // Правила окончаний итальянские. В других языках ищем само слово и его ближайшие формы, а короткое —
    // только целиком: иначе в «to go» пропуском стало бы и «tomorrow»
    const dict = inDict(n), stems = parts.map(p => dict ? itStem(p) : p.length >= 4 ? p : null), tail = dict ? 6 : 3;
    const tokens = example.split(/(\p{L}[\p{L}'’]*)/u).filter(t => t !== '');
    let hits = 0;
    const out = tokens.map(t => {
      if (!/^\p{L}/u.test(t)) return { t, hit: false, word: false };
      const nt = normAns(t);
      const hit = stems.some((s, i) => nt === parts[i] || (s && nt.startsWith(s) && nt.length <= s.length + tail));
      if (hit) hits++;
      return { t, hit, word: true };
    });
    // Если в примере не нашлось ни одного слова карточки (или меньше половины у выражения) — пропуска не будет
    if (!hits || hits < Math.ceil(parts.length / 2)) return null;
    return out;
  }
  // HTML примера: mode = 'gap' (слово скрыто) | 'mark' (слово выделено). Остальные слова кликабельны, как в статье.
  function sentenceHtml(tokens, mode, clickable) {
    return tokens.map(x => {
      if (!x.word) return esc(x.t);
      // Изучаемое слово не кликабельно: подсказка по нему выдала бы ответ
      if (x.hit) return mode === 'gap' ? `<span class="cloze-gap" style="min-width:${Math.max(3, x.t.length) * 0.6}em"></span>` : `<span class="cloze-hit">${esc(x.t)}</span>`;
      return clickable ? makeClickable(x.t) : esc(x.t);
    }).join('');
  }
  // Что считается верным ответом: для RU→IT — слово, форма из примера, с артиклем и без;
  // для IT→RU — любой из вариантов перевода через «;» или «,», без пояснений в скобках
  function answerVariants(card, n, tokens) {
    const out = [];
    if (card.direction === 'it') {
      (n.translation || '').replace(/\([^)]*\)/g, '').split(/[;,\/]/).map(s => s.trim()).filter(Boolean).forEach(s => out.push(s));
      // Пояснение, написанное целиком без скобок, тоже верно: «заниматься видом деятельности».
      // Режем только по разделителям вне скобок, чтобы запятая внутри пояснения не рвала вариант
      (n.translation || '').split(/[;,\/](?![^(]*\))/).map(s => s.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim())
        .filter(s => s && !out.includes(s)).forEach(s => out.push(s));
    } else {
      // Верен любой из синонимов карточки: «предприниматель» — это и imprenditore, и uomo d'affari
      wordVariants(n).forEach(v => {
        const w = v.replace(/["“”„«»]/g, '').trim(); if (!w) return;
        out.push(w); const bare = w.replace(langOf(n).art, ''); if (bare !== w) out.push(bare);
      });
      if (tokens) { const form = tokens.filter(x => x.hit).map(x => x.t).join(' '); if (form && !out.includes(form)) out.push(form); }
    }
    return out;
  }
  // Посимвольное сравнение через наибольшую общую подпоследовательность, как в Anki:
  // в строке ответа лишние символы красные, пропущенные показаны дефисом; в строке образца пропущенные красные
  function charDiff(typed, correct) {
    const a = [...typed], b = [...correct];
    const key = ch => stripAccents(ch.toLowerCase().replace('ё', 'е'));
    const n = a.length, m = b.length, dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = key(a[i]) === key(b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const typedOut = [], correctOut = []; let i = 0, j = 0;
    while (i < n && j < m) {
      if (key(a[i]) === key(b[j])) { typedOut.push({ ch: a[i], cls: 'ok' }); correctOut.push({ ch: b[j], cls: 'ok' }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { typedOut.push({ ch: a[i], cls: 'bad' }); i++; }
      else { typedOut.push({ ch: '-', cls: 'miss' }); correctOut.push({ ch: b[j], cls: 'miss' }); j++; }
    }
    while (i < n) { typedOut.push({ ch: a[i++], cls: 'bad' }); }
    while (j < m) { typedOut.push({ ch: '-', cls: 'miss' }); correctOut.push({ ch: b[j++], cls: 'miss' }); }
    return { typedOut, correctOut };
  }
  // art — артикли языка, если ответ пишут на изучаемом языке; у русского ответа их нет
  function checkTyped(typed, variants, art) {
    // Пояснение в скобках не часть ответа: варианты перевода сравниваются без скобок, значит и ответ тоже.
    // Иначе «заниматься (видом деятельности)», написанное слово в слово, не совпадало с «заниматься»
    const bare = String(typed || '').replace(/\([^)]*\)?/g, ' ').replace(/\s+/g, ' ').trim();
    if (bare && bare !== String(typed).trim()) {
      const r = checkTyped(bare, variants, art);
      if (r && r.ok) return { ...r, ...charDiff(String(typed).trim(), String(typed).trim()) };
    }
    let t = normAns(typed);
    if (!t) return null;
    const article = art || IT_ARTICLE;
    const withoutArticle = s => normAns(s).replace(article, '');
    // У l'egitto после нормализации артикль отделён пробелом, а в исходной строке — апострофом.
    // Убираем его и из показа, чтобы необязательный артикль не считался лишними двумя символами.
    const stripRawArticle = s => String(s || '').trim().replace(/^[^\s'’ʼ`]+(?:\s+|['’ʼ`])/, '');
    if (art && art.test(t)) { t = t.replace(art, ''); typed = stripRawArticle(typed); }
    const tBare = t;
    // точное совпадение с любым вариантом — без учёта регистра, знаков препинания, ударений и артикля
    let best = variants.find(v => { const nv = normAns(v); return nv === t || nv === tBare || withoutArticle(v) === tBare; });
    if (best) {
      // Ответ уже признан верным: различие апострофов или необязательный артикль не должно выглядеть ошибкой.
      const shown = String(typed || '').trim();
      return { ok: true, near: false, best, ...charDiff(shown, shown) };
    }
    // Несколько вариантов подряд («смешной забавный», «смешной, забавный»): разбираем ответ на куски,
    // каждый из которых — один из вариантов перевода (вариант может быть из нескольких слов)
    const multi = segmentByVariants(t, typed, variants, article);
    if (multi) return multi;
    // иначе ближайший вариант по длине общей подпоследовательности; одна опечатка в длинном слове — «почти»
    let bestScore = -1;
    variants.forEach(v => { const nv = withoutArticle(v); const d = charDiff(tBare, nv); const score = d.correctOut.filter(x => x.cls === 'ok').length / Math.max(tBare.length, nv.length); if (score > bestScore) { bestScore = score; best = v; } });
    if (!best) return null;
    const shownBest = article.test(normAns(best)) ? stripRawArticle(best) : best;
    const d = charDiff(String(typed || '').trim(), shownBest);
    // Считаем опечатки только в самом слове: l'egito — одна опечатка, а не артикль плюс опечатка.
    const comparison = charDiff(tBare, withoutArticle(best));
    const errors = comparison.typedOut.filter(x => x.cls !== 'ok').length;
    const near = withoutArticle(best).length >= 4 && errors <= 2;
    return { ok: false, near, best, ...d };
  }
  // Разбор ответа по словам: dp[i] — лучший разбор первых i слов, где кусок либо совпадает с вариантом
  // (штраф 0), либо одно лишнее слово (штраф 1). Артикль необязателен перед каждым вариантом, не только в начале ответа.
  function segmentByVariants(t, typedRaw, variants, article) {
    const words = t.split(' ');
    const vars = variants.map(v => ({ v, w: normAns(v).replace(article, '').split(' ') })).filter(x => x.w[0]);
    const dp = [{ cost: 0, parts: [], matched: 0 }];
    for (let i = 0; i < words.length; i++) {
      if (!dp[i]) continue;
      vars.forEach(({ v, w }) => {
        const direct = w.every((x, k) => words[i + k] === x);
        const articulated = !direct && article.test(words[i] + ' ') && w.every((x, k) => words[i + k + 1] === x);
        if (direct || articulated) {
          const n = w.length + (articulated ? 1 : 0);
          const cand = { cost: dp[i].cost, parts: [...dp[i].parts, { n, ok: true, v }], matched: dp[i].matched + 1 };
          if (!dp[i + n] || cand.cost < dp[i + n].cost) dp[i + n] = cand;
        }
      });
      const skip = { cost: dp[i].cost + 1, parts: [...dp[i].parts, { n: 1, ok: false }], matched: dp[i].matched };
      if (!dp[i + 1] || skip.cost < dp[i + 1].cost) dp[i + 1] = skip;
    }
    const res = dp[words.length];
    if (!res || res.matched === 0 || res.matched < 2 && res.cost > 0) return null; // один узнанный кусок среди мусора — это не «почти»
    // Показ: слова ответа в исходном написании, узнанные зелёным, лишние красным
    let shown = typedRaw.trim().split(/\s+/).map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
    if (shown.length !== words.length) shown = words;
    const typedOut = []; let i = 0;
    res.parts.forEach((p, idx) => {
      if (idx) typedOut.push({ ch: ' ', cls: 'ok' });
      typedOut.push(...[...shown.slice(i, i + p.n).join(' ')].map(ch => ({ ch, cls: p.ok ? 'ok' : 'bad' })));
      i += p.n;
    });
    const ok = res.cost === 0;
    const best = res.parts.filter(p => p.ok).map(p => p.v).join('; ');
    const correctOut = [...variants.join('; ')].map(ch => ({ ch, cls: 'ok' }));
    return { ok, near: !ok, best, typedOut, correctOut };
  }
  const diffHtml = arr => arr.map(x => `<span class="typed-${x.cls}">${esc(x.ch)}</span>`).join('');

  function renderStudy(el) {
    const deck = deckById(S.deckId); const c = counts(cardsOfNotes(notesInDeck(S.deckId)));
    const head = `
      <div class="study-topbar">
        <button class="cards-back" onclick="goBack()" title="К колодам">←</button>
        <div class="cards-head-counts"><span class="c-new">${c.new}</span><span class="c-learn">${c.learn}</span><span class="c-due">${c.due}</span></div>
        <div class="cards-head-deck">${esc(deck ? deck.name : 'все колоды')}${S.tagFilter ? ` · #${esc(S.tagFilter)}` : ''}</div>
        <button class="cards-undo ${S.undo ? '' : 'disabled'}" onclick="Cards.undo()" title="Отменить ответ">${svgIcon('undo')}</button>
        <button class="cards-edit ${S.current ? '' : 'disabled'}" onclick="Cards.editCurrent()" title="Редактировать карточку (E)">${svgIcon('edit')}</button>
      </div>` + progressHtml((S.session || {}).n || 0, ((S.session || {}).n || 0) + S.queue.length + (S.current ? 1 : 0));
    if (!S.current) {
      // Итог сессии: сколько прошли, доля верных, когда подойдут следующие
      const s = S.session || { start: Date.now(), n: 0, again: 0 };
      const scopeNotes = S.tagFilter ? notesInDeck(S.deckId).filter(n => (n.tags || []).includes(S.tagFilter)) : notesInDeck(S.deckId);
      const now = Date.now();
      const next = cardsOfNotes(scopeNotes).filter(k => k.state !== 'new' && k.dueMs > now).reduce((m, k) => Math.min(m, k.dueMs), Infinity);
      const mins = Math.max(1, Math.round((now - s.start) / 60000));
      const summary = s.n ? `<div class="study-summary">${s.n} ${pluralRu(s.n, 'карточка', 'карточки', 'карточек')} за ${mins} мин · верно ${Math.round((1 - s.again / s.n) * 100)}%</div>` : '';
      const nextTxt = isFinite(next) ? `Следующие подойдут через ${fmtInterval(next - now)}` : (scopeNotes.length ? '' : 'Здесь пока нет карточек');
      el.innerHTML = head + `<div class="study-body"><div class="cards-done"><div class="cards-done-mark">✓</div><div>На сегодня ${S.deckId ? 'в этой колоде' : 'по всем колодам'} всё.</div>${summary}${nextTxt ? `<div class="study-summary sub">${nextTxt}</div>` : ''}<div class="drill-actions">${relearnBtn(s)}<button class="cards-btn" onclick="goBack()">К колодам</button></div></div></div>`;
      return;
    }
    const { n, front, answer } = cardFaces(S.current);
    const isIt = S.current.direction === 'it';
    const lang = langOf(n), dict = inDict(n);
    const linked = s => dict ? makeClickable(s) : esc(s); // ссылки в статьи — только у слов из словаря сайта
    const phrased = s => dict && isPhrase(s);
    // Слова фразы на лицевой стороне кликабельны только после ответа: шторка по наведению показала бы перевод
    const tokens = clozeTokens(n);
    // Лицевая сторона: пример с пропуском (RU→IT) или с выделенным словом (IT→RU); слова примера кликабельны
    const sentence = tokens ? `<div class="study-box study-sentence"><div class="study-box-label">Пример</div><div class="study-box-text italic">${sentenceHtml(tokens, S.revealed || isIt ? 'mark' : 'gap', dict)}</div></div>`
      : (S.revealed && n.example ? `<div class="study-box"><div class="study-box-label">Пример</div><div class="study-box-text italic">${linked(n.example)}</div></div>` : '');
    const chk = S.check;
    const typedBlock = S.revealed && chk ? `
        <div class="study-typed ${chk.ok ? 'ok' : chk.near ? 'near' : 'bad'}">
          <div class="study-typed-line">${diffHtml(chk.typedOut)}</div>
          <div class="study-typed-arrow">${chk.ok ? '✓ верно' : chk.near ? '≈ почти' : '✗'}</div>
          ${chk.ok ? '' : `<div class="study-typed-line correct">${diffHtml(chk.correctOut)}</div>`}
        </div>` : '';
    const input = !S.revealed ? `
        <div class="study-input-wrap">
          <input class="study-input" id="studyInput" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done"
            placeholder="${isIt ? 'перевод' : `слово ${lang.adv}`}" onkeydown="if(event.key==='Enter'||(event.key===' '&&!this.value.trim())){event.preventDefault();Cards.submitTyped(this.value)}else if(event.key==='Escape'){this.blur()}">
        </div>` : '';
    const back = S.revealed ? `
        <div class="study-rule"></div>
        ${typedBlock}
        <div class="study-answer">${!isIt && phrased(answer) ? phraseHtml(answer) : esc(answer)}</div>
        ${altHtml(n, true)}
        ${n.phonetic ? `<div class="study-ipa">${esc(n.phonetic)}</div>` : ''}
        ${sentence}
        ${n.meaning ? `<div class="study-box"><div class="study-box-label">Значение</div><div class="study-box-text">${linked(n.meaning)}</div></div>` : ''}
        ${(n.tags || []).length ? `<div class="study-tags">${n.tags.map(t => `<span class="tag-chip">#${esc(t)}</span>`).join('')}</div>` : ''}
        ${dict ? `<button class="study-article" data-note-word="${esc(n.word || '')}" onclick="Cards.openNoteArticle(this.dataset.noteWord)">открыть статью ${svgIcon('external')}</button>` : ''}` : `${sentence}${input}`;
    const suggested = chk ? (chk.ok ? 3 : chk.near ? 2 : 1) : 0;
    const buttons = S.revealed ? `
      <div class="study-buttons">
        <button class="sb again ${suggested === 1 ? 'suggested' : ''}" onclick="Cards.answer(1)"><small>${previewLabel(S.current, 1)}</small>Снова</button>
        <button class="sb hard ${suggested === 2 ? 'suggested' : ''}" onclick="Cards.answer(2)"><small>${previewLabel(S.current, 2)}</small>Трудно</button>
        <button class="sb good ${suggested === 3 ? 'suggested' : ''}" onclick="Cards.answer(3)"><small>${previewLabel(S.current, 3)}</small>Хорошо</button>
        <button class="sb easy" onclick="Cards.answer(4)"><small>${previewLabel(S.current, 4)}</small>Легко</button>
      </div>` : `<div class="study-buttons"><button class="sb show" onclick="Cards.reveal()">Показать ответ</button></div>`;
    el.innerHTML = head + `
      <div class="study-body">
        <div class="study-card ${S.current.direction}">
          <div class="study-dir">${isIt ? `${lang.code} → RU` : `RU → ${lang.code}`}${S.current.state === 'new' ? ' · новая' : ''}</div>
          <div class="study-front">${isIt && phrased(front) && S.revealed ? phraseHtml(front) : esc(front)}</div>
          ${back}
        </div>
      </div>
      <div class="study-footer">${buttons}<div class="study-hint">${S.revealed ? 'Клавиши 1–4 — оценка, Enter — «Хорошо», E — править, Esc — выйти' : 'Enter — проверить ответ, пустой Enter или пробел — показать, E — править, Esc — выйти'}</div></div>`;
    // На компьютере курсор сразу в поле ответа; на телефоне клавиатуру не поднимаем, пока не тронут поле
    const inp = document.getElementById('studyInput');
    if (inp && !(typeof isTouchDevice === 'function' && isTouchDevice())) inp.focus();
  }

  // ── Тренировка: режимы как в Quizlet ─────────────────────────────────────────
  // Карточки, заучивание, тест и подбор — упражнения на тех же словах. Расписание повторений
  // они не трогают: промах в игре на скорость не должен сбрасывать выученное слово.
  const DRILL_DIR_KEY = 'dizionario_drill_dir', TEST_OPTS_KEY = 'dizionario_test_opts', MATCH_BEST_KEY = 'dizionario_match_best';
  const DRILL_MODES = [
    { key: 'flash', name: 'Карточки', icon: 'layers', sub: 'Листать и переворачивать' },
    { key: 'learn', name: 'Заучивание', icon: 'zap', sub: 'Сначала выбор, потом письмо' },
    { key: 'test', name: 'Тест', icon: 'list', sub: 'Вопросы разных видов с оценкой' },
    { key: 'match', name: 'Подбор', icon: 'shuffle', sub: 'Пары на время' },
  ];
  const DIR_LABEL = { it: c => `${c} → RU`, ru: c => `RU → ${c}`, mix: () => 'вперемешку' };
  // Подпись языка в переключателе. «Все колоды» могут быть на разных языках — тогда пишем просто «слово»
  const poolCode = d => { const codes = new Set(d.pool.map(n => langOf(n).code)); return codes.size === 1 ? [...codes][0] : 'СЛОВО'; };
  const LEARN_ROUND = 7, MATCH_PAIRS = 6;
  const lsGet = (k, def) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? def : v; } catch (e) { return def; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  const drillDir = () => { const d = lsGet(DRILL_DIR_KEY, 'it'); return DIR_LABEL[d] ? d : 'it'; };
  const pickDir = (d = drillDir()) => d === 'mix' ? (Math.random() < .5 ? 'it' : 'ru') : d;
  function shuffle(arr) { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  const drillPool = deckId => scopeNotes(deckId).filter(n => n.word && n.translation);
  // Направление it — показываем слово, ждём перевод; ru — наоборот. На лицо идёт главный перевод, без пояснений
  const mainRu = n => trVariants(n.translation)[0] || n.translation || '';
  const askText = (n, dir) => dir === 'it' ? n.word : mainRu(n);
  const ansText = (n, dir) => dir === 'it' ? n.translation : n.word;
  const ruSet = n => new Set(trVariants(n.translation).map(normAns));
  // Отвлекающие варианты: слова, чей перевод не пересекается с переводом загаданного, иначе
  // в выборе окажутся два верных ответа (casa и abitazione — оба «дом»). Мало слов в колоде — добираем из остальных
  function distractors(n, dir, pool, k) {
    const mine = ruSet(n), seen = new Set([normAns(ansText(n, dir))]), out = [];
    const ok = x => {
      if (x === n || !x.word || !x.translation || out.includes(x) || normAns(x.word) === normAns(n.word)) return false;
      if ([...ruSet(x)].some(v => mine.has(v))) return false;
      const key = normAns(ansText(x, dir)); if (!key || seen.has(key)) return false;
      seen.add(key); return true;
    };
    for (const x of [...shuffle(pool), ...shuffle(S.notes)]) { if (out.length >= k) break; if (ok(x)) out.push(x); }
    return out;
  }
  // ── Тренировка → расписание ─────────────────────────────────────────────────
  // Карточка в расписании — единственная память о слове, упражнения дают о ней сведения разной силы:
  // recall — написал сам, recognize — выбрал или узнал, self — сам себе сказал «ещё учу».
  // Продвинуть карточку может только recall, сигнал тревоги — любое упражнение:
  //  · написал по карточке, которой подошёл срок (прошло ≥ 80% интервала, у заучиваемых — срок наступил),
  //    — ответ как в повторении: верно «Хорошо», опечатка «Трудно», ошибка «Снова»;
  //  · ошибся по выученной в остальных случаях — слово шаткое: остаток срока пополам, но не раньше
  //    завтра, лёгкость не трогаем (провал узнавания — не провал памяти);
  //  · новые слова продвигает только заучивание, пройденное до конца (graduateNew);
  //  · не больше одного сдвига расписания на карточку в день; Подбор расписание не трогает вовсе:
  //    там ошибаются от спешки
  const DUE_SHARE = 0.8;
  const cardFor = (n, dir) => S.cards.find(c => c.note_id === n.id && c.direction === dir);
  const trainedToday = card => { const t0 = startOfDay(Date.now()); return S.reviews.some(r => r.card_id === card.id && r.applied && r.atMs >= t0); };
  function cardIsDue(card) {
    const now = Date.now();
    if (card.state === 'review') { const iv = Math.max(1, card.interval_days || 1) * DAY; return card.dueMs - now <= iv * (1 - DUE_SHARE); }
    return card.dueMs <= now + LEARN_AHEAD_MIN * MIN;
  }
  function saveCard(card) {
    const body = { state: card.state, step: card.step, due: card.due, interval_days: card.interval_days, ease: card.ease, reps: card.reps, lapses: card.lapses };
    sb(`cards?id=eq.${card.id}`, { method: 'PATCH', body }).catch(e => showToast('⚠ Не сохранилось: ' + e.message));
  }
  function logTraining(card, before, rating, source, applied) {
    const note = noteById(card.note_id);
    const rev = { card_id: card.id, note_id: card.note_id, deck_id: note ? note.deck_id : null, rating, prev_state: before.state, new_state: card.state,
      prev_interval: before.interval_days || 0, interval_days: card.interval_days || 0, took_ms: 0, source, applied };
    const local = { ...rev, atMs: Date.now(), reviewed_at: new Date().toISOString() };
    S.reviews.push(local);
    if (S.hasSource && !S.reviewsMissing) sb('reviews', { method: 'POST', body: rev }).then(rows => { if (rows && rows[0]) local.id = rows[0].id; }).catch(e => console.warn('training log:', e));
  }
  // result: 'ok' | 'near' | 'miss'. Возвращает, что стало с карточкой: 'advanced' | 'lapsed' | 'shaky' | null
  function trainEvidence(d, n, dir, kind, result) {
    const card = cardFor(n, dir); if (!card) return null;
    const source = d.source || d.mode, before = { ...card }, rating = result === 'ok' ? 3 : result === 'near' ? 2 : 1;
    let effect = null;
    if (card.state !== 'new' && source !== 'match' && !trainedToday(card)) {
      if (kind === 'recall' && cardIsDue(card)) { Object.assign(card, schedule(card, rating)); effect = rating === 1 ? 'lapsed' : 'advanced'; }
      else if (result === 'miss' && card.state === 'review') {
        const now = Date.now(), due = Math.max(startOfDay(now) + DAY, now + (card.dueMs - now) / 2);
        if (due < card.dueMs) { card.dueMs = due; card.due = new Date(due).toISOString(); effect = 'shaky'; }
      }
      if (effect) saveCard(card);
    }
    // «Знаю» в Карточках ничего не доказывает — его в историю не пишем
    if (!(kind === 'self' && result === 'ok')) logTraining(card, before, rating, source, !!effect);
    if (effect) { d.fx = d.fx || {}; (d.fx[effect] = d.fx[effect] || new Set()).add(n.id); if (window.refreshHomeDue) refreshHomeDue(); }
    return effect;
  }
  // Новое слово прошло заучивание до конца: чисто — сразу в повторение через день, с ошибками —
  // на второй шаг заучивания, и повторение покажет его минут через десять
  function graduateNew(d, n, dir, clean) {
    const card = cardFor(n, dir); if (!card || card.state !== 'new') return;
    const before = { ...card };
    let after = schedule(card, 3); if (clean) after = schedule(after, 3);
    Object.assign(card, after); saveCard(card); logTraining(card, before, 3, d.source || d.mode, true);
    d.fx = d.fx || {}; (d.fx.started = d.fx.started || new Set()).add(n.id);
    if (window.refreshHomeDue) refreshHomeDue();
  }
  // Строка итога: что тренировка сделала с расписанием. Пусто — тоже ответ, с объяснением почему
  function fxLine(d) {
    const f = d.fx || {}, c = k => (f[k] ? f[k].size : 0);
    const parts = [c('started') && `новых в повторении: ${c('started')}`, c('advanced') && `продвинуто: ${c('advanced')}`,
      c('shaky') && `покажутся раньше: ${c('shaky')}`, c('lapsed') && `вернулось на заучивание: ${c('lapsed')}`].filter(Boolean);
    return `<div class="study-summary sub fx-line">${parts.length ? 'Расписание: ' + parts.join(' · ') : 'Расписание не изменилось: этим словам ещё рано на повторение'}</div>`;
  }
  const checkWritten = (n, dir, typed) => checkTyped(typed, answerVariants({ direction: dir }, n, clozeTokens(n)), dir === 'ru' ? langOf(n).art : null);
  const progressHtml = (done, total) => `<div class="drill-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}"><i style="width:${total ? Math.min(100, Math.round(done / total * 100)) : 0}%"></i></div>`;
  const fmtSec = ms => (ms / 1000).toFixed(1).replace('.', ',') + ' с';
  const matchKey = deckId => deckId || 'all';

  // opts.items — заучивание по конкретным карточкам: направление закреплено, его переключатель скрыт
  function newDrill(mode, deckId, pool = drillPool(deckId), opts = {}) {
    const d = { mode, deckId, pool, opts, source: opts.source || mode, fixedDir: !!opts.items, fx: {} };
    if (mode === 'flash') Object.assign(d, { queue: shuffle(pool).map(n => ({ n, dir: pickDir() })), i: 0, flipped: false, known: new Set(), round: 1, roundKnown: 0, hist: [] });
    if (mode === 'learn') {
      // Выбор из вариантов возможен, только если есть хотя бы ещё одно слово; иначе сразу письмо
      const level = S.notes.length > 1 ? 0 : 1;
      const items = opts.items ? opts.items.map(x => ({ n: x.n, dir: x.dir })) : pool.map(n => ({ n, dir: pickDir() }));
      Object.assign(d, { items: shuffle(items).map(x => ({ ...x, level, miss: 0 })), roundNo: 0 });
      learnRound(d);
    }
    if (mode === 'test') Object.assign(d, { phase: 'setup', opts: { count: 20, dir: drillDir(), types: { tf: true, mc: true, write: true }, ...lsGet(TEST_OPTS_KEY, {}) } });
    if (mode === 'match') Object.assign(d, { phase: 'ready' });
    return d;
  }
  // Заучивание по трудным словам из статистики
  function drillHard(deckId) {
    const pool = hardNotes(deckId).map(x => x.n).filter(n => n.word && n.translation);
    if (!pool.length) return;
    pushView('drill');
    S.deckId = deckId; S.view = 'drill'; S.drill = newDrill('learn', deckId, pool); render();
  }
  function ensureCardsMode() {
    if (typeof currentMode !== 'undefined' && currentMode !== 'cards') {
      currentMode = 'cards';
      if (typeof applyModeUI === 'function') applyModeUI('cards');
      if (typeof showState === 'function') showState('cards');
    }
  }
  function startDrill(mode, deckId) {
    if (window.Auth && !Auth.require('Войдите, чтобы учить карточки')) return;
    ensureCardsMode();
    const go = () => {
      const pool = drillPool(deckId);
      if (!pool.length) { showToast('В колоде пока нет слов'); return; }
      if (mode !== 'flash' && pool.length < 2) { showToast('Для этого режима нужно хотя бы два слова'); return; }
      pushView('drill');
      S.deckId = deckId; S.view = 'drill'; S.drill = newDrill(mode, deckId, pool); render();
    };
    if (S.loaded) go(); else loadAll().then(go);
  }

  // ── Карточки: перевернуть, отметить «знаю» или «ещё учу»; неотмеченные идут на следующий круг
  function renderFlash(d) {
    const total = d.pool.length, done = d.known.size;
    const head = drillTop(d, `${done} / ${total}`, true) + progressHtml(done, total);
    if (done >= total) return head + doneHtml(`Все ${total} ${pluralRu(total, 'слово', 'слова', 'слов')} отмечены «знаю»`,
      `${d.round} ${pluralRu(d.round, 'круг', 'круга', 'кругов')}${d.fx.shaky ? ` · покажутся раньше: ${d.fx.shaky.size}` : ''}`,
      `<button class="cards-btn primary" onclick="Cards.drillDo('restart')">Пройти заново</button><button class="cards-btn" onclick="Cards.drillDo('mode', 'learn')">Заучивание</button>`);
    if (d.i >= d.queue.length) {
      const left = total - done;
      return head + `<div class="study-body"><div class="cards-done"><div>Круг ${d.round}: знаю ${d.roundKnown} из ${d.queue.length}</div>
        <div class="study-summary">Осталось ${left} ${pluralRu(left, 'слово', 'слова', 'слов')}</div>
        <div class="drill-actions"><button class="cards-btn primary" onclick="Cards.drillDo('nextRound')">Следующий круг</button><button class="cards-btn" onclick="Cards.drillDo('restart')">Начать сначала</button></div></div></div>
        <div class="study-footer"><div class="study-hint">Enter — следующий круг</div></div>`;
    }
    const it = d.queue[d.i], n = it.n;
    // Итальянская сторона — слово с транскрипцией и примером, русская — перевод. Какая из них лицом, решает направление
    const itFace = `<div class="flash-word">${esc(n.word)}</div>
          ${n.phonetic ? `<div class="flash-ipa">${esc(n.phonetic)}</div>` : ''}
          ${altHtml(n, false)}
          ${n.example ? `<div class="flash-ex">${esc(n.example)}</div>` : ''}`;
    const ruFace = `<div class="flash-tr">${esc(n.translation)}</div>`;
    const [front, back] = it.dir === 'it' ? [itFace, ruFace] : [ruFace, itFace];
    return head + `
      <div class="study-body flash-body">
        <div class="flash-stage">
          <div class="flash-card${d.flipped ? ' flipped' : ''}" id="flashCard" role="button" tabindex="0" aria-label="Перевернуть карточку">
            <div class="flash-inner">
              <div class="flash-face front">${front}<div class="flash-side">${d.i + 1} из ${d.queue.length}</div></div>
              <div class="flash-face back">${back}<div class="flash-side">${d.i + 1} из ${d.queue.length}</div></div>
            </div>
            <div class="flash-tag learn">ещё учу</div>
            <div class="flash-tag know">знаю</div>
          </div>
        </div>
      </div>
      <div class="study-footer">
        <div class="study-buttons two">
          <button class="sb again" onclick="Cards.drillDo('swipe', 0)">Ещё учу</button>
          <button class="sb good" onclick="Cards.drillDo('swipe', 1)">Знаю</button>
        </div>
        <div class="study-hint">Нажатие или пробел — перевернуть, свайп или ← → — ещё учу / знаю, Z — вернуть карточку, Esc — выйти</div>
      </div>`;
  }
  // Переворот и свайп идут по живому элементу, без перерисовки, иначе анимация оборвётся
  const SWIPE_PX = 90;
  // Поворот до ребра, смена стороны, поворот обратно: без backface-visibility, которую часть мобильных браузеров не держит
  function flashFlip(d) {
    const card = document.getElementById('flashCard'); if (!card || d.leaving || d.turning) return;
    const inner = card.querySelector('.flash-inner');
    d.turning = true; inner.classList.add('turn');
    setTimeout(() => { d.flipped = !d.flipped; card.classList.toggle('flipped', d.flipped); }, 140);
    setTimeout(() => { inner.classList.remove('turn'); d.turning = false; }, 290);
  }
  function flashSwipe(d, known) {
    const card = document.getElementById('flashCard');
    if (d.leaving || !d.queue[d.i]) return;
    if (!card) { drillDo('know', known); return; }
    d.leaving = true;
    card.classList.add(known ? 'to-know' : 'to-learn'); card.style.setProperty('--swipe', 1);
    card.style.transform = `translateX(${known ? 130 : -130}vw) rotate(${known ? 24 : -24}deg)`;
    setTimeout(() => { d.leaving = false; if (S.view === 'drill' && S.drill === d) drillDo('know', known); }, 230);
  }
  function bindFlash(d) {
    const card = document.getElementById('flashCard'); if (!card) return;
    let x0 = null, dx = 0, t0 = 0, moved = false;
    const drag = x => {
      card.style.transform = x ? `translateX(${x}px) rotate(${x / 18}deg)` : '';
      card.style.setProperty('--swipe', Math.min(1, Math.abs(x) / SWIPE_PX));
      card.classList.toggle('to-know', x > 0); card.classList.toggle('to-learn', x < 0);
    };
    const start = x => { if (d.leaving) return; x0 = x; dx = 0; t0 = Date.now(); moved = false; card.classList.add('dragging'); };
    const move = x => { if (x0 === null) return; dx = x - x0; if (Math.abs(dx) > 4) drag(dx); };
    const finish = () => {
      if (x0 === null) return;
      x0 = null; card.classList.remove('dragging'); moved = Math.abs(dx) >= 8;
      // Засчитываем и длинную протяжку, и короткий быстрый бросок
      const fling = Math.abs(dx) >= 40 && Math.abs(dx) / Math.max(1, Date.now() - t0) > 0.5;
      if (Math.abs(dx) >= SWIPE_PX || fling) { flashSwipe(d, dx > 0 ? 1 : 0); return; }
      drag(0);
    };
    // Палец — через touch-события: в pointer-событиях мобильный браузер забирал жест себе и слал pointercancel
    // через пару пикселей. Здесь прокрутку глушим сами (preventDefault на touchmove), и жест остаётся у карточки
    card.addEventListener('touchstart', e => { if (e.touches.length === 1) start(e.touches[0].clientX); else finish(); }, { passive: true });
    card.addEventListener('touchmove', e => { if (x0 === null) return; e.preventDefault(); move(e.touches[0].clientX); }, { passive: false });
    card.addEventListener('touchend', finish);
    card.addEventListener('touchcancel', finish);
    // Мышь — через pointer-события с захватом, чтобы протяжка не рвалась за краем карточки
    card.addEventListener('pointerdown', e => {
      if (e.pointerType === 'touch' || e.button !== 0) return;
      start(e.clientX); try { card.setPointerCapture(e.pointerId); } catch (err) {}
    });
    card.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') move(e.clientX); });
    card.addEventListener('pointerup', e => { if (e.pointerType !== 'touch') finish(); });
    card.addEventListener('pointercancel', e => { if (e.pointerType !== 'touch') finish(); });
    // Переворот — по обычному клику. После протяжки клик не считаем
    card.addEventListener('click', () => { if (moved) { moved = false; return; } flashFlip(d); });
  }

  // ── Заучивание: круги по семь слов; каждое слово сначала угадать из четырёх, потом написать.
  // Ошибка возвращает слово в конец круга, освоено — когда пройдены обе ступени
  function learnRound(d) {
    const left = d.items.filter(x => x.level < 2);
    if (!left.length) { d.q = null; d.summary = false; return; }
    // Начатые слова доучиваем раньше новых, чтобы круги не расползались по всей колоде
    const started = left.filter(x => x.level > 0 || x.miss), fresh = left.filter(x => !(x.level > 0 || x.miss));
    d.round = shuffle([...started, ...fresh].slice(0, LEARN_ROUND)); d.round.forEach(x => { x.requeued = false; });
    d.ri = 0; d.roundNo++; d.roundRes = { ok: 0, n: 0 }; d.summary = false; learnQ(d);
  }
  function learnQ(d) {
    const it = d.round[d.ri];
    const type = it.level === 0 ? 'mc' : 'write';
    d.q = { it, type, options: type === 'mc' ? shuffle([it.n, ...distractors(it.n, it.dir, d.pool, 3)]) : null, picked: null, check: null, answered: false, ok: false };
  }
  function learnFinish(d, ok) {
    const q = d.q, it = q.it;
    q.answered = true; q.ok = ok; d.roundRes.n++;
    const result = ok ? 'ok' : q.check && q.check.near ? 'near' : 'miss';
    trainEvidence(d, it.n, it.dir, q.type === 'write' ? 'recall' : 'recognize', result);
    if (ok) { it.level++; d.roundRes.ok++; learnGraduate(d, it); }
    else { it.miss++; if (!it.requeued) { it.requeued = true; q.requeuedNow = true; d.round.push(it); } }
    // Верный ответ уходит сам, как в Quizlet; на ошибке ждём «Дальше», чтобы успели прочитать правильный
    if (ok) setTimeout(() => { if (S.view === 'drill' && S.drill === d && d.q === q) { learnNext(d); render(); } }, q.type === 'mc' ? 700 : 1100);
  }
  function learnGraduate(d, it) { if (it.level >= 2) graduateNew(d, it.n, it.dir, it.miss === 0); }
  function learnNext(d) {
    if (!d.q || !d.q.answered) return;
    d.ri++;
    if (d.items.every(x => x.level >= 2)) { d.q = null; return; }
    if (d.ri >= d.round.length) { d.q = null; d.summary = true; return; }
    learnQ(d);
  }
  function renderLearn(d) {
    const N = d.items.length, mastered = d.items.filter(x => x.level >= 2).length;
    const head = drillTop(d, `${mastered} / ${N}`, !d.fixedDir && !!d.q && !d.q.answered) + progressHtml(d.items.reduce((s, x) => s + Math.min(2, x.level), 0), N * 2);
    if (!d.q && !d.summary) {
      const hard = d.items.filter(x => x.miss).sort((a, b) => b.miss - a.miss).slice(0, 8);
      const misses = d.items.reduce((s, x) => s + x.miss, 0);
      const list = hard.length ? `<div class="drill-list"><div class="study-box-label">Труднее всего</div>${hard.map(x => `<div class="drill-list-row"><b>${esc(x.n.word)}</b><span>${esc(mainRu(x.n))}</span><i>${x.miss} ${pluralRu(x.miss, 'ошибка', 'ошибки', 'ошибок')}</i></div>`).join('')}</div>` : '';
      return head + doneHtml(`Все ${N} ${pluralRu(N, 'слово', 'слова', 'слов')} освоены`, misses ? `${misses} ${pluralRu(misses, 'ошибка', 'ошибки', 'ошибок')} по пути` : 'Без единой ошибки',
        `<button class="cards-btn primary" onclick="Cards.drillDo('restart')">Пройти заново</button><button class="cards-btn" onclick="Cards.drillDo('mode', 'test')">Тест</button>`, fxLine(d) + list);
    }
    if (d.summary) {
      return head + `<div class="study-body"><div class="cards-done"><div>Круг ${d.roundNo} пройден</div>
        <div class="study-summary">Верно ${d.roundRes.ok} из ${d.roundRes.n} · освоено ${mastered} из ${N}</div>${fxLine(d)}
        <div class="drill-actions"><button class="cards-btn primary" onclick="Cards.drillDo('continue')">Продолжить</button></div></div></div>
        <div class="study-footer"><div class="study-hint">Enter — продолжить</div></div>`;
    }
    const q = d.q, it = q.it, n = it.n;
    const prompt = q.type === 'mc' ? (it.dir === 'it' ? 'Выберите перевод' : 'Выберите слово') : (it.dir === 'it' ? 'Напишите перевод' : `Напишите ${langOf(n).adv}`);
    let body = '';
    if (q.type === 'mc') {
      body = `<div class="drill-opts">${q.options.map((o, k) => {
        const cls = !q.answered ? '' : o === n ? ' right' : k === q.picked ? ' wrong' : ' dim';
        return `<button class="drill-opt${cls}" onclick="Cards.drillDo('pick', ${k})" ${q.answered ? 'disabled' : ''}><span class="drill-key">${k + 1}</span>${esc(ansText(o, it.dir))}</button>`;
      }).join('')}</div>`;
    } else {
      const tokens = it.dir === 'ru' ? clozeTokens(n) : null;
      const sentence = tokens ? `<div class="study-box study-sentence"><div class="study-box-label">Пример</div><div class="study-box-text italic">${sentenceHtml(tokens, q.answered ? 'mark' : 'gap', inDict(n))}</div></div>` : '';
      if (!q.answered) body = `${sentence}
        <div class="study-input-wrap"><input class="study-input" id="drillInput" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done"
          placeholder="${it.dir === 'it' ? 'перевод' : `слово ${langOf(n).adv}`}" onkeydown="if(event.key==='Enter'){event.preventDefault();Cards.drillDo('write', this.value)}else if(event.key==='Escape'){this.blur()}"></div>`;
      else {
        const c = q.check;
        const typed = c ? `<div class="study-typed ${c.ok ? 'ok' : c.near ? 'near' : 'bad'}"><div class="study-typed-line">${diffHtml(c.typedOut)}</div>
          <div class="study-typed-arrow">${c.ok ? '✓ верно' : c.near ? '≈ почти' : '✗'}</div></div>` : '';
        body = `<div class="study-rule"></div>${typed}<div class="study-answer">${esc(ansText(n, it.dir))}</div>${altHtml(n, true)}${n.phonetic && it.dir === 'ru' ? `<div class="study-ipa">${esc(n.phonetic)}</div>` : ''}${sentence}`;
      }
    }
    const note = q.answered && !q.ok ? `<div class="drill-note">Слово вернётся в конце круга</div>` : '';
    const near = q.answered && !q.ok && q.check && q.check.near;
    let foot;
    if (!q.answered) foot = q.type === 'mc'
      ? `<div class="study-hint">Клавиши 1–${q.options.length} — ответ, Esc — выйти</div>`
      : `<div class="study-buttons two"><button class="sb again" onclick="Cards.drillDo('giveUp')">Не знаю</button><button class="sb good" onclick="Cards.drillDo('write', document.getElementById('drillInput').value)">Ответить</button></div><div class="study-hint">Enter — ответить, Esc — выйти</div>`;
    else foot = `<div class="study-buttons ${near ? 'two' : 'one'}">${near ? `<button class="sb hard" onclick="Cards.drillDo('override')">Засчитать</button>` : ''}<button class="sb show" onclick="Cards.drillDo('next')">Дальше</button></div><div class="study-hint">Enter — дальше</div>`;
    return head + `
      <div class="study-body">
        <div class="study-card ${it.dir}">
          <div class="study-dir">${prompt}</div>
          <div class="study-front">${esc(askText(n, it.dir))}</div>
          ${body}${note}
        </div>
      </div>
      <div class="study-footer">${foot}</div>`;
  }

  // ── Тест: один лист из вопросов трёх видов — верно/неверно, выбор, письмо; оценка в конце
  const TEST_TYPES = [['tf', 'Верно или неверно'], ['mc', 'Выбор ответа'], ['write', 'Письменный ответ']];
  function testBuild(d) {
    const o = d.opts, types = TEST_TYPES.map(t => t[0]).filter(t => o.types[t]);
    const count = o.count === 'all' ? d.pool.length : Math.min(o.count, d.pool.length);
    const qs = shuffle(d.pool).slice(0, count).map((n, i) => {
      const dir = pickDir(o.dir); let type = types[i % types.length];
      const others = type === 'write' ? [] : distractors(n, dir, d.pool, type === 'mc' ? 3 : 1);
      if (type !== 'write' && !others.length) type = 'write'; // не из чего составить варианты
      const q = { n, dir, type };
      if (type === 'mc') q.options = shuffle([n, ...others]);
      if (type === 'tf') { q.truth = Math.random() < .5; q.shown = q.truth ? n : others[0]; }
      return q;
    });
    d.qs = TEST_TYPES.flatMap(([t]) => qs.filter(q => q.type === t)); // вопросы одного вида идут подряд, как в Quizlet
    d.ans = new Array(d.qs.length).fill(null); d.res = null; d.phase = 'run';
  }
  const testAnswered = d => d.ans.filter(a => a !== null && String(a).trim() !== '').length;
  function testGrade(d) {
    d.res = d.qs.map((q, i) => {
      const a = d.ans[i];
      if (a === null || String(a).trim() === '') return { ok: false, empty: true };
      if (q.type === 'mc') return { ok: q.options[a] === q.n };
      if (q.type === 'tf') return { ok: a === q.truth };
      const c = checkWritten(q.n, q.dir, a); return { ok: !!(c && c.ok), near: !!(c && c.near), check: c };
    });
    d.qs.forEach((q, i) => { const r = d.res[i]; if (!r.empty) trainEvidence(d, q.n, q.dir, q.type === 'write' ? 'recall' : 'recognize', r.ok ? 'ok' : r.near ? 'near' : 'miss'); });
    d.phase = 'result';
  }
  function renderTest(d) {
    if (d.phase === 'setup') {
      const o = d.opts, N = d.pool.length;
      const counts = [5, 10, 20].filter(c => c < N).concat(['all']);
      const chip = (on, act, arg, label) => `<button class="drill-chip${on ? ' on' : ''}" onclick="Cards.drillDo('${act}', '${arg}')">${label}</button>`;
      return drillTop(d) + `<div class="study-body"><div class="study-card drill-setup">
        <div class="study-front">Тест</div>
        <div class="drill-field"><div class="study-box-label">Вопросов</div><div class="drill-chips">${counts.map(c => chip(String(o.count) === String(c) || (c === 'all' && o.count >= N), 'tcount', c, c === 'all' ? `все ${N}` : c)).join('')}</div></div>
        <div class="drill-field"><div class="study-box-label">Направление</div><div class="drill-chips">${Object.keys(DIR_LABEL).map(k => chip(o.dir === k, 'tdir', k, DIR_LABEL[k](poolCode(d)))).join('')}</div></div>
        <div class="drill-field"><div class="study-box-label">Виды вопросов</div><div class="drill-chips">${TEST_TYPES.map(([k, l]) => chip(o.types[k], 'ttype', k, l)).join('')}</div></div>
        <div class="drill-actions"><button class="cards-btn primary" onclick="Cards.drillDo('tstart')">Начать тест</button></div>
      </div></div>`;
    }
    const total = d.qs.length;
    if (d.phase === 'run') {
      const done = testAnswered(d);
      return drillTop(d, `<span id="testCount">${done}</span> / ${total}`) + progressHtml(done, total) + `
        <div class="study-body"><div class="test-sheet">${testSheet(d)}
          <div class="drill-actions"><button class="cards-btn primary" onclick="Cards.drillDo('tsubmit')">Проверить</button></div>
        </div></div>`;
    }
    const ok = d.res.filter(r => r.ok).length, pct = Math.round(ok / total * 100);
    return drillTop(d, `${ok} / ${total}`) + progressHtml(ok, total) + `
      <div class="study-body"><div class="test-sheet">
        <div class="test-score"><div class="test-score-big">${pct}%</div><div class="study-summary">верно ${ok} из ${total}</div>${fxLine(d)}
          <div class="drill-actions"><button class="cards-btn primary" onclick="Cards.drillDo('tnew')">Новый тест</button>${ok < total ? `<button class="cards-btn" onclick="Cards.drillDo('learnWrong')">Учить ошибки</button>` : ''}</div></div>
        ${testSheet(d)}
      </div></div>`;
  }
  function testSheet(d) {
    const graded = d.phase === 'result';
    let html = '', lastType = '';
    d.qs.forEach((q, i) => {
      if (q.type !== lastType) { lastType = q.type; html += `<div class="study-box-label test-section">${TEST_TYPES.find(t => t[0] === q.type)[1]}</div>`; }
      const r = graded ? d.res[i] : null, a = d.ans[i];
      const mark = r ? `<span class="test-mark ${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✗'}</span>` : '';
      let inner;
      if (q.type === 'tf') {
        inner = `<div class="test-q-text">${esc(askText(q.n, q.dir))} <span class="test-dash">—</span> ${esc(ansText(q.shown, q.dir))}</div>
          <div class="drill-opts two">${[[true, 'Верно'], [false, 'Неверно']].map(([v, l]) => {
            const cls = (a === v ? ' sel' : '') + (r ? (v === q.truth ? ' right' : a === v ? ' wrong' : ' dim') : '');
            return `<button class="drill-opt${cls}" data-v="${v}" onclick="Cards.drillDo('tpick', '${i}:${v}')" ${r ? 'disabled' : ''}>${l}</button>`;
          }).join('')}</div>
          ${r && !q.truth ? `<div class="test-correct">${esc(askText(q.n, q.dir))} — ${esc(ansText(q.n, q.dir))}</div>` : ''}`;
      } else if (q.type === 'mc') {
        inner = `<div class="test-q-text">${esc(askText(q.n, q.dir))}</div>
          <div class="drill-opts">${q.options.map((o, k) => {
            const cls = (a === k ? ' sel' : '') + (r ? (o === q.n ? ' right' : a === k ? ' wrong' : ' dim') : '');
            return `<button class="drill-opt${cls}" data-v="${k}" onclick="Cards.drillDo('tpick', '${i}:${k}')" ${r ? 'disabled' : ''}>${esc(ansText(o, q.dir))}</button>`;
          }).join('')}</div>`;
      } else {
        const typed = r && r.check ? `<div class="study-typed ${r.ok ? 'ok' : r.near ? 'near' : 'bad'}"><div class="study-typed-line">${diffHtml(r.check.typedOut)}</div></div>` : '';
        inner = `<div class="test-q-text">${esc(askText(q.n, q.dir))}</div>
          ${r ? `${typed || '<div class="test-empty">без ответа</div>'}${r.ok ? '' : `<div class="test-correct">${esc(ansText(q.n, q.dir))}</div>`}`
            : `<input class="study-input test-input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${q.dir === 'it' ? 'перевод' : `слово ${langOf(q.n).adv}`}" value="${esc(a || '')}" oninput="Cards.drillDo('tinput', ${i}, this.value)">`}`;
      }
      html += `<div class="test-q${r ? (r.ok ? ' ok' : ' bad') : ''}" data-q="${i}"><div class="test-q-num">${i + 1}${mark}</div><div class="test-q-body">${inner}</div></div>`;
    });
    return html;
  }

  // ── Подбор: двенадцать плиток, соединить слово с переводом; ошибка — секунда штрафа
  function matchStart(d) {
    const seenW = new Set(), seenR = new Set(), pairs = [];
    for (const n of shuffle(d.pool)) {
      if (pairs.length >= MATCH_PAIRS) break;
      const w = normAns(n.word), r = normAns(mainRu(n));
      if (!w || !r || seenW.has(w) || seenR.has(r)) continue; // две одинаковые плитки сделали бы пару неоднозначной
      seenW.add(w); seenR.add(r); pairs.push(n);
    }
    d.tiles = shuffle(pairs.flatMap((n, p) => [{ p, side: 'it', text: n.word }, { p, side: 'ru', text: mainRu(n) }]));
    d.pairNotes = pairs;
    Object.assign(d, { pairs: pairs.length, gone: new Set(), sel: null, bad: null, penalty: 0, start: Date.now(), end: 0, phase: 'run', record: false });
    matchTick(d);
  }
  // Секундомер обновляет только своё поле, без перерисовки плиток
  function matchTick(d) {
    clearInterval(d.timer);
    d.timer = setInterval(() => {
      if (S.view !== 'drill' || S.drill !== d || d.phase !== 'run') { clearInterval(d.timer); return; }
      const el = document.getElementById('matchClock'); if (el) el.textContent = fmtSec(Date.now() - d.start + d.penalty);
    }, 100);
  }
  function matchClick(d, t) {
    const tile = d.tiles[t];
    if (d.phase !== 'run' || !tile || d.gone.has(tile.p)) return;
    if (d.sel === null || d.sel === t || d.tiles[d.sel].side === tile.side) { d.sel = d.sel === t ? null : t; d.bad = null; return; }
    if (d.tiles[d.sel].p === tile.p) {
      d.gone.add(tile.p); d.sel = null;
      if (d.gone.size === d.pairs) {
        d.end = Date.now(); d.phase = 'done'; clearInterval(d.timer);
        const best = lsGet(MATCH_BEST_KEY, {}), key = matchKey(d.deckId), time = d.end - d.start + d.penalty;
        d.prevBest = best[key] || 0; d.record = !best[key] || time < best[key];
        if (d.record) { best[key] = time; lsSet(MATCH_BEST_KEY, best); }
      }
    } else {
      const first = d.tiles[d.sel]; trainEvidence(d, d.pairNotes[first.p], first.side, 'recognize', 'miss');
      d.bad = [d.sel, t]; d.sel = null; d.penalty += 1000;
      const bad = d.bad; setTimeout(() => { if (d.bad === bad) { d.bad = null; if (S.view === 'drill' && S.drill === d) render(); } }, 500);
    }
  }
  function renderMatch(d) {
    const best = lsGet(MATCH_BEST_KEY, {})[matchKey(d.deckId)];
    if (d.phase === 'ready') return drillTop(d) + `<div class="study-body"><div class="study-card drill-setup">
        <div class="study-front">Подбор</div>
        <div class="study-summary">Соедините каждое слово с переводом как можно быстрее. Ошибка добавляет секунду.</div>
        ${best ? `<div class="study-summary sub">Рекорд: ${fmtSec(best)}</div>` : ''}
        <div class="drill-actions"><button class="cards-btn primary" onclick="Cards.drillDo('mstart')">Начать игру</button></div>
      </div></div>`;
    const head = drillTop(d, d.phase === 'run' ? `<span id="matchClock">${fmtSec(Date.now() - d.start + d.penalty)}</span>` : '') + progressHtml(d.gone.size, d.pairs);
    if (d.phase === 'done') {
      const time = d.end - d.start + d.penalty;
      return head + doneHtml(fmtSec(time), `${d.record ? (d.prevBest ? `Новый рекорд! Прежний — ${fmtSec(d.prevBest)}` : 'Первый рекорд') : `Рекорд: ${fmtSec(best)}`}${d.penalty ? ` · штраф ${d.penalty / 1000} с` : ''}`,
        `<button class="cards-btn primary" onclick="Cards.drillDo('mstart')">Ещё раз</button>`);
    }
    return head + `<div class="study-body"><div class="match-grid">${d.tiles.map((t, i) => {
      const cls = d.gone.has(t.p) ? ' gone' : d.bad && d.bad.includes(i) ? ' bad' : d.sel === i ? ' sel' : '';
      return `<button class="match-tile ${t.side}${cls}" onclick="Cards.drillDo('mclick', ${i})" ${d.gone.has(t.p) ? 'disabled tabindex="-1"' : ''}>${esc(t.text)}</button>`;
    }).join('')}</div></div>`;
  }

  // ── Общее для режимов
  function drillTop(d, counter = '', dirToggle = false) {
    const deck = deckById(d.deckId), m = DRILL_MODES.find(x => x.key === d.mode);
    return `<div class="study-topbar">
        <button class="cards-back" onclick="goBack()" title="К колоде">←</button>
        <div class="cards-head-deck">${m.name} · ${esc(deck ? deck.name : 'все колоды')}</div>
        ${counter ? `<div class="drill-count">${counter}</div>` : ''}
        ${dirToggle ? `<button class="drill-chip" onclick="Cards.drillDo('dir')" title="Сменить направление">${DIR_LABEL[drillDir()](poolCode(d))}</button>` : ''}
      </div>`;
  }
  const doneHtml = (title, sub, buttons, extra = '') => `<div class="study-body"><div class="cards-done"><div class="cards-done-mark">✓</div><div>${title}</div>
    ${sub ? `<div class="study-summary">${sub}</div>` : ''}<div class="drill-actions">${buttons}<button class="cards-btn" onclick="goBack()">К колоде</button></div>${extra}</div></div>`;
  function renderDrill(el) {
    const d = S.drill;
    el.innerHTML = ({ flash: renderFlash, learn: renderLearn, test: renderTest, match: renderMatch })[d.mode](d);
    if (d.mode === 'flash') bindFlash(d);
    const inp = document.getElementById('drillInput');
    if (inp && !(typeof isTouchDevice === 'function' && isTouchDevice())) inp.focus();
  }
  function drillDo(act, a, b) {
    const d = S.drill; if (!d || S.view !== 'drill') return;
    const it = d.mode === 'flash' ? d.queue[d.i] : null;
    switch (act) {
      case 'restart': S.drill = newDrill(d.mode, d.deckId, d.pool, d.opts); break;
      case 'mode': S.drill = newDrill(a, d.deckId); break;
      // Направление меняется на ходу: у карточек и у ещё не освоенных слов заучивания
      case 'dir': {
        const order = Object.keys(DIR_LABEL), next = order[(order.indexOf(drillDir()) + 1) % order.length];
        lsSet(DRILL_DIR_KEY, next);
        if (d.mode === 'flash') { d.queue.forEach(x => { x.dir = pickDir(next); }); d.flipped = false; }
        if (d.mode === 'learn') { d.items.forEach(x => { if (x.level < 2) x.dir = pickDir(next); }); if (d.q && !d.q.answered) learnQ(d); }
        break;
      }
      case 'flip': if (it) flashFlip(d); return;
      case 'swipe': flashSwipe(d, a); return;
      case 'know':
        if (!it) return;
        d.hist.push({ i: d.i, known: !!a });
        if (a) { d.known.add(it.n); d.roundKnown++; } else trainEvidence(d, it.n, it.dir, 'self', 'miss');
        d.i++; d.flipped = false; break;
      case 'undo': {
        const h = d.mode === 'flash' && d.hist.pop(); if (!h) return;
        d.i = h.i; d.flipped = false;
        if (h.known) { d.known.delete(d.queue[h.i].n); d.roundKnown--; }
        break;
      }
      case 'nextRound':
        d.queue = shuffle(d.queue.filter(x => !d.known.has(x.n))); d.i = 0; d.round++; d.roundKnown = 0; d.hist = []; break;
      case 'pick': if (!d.q || d.q.answered || d.q.type !== 'mc' || !d.q.options[a]) return; d.q.picked = a; learnFinish(d, d.q.options[a] === d.q.it.n); break;
      case 'write':
        if (!d.q || d.q.answered || d.q.type !== 'write' || !String(a || '').trim()) return;
        d.q.check = checkWritten(d.q.it.n, d.q.it.dir, a); learnFinish(d, !!(d.q.check && d.q.check.ok)); break;
      case 'giveUp': if (!d.q || d.q.answered) return; learnFinish(d, false); break;
      // «Почти» — это опечатка, и человек вправе решить, что ошибки не было
      case 'override': {
        const q = d.q; if (!q || !q.answered || q.ok) return;
        q.ok = true; q.it.level++; q.it.miss--; d.roundRes.ok++; learnGraduate(d, q.it);
        if (q.requeuedNow) { d.round.splice(d.round.lastIndexOf(q.it), 1); q.it.requeued = false; }
        learnNext(d); break;
      }
      case 'next': learnNext(d); break;
      case 'continue': learnRound(d); break;
      case 'tcount': d.opts.count = a === 'all' ? 'all' : parseInt(a); lsSet(TEST_OPTS_KEY, d.opts); break;
      case 'tdir': d.opts.dir = a; lsSet(TEST_OPTS_KEY, d.opts); break;
      case 'ttype': {
        const types = { ...d.opts.types, [a]: !d.opts.types[a] };
        if (!Object.values(types).some(Boolean)) return; // хотя бы один вид вопросов
        d.opts.types = types; lsSet(TEST_OPTS_KEY, d.opts); break;
      }
      case 'tstart': testBuild(d); break;
      // Ответы теста меняют только свою строку: перерисовка листа сбила бы прокрутку и фокус
      case 'tinput': if (d.phase === 'run') { d.ans[a] = b; testCount(d); } return;
      case 'tpick': {
        if (d.phase !== 'run') return;
        const [i, v] = String(a).split(':'), q = d.qs[+i];
        d.ans[+i] = q.type === 'tf' ? v === 'true' : +v;
        document.querySelectorAll(`.test-q[data-q="${i}"] .drill-opt`).forEach(btn => btn.classList.toggle('sel', btn.dataset.v === v));
        testCount(d); return;
      }
      case 'tsubmit': {
        const left = d.qs.length - testAnswered(d);
        if (left) {
          uiConfirm({
            title: 'Завершить тест?',
            message: `Без ответа осталось ${left} ${pluralRu(left, 'вопрос', 'вопроса', 'вопросов')}.`,
            confirmLabel: 'Проверить'
          }).then(ok => {
            if (!ok || S.view !== 'drill' || S.drill !== d || d.phase !== 'run') return;
            testGrade(d); render();
            const body = document.querySelector('#studyOverlay .study-body'); if (body) body.scrollTop = 0;
          });
          return;
        }
        testGrade(d); render();
        const body = document.querySelector('#studyOverlay .study-body'); if (body) body.scrollTop = 0;
        return;
      }
      case 'tnew': d.phase = 'setup'; break;
      case 'learnWrong': S.drill = newDrill('learn', d.deckId, [...new Set(d.qs.filter((q, i) => !d.res[i].ok).map(q => q.n))]); break;
      case 'mstart': matchStart(d); break;
      case 'mclick': matchClick(d, a); break;
      default: return;
    }
    render();
  }
  function testCount(d) {
    const done = testAnswered(d), el = document.getElementById('testCount'), bar = document.querySelector('#studyOverlay .drill-progress i');
    if (el) el.textContent = done;
    if (bar) bar.style.width = Math.round(done / d.qs.length * 100) + '%';
  }
  // Клавиатура в режимах: у каждого свои клавиши, Esc везде выходит
  function drillKey(e) {
    const d = S.drill, k = e.key;
    if (k === 'Escape') { goBack(); return; }
    const go = (act, arg) => { e.preventDefault(); drillDo(act, arg); };
    if (d.mode === 'flash') {
      if (d.i >= d.queue.length) { if (k === 'Enter' && d.known.size < d.pool.length) go('nextRound'); return; }
      if (k === ' ' || k === 'Enter' || k === 'ArrowUp' || k === 'ArrowDown') go('flip');
      else if (k === 'ArrowLeft' || k === '1') go('swipe', 0);
      else if (k === 'ArrowRight' || k === '2') go('swipe', 1);
      else if (k === 'z' || k === 'Z' || k === 'я' || k === 'Я') go('undo');
    } else if (d.mode === 'learn') {
      if (d.summary) { if (k === 'Enter' || k === ' ') go('continue'); return; }
      if (!d.q) return;
      if (d.q.answered) { if (k === 'Enter' || k === ' ') go('next'); }
      else if (d.q.type === 'mc' && /^[1-9]$/.test(k) && d.q.options[+k - 1]) go('pick', +k - 1);
    }
  }

  function renderAdd(el) {
    const deck = deckById(S.deckId); const b = S.build;
    let body = '';
    if (!b) {
      const L = LANGS[deckLang(S.deckId)];
      body = `
        <p class="cards-p">Вставьте слова, по одному в строке. ${L.code === 'IT' ? 'Перевод, транскрипцию, пример и значение приложение соберёт само: сначала из кэша словаря и Викисловаря, недостающее допишет модель одним запросом.' : `Язык колоды: ${L.name.toLowerCase()}. Перевод, транскрипцию, пример и значение напишет модель, проверьте их перед сохранением.`}</p>
        <p class="cards-p">Можно и готовыми строками CSV: <code>слово; перевод; пример; значение; теги</code> (разделитель <code>;</code>, <code>,</code> или табуляция). Пустые поля будут дозаполнены. Перевод с запятыми можно взять в кавычки, а можно и так; строку заголовка вроде <code>${L.name.toLowerCase()},русский</code> приложение поймёт, колонки можно переставить. Если в строке только русское слово, ${L.adj} подберёт модель.</p>
        <textarea class="cards-textarea" id="cardsWords" placeholder="${L.sample}"></textarea>
        <input class="cards-input" id="cardsTags" placeholder="теги через запятую, например: cucina, A2" autocomplete="off">
        <div class="cards-actions">
          <button class="cards-btn primary" onclick="Cards.buildFromText()">Собрать карточки</button>
          <label class="cards-btn file">Импорт CSV<input type="file" accept=".csv,.tsv,.txt" onchange="Cards.importFile(this.files[0])" hidden></label>
        </div>`;
    } else if (b.phase === 'running') {
      body = `<div class="cards-progress"><div class="cards-progress-bar" style="width:${Math.round(b.done / b.total * 100)}%"></div></div>
        <div class="cards-p">${esc(b.status)}</div>`;
    } else {
      const rows = b.items.map((it, i) => `
        <div class="build-row ${it.include ? '' : 'off'}">
          <input type="checkbox" ${it.include ? 'checked' : ''} onchange="Cards.toggleItem(${i}, this.checked)">
          <div class="build-main" role="button" tabindex="0" title="Изменить" onclick="Cards.editItem(${i})" onkeydown="if(event.key==='Enter')Cards.editItem(${i})">
            <div class="build-word">${esc(it.word)}${(it.alt || []).length ? ` <span class="build-alt">· ${esc(it.alt.join(' · '))}</span>` : ''} <span class="build-ipa">${esc(it.phonetic)}</span> <span class="build-ru">${esc(it.translation) || '<em>нет перевода</em>'}</span></div>
            ${it.example ? `<div class="build-ex">${esc(it.example)}</div>` : ''}
            ${it.meaning ? `<div class="build-mean">${esc(it.meaning)}</div>` : ''}
            ${it.warn ? `<div class="build-warn">${esc(it.warn)}</div>` : ''}
          </div>
          <button class="build-drop" title="Убрать из списка" onclick="Cards.dropItem(${i})">&times;</button>
        </div>`).join('');
      body = `
        <div class="cards-p">Найдено ${b.items.length} слов${b.llmUsed ? `, модель дописала недостающее (${esc(b.llmUsed)})` : ''}. Нажмите на строку, чтобы поправить, × — убрать из списка.</div>
        <div class="build-list">${rows}</div>
        <div class="cards-actions">
          <button class="cards-btn primary" onclick="Cards.saveBuild()">Сохранить ${b.items.filter(i => i.include).length} слов → ${b.items.filter(i => i.include).length * 2} карточек</button>
          <button class="cards-btn" onclick="Cards.resetBuild()">Назад к вводу</button>
        </div>`;
    }
    el.innerHTML = `
      <div class="cards-head"><div class="cards-title small">Добавить слова</div><div class="cards-head-deck">${esc(deckPath(S.deckId))}</div></div>
      <div class="cards-panel">${body}</div>`;
  }

  function browseRowsHtml(filtered) {
    const q = normFind(S.browseQuery).trim();
    return filtered.map(n => {
      const cs = S.cards.filter(c => c.note_id === n.id);
      const st = cs.map(c => c.state === 'new' ? 'н' : (c.state === 'review' ? 'п' : 'з')).join('');
      return `
        <div class="browse-row">
          <input type="checkbox" ${S.browseSelected.has(n.id) ? 'checked' : ''} onchange="Cards.selectNote('${n.id}', this.checked)">
          <button class="browse-word" onclick="Cards.editNote('${n.id}')">${highlight(n.word, q)}${(n.alt || []).length ? ` <span class="browse-alt">· ${n.alt.map(a => highlight(a, q)).join(' · ')}</span>` : ''}</button>
          ${inDict(n) ? `<button class="browse-open" data-note-word="${esc(n.word)}" onclick="Cards.openNoteArticle(this.dataset.noteWord)" title="Открыть статью в словаре">${svgIcon('external')}</button>` : '<span class="browse-open" style="visibility:hidden"></span>'}
          <div class="browse-ru">${highlight(n.translation, q)}</div>
          <div class="browse-tags">${(n.tags || []).map(t => `<span class="tag-chip" data-tag="${esc(t)}" onclick="Cards.setTagFilter(this.dataset.tag)">#${esc(t)}</span>`).join('')}</div>
          <div class="browse-state" title="состояние карточек: н новая, з заучивается, п повторение">${st}</div>
        </div>`;
    }).join('');
  }

  function browseToolbarHtml(filtered, tags) {
    const selectedVisible = filtered.filter(n => S.browseSelected.has(n.id)).length;
    const all = filtered.length > 0 && selectedVisible === filtered.length;
    return `
      <select class="cards-select" onchange="Cards.setTagFilter(this.value)">
        <option value="">все теги</option>${tags.map(t => `<option value="${esc(t)}" ${t === S.tagFilter ? 'selected' : ''}>#${esc(t)}</option>`).join('')}
      </select>
      <button class="cards-btn" onclick="Cards.study('${S.deckId}')">Учить ${S.tagFilter ? '#' + esc(S.tagFilter) : 'колоду'}</button>
      <button class="cards-btn" onclick="Cards.selectAll(${all ? 'false' : 'true'})">${all ? 'Снять выделение' : 'Выделить все'}</button>
      <button class="cards-btn" onclick="Cards.tagSelected()" ${selectedVisible ? '' : 'disabled'}>Добавить тег</button>
      <button class="cards-btn" onclick="Cards.untagSelected()" ${selectedVisible ? '' : 'disabled'}>Убрать тег</button>
      <button class="cards-btn" onclick="Cards.moveSelected()" ${selectedVisible ? '' : 'disabled'}>Переместить</button>
      <button class="cards-btn danger" onclick="Cards.deleteSelected()" ${selectedVisible ? '' : 'disabled'}>Удалить</button>`;
  }

  const browseEmptyHtml = () => S.browseQuery
    ? `<div class="cards-empty">По запросу «${esc(S.browseQuery)}» ничего не нашлось</div>`
    : '<div class="cards-empty">В колоде пока нет слов</div>';

  function renderBrowse(el) {
    const notes = notesInDeck(S.deckId);
    const tags = [...new Set(notes.flatMap(n => n.tags || []))].sort();
    const filtered = currentNotes();
    el.innerHTML = `
      ${deckById(S.deckId) ? deckHeader(S.deckId, 'words') : `<div class="cards-head"><div class="cards-title small">Карточки</div><div class="cards-head-deck">${esc(deckPath(S.deckId))}</div></div>`}
      <div class="cards-panel">
        <div class="words-top"><button class="cards-btn primary" onclick="Cards.openAdd('${S.deckId}')">${svgIcon('plus')} Добавить слова</button><span class="words-count"><span id="browseCount">${filtered.length}</span> из ${notes.length}</span></div>
        <div class="cards-search-wrap">
          <input class="cards-search" id="browseSearch" type="text" value="${esc(S.browseQuery)}" placeholder="Поиск по колоде: слово или перевод"
            autocomplete="off" spellcheck="false" oninput="Cards.setBrowseQuery(this.value)">
          <span class="cards-search-icon">${svgIcon('search')}</span>
        </div>
        <div class="cards-actions wrap" id="browseToolbar">${browseToolbarHtml(filtered, tags)}</div>
        <div class="browse-list" id="browseList">${browseRowsHtml(filtered) || browseEmptyHtml()}</div>
      </div>
`;
  }

  // Перерисовываем только список и панель: полный render убил бы фокус в поле поиска
  function setBrowseQuery(v) {
    S.browseQuery = v;
    const notes = notesInDeck(S.deckId);
    const tags = [...new Set(notes.flatMap(n => n.tags || []))].sort();
    const filtered = currentNotes();
    const visibleIds = new Set(filtered.map(n => n.id));
    [...S.browseSelected].forEach(id => { if (!visibleIds.has(id)) S.browseSelected.delete(id); });
    const list = $('browseList'); if (list) list.innerHTML = browseRowsHtml(filtered) || browseEmptyHtml();
    const cnt = $('browseCount'); if (cnt) cnt.textContent = filtered.length;
    const tb = $('browseToolbar'); if (tb) tb.innerHTML = browseToolbarHtml(filtered, tags);
  }

  // Спуск в колоду (null — корень): та же сетка плиток, только для её подколод
  function openDeck(id) {
    id = id || null;
    if (S.view === 'decks' && S.folder === id) return;
    pushView('decks', id); S.folder = id; S.view = 'decks'; render();
  }
  // ── Действия: колоды ─────────────────────────────────────────────────────────
  // Название вводим внутри приложения: в отличие от prompt здесь видны контекст,
  // нормальная валидация, а сохранение работает и по Enter, и кнопкой.
  let _deckNameResolve = null;
  function askDeckName({ title, current = '', description = '', submit = 'Сохранить' }) {
    const m = cardsModal();
    if (_deckNameResolve) { const pending = _deckNameResolve; _deckNameResolve = null; pending(null); }
    m._returnFocus = document.activeElement;
    m.innerHTML = `<div class="cards-modal-box deck-name-dialog" role="dialog" aria-modal="true" aria-labelledby="deckNameTitle">
        <div class="cards-title small" id="deckNameTitle">${esc(title)}</div>
        ${description ? `<p class="cards-p deck-dialog-description">${esc(description)}</p>` : ''}
        <form onsubmit="Cards.submitDeckName();return false" novalidate>
          <label class="cards-field"><span>Название</span><input id="deckNameInput" value="${esc(current)}" maxlength="120" autocomplete="off" required
            oninput="this.removeAttribute('aria-invalid');$('deckNameError').hidden=true"></label>
          <div class="cards-form-error" id="deckNameError" role="alert" hidden>Введите название колоды</div>
          <div class="cards-actions"><button type="submit" class="cards-btn primary">${esc(submit)}</button><button type="button" class="cards-btn" onclick="Cards.closeModal()">Отмена</button></div>
        </form>
      </div>`;
    m.style.display = 'flex';
    const input = $('deckNameInput'); input.focus(); input.select();
    return new Promise(resolve => { _deckNameResolve = resolve; });
  }
  function submitDeckName() {
    if (!_deckNameResolve) return;
    const input = $('deckNameInput'), name = input.value.trim();
    if (!name) {
      input.setAttribute('aria-invalid', 'true'); $('deckNameError').hidden = false; input.focus(); return;
    }
    const done = _deckNameResolve; _deckNameResolve = null;
    closeModal(); done(name);
  }
  async function newDeck(parentId) {
    const name = await askDeckName({
      title: parentId ? 'Новая подколода' : 'Новая колода',
      description: parentId ? `Внутри: ${deckPath(parentId)}` : 'Название можно будет изменить позже.',
      submit: 'Создать'
    });
    if (!name) return;
    // Подколода берёт язык родителя, спрашиваем только про новую колоду верхнего уровня
    const lang = !parentId && S.hasLang ? await askLang(`На каком языке слова в «${name}»?`, 'it') : null;
    if (!parentId && S.hasLang && !lang) return;
    // Колоду создают, чтобы что-то в неё положить, — сразу заходим внутрь, а не показываем список
    try { const [d] = await sb('decks', { method: 'POST', body: { name, parent_id: parentId || null, ...(lang ? { lang } : {}) } }); S.decks.push(d); openDeck(d.id); }
    catch (e) { showToast('⚠ ' + e.message); }
  }
  // Выбор языка: промис вернёт код языка или null при отмене
  let _langResolve = null;
  function askLang(title, current) {
    const m = cardsModal();
    if (_langResolve) { const pending = _langResolve; _langResolve = null; pending(null); }
    m._returnFocus = document.activeElement;
    m.innerHTML = `<div class="cards-modal-box" role="dialog" aria-modal="true">
        <div class="cards-title small">${esc(title)}</div>
        <div class="lang-flags">${Object.keys(LANGS).map(k => `<button class="lang-flag${k === current ? ' on' : ''}" onclick="Cards.pickLang('${k}')"${k === current ? ' aria-current="true"' : ''}>${flagSvg(k)}${LANGS[k].name}</button>`).join('')}</div>
        <div class="cards-actions"><button class="cards-btn" onclick="Cards.closeModal()">Отмена</button></div>
      </div>`;
    m.style.display = 'flex';
    return new Promise(resolve => { _langResolve = resolve; });
  }
  async function setDeckLang(id) {
    const cur = deckLang(id), lang = await askLang(`Язык колоды «${deckById(id).name}»`, cur);
    if (!lang || lang === cur) return;
    try {
      await sb(`decks?id=eq.${id}`, { method: 'PATCH', body: { lang } });
      deckById(id).lang = lang; render();
      showToast(`✓ ${LANGS[lang].name}: так будут собираться новые слова, готовые карточки не меняются`);
    } catch (e) { showToast('⚠ ' + e.message); }
  }
  async function renameDeck(id) {
    const d = deckById(id);
    const name = await askDeckName({ title: 'Переименовать колоду', current: d.name, description: deckPath(id), submit: 'Сохранить' });
    if (!name || name === d.name) return;
    try { await sb(`decks?id=eq.${id}`, { method: 'PATCH', body: { name } }); d.name = name; render(); }
    catch (e) { showToast('⚠ ' + e.message); }
  }
  async function deleteDeck(id) {
    const d = deckById(id); const n = notesInDeck(id).length;
    const ok = await uiConfirm({
      title: `Удалить колоду «${d.name}»?`,
      message: n ? `Вместе с ней удалятся ${n} ${pluralRu(n, 'слово', 'слова', 'слов')} и все подколоды.` : 'Пустая колода будет удалена без возможности восстановления.',
      confirmLabel: 'Удалить',
      danger: true
    });
    if (!ok) return;
    try {
      await sb(`decks?id=eq.${id}`, { method: 'DELETE' });
      const gone = new Set(subtreeIds(id)); const goneNotes = new Set(S.notes.filter(x => gone.has(x.deck_id)).map(x => x.id));
      S.decks = S.decks.filter(x => !gone.has(x.id)); S.notes = S.notes.filter(x => !goneNotes.has(x.id)); S.cards = S.cards.filter(x => !goneNotes.has(x.note_id));
      if (gone.has(S.folder)) S.folder = d.parent_id || null; // стояли внутри удалённой — поднимаемся к родителю
      render();
    } catch (e) { showToast('⚠ ' + e.message); }
  }

  // ── Действия: учёба ──────────────────────────────────────────────────────────
  function study(deckId, tag) {
    pushView('study');
    S.deckId = deckId; S.view = 'study'; S.undo = null;
    S.session = { start: Date.now(), n: 0, again: 0, missed: new Set() }; // для итога в конце сессии и «Доучить»
    if (tag !== undefined) S.tagFilter = tag;
    buildQueue(); nextCard(); render();
  }
  function reveal(typed) {
    if (!S.current || S.revealed) return;
    S.revealed = true; S.check = null;
    if (typed && typed.trim()) {
      const { n } = cardFaces(S.current);
      S.check = checkTyped(typed, answerVariants(S.current, n, clozeTokens(n)), S.current.direction !== 'it' ? langOf(n).art : null);
    }
    render();
  }
  async function answer(rating) {
    if (!S.current || !S.revealed) return;
    const before = { ...S.current }; const after = schedule(S.current, rating);
    Object.assign(S.current, after);
    // Запись в историю ответов — из неё строится статистика
    const note = noteById(S.current.note_id);
    const rev = { card_id: S.current.id, note_id: S.current.note_id, deck_id: note ? note.deck_id : null, rating,
      prev_state: before.state, new_state: after.state, prev_interval: before.interval_days || 0, interval_days: after.interval_days || 0,
      took_ms: Math.min(Math.max(0, Date.now() - (S.shownAt || Date.now())), 60000) };
    const local = { ...rev, atMs: Date.now(), reviewed_at: new Date().toISOString() };
    S.reviews.push(local);
    if (!S.reviewsMissing) sb('reviews', { method: 'POST', body: rev }).then(rows => { if (rows && rows[0]) local.id = rows[0].id; }).catch(e => { if (isMissingTable(e)) S.reviewsMissing = true; });
    S.undo = { before, card: S.current, review: local };
    if (S.session) { S.session.n++; if (rating === 1) { S.session.again++; S.session.missed.add(S.current.id); } }
    if (window.refreshHomeDue) refreshHomeDue();
    const payload = { state: after.state, step: after.step, due: after.due, interval_days: after.interval_days, ease: after.ease, reps: after.reps, lapses: after.lapses };
    sb(`cards?id=eq.${S.current.id}`, { method: 'PATCH', body: payload }).catch(e => showToast('⚠ Не сохранилось: ' + e.message));
    nextCard(); render();
  }
  // «Доучить»: слова, на которых в этой сессии нажали «Снова», — заучиванием, сразу после повторения.
  // Карточки стоят на шаге переучивания, письменный ответ в заучивании их и закрывает (см. trainEvidence)
  const missedCards = s => [...((s && s.missed) || [])].map(id => S.cards.find(c => c.id === id)).filter(c => c && noteById(c.note_id));
  function relearnBtn(s) {
    const k = new Set(missedCards(s).map(c => c.note_id)).size;
    return k ? `<button class="cards-btn primary" onclick="Cards.relearnMissed()">Доучить ${k} ${pluralRu(k, 'слово', 'слова', 'слов')}</button>` : '';
  }
  function startLearnItems(deckId, cards) {
    if (window.Auth && !Auth.require('Войдите, чтобы учить карточки')) return;
    const items = cards.map(c => ({ n: noteById(c.note_id), dir: c.direction })).filter(x => x.n && x.n.word && x.n.translation);
    if (!items.length) return;
    ensureCardsMode();
    const pool = [...new Set(items.map(x => x.n))];
    pushView('drill');
    S.deckId = deckId; S.view = 'drill'; S.drill = newDrill('learn', deckId, pool, { items, source: 'learn' }); render();
  }
  // Новые слова на сегодня — в пределах дневного лимита, в том же порядке, что их дало бы повторение
  function newCardsToday(deckId) {
    return freshCards(cardsOfNotes(scopeNotes(deckId)));
  }
  async function undo() {
    if (!S.undo) return;
    const { before, card, review } = S.undo; S.undo = null;
    if (review && review.rating === 1 && S.session) { S.session.missed.delete(card.id); S.session.again = Math.max(0, S.session.again - 1); }
    if (S.session && review) S.session.n = Math.max(0, S.session.n - 1);
    if (review) { S.reviews = S.reviews.filter(r => r !== review); if (review.id) sb(`reviews?id=eq.${review.id}`, { method: 'DELETE' }).catch(() => {}); }
    Object.assign(card, before);
    sb(`cards?id=eq.${card.id}`, { method: 'PATCH', body: { state: before.state, step: before.step, due: before.due, interval_days: before.interval_days, ease: before.ease, reps: before.reps, lapses: before.lapses } }).catch(() => {});
    if (S.current) S.queue.unshift(S.current);
    S.current = card; S.revealed = false; S.check = null; render();
  }

  // ── Действия: добавление слов ────────────────────────────────────────────────
  // Поле CSV с учётом кавычек: «confetti,"конфеты, драже"» — два поля, а не три
  function splitCsv(line, delim) {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"' && !cur.trim()) { q = true; cur = ''; }
      else if (ch === delim) { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  }
  // Разделитель один на весь текст: тот, что делит больше строк. По каждой строке отдельно нельзя —
  // в «berretto,шапочка; фуражка» точка с запятой стоит внутри перевода, а не между полями
  function pickDelim(lines) {
    let best = null, bestN = 0;
    ['\t', ';', ','].forEach(d => { const k = lines.filter(l => splitCsv(l, d).length > 1).length; if (k > bestN) { best = d; bestN = k; } });
    return best;
  }
  const hasCyr = s => /[а-яё]/i.test(s), hasLat = s => /[a-zà-ÿ]/i.test(s);
  const isRu = s => hasCyr(s) && !hasLat(s), isIt = s => hasLat(s) && !hasCyr(s);
  // Заголовок: «итальянский,русский», «word;translation;example» — по нему и порядок колонок
  const HEAD = {
    word: /^(word|parola|слово|итальянский|итал\.?|italiano|italian|it|английский|англ\.?|english|en|немецкий|нем\.?|deutsch|german|de|французский|франц\.?|français|francais|french|fr|испанский|исп\.?|español|espanol|spanish|es)$/i,
    translation: /^(translation|traduzione|перевод|русский|рус\.?|russo|russian|ru)$/i,
    example: /^(example|esempio|пример)$/i,
    meaning: /^(meaning|definition|significato|definizione|значение|определение)$/i,
    tags: /^(tags?|теги?)$/i
  };
  const headCol = c => Object.keys(HEAD).find(k => HEAD[k].test(c.trim()));
  // Строка «слово — перевод» без CSV: тире с пробелами вокруг, справа кириллица
  const dashPair = s => { const m = s.match(/^(.+?)\s+[-–—]\s+(.+)$/); return m && hasCyr(m[2]) && !hasCyr(m[1]) ? [m[1], m[2]] : null; };

  // Ячейка, где итальянский и русский смешаны через «,» или «;», — это несколько полей, разделённых
  // не тем знаком: «berretto, шапочка» при разделителе «;». Режем на границе алфавитов, а куски одного
  // алфавита склеиваем обратно, чтобы запятая внутри примера его не рвала
  function unmix(c) {
    if (!(hasCyr(c) && hasLat(c))) return [c];
    const p = c.split(/(\s*[,;]\s*)/), out = []; let kind = null;
    for (let i = 0; i < p.length; i += 2) {
      const k = isRu(p[i]) ? 'ru' : isIt(p[i]) ? 'it' : null;
      if (out.length && (!k || k === kind)) out[out.length - 1] += p[i - 1].trim() + ' ' + p[i];
      else { out.push(p[i]); kind = k; }
    }
    return out.map(s => s.trim()).filter(Boolean);
  }
  function parseLines(text) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const delim = pickDelim(lines);
    const split = l => delim ? splitCsv(l, delim) : [l];
    let cols = ['word', 'translation', 'example', 'meaning', 'tags'], header = false;
    if (lines.length) { const h = split(lines[0]).map(headCol); if (h.every(Boolean) && h.includes('word')) { cols = h; header = true; lines.shift(); } }
    const join = delim === ';' ? '; ' : ', ';
    const items = [];
    lines.forEach(line => {
      const cells = split(line).flatMap(unmix);
      const dp = dashPair(cells[0]); if (dp) cells.splice(0, 1, ...dp);
      const f = { word: '', translation: '', example: '', meaning: '', tags: '' };
      // «imprenditore, uomo d'affari» в списке через запятую: короткие итальянские куски подряд — синонимы слова
      if (!header) while (cells.length > 1 && isIt(cells[0]) && isIt(cells[1]) && cells[1].split(/\s+/).length <= 2) cells.splice(0, 2, cells[0] + ', ' + cells[1]);
      // Колонок больше, чем в заголовке, или перевод без кавычек разъехался по полям («конфеты, драже»):
      // кириллица подряд за переводом — это тот же перевод
      if (!header || cells.length > cols.length) {
        const ti = cols.indexOf('translation');
        while (ti >= 0 && cells.length > ti + 1 && isRu(cells[ti + 1]) && (header || cols[ti + 1] !== 'tags')) cells.splice(ti, 2, [cells[ti], cells[ti + 1]].filter(Boolean).join(join));
      }
      cells.forEach((c, i) => { if (cols[i] && !f[cols[i]]) f[cols[i]] = c; });
      // Перепутанные колонки: русское в слове, итальянское в переводе
      if (isRu(f.word) && (isIt(f.translation) || !f.translation)) [f.word, f.translation] = [f.translation, f.word];
      // Перевод, прилипший к слову («berretto, шапочка»): кириллические куски уходят в перевод
      const bits = cleanQuery(f.word).split(/[,;/]/).map(x => x.trim()).filter(Boolean);
      const ruBits = bits.filter(isRu);
      if (ruBits.length) { f.word = bits.filter(b => !isRu(b)).join(', '); f.translation = [...ruBits, f.translation].filter(Boolean).join(join); }
      const { word, alt } = splitWord(f.word);
      if (!word && !f.translation) return;
      // Без слова, только по-русски: слово на языке колоды подберёт модель перед сборкой (findForeign)
      items.push({ word, alt, translation: f.translation, example: f.example, meaning: f.meaning, tags: f.tags ? f.tags.split(/[,\s]+/).filter(Boolean) : [] });
    });
    return items;
  }
  // Строки, где дано только русское: просим у модели слово на языке колоды, перевод остаётся человека
  async function findForeign(list, lang) {
    const BATCH = 15;
    for (let i = 0; i < list.length; i += BATCH) {
      const chunk = list.slice(i, i + BATCH);
      try {
        const { results } = await backendApi('/api/cards-fill', { lang, list: chunk.map(x => ({ russian: x.translation, missing: ['word'] })) });
        const arr = Array.isArray(results) ? results : (results && Array.isArray(results.items) ? results.items : []);
        chunk.forEach((x, k) => {
          const r = arr.find(r => r && r.russian === x.translation) || arr[k];
          const w = cleanQuery(r && r.word); if (!isIt(w)) return;
          const s = splitWord(w); x.word = s.word; x.alt = [...new Set([...(x.alt || []), ...s.alt])]; x.fromRu = true;
        });
      } catch (e) { showToast('⚠ Модель не ответила: ' + e.message); }
    }
  }

  async function lookupOne(it, lang = 'it') {
    const lw = it.word.toLowerCase();
    const d = { ...it, phonetic: '', pos: '', glosses: [], include: true, warn: '' };
    const phrase = isPhrase(lw);
    // Словари ниже итальянские: другому языку они только подсунули бы созвучное итальянское слово
    if (lang !== 'it') { if (phrase) d.isPhrase = true; return d; }
    // Выражение из нескольких слов словари не знают: берём кэш статьи, транскрипцию собираем из слов,
    // остальное (перевод, пример, значение) допишет модель — но уже без транскрипции
    const [cached, fd, ruBlocks] = await Promise.all([
      getArticle(lw).catch(() => null),
      phrase ? null : fetchFreeDictionary(lw),
      phrase ? [] : fetchRuWiktBlocks(lw).catch(() => [])
    ]);
    let light = null; // разбор Викисловаря: нужен и ниже, когда выбираем блок ru.wiktionary
    // Перевод, данный человеком, задаёт смысл карточки. Статья в кэше может описывать другое значение
    // или вовсе созвучное слово (ложные друзья: confetti — «драже», а не «конфетти»), и тогда её пример
    // и толкование в карточку не берём: модель напишет их под данный перевод
    const ruKey = s => trVariants(s).map(v => v.toLowerCase().replace(/ё/g, 'е'));
    const cachedRu = cached && cached.russian ? [cached.russian.main, cached.russian.alternatives].filter(Boolean).join('; ') : '';
    const ownSense = !!it.translation && !ruKey(it.translation).some(v => ruKey(cachedRu).includes(v));
    if (cached) {
      d.word = cached.word || d.word; d.pos = cached.partOfSpeech || '';
      d.translation = d.translation || (cached.russian && cached.russian.main) || '';
      d.phonetic = cached.phonetic || '';
      const m0 = (cached.meanings || [])[0] || {};
      if (!ownSense) {
        d.example = d.example || m0.example || cached.example || '';
        d.meaning = d.meaning || m0.definition || cached.definition || '';
      }
    }
    if (phrase) {
      d.isPhrase = true; d.pos = d.pos || 'locuzione';
      if (!d.phonetic) d.phonetic = await phrasePhonetic(lw).catch(() => '');
      if (!cached) d.warn = 'выражение: перевод и пример допишет модель';
      return d;
    }
    if (fd) {
      const m = light = mapFreeDictionary(fd, { light: true });
      if (m && m.lemma && !it._redirected && m.lemma.toLowerCase() !== lw) { d.warn = `форма слова ${m.lemma}, карточка будет на неё`; d.word = m.lemma; return lookupOne({ ...it, word: m.lemma, _redirected: true }, lang).then(x => ({ ...x, warn: d.warn })); }
      if (m && m.lemmas) d.warn = `форма нескольких слов: ${m.lemmas.map(l => l.lemma).join(', ')}`;
      else if (m) { d.phonetic = d.phonetic || m.phonetic || ''; d.pos = d.pos || m.partOfSpeech || ''; d.glosses = (m.senses || []).map(s => s.gloss).filter(Boolean).slice(0, 3);
        // Пример первого значения годится, только если значение одно или перевод не задан: иначе он может быть про другое
        if (!it.translation || (m.senses || []).length === 1) d.example = d.example || (m.senses || []).map(s => s.example).find(Boolean) || ''; }
    }
    // Перевод из ru.wiktionary — только для той части речи, о которой карточка: у прилагательного
    // «fisico» там описано существительное, и в карточку уезжало «телосложение» вместо «физический».
    // Если написание делят несколько слов одной части речи, выбирать не из чего — оставляем модели.
    const ru = light && (light.homographs || []).some(h => h.partOfSpeech === light.partOfSpeech)
      ? null : pickRuWiktBlock(ruBlocks || [], d.pos);
    if (ru && ru.main) d.translation = d.translation || ru.main;
    if (!cached && !fd) d.warn = d.warn || 'слова нет в словарях, всё допишет модель';
    if (!d.phonetic) { const r = await resolveIpa(d.word).catch(() => ({ ipa: '' })); d.phonetic = r.ipa || ''; }
    return d;
  }

  async function completeWithLlm(items, lang = 'it') {
    // У выражений транскрипцию не просим: модель в них путает ударения, лучше пусто, чем неверно
    // У итальянских слов транскрипция берётся из словарей или по правилам чтения (resolveIpa),
    // а для других языков этих источников нет, там её пишет модель
    const fieldsOf = x => lang !== 'it' && !x.isPhrase ? ['translation', 'phonetic', 'example', 'meaning'] : ['translation', 'example', 'meaning'];
    const need = items.filter(i => fieldsOf(i).some(f => !i[f]));
    if (!need.length) return null;
    const BATCH = 15; let used = null;
    for (let i = 0; i < need.length; i += BATCH) {
      const chunk = need.slice(i, i + BATCH);
      if (S.build) { S.build.status = `Модель дописывает недостающее: ${Math.min(i + BATCH, need.length)} из ${need.length}…`; render(); }
      // Готовый перевод уходит модели как смысл карточки: без него пример и толкование к confetti
      // написаны про бумажное «конфетти», хотя на обороте «конфеты»
      const list = chunk.map(x => ({ word: x.word, translation: x.translation || undefined, isPhrase: x.isPhrase || undefined, partOfSpeech: x.pos || undefined,
        englishGlosses: (x.glosses || []).length ? x.glosses : undefined, missing: fieldsOf(x).filter(f => !x[f]) }));
      try {
        const { results, by } = await backendApi('/api/cards-fill', { list, lang });
        const arr = Array.isArray(results) ? results : (results && Array.isArray(results.items) ? results.items : []);
        arr.forEach(r => { const t = chunk.find(x => x.word.toLowerCase() === String(r.word || '').toLowerCase()) || chunk[arr.indexOf(r)]; if (!t) return;
          fieldsOf(t).forEach(f => { if (!t[f] && r[f]) t[f] = String(r[f]); }); });
        used = by;
      } catch (e) { showToast('⚠ Модель не ответила: ' + e.message); }
    }
    return used;
  }

  async function runBuild(items, tags) {
    const lang = deckLang(S.deckId), L = LANGS[lang];
    S.build = { phase: 'running', total: items.length, done: 0, status: 'Ищем в словарях…', items: [], llmUsed: null }; render();
    const ruOnly = items.filter(i => !i.word);
    if (ruOnly.length) { S.build.status = `Подбираем слова ${L.adv} к русским…`; render(); await findForeign(ruOnly, lang); }
    const out = new Array(items.length); let idx = 0;
    const worker = async () => { while (idx < items.length) { const i = idx++;
      if (!items[i].word) { out[i] = { ...items[i], phonetic: '', pos: '', glosses: [], include: false, warn: `не нашлось ${L.adj} слово — впишите его сами` }; S.build.done++; continue; }
      try { out[i] = await lookupOne(items[i], lang); } catch (e) { out[i] = { ...items[i], phonetic: '', pos: '', glosses: [], include: true, warn: 'ошибка поиска: ' + e.message }; } S.build.done++; S.build.status = `Ищем в словарях: ${S.build.done} из ${items.length}…`; render(); } };
    await Promise.all([worker(), worker(), worker()]);
    // дубли (два одинаковых слова или уже есть в колоде)
    const existing = new Set(notesInDeck(S.deckId).flatMap(n => wordVariants(n).map(w => w.toLowerCase()))); const seen = new Set();
    out.forEach(it => {
      const ks = wordVariants(it).map(w => w.toLowerCase());
      if (ks.some(x => existing.has(x))) { it.include = false; it.warn = 'уже есть в колоде'; }
      else if (ks.some(x => seen.has(x))) { it.include = false; it.warn = 'дубль в списке'; }
      else if (it.fromRu) it.warn = it.warn || `дано по-русски, ${L.adj} слово подобрала модель — проверьте`;
      else if ((it.alt || []).length) it.warn = 'ещё варианты: ' + it.alt.join(', '); // разбор строки виден до сохранения
      ks.forEach(x => seen.add(x));
      it.tags = [...new Set([...(it.tags || []), ...tags])];
    });
    S.build.items = out;
    S.build.llmUsed = await completeWithLlm(out.filter(i => i.include), lang);
    S.build.phase = 'preview'; render();
  }
  function buildFromText() {
    const text = $('cardsWords').value; const tags = ($('cardsTags').value || '').split(/[,\s]+/).map(t => t.trim()).filter(Boolean);
    const items = parseLines(text); if (!items.length) { showToast('Введите хотя бы одно слово'); return; }
    if (items.length > 200) { showToast('За раз не больше 200 слов'); return; }
    runBuild(items, tags);
  }
  function importFile(file) {
    if (!file) return; const r = new FileReader();
    r.onload = () => { $('cardsWords').value = String(r.result || ''); showToast(`Загружено строк: ${parseLines($('cardsWords').value).length}`); };
    r.readAsText(file);
  }
  async function saveBuild() {
    const items = S.build.items.filter(i => i.include && i.word); if (!items.length) return;
    try {
      const { notes, cards, error } = await insertNotes(items.map(i => noteBody({ deck_id: S.deckId, word: i.word, alt: i.alt || [], translation: i.translation || '', phonetic: i.phonetic || '', example: i.example || '', meaning: i.meaning || '', pos: i.pos || '', tags: i.tags || [] })));
      showToast(error
        ? `⚠ Слова сохранены, но карточки не созданы: ${error.message}. Обновите страницу для повторной попытки.`
        : `✓ Добавлено ${notes.length} слов, ${cards.length} карточек`);
      // Возвращаемся к колоде через «Назад», а не подменой вида: запись, которую положил openAdd,
      // иначе остаётся в истории, и первое нажатие «Назад» не делает ничего видимого
      S.build = null;
      if (typeof navHistory !== 'undefined' && navHistory.length) goBack(); else { S.view = 'decks'; render(); }
    } catch (e) { showToast('⚠ ' + e.message); }
  }

  // ── Действия: обзор и теги ───────────────────────────────────────────────────
  // Что сейчас видно в списке карточек: тег и строка поиска. Через это же смотрит «выделить все»,
  // иначе кнопка выделяла бы и то, что скрыто фильтром.
  const normFind = s => String(s || '').toLowerCase().replace(/ё/g, 'е')
    .replace(/[A-Za-zÀ-ÿ]+/g, w => w.normalize('NFD').replace(/[̀-ͯ]/g, ''));
  // Ищем по слову, его синонимам (alt) и переводу: всё это видно и подсвечивается в строке списка
  function noteMatches(n, q) {
    return normFind(n.word).includes(q)
      || normFind(n.translation).includes(q)
      || (n.alt || []).some(a => normFind(a).includes(q));
  }
  // Подсветка набранного. normFind не меняет длину строки (ё→е, é→e, регистр),
  // поэтому позиции в приведённой строке годятся для исходной; на всякий случай проверяем.
  function highlight(text, q) {
    const s = String(text || '');
    if (!q) return esc(s);
    const n = normFind(s);
    if (n.length !== s.length) return esc(s);
    let out = '', last = 0, i = n.indexOf(q);
    while (i !== -1) {
      out += esc(s.slice(last, i)) + `<mark>${esc(s.slice(i, i + q.length))}</mark>`;
      last = i + q.length;
      i = n.indexOf(q, last);
    }
    return out + esc(s.slice(last));
  }
  const currentNotes = () => {
    let notes = notesInDeck(S.deckId);
    if (S.tagFilter) notes = notes.filter(n => (n.tags || []).includes(S.tagFilter));
    const q = normFind(S.browseQuery).trim();
    return q ? notes.filter(n => noteMatches(n, q)) : notes;
  };
  async function patchNotes(ids, fn) {
    for (const id of ids) { const n = noteById(id); if (!n) continue; const body = fn(n); if (!body) continue; await sb(`notes?id=eq.${id}`, { method: 'PATCH', body }); Object.assign(n, body); }
  }
  async function tagSelected() {
    const tag = await uiPrompt({ title: 'Добавить тег', message: `К выбранным словам (${S.browseSelected.size}).`, label: 'Тег', placeholder: 'например: A2', submitLabel: 'Добавить' });
    if (!tag || !tag.trim()) return; const t = tag.trim().replace(/^#/, '');
    try { await patchNotes([...S.browseSelected], n => ({ tags: [...new Set([...(n.tags || []), t])] })); render(); } catch (e) { showToast('⚠ ' + e.message); }
  }
  async function untagSelected() {
    const tag = await uiPrompt({ title: 'Убрать тег', message: `У выбранных слов (${S.browseSelected.size}).`, label: 'Тег', placeholder: 'название тега', submitLabel: 'Убрать' });
    if (!tag || !tag.trim()) return; const t = tag.trim().replace(/^#/, '');
    try { await patchNotes([...S.browseSelected], n => ({ tags: (n.tags || []).filter(x => x !== t) })); render(); } catch (e) { showToast('⚠ ' + e.message); }
  }
  let _moveNoteIds = [], _moveBusy = false;
  function moveDeckRows(query = '') {
    const q = normFind(query).trim(), rows = [];
    const walk = (pid, depth) => childrenOf(pid).forEach(d => {
      const path = deckPath(d.id);
      if (!q || normFind(path).includes(q)) {
        const already = _moveNoteIds.length > 0 && _moveNoteIds.every(id => (noteById(id) || {}).deck_id === d.id);
        const count = notesInDeck(d.id).length;
        rows.push(`<button class="deck-pick" style="--depth:${depth}" onclick="Cards.moveSelectedTo('${d.id}')" ${already ? 'disabled' : ''}>
          ${esc(d.name)}<span>${already ? 'уже здесь' : `${count} ${pluralRu(count, 'слово', 'слова', 'слов')}`}</span></button>`);
      }
      walk(d.id, depth + 1);
    });
    walk(null, 0);
    return rows.join('') || '<div class="cards-empty deck-move-empty">Ничего не найдено</div>';
  }
  function moveSelected() {
    if (!S.browseSelected.size) return;
    _moveNoteIds = [...S.browseSelected]; _moveBusy = false;
    const m = cardsModal(), n = _moveNoteIds.length;
    m._returnFocus = document.activeElement;
    m.innerHTML = `<div class="cards-modal-box deck-move-dialog" role="dialog" aria-modal="true" aria-labelledby="moveDeckTitle">
        <div class="cards-title small" id="moveDeckTitle">Перенос карточек</div>
        <p class="cards-p deck-dialog-description">Выбрано: ${n} ${pluralRu(n, 'слово', 'слова', 'слов')}. Обе карточки каждого слова и их прогресс сохранятся.</p>
        <label class="cards-field"><span>Найти колоду</span><input id="moveDeckSearch" autocomplete="off" placeholder="Название или путь" oninput="Cards.filterMoveDecks(this.value)"></label>
        <div class="deck-pick-list deck-move-list" id="moveDeckList">${moveDeckRows()}</div>
        <div class="cards-form-error" id="moveDeckError" role="alert" hidden></div>
        <div class="cards-actions"><button type="button" class="cards-btn" onclick="Cards.closeModal()">Отмена</button></div>
      </div>`;
    m.style.display = 'flex';
    $('moveDeckSearch').focus();
  }
  function filterMoveDecks(query) {
    if (!_moveBusy) $('moveDeckList').innerHTML = moveDeckRows(query);
  }
  async function moveSelectedTo(deckId) {
    const target = deckById(deckId); if (!target || !_moveNoteIds.length || _moveBusy) return;
    _moveBusy = true;
    const list = $('moveDeckList'); list.querySelectorAll('button').forEach(b => { b.disabled = true; });
    $('moveDeckSearch').disabled = true; $('moveDeckError').hidden = true;
    try {
      const count = _moveNoteIds.length;
      await patchNotes(_moveNoteIds, () => ({ deck_id: target.id }));
      _moveNoteIds = []; closeModal(); S.browseSelected.clear(); render();
      showToast(`✓ Перенесено ${count} ${pluralRu(count, 'слово', 'слова', 'слов')} → ${deckPath(target.id)}`);
    } catch (e) {
      _moveBusy = false; $('moveDeckSearch').disabled = false;
      const error = $('moveDeckError'); error.textContent = 'Не удалось перенести: ' + e.message; error.hidden = false;
      filterMoveDecks($('moveDeckSearch').value);
    }
  }
  async function deleteSelected() {
    const ids = [...S.browseSelected]; if (!ids.length) return;
    const ok = await uiConfirm({
      title: `Удалить ${ids.length} ${pluralRu(ids.length, 'слово', 'слова', 'слов')}?`,
      message: 'Карточки и их прогресс повторений будут удалены.',
      confirmLabel: 'Удалить',
      danger: true
    });
    if (!ok) return;
    try {
      await sb(`notes?id=in.(${ids.join(',')})`, { method: 'DELETE' });
      const gone = new Set(ids); S.notes = S.notes.filter(n => !gone.has(n.id)); S.cards = S.cards.filter(c => !gone.has(c.note_id)); S.browseSelected.clear(); render();
    } catch (e) { showToast('⚠ ' + e.message); }
  }
  // Окно редактирования живёт в body, а не внутри экрана колод: у того есть анимация с transform,
  // из-за которой position: fixed считался от экрана, и окно появлялось посреди длинного списка
  function cardsModal() {
    let m = $('cardsModal');
    if (!m) {
      m = document.createElement('div'); m.id = 'cardsModal'; m.className = 'cards-modal'; m.style.display = 'none'; m.style.zIndex = '1010';
      m.addEventListener('click', e => { if (e.target === m) closeModal(); });
      m.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeModal(); return; }
        if (e.key !== 'Tab') return;
        const focusable = [...m.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
          .filter(el => el.getClientRects().length);
        if (!focusable.length) return;
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      });
      document.body.appendChild(m);
    }
    return m;
  }
  const modalOpen = () => {
    const m = document.getElementById('cardsModal'), d = document.getElementById('uiDialogModal');
    return (!!m && m.style.display !== 'none') || (!!d && d.style.display !== 'none');
  };
  // Правка текущей карточки прямо во время учёбы: окно то же, что в списке слов
  function editCurrent() {
    if (!S.current) return;
    editNote(S.current.note_id);
    const first = document.getElementById('edit_word');
    if (first && !(typeof isTouchDevice === 'function' && isTouchDevice())) first.focus();
  }
  // Окно правки одно на два случая: сохранённая карточка в колоде и строка в предпросмотре сборки.
  // Отличаются они только тем, откуда берутся поля и куда уходят.
  function editorHtml(n, saveCall, extraBtn = '') {
    const fields = ['word:Слово', 'translation:Перевод', 'phonetic:Транскрипция', 'example:Пример', 'meaning:Значение'];
    return `
      <div class="cards-modal-box">
        <div class="cards-title small">Редактировать</div>
        ${fields.map(f => { const [k, l] = f.split(':'); return `<label class="cards-field"><span>${l}</span>${k === 'example' || k === 'meaning' ? `<textarea id="edit_${k}">${esc(n[k])}</textarea>` : `<input id="edit_${k}" value="${esc(n[k])}">`}</label>`; }).join('')}
        <label class="cards-field"><span>Синонимы</span><input id="edit_alt" value="${esc((n.alt || []).join(', '))}" placeholder="через запятую, то же значение другими словами"></label>
        <label class="cards-field"><span>Теги</span><input id="edit_tags" value="${esc((n.tags || []).join(', '))}"></label>
        <div class="cards-actions"><button class="cards-btn primary" onclick="${saveCall}">Сохранить</button>${extraBtn}<button class="cards-btn" onclick="Cards.closeModal()">Отмена</button></div>
      </div>`;
  }
  // Что набрано в окне: слово с запятой разбирается так же, как при добавлении списком
  function readEditor() {
    const split = splitWord($('edit_word').value);
    const alt = [...new Set([...split.alt, ...$('edit_alt').value.split(/[,;/]/).map(x => x.trim()).filter(Boolean)])];
    return { word: split.word, alt, translation: $('edit_translation').value.trim(), phonetic: $('edit_phonetic').value.trim(),
      example: $('edit_example').value.trim(), meaning: $('edit_meaning').value.trim(),
      tags: $('edit_tags').value.split(/[,\s]+/).map(t => t.trim().replace(/^#/, '')).filter(Boolean) };
  }
  function editNote(id) {
    const n = noteById(id); if (!n) return; const m = cardsModal();
    m.style.display = 'flex';
    m.innerHTML = editorHtml(n, `Cards.saveNote('${id}')`, `<button class="cards-btn" onclick="Cards.rebuildNote('${id}')" title="Заново собрать перевод, пример, значение и транскрипцию">Пересобрать</button>`);
  }
  // Строка предпросмотра: то же окно, но правки живут в памяти до сохранения колоды
  function editItem(i) {
    const it = S.build && S.build.items[i]; if (!it) return; const m = cardsModal();
    m.style.display = 'flex';
    m.innerHTML = editorHtml(it, `Cards.saveItem(${i})`);
  }
  async function saveNote(id) {
    const body = noteBody(readEditor());
    if (!body.word) return;
    try {
      await sb(`notes?id=eq.${id}`, { method: 'PATCH', body }); Object.assign(noteById(id), body); closeModal();
      // В учёбе экран перерисуется целиком — не теряем уже набранный, но ещё не проверенный ответ
      const inp = document.getElementById('studyInput'); const typed = inp ? inp.value : null;
      render();
      const inp2 = document.getElementById('studyInput'); if (inp2 && typed) inp2.value = typed;
    } catch (e) { showToast('⚠ ' + e.message); }
  }
  // Строка предпросмотра правится в памяти. Сменили слово — прежние транскрипция, пример и значение
  // относились к другому слову: строку пересобираем, не трогая того, что человек вписал руками.
  async function saveItem(i) {
    const it = S.build && S.build.items[i]; if (!it) return;
    const v = readEditor(); if (!v.word) return;
    const changed = v.word.toLowerCase() !== String(it.word || '').toLowerCase();
    Object.assign(it, v);
    closeModal(); render();
    if (!changed) return;
    it.phonetic = ''; it.warn = 'пересобираю…'; render();
    try {
      const keep = it.include, lang = deckLang(S.deckId);
      const d = await lookupOne({ ...it, warn: '' }, lang);
      Object.assign(it, d); it.include = keep;
      if (lang !== 'it') await completeWithLlm([it], lang); // транскрипцию здесь неоткуда взять, кроме модели
    } catch (e) { it.warn = 'ошибка поиска: ' + (e.message || e); }
    render();
  }
  function dropItem(i) { if (!S.build) return; S.build.items.splice(i, 1); if (!S.build.items.length) S.build = null; render(); } // выкинули всё — возвращаемся к вводу
  // Пересобрать сохранённую карточку: перевод, пример, значение и транскрипцию берём заново для
  // текущего слова. Нужно, когда карточка досталась от старого разбора и описывает не то слово.
  async function rebuildNote(id) {
    const n = noteById(id); if (!n) return;
    const ok = await uiConfirm({
      title: `Пересобрать «${n.word}»?`,
      message: 'Перевод, пример, значение и транскрипция будут собраны заново.',
      confirmLabel: 'Пересобрать'
    });
    if (!ok) return;
    closeModal(); showToast('Пересобираю…');
    try {
      const lang = deckLang(n.deck_id);
      const d = await lookupOne({ word: n.word, alt: n.alt || [], translation: '', example: '', meaning: '', tags: n.tags || [] }, lang);
      await completeWithLlm([d], lang);
      const body = noteBody({ word: d.word || n.word, alt: n.alt || [], translation: d.translation || '', phonetic: d.phonetic || '',
        example: d.example || '', meaning: d.meaning || '', pos: d.pos || n.pos || '', tags: n.tags || [] });
      await sb(`notes?id=eq.${id}`, { method: 'PATCH', body });
      Object.assign(n, body); render(); showToast('✓ Карточка пересобрана');
    } catch (e) { showToast('⚠ ' + e.message); }
  }
  const closeModal = () => {
    const m = document.getElementById('cardsModal');
    if (_deckNameResolve) { const done = _deckNameResolve; _deckNameResolve = null; done(null); }
    if (_langResolve) { const done = _langResolve; _langResolve = null; done(null); }
    _moveNoteIds = []; _moveBusy = false;
    if (m) {
      m.style.display = 'none';
      const back = m._returnFocus; m._returnFocus = null;
      if (back && back.isConnected) back.focus();
    }
  };

  // ── Добавление слов из словаря и избранного ─────────────────────────────────
  // Словарная статья → заметка колоды: перевод, транскрипция, первый пример и первое значение
  function entryToNote(e) {
    const m0 = (e.meanings || [])[0] || {};
    const ru = e.russian || {};
    return {
      word: e.word || '', alt: [], pos: e.partOfSpeech || '',
      translation: [ru.main, ru.alternatives].filter(Boolean).join('; '),
      phonetic: e.phonetic || '',
      example: m0.example || e.example || '',
      meaning: m0.definition || e.definition || ''
    };
  }
  let _pendingNotes = null, _pickQuery = '', _pickExpanded = new Set();
  async function addEntries(entries) {
    if (window.Auth && !Auth.require('Войдите, чтобы добавлять слова в колоды')) return;
    const notes = (entries || []).map(entryToNote).filter(n => n.word);
    if (!notes.length) { showToast('Нечего добавлять'); return; }
    if (!S.loaded) await loadAll();
    if (S.missingTables) { showToast('⚠ Сначала создайте таблицы карточек: откройте раздел Le Carte'); return; }
    _pendingNotes = notes;
    _pickQuery = '';
    _pickExpanded = new Set();
    renderPicker();
  }
  function picker() {
    let m = document.getElementById('deckPickerModal');
    if (!m) {
      m = document.createElement('div'); m.id = 'deckPickerModal'; m.className = 'cards-modal';
      m.addEventListener('click', e => { if (e.target === m) closePicker(); });
      m.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); closePicker(); } });
      document.body.appendChild(m);
    }
    return m;
  }
  function pickDeckRows(query = '') {
    const q = normFind(query).trim();
    const itKids = pid => childrenOf(pid).filter(d => deckLang(d.id) === 'it');
    const singleWord = _pendingNotes && _pendingNotes.length === 1
      ? String(_pendingNotes[0].word || '').trim().toLowerCase().replace(/’/g, "'") : '';
    const hasWordDirect = did => singleWord && S.notes.some(n => n.deck_id === did && wordVariants(n).some(v => v.toLowerCase().replace(/’/g, "'") === singleWord));
    const memo = new Map();
    const matchesSubtree = d => {
      if (!q) return true;
      if (memo.has(d.id)) return memo.get(d.id);
      const self = normFind(d.name).includes(q) || normFind(deckPath(d.id)).includes(q);
      const kids = itKids(d.id).some(matchesSubtree);
      const ok = self || kids;
      memo.set(d.id, ok);
      return ok;
    };
    const rows = [];
    const walk = (pid, depth) => itKids(pid).forEach(d => {
      if (!matchesSubtree(d)) return;
      const kids = itKids(d.id);
      const hasKids = kids.length > 0;
      const open = hasKids && (q ? kids.some(matchesSubtree) : _pickExpanded.has(d.id));
      const already = hasWordDirect(d.id);
      const toggle = hasKids
        ? `<button type="button" class="deck-pick-toggle${open ? ' open' : ''}" onclick="Cards.togglePickExpand('${d.id}')" title="${open ? 'Свернуть подколоды' : 'Показать подколоды'}" aria-label="Подколоды" aria-expanded="${open}">${svgIcon('chevron-right')}</button>`
        : `<span class="deck-pick-spacer" aria-hidden="true"></span>`;
      rows.push(`<div class="deck-pick-row" style="--depth:${depth}">
        ${toggle}
        <button type="button" class="deck-pick" onclick="Cards.pickDeck('${d.id}')">
          <span class="deck-pick-name">${highlight(d.name, q)}</span>
          <span class="deck-pick-meta">${already ? '<em class="deck-pick-has">✓ уже есть</em>' : ''}${notesInDeck(d.id).length}</span>
        </button>
      </div>`);
      if (open) walk(d.id, depth + 1);
    });
    walk(null, 0);
    return rows.join('') || `<div class="cards-empty deck-move-empty">${q ? 'Ничего не найдено' : 'Колод пока нет'}</div>`;
  }
  function renderPicker() {
    const m = picker(); const words = _pendingNotes.map(n => n.word);
    m.innerHTML = `
      <div class="cards-modal-box">
        <div class="cards-title small">В какую колоду?</div>
        <div class="cards-p">${words.length === 1 ? esc(words[0]) : `${words.length} слов: ${esc(words.slice(0, 6).join(', '))}${words.length > 6 ? '…' : ''}`}</div>
        <input class="cards-input deck-pick-search" id="deckPickSearch" value="${esc(_pickQuery)}" placeholder="Найти колоду…" oninput="Cards.filterPickDecks(this.value)" autocomplete="off">
        <div class="deck-pick-list" id="deckPickList">${pickDeckRows(_pickQuery)}</div>
        <input class="cards-input deck-pick-tags" id="deckPickTags" placeholder="теги через запятую (необязательно)" autocomplete="off">
        <div class="cards-actions">
          <button class="cards-btn" onclick="Cards.pickNewDeck()">${svgIcon('plus')} Новая колода</button>
          <button class="cards-btn" onclick="Cards.closePicker()">Отмена</button>
        </div>
      </div>`;
    m.style.display = 'flex';
    const inp = $('deckPickSearch');
    if (inp && !(typeof isTouchDevice === 'function' && isTouchDevice())) inp.focus();
  }
  function filterPickDecks(query) {
    _pickQuery = query || '';
    const list = $('deckPickList');
    if (list) list.innerHTML = pickDeckRows(_pickQuery);
  }
  function togglePickExpand(id) {
    if (_pickExpanded.has(id)) _pickExpanded.delete(id);
    else _pickExpanded.add(id);
    const list = $('deckPickList');
    if (list) list.innerHTML = pickDeckRows(_pickQuery);
  }
  function closePicker() { const m = document.getElementById('deckPickerModal'); if (m) m.style.display = 'none'; _pendingNotes = null; _pickQuery = ''; _pickExpanded.clear(); }
  async function pickDeck(deckId) {
    if (!_pendingNotes) return;
    const tags = (($('deckPickTags') || {}).value || '').split(/[,\s]+/).map(t => t.trim().replace(/^#/, '')).filter(Boolean);
    const existing = new Set(notesInDeck(deckId).flatMap(n => wordVariants(n).map(w => w.toLowerCase())));
    const fresh = _pendingNotes.filter(n => !wordVariants(n).some(w => existing.has(w.toLowerCase())));
    const skipped = _pendingNotes.length - fresh.length;
    if (!fresh.length) { showToast('Эти слова уже есть в колоде'); closePicker(); return; }
    try {
      // Слово из подсказки приходит с одним переводом: пример, значение и транскрипцию добираем
      // тем же путём, что при добавлении списком (кэш → Викисловарь → модель)
      const thin = fresh.filter(n => !n.example || !n.meaning || !n.translation || !n.phonetic);
      if (thin.length) { showToast('Дополняю карточки…'); await enrichNotes(thin); }
      const { notes, cards, error } = await insertNotes(fresh.map(n => noteBody({ deck_id: deckId, ...n, tags })));
      showToast(error
        ? `⚠ Слова сохранены, но карточки не созданы: ${error.message}. Обновите страницу для повторной попытки.`
        : `✓ ${notes.length} слов → ${deckPath(deckId)}${skipped ? ` (${skipped} уже были)` : ''}`);
      closePicker();
      // Разбор текста показывает «в колоде» по факту, а не по нажатию: пусть перерисуется
      document.dispatchEvent(new CustomEvent('cards:notes-added', { detail: { words: notes.map(n => n.word) } }));
      if (_currentState === 'cards') render();
      if (window.refreshHomeDue) refreshHomeDue();
    } catch (e) { showToast('⚠ ' + e.message); }
  }
  async function enrichNotes(notes) {
    const items = await Promise.all(notes.map(n => lookupOne({ word: n.word, translation: n.translation || '', example: n.example || '', meaning: n.meaning || '' }).catch(() => null)));
    await completeWithLlm(items.filter(Boolean));
    notes.forEach((n, i) => {
      const d = items[i]; if (!d) return;
      n.word = d.word || n.word; n.pos = n.pos || d.pos || '';
      ['translation', 'phonetic', 'example', 'meaning'].forEach(f => { if (!n[f] && d[f]) n[f] = d[f]; });
    });
  }
  async function pickNewDeck() {
    const name = await askDeckName({ title: 'Новая колода', description: 'В неё будут добавлены выбранные слова.', submit: 'Создать' });
    if (!name) return;
    try { const [d] = await sb('decks', { method: 'POST', body: { name, parent_id: null } }); S.decks.push(d); await pickDeck(d.id); }
    catch (e) { showToast('⚠ ' + e.message); }
  }

  // ── Обмен колодами по ссылке ─────────────────────────────────────────────────
  const PENDING_SHARE_KEY = 'dizionario_pending_share';
  const sqlHint = e => (isMissingTable(e) || /does not exist|not find the function|schema cache/i.test(e.message || '')) ? ' — выполните SQL из настроек, он добавляет функции обмена' : '';
  async function shareDeck(id) {
    if (window.Auth && !Auth.require('Войдите, чтобы делиться колодами')) return;
    try {
      const rows = await sb(`deck_shares?select=token&deck_id=eq.${id}`);
      let token = rows && rows[0] && rows[0].token;
      if (!token) {
        const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
        token = Array.from(crypto.getRandomValues(new Uint8Array(10))).map(b => abc[b % abc.length]).join('');
        await sb('deck_shares', { method: 'POST', body: { token, deck_id: id } });
      }
      showShareModal(id, `${location.origin}${location.pathname}?share=${token}`);
    } catch (e) { showToast('⚠ ' + e.message + sqlHint(e)); }
  }
  function showShareModal(id, url) {
    let m = document.getElementById('shareModal');
    if (!m) { m = document.createElement('div'); m.id = 'shareModal'; m.className = 'cards-modal'; m.addEventListener('click', e => { if (e.target === m) m.style.display = 'none'; }); document.body.appendChild(m); }
    const d = deckById(id);
    m.innerHTML = `<div class="cards-modal-box">
      <div class="cards-title small">Поделиться колодой «${esc(d ? d.name : '')}»</div>
      <p class="cards-p">Тот, кто откроет ссылку и войдёт в свой аккаунт, получит копию колоды со всеми подколодами и словами. Дальше ваши колоды живут отдельно: изменения не синхронизируются.</p>
      <input class="cards-input" id="shareUrl" value="${esc(url)}" readonly onclick="this.select()">
      <div class="cards-actions">
        <button class="cards-btn primary" onclick="Cards.copyShare()">Скопировать ссылку</button>
        <button class="cards-btn danger" onclick="Cards.revokeShare('${id}')">Отозвать ссылку</button>
        <button class="cards-btn" onclick="document.getElementById('shareModal').style.display='none'">Закрыть</button>
      </div></div>`;
    m.style.display = 'flex';
  }
  function copyShare() {
    const url = ($('shareUrl') || {}).value || '';
    (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(() => showToast('✓ Ссылка скопирована'), () => { const i = $('shareUrl'); if (i) { i.select(); showToast('Выделено — скопируйте вручную'); } });
  }
  async function revokeShare(id) {
    const ok = await uiConfirm({
      title: 'Отозвать ссылку?',
      message: 'Те, кто уже скопировал колоду, сохранят её у себя, но новые переходы по ссылке работать не будут.',
      confirmLabel: 'Отозвать',
      danger: true
    });
    if (!ok) return;
    try { await sb(`deck_shares?deck_id=eq.${id}`, { method: 'DELETE' }); showToast('Ссылка отозвана'); const m = document.getElementById('shareModal'); if (m) m.style.display = 'none'; }
    catch (e) { showToast('⚠ ' + e.message); }
  }
  async function processPendingShare() {
    let token = null; try { token = localStorage.getItem(PENDING_SHARE_KEY); } catch (e) {}
    if (!token || !(window.Auth && Auth.user())) return;
    const clear = () => { try { localStorage.removeItem(PENDING_SHARE_KEY); } catch (e) {} };
    try {
      const info = await sb('rpc/shared_deck_info', { method: 'POST', body: { p_token: token } });
      if (!info) { showToast('⚠ Ссылка на колоду недействительна или отозвана'); clear(); return; }
      const ok = await uiConfirm({
        title: `Добавить колоду «${info.name}»?`,
        message: `В колоде ${info.words} ${pluralRu(info.words, 'слово', 'слова', 'слов')}. Копия появится в вашем профиле с новыми карточками.`,
        confirmLabel: 'Добавить к себе'
      });
      if (!ok) { clear(); return; }
      await sb('rpc/import_shared_deck', { method: 'POST', body: { p_token: token } });
      clear();
      showToast(`✓ Колода «${info.name}» добавлена`);
      await loadAll();
      switchMode('cards');
    } catch (e) { showToast('⚠ ' + e.message + sqlHint(e)); if (sqlHint(e)) clear(); }
  }

  // ── Сессия переживает выгрузку вкладки ───────────────────────────────────────
  // Свёрнутую вкладку телефон может выгрузить, и при возврате страница загружается заново: ход
  // упражнения, живущий в памяти, пропал бы. Поэтому при сворачивании кладём его в localStorage
  // (sessionStorage у установленного приложения при выгрузке теряется), а после загрузки колод
  // возвращаем. Подбор не храним: это игра на время, после паузы её секундомер ничего не значит.
  const RESUME_KEY = 'dizionario_cards_resume', RESUME_MAX_AGE = DAY;
  const keepDrill = d => d.mode === 'learn' ? !!(d.q || d.summary) : d.mode === 'flash' ? d.known.size < d.pool.length : d.mode === 'test' && d.phase === 'run';
  // В упражнении одни и те же объекты лежат в нескольких местах (слово заучивания — и в items, и в
  // round, и в q.it; прогресс меняется через любую из ссылок), а сравниваются заметки по тождеству.
  // JSON этого не сохранит, поэтому заметку пишем её id, повтор объекта — номером первого появления.
  function packRefs(root) {
    const seen = new Map();
    const walk = v => {
      if (!v || typeof v !== 'object') return v;
      if ('translation' in v && 'deck_id' in v) return { $n: v.id };
      if (seen.has(v)) return { $r: seen.get(v) };
      seen.set(v, seen.size);
      if (v instanceof Set) return { $s: [...v].map(walk) };
      if (Array.isArray(v)) return v.map(walk);
      const o = {}; for (const k in v) o[k] = walk(v[k]); return o;
    };
    return walk(root);
  }
  function unpackRefs(root) {
    const list = [];
    const walk = v => {
      if (!v || typeof v !== 'object') return v;
      if (v.$n !== undefined) { const n = noteById(v.$n); if (!n) throw new Error('заметка удалена'); return n; }
      if (v.$r !== undefined) return list[v.$r];
      if (v.$s) { const s = new Set(); list.push(s); v.$s.forEach(x => s.add(walk(x))); return s; }
      if (Array.isArray(v)) { const a = []; list.push(a); v.forEach(x => a.push(walk(x))); return a; }
      const o = {}; list.push(o); for (const k in v) o[k] = walk(v[k]); return o;
    };
    return walk(root);
  }
  const dropResume = () => { try { localStorage.removeItem(RESUME_KEY); } catch (e) {} };
  let resumeDone = false;
  function saveResume() {
    const user = window.Auth && Auth.user();
    if (!user || !resumeDone) return; // до возврата прошлой сессии её запись затирать нельзя
    // Сессия идёт, если открыт экран учёбы или человек вышел из него в статью («Назад» вернёт обратно).
    // По разделу не судим: «Новые слова» на главной открывают заучивание, не уходя с главной
    const overlayEl = document.getElementById('studyOverlay');
    const live = (overlayEl && overlayEl.classList.contains('open')) || _currentState === 'result' || _currentState === 'loading';
    let state = null;
    if (live && S.view === 'drill' && S.drill && keepDrill(S.drill)) state = { drill: packRefs(S.drill) };
    else if (live && S.view === 'study' && S.current) state = { session: packRefs(S.session || null) };
    if (state) lsSet(RESUME_KEY, { ...state, user: user.id, at: Date.now(), snap: window.Cards.snapshot() });
    else dropResume();
  }
  function resumeSession() {
    if (resumeDone || S.missingTables || !(window.Auth && Auth.user())) return;
    if (!S.notes.length) return; // колоды ещё не прочитались: auth.js перечитает их под свежим токеном, тогда и вернём
    resumeDone = true;
    const saved = lsGet(RESUME_KEY, null);
    if (!saved) return;
    if (saved.user !== Auth.user().id || Date.now() - saved.at > RESUME_MAX_AGE) { dropResume(); return; }
    if (_currentState !== 'initial' && _currentState !== 'cards') return; // человек уже ушёл на другой экран, не выдёргиваем
    let drill, session;
    try { drill = unpackRefs(saved.drill); session = unpackRefs(saved.session); }
    catch (e) { dropResume(); return; } // слово успели удалить: такую сессию не собрать
    if (drill) { drill.turning = false; drill.leaving = false; } // анимация, прерванная сворачиванием, не должна запирать карточку
    currentMode = 'cards'; applyModeUI('cards'); showState('cards');
    S.view = 'decks'; S.folder = saved.snap.folder; pushView(saved.snap.view); // «Назад» из упражнения — к той же колоде
    S.drill = drill || null; S.session = session || null;
    window.Cards.restore(saved.snap);
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveResume(); });
  window.addEventListener('pagehide', saveResume);

  // ── Клавиатура в режиме учёбы ────────────────────────────────────────────────
  document.addEventListener('keydown', e => {
    if (_currentState === 'cards' && S.view === 'drill' && S.drill && !modalOpen() && !/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '')) { drillKey(e); return; }
    if (_currentState !== 'cards' || S.view !== 'study' || !S.current) return;
    if (modalOpen()) return; // открыто окно редактирования: клавиши — ему, а не карточке
    if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '')) return;
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!S.revealed) reveal(); else if (e.key === 'Enter') answer(3); }
    // preventDefault: следующая карточка сразу ставит фокус в поле ответа, и без него туда допечатается та же клавиша
    else if (/^[1-4]$/.test(e.key) && S.revealed) { e.preventDefault(); answer(parseInt(e.key)); }
    else if (e.key === 'z' || e.key === 'Z' || e.key === 'я' || e.key === 'Я') { e.preventDefault(); undo(); }
    else if (e.key === 'e' || e.key === 'E' || e.key === 'у' || e.key === 'У') { e.preventDefault(); editCurrent(); }
    else if (e.key === 'Escape') goBack();
  });

  // Клик по слову в примере на карточке (компьютер): уходим в статью, закрыв экран учёбы;
  // «Назад» вернёт ту же карточку (см. snapshot/restore). На телефоне слово открывает шторку, как везде.
  document.addEventListener('click', e => {
    if (S.view !== 'study' || (typeof isTouchDevice === 'function' && isTouchDevice())) return;
    const el = e.target.closest('#studyOverlay .clickable-word');
    if (!el) return;
    e.preventDefault(); e.stopPropagation();
    window.Cards.openArticle(el.textContent.trim());
  }, true);

  // Синоним под ответом ведёт в свою статью. Слово держим в data-атрибуте, а не в onclick:
  // у «po’» и «l’azienda» апостроф внутри строки обработчик бы сломал
  document.addEventListener('click', e => {
    const b = e.target.closest('button[data-alt-w]');
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    window.Cards.openArticle(b.dataset.altW);
  }, true);

  // ── Публичный интерфейс ──────────────────────────────────────────────────────
  // Начинаем гидратацию из IndexedDB сразу при загрузке скрипта, не дожидаясь клика по вкладке
  hydrateFromCache();

  window.Cards = {
    async open() {
      S.view = 'decks'; S.folder = null; S.build = null; S.browseSelected.clear(); closeOverlay();
      if (window.Auth && !Auth.user()) {
        // Колоды личные: без входа показываем приглашение вместо списка
        const el = root(); if (el) el.innerHTML = `<div class="cards-empty">Колоды и карточки хранятся в вашем аккаунте.<br><br><button class="cards-btn primary" onclick="Auth.require('Войдите, чтобы открыть колоды')">Войти или создать аккаунт</button></div>`;
        return;
      }
      if (!S.loaded) await hydrateFromCache();
      render();
      if (!S.loaded) { await loadAll(); render(); }
      else if (!_syncedOnce) { loadAll({ background: true }); }
    },
    async reload() { S.loaded = false; _syncedOnce = false; if (_currentState === 'cards') render(); await loadAll({ force: true }); if (_currentState === 'cards') render(); },
    reset() {
      if (S.drill && S.drill.timer && typeof clearInterval === 'function') clearInterval(S.drill.timer);
      if (typeof clearTimeout === 'function') clearTimeout(_cacheSaveTimer);
      S.decks = []; S.notes = []; S.cards = []; S.reviews = [];
      S.view = 'decks'; S.deckId = null; S.tagFilter = ''; S.folder = null;
      S.queue = []; S.current = null; S.revealed = false; S.undo = null; S.check = null;
      S.loaded = false; S.missingTables = false; S.build = null; S.browseSelected.clear(); S.browseQuery = '';
      S.drill = null; S.session = null; S.statsDeckId = null;
      _syncedOnce = false; _loadInflight = null;
      resumeDone = false; dropResume(); clearCache();
      closeOverlay(); closeModal(); closePicker();
      const sm = document.getElementById('shareModal'); if (sm) sm.style.display = 'none';
    },
    copySql() { const t = window.DIZ_SETUP_SQL || SETUP_SQL; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => showToast('✓ SQL скопирован'), () => { const el = $('cardsSql'); const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); showToast('Выделено — скопируйте вручную'); }); },
    openDeck,
    newDeck, renameDeck, deleteDeck, setDeckLang,
    pickLang(k) { const done = _langResolve; _langResolve = null; closeModal(); if (done) done(k); },
    setNewPerDay(v) { try { localStorage.setItem(NEW_PER_DAY_KEY, String(Math.max(0, parseInt(v) || 0))); } catch (e) {} render(); },
    study(id) { study(id, S.view === 'browse' ? S.tagFilter : ''); },
    // Все колоды разом: deckId = null, notesInDeck(null) обходит дерево от корня
    // Только итальянские колоды: подсказка ведёт в статью словаря, и чужое слово получило бы итальянскую статью в общей базе
    allWords() { return S.notes.filter(inDict).flatMap(n => wordVariants(n).map(w => w.toLowerCase())); }, // для подсказок в поиске
    allTranslations() { return S.notes.filter(inDict).map(n => n.translation || '').filter(Boolean); }, // для подсказок в русском поиске
    decksForWord(word) {
      const w = String(word || '').trim().toLowerCase().replace(/’/g, "'");
      if (!w || !S.notes.length) return [];
      const seen = new Set(), out = [];
      S.notes.forEach(n => {
        if (!inDict(n)) return;
        if (!wordVariants(n).some(v => v.toLowerCase().replace(/’/g, "'") === w)) return;
        if (seen.has(n.deck_id)) return;
        seen.add(n.deck_id);
        const d = deckById(n.deck_id);
        if (d) out.push({ id: d.id, name: d.name, path: deckPath(d.id) });
      });
      return out;
    },
    studyAll() { if (window.Auth && !Auth.require('Войдите, чтобы учить карточки')) return; if (currentMode !== 'cards') { currentMode = 'cards'; applyModeUI('cards'); showState('cards'); } (S.loaded ? Promise.resolve() : loadAll()).then(() => study(null, '')); },
    // Сводка для плиток главной: к повторению и новых (в пределах дневного лимита), серия, слова
    async homeSummary() {
      if (!(window.Auth && Auth.user())) return null;
      if (!S.loaded) await hydrateFromCache();
      if (!S.loaded) await loadAll();
      else if (!_syncedOnce) loadAll({ background: true });
      if (S.missingTables) return null;
      const c = counts(S.cards), t = todayStats(null);
      return { learn: c.learn, due: c.due, newToday: freshCards(S.cards).length, streak: t.streak, todayCount: t.count, notes: S.notes.length, learnedPct: learnedPct(S.cards), week7: weekActivity(null) };
    },
    pickRecall,
    weekActivity,
    todayHero: () => S.loaded && !S.missingTables ? todayHero(null) : '',
    reveal, answer, undo,
    drill: startDrill, drillDo, drillHard, deckTab, deckMenu,
    relearnMissed() { startLearnItems(S.deckId, missedCards(S.session)); },
    learnNew(id) {
      if (window.Auth && !Auth.require('Войдите, чтобы учить карточки')) return;
      (S.loaded ? Promise.resolve() : loadAll()).then(() => startLearnItems(id || null, newCardsToday(id || null)));
    },
    openAdd(id) { pushView('add'); S.deckId = id; S.view = 'add'; S.build = null; render(); },
    buildFromText, importFile, saveBuild,
    toggleItem(i, v) { S.build.items[i].include = v; render(); },
    resetBuild() { S.build = null; render(); },
    browse(id) { pushView('browse'); S.deckId = id; S.view = 'browse'; S.tagFilter = ''; S.browseQuery = ''; S.browseSelected.clear(); render(); },
    setBrowseQuery,
    stats(id) { pushView('stats'); S.statsDeckId = id || null; S.statsMonth = 0; S.view = 'stats'; render(); },
    statsMonth(delta) { S.statsMonth = Math.min(0, (S.statsMonth || 0) + delta); render(); },
    shareDeck, copyShare, revokeShare, processPendingShare,
    // Переход из колоды к словарной статье; «Назад» вернёт тот же экран колод (см. snapshot/restore)
    openArticle(word) {
      if (!word) return;
      closeOverlay();
      currentMode = 'dict'; applyModeUI('dict');
      $('searchInput').value = word;
      lookupWord(word);
    },
    // Статья карточки: у одиночного слова своя, у фразы — та, которую выберет phraseTarget
    async openNoteArticle(word) { window.Cards.openArticle(isPhrase(word) ? await phraseTarget(word) : word); },
    submitTyped(v) { if (!S.current) return; reveal(v); },
    // Снимок для истории: из учёбы «Назад» возвращает ту же карточку в том же состоянии
    snapshot() {
      const study = S.view === 'study' && S.current ? { current: S.current.id, queue: S.queue.map(c => c.id), revealed: S.revealed, check: S.check, shownAt: S.shownAt } : null;
      return { view: S.view, deckId: S.deckId, tagFilter: S.tagFilter, folder: S.folder, statsDeckId: S.statsDeckId, study };
    },
    async restore(snap) {
      closeOverlay(); S.build = null; S.browseSelected.clear();
      if (!S.loaded) { render(); await loadAll(); }
      const { study, ...rest } = snap || { view: 'decks' };
      Object.assign(S, rest);
      if (S.view === 'study') {
        const byId = id => S.cards.find(c => c.id === id);
        const cur = study && byId(study.current);
        if (cur) { S.current = cur; S.queue = study.queue.map(byId).filter(Boolean); S.revealed = study.revealed; S.check = study.check; S.shownAt = study.shownAt || Date.now(); }
        else { buildQueue(); nextCard(); }
      }
      render();
    },
    showSql() { if (!isAdmin()) { showToast('SQL для базы доступен только владельцу сайта'); return; } pushView('sql'); S.view = 'sql'; render(); },
    setTagFilter(t) { S.tagFilter = t; S.browseSelected.clear(); render(); },
    selectNote(id, v) { if (v) S.browseSelected.add(id); else S.browseSelected.delete(id); render(); },
    selectAll(v) { S.browseSelected.clear(); if (v) currentNotes().forEach(n => S.browseSelected.add(n.id)); render(); },
    tagSelected, untagSelected, moveSelected, moveSelectedTo, filterMoveDecks, submitDeckName, deleteSelected, editNote, editCurrent, saveNote, closeModal, editItem, saveItem, dropItem, rebuildNote,
    addEntries, pickDeck, pickNewDeck, closePicker, filterPickDecks, togglePickExpand,
    _state: S, _schedule: schedule, _parseLines: parseLines, _fmt: fmtInterval
  };
})();
