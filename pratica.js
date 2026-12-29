// ── La Pratica: разбор текста, который написал сам пользователь ───────────────
// Словарь показывает интерес, а не умение. Умение видно только в том, что человек
// написал сам, поэтому разбор своего текста живёт отдельно и пишется в production_log.
// Каждая найденная ошибка одним нажатием уходит в колоду и попадает в повторения.
(function () {
  const MAX_CHARS = 1500;
  const TYPE_RU = {
    grammar: 'грамматика', vocabulary: 'лексика', register: 'регистр',
    'word-order': 'порядок слов', spelling: 'орфография'
  };
  const LESSICO = 'lessico';
  // Канонические темы из закрытого справочника GRAMMAR_TREE: каждая ведёт на реальную тему,
  // а не на несуществующее обобщённое название.
  const PRATICA_TOPICS = [
    'articolo-determinativo-uso', 'articolo-indeterminativo', 'omissione-articolo',
    'genere-nomi', 'plurale-regolare', 'aggettivi-accordo', 'posizione-aggettivo', 'possessivi',
    'pronomi-diretti', 'pronomi-indiretti', 'pronomi-combinati', 'particella-ne', 'particella-ci',
    'pronomi-relativi-che-cui', 'presente-regolari', 'presente-irregolari',
    'passato-prossimo-ausiliare', 'passato-prossimo-accordo', 'passato-prossimo-vs-imperfetto',
    'imperfetto', 'futuro-semplice', 'condizionale-presente', 'quando-congiuntivo',
    'congiuntivo-o-indicativo', 'imperativo-diretto', 'gerundio', 'verbi-riflessivi',
    'verbi-modali', 'piacere-verbi-simili', 'preposizioni-semplici', 'preposizioni-articolate',
    'preposizioni-luogo', 'reggenza-verbi', 'ordine-parole', 'negazione', 'discorso-indiretto',
    'elisione-apostrofo', 'consonanti-doppie'
  ];
  const topicList = () => PRATICA_TOPICS.concat(LESSICO);
  const topicLabel = topic => {
    if (!topic || topic === LESSICO) return LESSICO;
    const canon = window.Grammatica && Grammatica.topicByName ? Grammatica.topicByName(topic) : null;
    return canon ? canon.it : topic;
  };

  const S = { text: '', result: null, loading: false, error: '', missingTable: false, noted: false };
  const root = () => $('praticaScreen');
  const esc = s => escapeHtml(s == null ? '' : String(s));
  const pluralRu = (n, one, few, many) => { const m = n % 10, h = n % 100; return (m === 1 && h !== 11) ? one : (m >= 2 && m <= 4 && (h < 10 || h >= 20)) ? few : many; };


  // Модель иногда возвращает вольную структуру, поэтому приводим ответ к ожидаемому виду сами
  function normalize(raw, text) {
    const topics = topicList();
    const arr = v => Array.isArray(v) ? v : [];
    const issues = arr(raw && raw.issues).map(i => ({
      fragment: String((i && i.fragment) || '').trim(),
      correction: String((i && i.correction) || '').trim(),
      translation: String((i && i.translation) || '').trim(),
      lemma: String((i && i.lemma) || '').trim(),
      lemmaRu: String((i && i.lemma_translation) || '').trim(),
      type: TYPE_RU[i && i.type] ? i.type : 'grammar',
      topic: topics.includes(i && i.topic) ? i.topic : LESSICO,
      explanation: String((i && i.explanation) || '').trim()
    })).filter(i => i.fragment && i.correction && i.fragment !== i.correction);
    const words = arr(raw && raw.words_used).map(w => String(w || '').toLowerCase().trim()).filter(w => w && w.length > 1);
    return {
      text,
      issues,
      words: [...new Set(words)],
      good: arr(raw && raw.good_points).map(g => String(g || '').trim()).filter(Boolean),
      overall: String((raw && raw.overall) || '').trim(),
      marks: []
    };
  }

  // Привязка ошибки к месту в тексте: fragment должен быть точной подстрокой.
  // Модель может вернуть замечания не строго по порядку текста, поэтому для уникальных фрагментов
  // не сдвигаем общий курсор вперёд, а при повторах ищем ближайшее свободное вхождение.
  function anchor(res) {
    const found = [];
    const overlaps = (s, e) => found.some(m => s < m.end && e > m.start);
    const allMatches = frag => {
      const hits = [];
      let pos = 0;
      while ((pos = res.text.indexOf(frag, pos)) !== -1) {
        hits.push(pos);
        pos += Math.max(1, frag.length);
      }
      return hits;
    };
    let cursor = 0;
    res.issues.forEach((is, i) => {
      const hits = allMatches(is.fragment).filter(at => !overlaps(at, at + is.fragment.length));
      if (!hits.length) return;
      let at = hits.length === 1 ? hits[0] : (hits.find(p => p >= cursor) ?? hits[0]);
      found.push({ i, start: at, end: at + is.fragment.length });
      if (hits.length > 1 || at >= cursor) cursor = at + is.fragment.length;
    });
    found.sort((a, b) => a.start - b.start);
    res.marks = found;
    res.anchored = new Set(found.map(m => m.i));
  }

  function trimAtBoundary(text, max) {
    if (text.length <= max) return text;
    const slice = text.slice(0, max);
    const sent = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '));
    if (sent >= max * 0.6) return slice.slice(0, sent + 1).trim();
    const space = slice.lastIndexOf(' ');
    return space >= max * 0.7 ? slice.slice(0, space).trim() : slice;
  }

  async function analyze() {
    const text = (S.text || '').trim();
    if (!text) { showToast('Вставьте текст на итальянском'); return; }
    if (S.loading) return;
    const cut = trimAtBoundary(text, MAX_CHARS);
    if (cut.length < text.length) showToast(`Разбираю первые ${cut.length} знаков (до конца фразы)`);
    S.loading = true; S.error = ''; S.result = null; render();
    try {
      const { raw } = await backendApi('/api/pratica', { text: cut, topics: topicList() });
      const res = normalize(raw, cut);
      anchor(res);
      S.result = res;
      saveLog(res);
    } catch (e) {
      S.error = e.message || 'Не получилось разобрать текст';
    } finally {
      S.loading = false; render();
    }
  }

  // ── Журнал продукции ─────────────────────────────────────────────────────────
  async function saveLog(res) {
    if (S.missingTable) return;
    if (!(window.Auth && Auth.user())) return; // без входа сохранять некуда: строки личные
    try {
      const r = await fetch(`${SB_URL}/rest/v1/production_log`, {
        method: 'POST',
        headers: { ...SB_H, Prefer: 'return=minimal' },
        body: JSON.stringify({
          source: 'text', raw_text: res.text, words_used: res.words,
          issues: res.issues, good_points: res.good
        })
      });
      if (r.ok) return;
      const data = await r.json().catch(() => ({}));
      if (data.code === 'PGRST205' || data.code === '42P01' || /Could not find the table/i.test(data.message || '')) {
        S.missingTable = true;
        showToast('⚠ Нет таблицы production_log: выполните SQL из настроек');
      } else {
        showToast('⚠ Разбор не сохранился: ' + (data.message || `HTTP ${r.status}`));
      }
    } catch (e) { showToast('⚠ Разбор не сохранился: ' + e.message); }
  }

  // ── Разметка текста ──────────────────────────────────────────────────────────
  // makeClickable теперь сама экранирует HTML и отделяет проклитики по ' и ’
  const clickableEscaped = text => makeClickable(text);

  function markedTextHtml(res) {
    let out = '', last = 0;
    res.marks.forEach(m => {
      const is = res.issues[m.i];
      out += clickableEscaped(res.text.slice(last, m.start));
      out += `<span class="pr-mark t-${esc(is.type)}" onclick="Pratica.jumpTo(${m.i})" title="${esc(is.correction)}">${esc(res.text.slice(m.start, m.end))}</span>`;
      last = m.end;
    });
    out += clickableEscaped(res.text.slice(last));
    return out.replace(/\n/g, '<br>');
  }

  // Предложение вокруг ошибки — оно станет примером на карточке. Исправляем в нём ВСЕ найденные
  // ошибки, а не только текущую: иначе на карточку уедет пример с оставшейся второй ошибкой.
  function sentenceAround(res, i) {
    const mark = res.marks.find(m => m.i === i);
    const is = res.issues[i];
    if (!mark) return is.correction;
    const t = res.text;
    let start = 0, end = t.length;
    for (let p = mark.start - 1; p >= 0; p--) if ('.!?\n'.includes(t[p])) { start = p + 1; break; }
    for (let p = mark.end; p < t.length; p++) if ('.!?\n'.includes(t[p])) { end = p + 1; break; }
    let sentence = t.slice(start, end);
    // Правки идут справа налево, чтобы уже применённые не сдвигали координаты следующих
    res.marks.filter(m => m.start >= start && m.end <= end)
      .sort((a, b) => b.start - a.start)
      .forEach(m => { sentence = sentence.slice(0, m.start - start) + res.issues[m.i].correction + sentence.slice(m.end - start); });
    sentence = sentence.trim();
    return sentence || is.correction;
  }

  // ── Экран ────────────────────────────────────────────────────────────────────
  function inputHtml() {
    const n = (S.text || '').length;
    return `
      <div class="pr-intro">Вставьте свой текст на итальянском: письмо, запись в дневнике, ответ в чате.
        Разбор смотрит только на то, что вы написали сами.</div>
      ${(window.Auth && Auth.user()) ? '' : `<div class="pr-note">Разбор текста работает только вошедшим —
        <u style="cursor:pointer" onclick="Auth.require('Войдите, чтобы разбирать текст')">войти в аккаунт</u>.</div>`}
      <div class="pr-input-wrap">
        <textarea class="pr-input" id="prInput" spellcheck="false" autocapitalize="off"
          placeholder="Ieri sono andato al mercato con mia sorella…"
          oninput="Pratica.onInput(this)">${esc(S.text)}</textarea>
        <div class="pr-input-foot">
          <span class="pr-count ${n > MAX_CHARS ? 'over' : ''}" id="prCount">${n} / ${MAX_CHARS}</span>
          <button class="cards-btn primary" id="prGo" onclick="Pratica.analyze()" ${S.loading ? 'disabled' : ''}>
            ${S.loading ? 'Analizzo…' : 'Analizza'}
          </button>
        </div>
      </div>
      ${S.error ? `<div class="pr-error">${esc(S.error)}${/войти|регистр/i.test(S.error) ? ` — <u style="cursor:pointer" onclick="showApiKeyScreen()">войти</u>` : ''}</div>` : ''}
      ${S.loading ? `<div class="pr-loading">Читаю текст<span class="loading-dots"><span></span><span></span><span></span></span></div>` : ''}`;
  }

  // Что уйдёт в колоду: словарная форма, а если правка не про одно слово — исправленный кусок
  const deckWord = is => is.lemma || is.correction;
  // Отметка «в колоде» смотрит на настоящие колоды, а не на факт нажатия: выбор колоды
  // можно закрыть, ничего не добавив, и галочка тогда врала
  const inDeck = is => {
    const w = deckWord(is).toLowerCase();
    return !!(window.Cards && Cards.allWords && Cards.allWords().includes(w));
  };

  function issueHtml(res, i) {
    const is = res.issues[i];
    const added = inDeck(is);
    const label = topicLabel(is.topic);
    const topicBtn = is.topic === LESSICO
      ? `<span class="tag-chip">${esc(label)}</span>`
      : `<button class="tag-chip pr-topic" type="button" data-topic="${esc(is.topic)}" onclick="Pratica.openTopic(this.dataset.topic)" title="открыть правило">${esc(label)}</button>`;
    return `
      <div class="pr-issue" id="prIssue${i}">
        <div class="pr-issue-head">
          <span class="pr-bad">${esc(is.fragment)}</span>
          <span class="pr-arrow">→</span>
          <span class="pr-good">${esc(is.correction)}</span>
        </div>
        ${is.translation ? `<div class="pr-issue-ru">${esc(is.translation)}</div>` : ''}
        ${is.explanation ? `<div class="pr-issue-expl">${esc(is.explanation)}</div>` : ''}
        <div class="pr-issue-foot">
          ${topicBtn}<span class="pr-type">${esc(TYPE_RU[is.type] || is.type)}</span>
          ${res.anchored.has(i) ? '' : '<span class="pr-type pr-loose" title="не удалось найти этот кусок в тексте">без привязки</span>'}
          <button class="cards-btn pr-add ${added ? 'done' : ''}" onclick="Pratica.toDeck(${i})" ${added ? 'disabled' : ''}>
            ${added ? '✓ в колоде' : `${svgIcon('deck')} в колоду`}
          </button>
        </div>
      </div>`;
  }

  function resultHtml() {
    const res = S.result;
    const n = res.issues.length;
    const newWords = freshWords(res);
    return `
      <div class="pr-head">
        <div class="cards-title small">Разбор</div>
        <div class="pr-head-count">${n ? `${n} ${pluralRu(n, 'замечание', 'замечания', 'замечаний')}` : 'без замечаний'}</div>
        <button class="cards-btn" onclick="Pratica.reset()">Новый текст</button>
      </div>
      ${res.overall ? `<div class="pr-overall">${esc(res.overall)}</div>` : ''}
      <div class="pr-text">${markedTextHtml(res)}</div>
      ${res.good.length ? `<div class="pr-good-box"><div class="pr-box-label">Хорошо получилось</div><ul>${res.good.map(g => `<li>${esc(g)}</li>`).join('')}</ul></div>` : ''}
      ${n ? `<div class="pr-issues">${res.issues.map((_, i) => issueHtml(res, i)).join('')}</div>`
          : `<div class="pr-none">Ошибок не нашлось. Слова из текста всё равно записаны в ваш активный словарь.</div>`}
      ${newWords.length ? `
        <div class="pr-words">
          <div class="pr-box-label">Слов из текста нет в колодах: ${newWords.length}</div>
          <div class="pr-word-chips">${newWords.slice(0, 40).map(w => `<span class="tag-chip">${esc(w)}</span>`).join('')}</div>
          <button class="cards-btn" onclick="Pratica.addWords()">${svgIcon('deck')} добавить слова в колоду</button>
        </div>` : ''}`;
  }

  function freshWords(res) {
    const known = new Set(window.Cards && Cards.allWords ? Cards.allWords() : []);
    return res.words.filter(w => !known.has(w));
  }

  function render() {
    const el = root(); if (!el) return;
    el.innerHTML = S.result ? resultHtml() : inputHtml();
  }

  // ── Действия ─────────────────────────────────────────────────────────────────
  function toDeck(i) {
    const res = S.result; if (!res || !res.issues[i]) return;
    const is = res.issues[i];
    // В колоду идёт словарная форма, а не та, что стояла в предложении: учить «andato» бессмысленно,
    // учить надо «andare». Если правка была не про одно слово, кладём исправленный кусок как есть.
    const ru = (is.lemma && is.lemmaRu) || is.translation || is.explanation;
    // Форма словарной статьи: её ждёт Cards.addEntries, он же покажет выбор колоды.
    // Галочку здесь не ставим: слово ещё не в колоде, пользователь только увидел выбор.
    window.Cards && Cards.addEntries([{
      word: deckWord(is),
      russian: { main: ru },
      meanings: [{ example: sentenceAround(res, i), definition: is.explanation }]
    }]);
  }

  function addWords() {
    const res = S.result; if (!res) return;
    const words = freshWords(res);
    if (!words.length) { showToast('Все слова уже в колодах'); return; }
    window.Cards && Cards.addEntries(words.map(w => ({ word: w })));
  }

  async function openTopic(topic) {
    if (!topic || topic === LESSICO) return;
    const canon = window.Grammatica && Grammatica.topicByName ? Grammatica.topicByName(topic) : null;
    if (canon) {
      switchMode('grammar');
      if (window.Grammatica) {
        await Grammatica.open();
        $('searchInput').value = canon.it;
        Grammatica.openTopic(canon.slug);
      }
      return;
    }
    // Если пришла тема-раздел (например, из старого лога), открываем справочник на этом разделе
    const sec = window.Grammatica && Grammatica._tree
      ? Grammatica._tree.find(s => s.id === topic.toLowerCase() || s.it.toLowerCase() === topic.toLowerCase())
      : null;
    switchMode('grammar');
    if (window.Grammatica) {
      await Grammatica.open();
      if (sec) Grammatica.openSection(sec.id);
      else { $('searchInput').value = topic; Grammatica.setFilter(topic); }
    }
  }

  function jumpTo(i) {
    const el = document.getElementById('prIssue' + i); if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse');
  }

  // ── Публичный интерфейс ──────────────────────────────────────────────────────
  // Слова доехали до колоды — перерисовываем, чтобы галочки встали по факту
  document.addEventListener('cards:notes-added', () => { if (_currentState === 'pratica') render(); });

  window.Pratica = {
    open() { if (!S.result) S.error = ''; render(); },
    render,
    analyze,
    onInput(el) {
      S.text = el.value;
      const c = document.getElementById('prCount');
      if (c) { c.textContent = `${S.text.length} / ${MAX_CHARS}`; c.classList.toggle('over', S.text.length > MAX_CHARS); }
    },
    reset() { S.result = null; S.error = ''; render(); const t = document.getElementById('prInput'); if (t) t.focus(); },
    toDeck, addWords, openTopic, jumpTo,
    _state: S
  };
})();
