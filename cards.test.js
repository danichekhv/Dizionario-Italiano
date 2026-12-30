const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(__dirname + '/cards.js', 'utf8');
const NOW = Date.parse('2026-11-27T12:00:00.000Z');

function response(data, ok = true) {
  return { ok, status: ok ? 200 : 500, text: async () => JSON.stringify(data) };
}

function loadCards({ notes, cards = [], failCardInsert = false }) {
  const postedCards = [];
  const toasts = [];
  const context = {
    console,
    SB_URL: 'https://example.supabase.co',
    SB_H: {},
    _currentState: 'initial',
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      addEventListener: () => {},
      getElementById: () => null,
      querySelectorAll: () => [],
      body: { classList: { remove: () => {} } }
    },
    Auth: { user: () => null },
    cleanQuery: value => String(value || '').trim(),
    showToast: message => toasts.push(message),
    fetch: async (url, opts = {}) => {
      const path = url.split('/rest/v1/')[1];
      const method = opts.method || 'GET';
      if (method === 'GET') {
        const [table, query = ''] = path.split('?');
        const params = new URLSearchParams(query);
        if (params.get('select') === '*') {
          const rows = table === 'decks' ? [{ id: 'deck-1', name: 'Test', parent_id: null }]
            : table === 'notes' ? notes
            : table === 'cards' ? cards
            : table === 'reviews' ? []
            : null;
          if (rows) {
            const offset = Number(params.get('offset') || 0);
            const limit = Number(params.get('limit') || 1000);
            return response(rows.slice(offset, offset + limit));
          }
        }
        return response([]);
      }
      if (method === 'POST' && (path === 'cards' || path.startsWith('cards?'))) {
        if (failCardInsert) return response({ message: 'insert failed' }, false);
        const body = JSON.parse(opts.body);
        postedCards.push(...body);
        return response(body.map((card, i) => ({
          ...card,
          id: `created-${postedCards.length - body.length + i}`,
          state: 'new',
          due: new Date(NOW).toISOString(),
          created_at: new Date(NOW).toISOString()
        })));
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }
  };
  context.window = context;
  context.addEventListener = () => {};
  const testSource = source.replace('_state: S, _schedule:', '_checkWritten: checkWritten, _state: S, _schedule:');
  vm.runInNewContext(testSource, context, { filename: 'cards.js' });
  return { Cards: context.Cards, auth: context.Auth, postedCards, toasts };
}

const note = (id, word) => ({
  id,
  deck_id: 'deck-1',
  word,
  translation: 'тест',
  created_at: '2026-11-27T10:00:00.000Z'
});
const card = (id, noteId, direction) => ({
  id,
  note_id: noteId,
  direction,
  state: 'new',
  due: new Date(NOW).toISOString(),
  created_at: new Date(NOW).toISOString()
});

test('load creates both missing cards for a note and makes them available today', async () => {
  const { Cards, auth, postedCards } = loadCards({ notes: [note('note-1', 'casa')] });

  await Cards.reload();

  assert.equal(Cards._state.cards.length, 2);
  assert.deepEqual(postedCards.map(c => c.direction), ['it', 'ru']);
  auth.user = () => ({ id: 'user-1' });
  const summary = await Cards.homeSummary();
  assert.equal(summary.newToday, 2);
  assert.equal(summary.notes, 1);
});

test('load fills only missing directions without duplicating existing cards', async () => {
  const { Cards, postedCards } = loadCards({
    notes: [note('note-1', 'casa'), note('note-2', 'libro')],
    cards: [card('card-1', 'note-1', 'it'), card('card-2', 'note-2', 'it'), card('card-3', 'note-2', 'ru')]
  });

  await Cards.reload();

  assert.equal(Cards._state.cards.length, 4);
  assert.deepEqual(postedCards, [{ note_id: 'note-1', direction: 'ru' }]);
});

test('complete notes do not trigger card inserts', async () => {
  const { Cards, postedCards } = loadCards({
    notes: [note('note-1', 'casa')],
    cards: [card('card-1', 'note-1', 'it'), card('card-2', 'note-1', 'ru')]
  });

  await Cards.reload();

  assert.equal(Cards._state.cards.length, 2);
  assert.equal(postedCards.length, 0);
});

test('load reads every card page before repairing missing directions', async () => {
  const notes = Array.from({ length: 600 }, (_, i) => note(`note-${i}`, `word-${i}`));
  const cards = notes.flatMap(n => ['it', 'ru'].map(direction => card(`${n.id}-${direction}`, n.id, direction)));
  const { Cards, postedCards, toasts } = loadCards({ notes, cards });

  await Cards.reload();

  assert.equal(Cards._state.cards.length, 1200);
  assert.equal(postedCards.length, 0);
  assert.ok(!toasts.some(message => message.includes('Восстановлено')));
});

test('a repair failure leaves the decks readable and reports the problem', async () => {
  const { Cards, toasts } = loadCards({ notes: [note('note-1', 'casa')], failCardInsert: true });

  await Cards.reload();

  assert.equal(Cards._state.loaded, true);
  assert.equal(Cards._state.cards.length, 0);
  assert.ok(toasts.some(message => message.includes('восстановить')));
});

test('study anyway opens a real extra-learning session instead of the empty SRS queue', async () => {
  const learned = ['it', 'ru'].map((direction, i) => ({
    ...card(`card-${i + 1}`, 'note-1', direction),
    state: 'review',
    interval_days: 4,
    due: new Date(Date.now() + 4 * 86400000).toISOString()
  }));
  const { Cards } = loadCards({ notes: [note('note-1', 'casa')], cards: learned });

  await Cards.reload();
  const html = Cards.todayHero();

  assert.match(html, /На сегодня всё/);
  assert.match(html, /onclick="Cards\.drill\('learn',null\)"/);
  assert.doesNotMatch(html, /today-go quiet" onclick="Cards\.studyAll\(\)/);
});

test('written answers accept optional articles without false error highlighting', () => {
  const { Cards } = loadCards({ notes: [] });
  const cases = [
    ['egitto', "l'egitto"],
    ["l'egitto", 'egitto'],
    ["l'egitto", 'l’Egitto'],
    ['Egitto', "l'egitto"],
    ['gatto', 'il gatto'],
    ['il gatto', 'gatto'],
    ['casa', 'la casa'],
    ['studente', 'lo studente'],
    ['libri', 'i libri'],
    ['amici', 'gli amici'],
    ['amiche', 'le amiche'],
    ['libro', 'un libro'],
    ['studente', 'uno studente'],
    ['casa', 'una casa']
  ];

  for (const [word, typed] of cases) {
    const result = Cards._checkWritten(note('note-1', word), 'ru', typed);
    assert.equal(result.ok, true, `${typed} should match ${word}`);
    assert.equal(result.near, false);
    assert.ok(result.typedOut.every(part => part.cls === 'ok'), `${typed} contains false error highlighting`);
  }
});

test('an optional article does not turn one typo into a wrong answer', () => {
  const { Cards } = loadCards({ notes: [] });
  const cases = [['egitto', "l'egito"], ['gatto', 'il gato'], ['casa', 'la cas']];

  for (const [word, typed] of cases) {
    const result = Cards._checkWritten(note('note-1', word), 'ru', typed);
    assert.equal(result.ok, false);
    assert.equal(result.near, true, `${typed} should be one typo away from ${word}`);
    assert.equal(result.typedOut.filter(part => part.cls !== 'ok').length, 1);
  }
});

test('articles are optional before every variant in a multi-part answer', () => {
  const { Cards } = loadCards({ notes: [] });
  const n = { ...note('note-1', 'casa'), alt: ['bicicletta'] };
  const result = Cards._checkWritten(n, 'ru', 'la casa la bicicletta');

  assert.equal(result.ok, true);
  assert.equal(result.near, false);
  assert.ok(result.typedOut.every(part => part.cls === 'ok'));
});

test('wrong or missing prepositions in Italian phrases are not accepted as correct', () => {
  const { Cards } = loadCards({ notes: [] });
  const cases = [
    ['per favore', 'in favore'],
    ['per favore', 'favore'],
    ['di solito', 'a solito'],
    ['di solito', 'solito'],
    ['in bocca al lupo', 'da bocca al lupo']
  ];

  for (const [phrase, typed] of cases) {
    const result = Cards._checkWritten(note('note-1', phrase), 'ru', typed);
    assert.equal(result.ok, false, `"${typed}" must not match "${phrase}"`);
  }
});

test('reset clears loaded decks, notes, cards and reviews on sign-out', async () => {
  const { Cards } = loadCards({
    notes: [note('note-1', 'casa')],
    cards: [card('card-1', 'note-1', 'it'), card('card-2', 'note-1', 'ru')]
  });

  await Cards.reload();
  assert.equal(Cards._state.loaded, true);
  assert.equal(Cards._state.notes.length, 1);

  Cards.reset();
  assert.equal(Cards._state.loaded, false);
  assert.equal(Cards._state.decks.length, 0);
  assert.equal(Cards._state.notes.length, 0);
  assert.equal(Cards._state.cards.length, 0);
  assert.equal(Cards.allWords().length, 0);
});

test('pickRecall chooses Italian notes with translation and avoids repeating excludeId', async () => {
  const { Cards } = loadCards({
    notes: [
      { ...note('note-1', 'casa'), translation: 'дом', phonetic: '/ˈka.za/', example: 'Vado a casa.' },
      { ...note('note-2', 'mare'), translation: 'море', phonetic: '/ˈma.re/', example: 'Il mare è calmo.' },
      { ...note('note-3', 'vuoto'), translation: '' }
    ],
    cards: [
      { ...card('c-1', 'note-1', 'it'), state: 'review', reps: 2 },
      { ...card('c-2', 'note-2', 'it'), state: 'review', reps: 1 },
      { ...card('c-3', 'note-3', 'it'), state: 'review', reps: 1 }
    ]
  });

  await Cards.reload();
  const first = Cards.pickRecall();
  assert.ok(first && (first.id === 'note-1' || first.id === 'note-2'));
  assert.equal(first.deck, 'Test');

  const second = Cards.pickRecall(first.id);
  assert.ok(second && second.id !== first.id);
  assert.notEqual(second.id, 'note-3');
});

test('weekActivity aggregates last 7 days of SRS reviews with today marked last', async () => {
  const now = Date.now();
  const DAY = 86400000;
  const { Cards } = loadCards({ notes: [note('note-1', 'casa')], cards: [card('c-1', 'note-1', 'it')] });
  await Cards.reload();
  Cards._state.reviews = [
    { note_id: 'note-1', source: 'srs', atMs: now },
    { note_id: 'note-1', source: 'srs', atMs: now - 1000 },
    { note_id: 'note-1', source: 'srs', atMs: now - 2 * DAY },
    { note_id: 'note-1', source: 'learn', atMs: now },
    { note_id: 'note-1', source: 'srs', atMs: now - 10 * DAY }
  ];

  const week = Cards.weekActivity(null);
  assert.equal(week.length, 7);
  assert.equal(week[6].today, true);
  assert.equal(week[6].count, 2);
  assert.equal(week[4].count, 1);
  assert.equal(week.reduce((s, d) => s + d.count, 0), 3);
});

test('decksForWord finds decks by main word or alt synonym, ignoring apostrophe variants', async () => {
  const { Cards } = loadCards({
    notes: [
      { ...note('note-1', "l'amico"), alt: ['compagno'] }
    ],
    cards: [card('c-1', 'note-1', 'it')]
  });
  await Cards.reload();

  const byMain = Cards.decksForWord('L’amico');
  assert.equal(byMain.length, 1);
  assert.equal(byMain[0].name, 'Test');

  const byAlt = Cards.decksForWord('compagno');
  assert.equal(byAlt.length, 1);
  assert.equal(byAlt[0].id, 'deck-1');

  assert.equal(Cards.decksForWord('assente').length, 0);
});

test('newDeck with pickLang creates a deck instead of cancelling on closeModal', async () => {
  const postedDecks = [];
  const elements = {
    cardsModal: { id: 'cardsModal', style: { display: 'none' }, innerHTML: '', addEventListener() {}, querySelectorAll: () => [] },
    deckNameInput: { value: 'Новая колода', focus() {}, select() {}, setAttribute() {}, removeAttribute() {} },
    deckNameError: { hidden: true }
  };
  const ctx = {
    console,
    SB_URL: 'https://example.supabase.co',
    SB_H: {},
    _currentState: 'cards',
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    $: id => elements[id] || null,
    document: {
      addEventListener: () => {},
      getElementById: id => elements[id] || null,
      querySelectorAll: () => [],
      createElement: () => ({ id: '', className: '', style: {}, addEventListener() {} }),
      body: { appendChild() {}, classList: { remove() {}, toggle() {} } }
    },
    Auth: { user: () => ({ id: 'u1' }), ensureFresh: async () => {} },
    cleanQuery: value => String(value || '').trim(),
    escapeHtml: value => String(value || ''),
    showToast: () => {},
    svgIcon: () => '',
    pushHistory: () => {},
    fetch: async (url, opts = {}) => {
      const path = url.split('/rest/v1/')[1];
      const method = opts.method || 'GET';
      if (method === 'POST' && path === 'decks') {
        const body = JSON.parse(opts.body);
        postedDecks.push(body);
        return response([{ id: 'deck-new', ...body }]);
      }
      return response([]);
    }
  };
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  vm.runInNewContext(source, ctx, { filename: 'cards.js' });
  ctx.Cards._state.hasLang = true;

  const job = ctx.Cards.newDeck(null);
  ctx.Cards.submitDeckName();
  await Promise.resolve();
  ctx.Cards.pickLang('it');
  await job;

  assert.equal(postedDecks.length, 1);
  assert.equal(postedDecks[0].name, 'Новая колода');
  assert.equal(postedDecks[0].lang, 'it');
});
