// ── Аккаунты: вход по почте и паролю, профиль с ключами, общий кэш + личные данные ──
// Supabase Auth через его REST, без SDK. Пока пользователь не вошёл, запросы идут с анонимным
// ключом: кэш статей читается, а избранное и колоды требуют входа.
// Права на уровне строк (RLS) задаются SQL-скриптом ниже: кэш читают все, пишут вошедшие;
// личные таблицы каждый видит только свои.
(function () {
  const SESSION_KEY = 'dizionario_session';
  const AUTH = `${SB_URL}/auth/v1`;
  let session = null, refreshTimer = 0, setupMissing = false;
  // SQL для настройки базы видит только владелец проекта. Это лишь скрытие кнопки:
  // сам текст скрипта лежит в этом файле и ничего секретного не содержит.
  const ADMIN_EMAILS = ['danichek.hv@gmail.com'];
  const isAdmin = () => !!(session && session.user && ADMIN_EMAILS.includes(String(session.user.email || '').toLowerCase()));

  window.DIZ_SETUP_SQL = `-- Dizionario · таблицы, профили и права доступа. Скрипт можно запускать повторно.
-- Supabase → SQL Editor → New query → вставить → Run.

-- 1. Общий кэш: читают все, пишут вошедшие пользователи
create table if not exists dictionary (word text primary key, data jsonb, created_at timestamptz default now());
-- Написание, которым статью искали, — строкой, а не копией документа: «benche» ведёт к «benché»,
-- «mi piaceva» к «piacere». Одна статья — одна строка в dictionary.
create table if not exists word_aliases (
  alias text primary key,
  word text not null,
  created_at timestamptz default now()
);
create index if not exists word_aliases_word_idx on word_aliases(word);
create table if not exists russian_search (word text primary key, data jsonb, created_at timestamptz default now());
create table if not exists grammar (topic text primary key, data jsonb, created_at timestamptz default now());

-- 2. Личные таблицы: у каждой строки есть владелец
create table if not exists favorites_dict (word text, data jsonb, created_at timestamptz default now());
create table if not exists favorites_grammar (topic text, data jsonb, created_at timestamptz default now());
alter table favorites_dict add column if not exists user_id uuid default auth.uid();
alter table favorites_grammar add column if not exists user_id uuid default auth.uid();
-- уникальность избранного теперь по паре (пользователь, слово), а не по слову
do $$ declare r record; begin
  for r in select conname, conrelid::regclass as t from pg_constraint
           where conrelid in ('public.favorites_dict'::regclass, 'public.favorites_grammar'::regclass) and contype in ('p','u') loop
    execute format('alter table %s drop constraint %I', r.t, r.conname);
  end loop;
end $$;
alter table favorites_dict add constraint favorites_dict_user_word unique (user_id, word);
alter table favorites_grammar add constraint favorites_grammar_user_topic unique (user_id, topic);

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
  translation text default '', phonetic text default '', example text default '', meaning text default '', pos text default '',
  tags text[] default '{}',
  created_at timestamptz default now()
);
create table if not exists cards (
  id uuid primary key default gen_random_uuid(),
  note_id uuid references notes(id) on delete cascade,
  direction text not null check (direction in ('it','ru')),
  state text default 'new', step int default 0, due timestamptz default now(),
  interval_days real default 0, ease real default 2.5, reps int default 0, lapses int default 0,
  created_at timestamptz default now()
);
create table if not exists reviews (
  id uuid primary key default gen_random_uuid(),
  card_id uuid references cards(id) on delete cascade,
  note_id uuid references notes(id) on delete cascade,
  deck_id uuid, rating int not null, prev_state text, new_state text,
  prev_interval real default 0, interval_days real default 0, took_ms int default 0,
  reviewed_at timestamptz default now()
);
alter table decks add column if not exists user_id uuid default auth.uid();
alter table notes add column if not exists user_id uuid default auth.uid();
-- Синонимы на той же карточке: «imprenditore, uomo d'affari» — одно значение с вариантами.
-- В word остаётся главное слово (по нему ищется статья и транскрипция), остальные живут здесь.
alter table notes add column if not exists alt text[] default '{}';
-- Изучаемый язык колоды: en, de, fr, es; пусто — как у родителя, а у колоды верхнего уровня итальянский
alter table decks add column if not exists lang text;
alter table cards add column if not exists user_id uuid default auth.uid();
alter table reviews add column if not exists user_id uuid default auth.uid();
-- Откуда ответ: srs — обычное повторение, learn / test / flash / match — тренировка; applied — сдвинул ли он расписание
alter table reviews add column if not exists source text default 'srs';
alter table reviews add column if not exists applied boolean default false;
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
create index if not exists reviews_at_idx on reviews(reviewed_at);

-- просмотренные слова (там же личные теги) и профиль с ключами
create table if not exists word_views (
  user_id uuid not null default auth.uid(),
  word text not null,
  viewed_at timestamptz default now(),
  primary key (user_id, word)
);
alter table word_views add column if not exists tags text[]; -- личные теги слова (пусто = тема из статьи)
create table if not exists profiles (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  gemini_key text, fast_provider text, fast_key text,
  fast_model_groq text, fast_model_cerebras text, fast_model_mistral text,
  settings jsonb default '{}'::jsonb,
  updated_at timestamptz default now()
);

-- 3. Права доступа
-- сначала убираем ВСЕ прежние политики на этих таблицах (например, «разрешить всем», созданные
-- вместе с таблицами до появления аккаунтов), иначе они перекрывают новые правила
do $$ declare r record; begin
  for r in select schemaname, tablename, policyname from pg_policies
           where schemaname = 'public'
             and tablename in ('dictionary','word_aliases','russian_search','grammar','favorites_dict','favorites_grammar','decks','notes','cards','reviews','word_views','profiles') loop
    execute format('drop policy if exists %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;
end $$;
alter table dictionary enable row level security;
alter table word_aliases enable row level security;
alter table russian_search enable row level security;
alter table grammar enable row level security;
drop policy if exists dz_read on dictionary;   create policy dz_read on dictionary for select using (true);
drop policy if exists dz_insert on dictionary; create policy dz_insert on dictionary for insert to authenticated with check (true);
drop policy if exists dz_update on dictionary; create policy dz_update on dictionary for update to authenticated using (true) with check (true);
drop policy if exists dz_read on word_aliases;   create policy dz_read on word_aliases for select using (true);
drop policy if exists dz_insert on word_aliases; create policy dz_insert on word_aliases for insert to authenticated with check (true);
drop policy if exists dz_update on word_aliases; create policy dz_update on word_aliases for update to authenticated using (true) with check (true);
drop policy if exists dz_read on russian_search;   create policy dz_read on russian_search for select using (true);
drop policy if exists dz_insert on russian_search; create policy dz_insert on russian_search for insert to authenticated with check (true);
drop policy if exists dz_update on russian_search; create policy dz_update on russian_search for update to authenticated using (true) with check (true);
drop policy if exists dz_read on grammar;   create policy dz_read on grammar for select using (true);
drop policy if exists dz_insert on grammar; create policy dz_insert on grammar for insert to authenticated with check (true);
drop policy if exists dz_update on grammar; create policy dz_update on grammar for update to authenticated using (true) with check (true);

alter table favorites_dict enable row level security;
alter table favorites_grammar enable row level security;
alter table decks enable row level security;
alter table notes enable row level security;
alter table cards enable row level security;
alter table reviews enable row level security;
alter table word_views enable row level security;
alter table profiles enable row level security;
drop policy if exists dz_own on favorites_dict;    create policy dz_own on favorites_dict    for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dz_own on favorites_grammar; create policy dz_own on favorites_grammar for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dz_own on decks;      create policy dz_own on decks      for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dz_own on notes;      create policy dz_own on notes      for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dz_own on cards;      create policy dz_own on cards      for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dz_own on reviews;    create policy dz_own on reviews    for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dz_own on word_views; create policy dz_own on word_views for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dz_own on profiles;   create policy dz_own on profiles   for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 4. Данные, накопленные до появления аккаунтов, при первом входе закрепляются за вошедшим
create or replace function claim_orphans() returns void language sql security definer set search_path = public as $$
  update favorites_dict set user_id = auth.uid() where user_id is null;
  update favorites_grammar set user_id = auth.uid() where user_id is null;
  update decks set user_id = auth.uid() where user_id is null;
  update notes set user_id = auth.uid() where user_id is null;
  update cards set user_id = auth.uid() where user_id is null;
  update reviews set user_id = auth.uid() where user_id is null;
$$;
grant execute on function claim_orphans() to authenticated;

-- Разовое схлопывание копий: строка, ключ которой не совпадает с заголовком статьи, становится
-- алиасом, если статья под своим заголовком уже есть. Функция удаляет только такие строки, поэтому
-- права на удаление всей таблицы никому выдавать не нужно.
create or replace function collapse_dictionary_aliases() returns integer language plpgsql security definer set search_path = public as $$
declare n integer := 0;
begin
  insert into word_aliases (alias, word)
    select d.word, lower(d.data->>'word')
    from dictionary d
    where d.data->>'word' is not null
      and lower(d.data->>'word') <> d.word
      and exists (select 1 from dictionary t where t.word = lower(d.data->>'word'))
  on conflict (alias) do nothing;
  delete from dictionary d
    where d.data->>'word' is not null
      and lower(d.data->>'word') <> d.word
      and exists (select 1 from dictionary t where t.word = lower(d.data->>'word'));
  get diagnostics n = row_count;
  return n;
end $$;
grant execute on function collapse_dictionary_aliases() to authenticated;

-- 5. Обмен колодами по ссылке: владелец создаёт токен, получатель копирует колоду к себе
create table if not exists deck_shares (
  token text primary key,
  user_id uuid not null default auth.uid(),
  deck_id uuid not null references decks(id) on delete cascade,
  created_at timestamptz default now()
);
alter table deck_shares enable row level security;
drop policy if exists dz_own on deck_shares; create policy dz_own on deck_shares for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- что за колода по ссылке (название и число слов), без доступа к чужим данным напрямую
create or replace function shared_deck_info(p_token text) returns json language plpgsql security definer set search_path = public as $$
declare v_deck uuid; v_name text; v_words int;
begin
  select deck_id into v_deck from deck_shares where token = p_token;
  if v_deck is null then return null; end if;
  select name into v_name from decks where id = v_deck;
  with recursive t as (select id from decks where id = v_deck union all select d.id from decks d join t on d.parent_id = t.id)
  select count(*) into v_words from notes where deck_id in (select id from t);
  return json_build_object('name', v_name, 'words', v_words);
end $$;

-- копия колоды (с подколодами и словами) в профиль вошедшего; карточки создаются заново, как новые
create or replace function import_shared_deck(p_token text) returns uuid language plpgsql security definer set search_path = public as $$
declare v_src uuid; v_me uuid := auth.uid(); v_new uuid; v_root uuid; r record;
begin
  if v_me is null then raise exception 'Нужно войти в аккаунт'; end if;
  select deck_id into v_src from deck_shares where token = p_token;
  if v_src is null then raise exception 'Ссылка на колоду недействительна'; end if;
  create temp table if not exists deck_map (old_id uuid, new_id uuid) on commit drop;
  -- не delete без where: через API Supabase включает safeupdate, и такой delete падает
  truncate deck_map;
  for r in (with recursive t as (select id, name, lang, parent_id, 0 as lvl from decks where id = v_src
                                 union all select d.id, d.name, d.lang, d.parent_id, t.lvl + 1 from decks d join t on d.parent_id = t.id)
            select * from t order by lvl) loop
    insert into decks (name, lang, parent_id, user_id)
      values (r.name, r.lang, (select new_id from deck_map where old_id = r.parent_id), v_me) returning id into v_new;
    insert into deck_map values (r.id, v_new);
    if r.id = v_src then v_root := v_new; end if;
  end loop;
  for r in select n.*, m.new_id as new_deck from notes n join deck_map m on m.old_id = n.deck_id loop
    insert into notes (deck_id, word, alt, translation, phonetic, example, meaning, pos, tags, user_id)
      values (r.new_deck, r.word, r.alt, r.translation, r.phonetic, r.example, r.meaning, r.pos, r.tags, v_me) returning id into v_new;
    insert into cards (note_id, direction, user_id) values (v_new, 'it', v_me), (v_new, 'ru', v_me);
  end loop;
  return v_root;
end $$;
grant execute on function shared_deck_info(text) to anon, authenticated;
grant execute on function import_shared_deck(text) to authenticated;

-- 6. La Pratica: журнал активной продукции (разбор своего текста, позже диалоги и ответы на карточках)
-- Сюда пишем только то, что пользователь сам написал или сказал. Словарные поиски сюда не попадают:
-- поиск говорит об интересе, а не об умении, и смешивать их нельзя.
create table if not exists production_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid(),
  source text not null check (source in ('text','dialogue','card')),
  raw_text text default '',
  words_used text[] default '{}',   -- леммы, без служебных слов: частотный словарь считается через unnest
  issues jsonb default '[]'::jsonb,
  good_points jsonb default '[]'::jsonb,
  session_id uuid,
  created_at timestamptz default now()
);
create index if not exists production_log_user_idx on production_log(user_id, created_at desc);
alter table production_log enable row level security;
drop policy if exists dz_own on production_log;
create policy dz_own on production_log for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());


-- 7. Функция для карты слов: карты больше нет, а функция с security definer без дела не нужна
drop function if exists my_map_words();

-- набранный на карточке ответ: пока просто сохраняем, потом неверные пойдут в тот же журнал
alter table reviews add column if not exists typed text;

-- 8. Дневной счётчик генераций для бэкенда (worker.js): пишет и проверяет статью, шторка при наведении
-- и всё остальное теперь общий ключ владельца, а не ключ каждого пользователя, поэтому нужен грубый
-- предохранитель от расхода. security definer — чтобы инкремент был одним атомарным запросом, а не
-- read-modify-write с гонкой между вкладками; auth.uid() читается из JWT запроса независимо от definer.
-- bucket разводит «тяжёлые» операции (сборка статьи и т.п.) и «лёгкую» шторку по разным лимитам:
-- иначе активное чтение с наведениями съедало бы дневной лимит раньше, чем откроется новая статья.
create table if not exists llm_usage (
  user_id uuid not null default auth.uid(),
  day date not null default current_date,
  bucket text not null default 'article',
  count int not null default 0,
  primary key (user_id, day, bucket)
);
alter table llm_usage enable row level security;
drop policy if exists dz_own on llm_usage;
create policy dz_own on llm_usage for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop function if exists llm_usage_bump(); -- старая сигнатура без параметра: иначе PostgREST не поймёт, какую из двух звать
create or replace function llm_usage_bump(p_bucket text default 'article') returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into llm_usage(user_id, day, bucket, count) values (auth.uid(), current_date, p_bucket, 1)
  on conflict (user_id, day, bucket) do update set count = llm_usage.count + 1
  returning count into n;
  return n;
end $$;
grant execute on function llm_usage_bump(text) to authenticated;

-- 9. Анонимный триал: 15 генераций без регистрации показывает и считает сам браузер (localStorage,
-- обходится очисткой хранилища — это ожидаемо, цель подтолкнуть к регистрации, а не построить стену).
-- Здесь только тихая серверная страховка от перебора мимо браузера — общий потолок по IP, без привязки
-- к личности. security definer не от auth.uid() (у анонима его нет), IP передаёт сам Worker.
create table if not exists anon_usage (
  ip text not null,
  day date not null default current_date,
  count int not null default 0,
  primary key (ip, day)
);
alter table anon_usage enable row level security;
drop policy if exists dz_anon on anon_usage;
create policy dz_anon on anon_usage for all to anon, authenticated using (true) with check (true); -- ни одной личной колонки, только счётчик по IP

create or replace function llm_usage_bump_anon(p_ip text) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into anon_usage(ip, day, count) values (p_ip, current_date, 1)
  on conflict (ip, day) do update set count = anon_usage.count + 1
  returning count into n;
  return n;
end $$;
grant execute on function llm_usage_bump_anon(text) to anon;`;

  // ── Сессия ───────────────────────────────────────────────────────────────────
  function load() { try { session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { session = null; } }
  function save() { try { if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session)); else localStorage.removeItem(SESSION_KEY); } catch (e) {} }
  // Токен живёт час, и после долгого перерыва в localStorage лежит просроченный. В заголовок он
  // попасть не должен: на мёртвый токен Supabase отвечает 401 на всё, включая общий кэш, который
  // прекрасно читается анонимным ключом. Пока идёт обновление, работаем анонимом.
  const liveToken = () => (session && session.access_token && session.expires_at > Date.now()) ? session.access_token : SB_KEY;
  function apply() {
    // Все запросы к Supabase берут заголовки из SB_H: с токеном пользователя работают правила доступа
    SB_H['Authorization'] = 'Bearer ' + liveToken();
    document.body.classList.toggle('logged-in', !!session);
    renderUi();
  }
  async function authFetch(method, path, body, token) {
    const res = await fetch(`${AUTH}/${path}`, {
      method, headers: { 'Content-Type': 'application/json', apikey: SB_KEY, Authorization: 'Bearer ' + (token || SB_KEY) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(humanError(data, res.status));
    return data;
  }
  function humanError(data, status) {
    const m = data.msg || data.error_description || data.message || data.error || `HTTP ${status}`;
    if (/invalid login credentials/i.test(m)) return 'Неверная почта или пароль';
    if (/already registered|already been registered/i.test(m)) return 'Такой аккаунт уже есть, войдите';
    if (/password should be at least/i.test(m)) return 'Пароль не короче 6 символов';
    if (/email not confirmed/i.test(m)) return 'Почта ещё не подтверждена, проверьте письмо';
    if (/rate limit/i.test(m)) return 'Слишком много попыток, подождите минуту';
    if (/unable to validate email|invalid.*email/i.test(m)) return 'Проверьте адрес почты';
    return m;
  }
  function setSession(d, user) {
    const u = user || d.user || (session && session.user) || {};
    session = { access_token: d.access_token, refresh_token: d.refresh_token, expires_at: Date.now() + ((d.expires_in || 3600) - 30) * 1000, user: { id: u.id, email: u.email } };
    save(); apply(); scheduleRefresh();
  }
  async function refresh() {
    if (!session) return;
    try { const d = await authFetch('POST', 'token?grant_type=refresh_token', { refresh_token: session.refresh_token }); setSession(d); }
    catch (e) { console.warn('auth refresh:', e.message); if (/invalid|expired|not found|revoked/i.test(e.message)) signOut(true); else scheduleRefresh(60000); }
  }
  // Таймер обновления во сне устройства не срабатывает: проснувшись, вкладка шлёт запросы со
  // старым токеном, и сервер принимает владельца за анонима («слишком много запросов без
  // регистрации»). Поэтому перед запросом к своему API токен проверяется и при нужде обновляется.
  let refreshing = null;
  function ensureFresh() {
    if (!session || session.expires_at - Date.now() > 30000) return Promise.resolve();
    return refreshing || (refreshing = refresh().finally(() => { refreshing = null; }));
  }
  // Сервер отверг токен, хотя по часам он живой (отозван, сбились часы): обновляем без условий
  function forceRefresh() { return refreshing || (refreshing = refresh().finally(() => { refreshing = null; })); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') ensureFresh(); });
  function scheduleRefresh(inMs) {
    clearTimeout(refreshTimer); if (!session) return;
    refreshTimer = setTimeout(refresh, inMs || Math.max(5000, session.expires_at - Date.now() - 60000));
  }

  async function signIn(email, password) { const d = await authFetch('POST', 'token?grant_type=password', { email, password }); setSession(d); await afterLogin(); }
  // Куда возвращать после перехода по ссылке из письма. Supabase примет этот адрес, только если он
  // есть в Authentication → URL Configuration → Redirect URLs (иначе отправит на Site URL).
  const backHere = () => encodeURIComponent(location.origin + location.pathname);
  async function signUp(email, password) {
    const d = await authFetch('POST', `signup?redirect_to=${backHere()}`, { email, password });
    if (d.access_token) { setSession(d); await afterLogin(); return 'ok'; }
    return 'confirm'; // включено подтверждение почты — сессия появится после перехода по ссылке из письма
  }
  async function resetPassword(email) { await authFetch('POST', `recover?redirect_to=${backHere()}`, { email }); }
  async function changePassword(password) { if (!session) throw new Error('Нужно войти'); await authFetch('PUT', 'user', { password }, session.access_token); }
  async function signOut(silent) {
    if (session && !silent) authFetch('POST', 'logout', {}, session.access_token).catch(() => {});
    session = null; clearTimeout(refreshTimer); clearTimeout(colorSaveTimer);
    viewed.clear(); wordTags = new Map(); tagColors = {}; profileSettings = {};
    resetTagColors();
    save(); apply();
    if (window.Cards && Cards.reset) Cards.reset();
    if (window.Pratica && Pratica.reset) Pratica.reset();
    if (window.clearUserUiState) clearUserUiState();
    if (window.refreshHomeDue) refreshHomeDue();
    showToast('Вы вышли из аккаунта');
    if (typeof _currentState !== 'undefined' && ['cards', 'qa', 'pratica'].includes(_currentState)) switchMode('dict');
    else if (typeof currentDictEntry !== 'undefined' && currentDictEntry && !currentDictEntry._pending) renderEntry(currentDictEntry);
  }

  // ── После входа: закрепить старые данные, забрать профиль ────────────────────
  async function afterLogin() {
    await claimOrphans();
    await pullProfile();
    showToast('✓ Вы вошли как ' + session.user.email);
    if (window.Cards && Cards.reload) await Cards.reload().catch(() => {});
    if (window.Cards && Cards.processPendingShare) Cards.processPendingShare(); // ссылка на колоду, открытая до входа
    if (window.refreshHomeDue) refreshHomeDue(); // счётчик «учить сегодняшнее» на главной
  }
  async function claimOrphans() {
    try { await fetch(`${SB_URL}/rest/v1/rpc/claim_orphans`, { method: 'POST', headers: { ...SB_H, 'Content-Type': 'application/json' }, body: '{}' }); }
    catch (e) { console.warn('claim_orphans:', e); }
  }
  async function pullProfile() {
    if (!session) return;
    try {
      const res = await fetch(`${SB_URL}/rest/v1/profiles?select=*&user_id=eq.${session.user.id}`, { headers: SB_H });
      if (res.status === 404) { setupMissing = true; renderUi(); return; }
      if (!res.ok) return;
      const p = (await res.json())[0];
      setupMissing = false;
      if (!p) { await pushProfile(); await loadTags(); return; } // первый вход — заводим строку профиля
      profileSettings = (p.settings && typeof p.settings === 'object') ? p.settings : {};
      tagColors = profileSettings.tagColors || {};
      applyTagColors();
      loadTags();
    } catch (e) { console.warn('profile:', e); }
  }
  // Раньше сюда же уезжали ключи Gemini/быстрого провайдера (BYOK) для синхронизации между
  // устройствами — генерация теперь на общем ключе владельца, синхронизировать нечего.
  // Функция осталась, чтобы завести строку профиля при первом входе (её ждут settings/tagColors).
  async function pushProfile() {
    if (!session) return;
    try {
      const res = await fetch(`${SB_URL}/rest/v1/profiles?on_conflict=user_id`, { method: 'POST', headers: { ...SB_H, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ user_id: session.user.id, updated_at: new Date().toISOString() }) });
      if (res.status === 404) { setupMissing = true; renderUi(); }
    } catch (e) { console.warn('profile save:', e); }
  }

  // Журнал просмотренных слов
  const viewed = new Set();
  function logView(word) {
    if (!session || !word || viewed.has(word)) return;
    viewed.add(word);
    fetch(`${SB_URL}/rest/v1/word_views`, { method: 'POST', headers: { ...SB_H, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ word, viewed_at: new Date().toISOString() }) }).catch(() => {});
  }

  // ── Экран ────────────────────────────────────────────────────────────────────
  function renderUi() {
    const box = document.getElementById('authBox'); if (!box) return;
    const esc = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const sqlNote = setupMissing ? `<div class="cards-note">В Supabase ещё нет таблиц для аккаунтов.${isAdmin() ? ' Выполните SQL один раз. <button class="cards-btn" onclick="Auth.showSql()">Показать SQL</button>' : ' Обратитесь к владельцу сайта.'}</div>` : '';
    if (session) {
      box.innerHTML = `${sqlNote}<div class="auth-user">Вы вошли как <b>${esc(session.user.email)}</b></div>
        <div class="auth-actions">
          <button class="cards-btn" onclick="Auth.signOut()">Выйти</button>
          <button class="auth-link" onclick="Auth.changePasswordUi()">Сменить пароль</button>
          ${isAdmin() ? '<button class="auth-link" onclick="Auth.showSql()">SQL для базы</button>' : ''}
        </div>
        <div class="apikey-hint-small">Новые статьи, карточки и La Pratica доступны как вошедшему.</div>`;
    } else {
      box.innerHTML = `${sqlNote}
        <input class="apikey-input auth-input" id="authEmail" type="email" placeholder="почта" autocomplete="email" spellcheck="false">
        <input class="apikey-input auth-input" id="authPassword" type="password" placeholder="пароль (от 6 символов)" autocomplete="current-password" onkeydown="if(event.key==='Enter') Auth.signInUi()">
        <div class="apikey-error" id="authError"></div>
        <div class="auth-actions">
          <button class="cards-btn primary" onclick="Auth.signInUi()">Войти</button>
          <button class="cards-btn" onclick="Auth.signUpUi()">Создать аккаунт</button>
          <button class="auth-link" onclick="Auth.resetUi()">Забыли пароль?</button>
        </div>
        <div class="apikey-hint-small">Без входа доступны словарь и грамматика из общей базы. Избранное, колоды, новые статьи и La Pratica — только после входа.</div>`;
    }
    const hb = document.querySelector('#headerSettingsBtn span:not([data-icon])');
    if (hb) hb.textContent = session ? (session.user.email || '').split('@')[0] : 'Аккаунт';
  }
  function fieldError(msg) { const el = document.getElementById('authError'); if (el) { el.textContent = msg; el.classList.toggle('visible', !!msg); } }
  function creds() { const email = (document.getElementById('authEmail') || {}).value || '', password = (document.getElementById('authPassword') || {}).value || ''; return { email: email.trim(), password }; }
  async function signInUi() {
    const { email, password } = creds(); if (!email || !password) { fieldError('Введите почту и пароль'); return; }
    fieldError(''); try { await signIn(email, password); } catch (e) { fieldError(e.message); }
  }
  async function signUpUi() {
    const { email, password } = creds(); if (!email || password.length < 6) { fieldError('Введите почту и пароль не короче 6 символов'); return; }
    fieldError('');
    try { const r = await signUp(email, password); if (r === 'confirm') fieldError('Письмо отправлено: подтвердите почту по ссылке, затем войдите'); }
    catch (e) { fieldError(e.message); }
  }
  async function resetUi() {
    const { email } = creds(); if (!email) { fieldError('Введите почту, на неё придёт ссылка для смены пароля'); return; }
    try { await resetPassword(email); fieldError('Ссылка для смены пароля отправлена на ' + email); } catch (e) { fieldError(e.message); }
  }
  async function changePasswordUi() {
    const p = await uiPrompt({
      title: 'Сменить пароль',
      message: 'Придумайте новый пароль не короче 6 символов.',
      label: 'Новый пароль',
      type: 'password',
      minLength: 6,
      submitLabel: 'Сохранить'
    });
    if (!p) return;
    try { await changePassword(p); showToast('✓ Пароль изменён'); } catch (e) { showToast('⚠ ' + e.message); }
  }
  function showSql() {
    if (!isAdmin()) { showToast('SQL для базы доступен только владельцу сайта'); return; }
    let m = document.getElementById('sqlModal');
    if (!m) { m = document.createElement('div'); m.id = 'sqlModal'; m.className = 'cards-modal'; m.style.zIndex = '10001'; /* поверх экрана настроек (у него z-index 9999) */ m.addEventListener('click', e => { if (e.target === m) m.style.display = 'none'; }); document.body.appendChild(m); }
    m.innerHTML = `<div class="cards-modal-box wide"><div class="cards-title small">SQL для Supabase</div>
      <p class="cards-p">Supabase → SQL Editor → New query → вставить → Run. Скрипт можно запускать повторно, он ничего не удаляет. Затем в Authentication → URL Configuration укажите Site URL: <b>${location.origin}</b> и добавьте в Redirect URLs адрес <b>${location.origin}${location.pathname}</b> — иначе ссылки из писем о подтверждении почты и смене пароля ведут на localhost:3000, и браузер показывает ошибку «Не удаётся получить доступ к сайту».</p>
      <pre class="cards-sql">${window.DIZ_SETUP_SQL.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>
      <div class="cards-actions"><button class="cards-btn primary" onclick="Auth.copySql()">Скопировать SQL</button><button class="cards-btn" onclick="cleanupRelatedCache()" title="Убрать из связей всех статей слова, которых нет в Викисловаре">Почистить связи в кэше</button><button class="cards-btn" onclick="collapseDictionaryAliases()" title="Копии статьи под разными написаниями запроса свести в одну строку и таблицу алиасов">Схлопнуть копии статей</button><button class="cards-btn" onclick="document.getElementById('sqlModal').style.display='none'">Закрыть</button></div></div>`;
    m.style.display = 'flex';
  }
  function copySql() { (navigator.clipboard ? navigator.clipboard.writeText(window.DIZ_SETUP_SQL) : Promise.reject()).then(() => showToast('✓ SQL скопирован'), () => showToast('Выделите текст и скопируйте вручную')); }

  // Требование входа для личных действий: подсказка и экран входа
  function require(what) {
    if (session) return true;
    showToast('🔒 ' + (what || 'Нужно войти в аккаунт'));
    showApiKeyScreen();
    setTimeout(() => { const e = document.getElementById('authEmail'); if (e) e.focus(); }, 150);
    return false;
  }

  // Переход по ссылке из письма: #access_token=…&type=signup|recovery
  // При ошибке Supabase присылает #error=…&error_code=…&error_description=…
  async function handleHash() {
    if (!/(access_token|error_code|error_description)=/.test(location.hash)) return;
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get('error') || p.get('error_code')) {
      history.replaceState(null, '', location.pathname + location.search);
      const code = p.get('error_code') || '', desc = p.get('error_description') || p.get('error') || '';
      const msg = /otp_expired/.test(code) || /invalid or has expired/i.test(desc)
        ? 'Ссылка из письма устарела или уже использована. Попробуйте войти; если почта не подтверждена, запросите письмо ещё раз'
        : desc;
      showToast('⚠ ' + msg);
      showApiKeyScreen(); fieldError(msg);
      return;
    }
    const access_token = p.get('access_token'), refresh_token = p.get('refresh_token'), type = p.get('type');
    if (!access_token) return;
    history.replaceState(null, '', location.pathname + location.search);
    try {
      const user = await authFetch('GET', 'user', undefined, access_token);
      setSession({ access_token, refresh_token, expires_in: parseInt(p.get('expires_in')) || 3600 }, user);
      if (type === 'recovery') {
        const np = await uiPrompt({
          title: 'Новый пароль',
          message: 'Ссылка подтверждена — введите новый пароль не короче 6 символов.',
          label: 'Пароль',
          type: 'password',
          minLength: 6,
          submitLabel: 'Сохранить'
        });
        if (np) { await changePassword(np); showToast('✓ Пароль изменён'); }
      }
      await afterLogin();
    } catch (e) { showToast('⚠ Не удалось войти по ссылке: ' + e.message); }
  }


  // ── Личные теги слов ─────────────────────────────────────────────────────────
  // По умолчанию тег слова — тема из статьи. Пользователь может переименовать его или добавить
  // свои; это хранится в word_views.tags (только для этого слова и этого пользователя).
  // Новому тегу назначается случайный ещё не занятый цвет, цвета лежат в profiles.settings.tagColors.
  const TAG_PALETTE = ['#c4522a', '#4a7c3a', '#3b64b4', '#b8860b', '#8b5a2b', '#2a8c8c', '#b03a6a', '#6b6b9c', '#c97b3a', '#7a4fa0', '#d95f6a', '#3f9a5a', '#5aa0b8', '#a04fa0', '#7a8a2a', '#c96b8c', '#4f8fc0', '#e08a3a', '#d4a017', '#6a7ab0', '#9c4f8a', '#2f7a6a', '#8a3a3a', '#5b7fd6', '#b5651d', '#3a7a7a', '#7d5aa6', '#a63a5a'];
  const BASE_TOPIC_COLORS = typeof TOPIC_COLORS !== 'undefined' ? { ...TOPIC_COLORS } : {};
  let wordTags = new Map(), tagColors = {}, profileSettings = {};
  const normTag = s => (s || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 30);
  function resetTagColors() {
    if (typeof TOPIC_COLORS === 'undefined') return;
    Object.keys(TOPIC_COLORS).forEach(k => { if (!(k in BASE_TOPIC_COLORS)) delete TOPIC_COLORS[k]; else TOPIC_COLORS[k] = BASE_TOPIC_COLORS[k]; });
  }
  function applyTagColors() {
    resetTagColors();
    Object.entries(tagColors).forEach(([n, c]) => { TOPIC_COLORS[n] = c; });
  }
  async function loadTags() {
    wordTags = new Map();
    if (!session) return;
    try {
      const page = 1000;
      for (let offset = 0; ; offset += page) {
        const res = await fetch(`${SB_URL}/rest/v1/word_views?select=word,tags&tags=not.is.null&order=word&limit=${page}&offset=${offset}`, { headers: SB_H });
        if (!res.ok) return;
        const rows = await res.json();
        (rows || []).forEach(r => { if (Array.isArray(r.tags) && r.tags.length) wordTags.set(r.word, r.tags); });
        if (!rows || rows.length < page) break;
      }
      // цвета для тегов, которых нет в палитре (например, заведены на другом устройстве до синхронизации)
      wordTags.forEach(tags => tags.forEach(t => { if (!TOPIC_COLORS[t] && !tagColors[t]) ensureColor(t, true); }));
      applyTagColors();
    } catch (e) { console.warn('tags:', e); }
  }
  function tagsFor(word, category) {
    const own = wordTags.get((word || '').toLowerCase());
    if (own && own.length) return own;
    const k = topicKey(category);
    return k && k !== '?' ? [k] : [];
  }
  async function setTags(word, tags) {
    const w = (word || '').toLowerCase(); const clean = [...new Set(tags.map(normTag).filter(Boolean))];
    const res = await fetch(`${SB_URL}/rest/v1/word_views?on_conflict=user_id,word`, { method: 'POST', headers: { ...SB_H, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ word: w, tags: clean.length ? clean : null }) });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.message || `HTTP ${res.status}`); }
    if (clean.length) wordTags.set(w, clean); else wordTags.delete(w);
  }
  let colorSaveTimer = 0;
  async function ensureColor(name, silent) {
    if (TOPIC_COLORS[name] || tagColors[name]) { applyTagColors(); return; }
    const used = new Set([...Object.values(TOPIC_COLORS), ...Object.values(tagColors)]);
    const free = TAG_PALETTE.filter(c => !used.has(c));
    tagColors[name] = free.length ? free[Math.floor(Math.random() * free.length)] : `hsl(${Math.floor(Math.random() * 360)} 45% 45%)`;
    applyTagColors();
    clearTimeout(colorSaveTimer);
    colorSaveTimer = setTimeout(saveTagColors, silent ? 1500 : 0);
  }
  async function saveTagColors() {
    if (!session) return;
    profileSettings = { ...(profileSettings || {}), tagColors };
    try { await fetch(`${SB_URL}/rest/v1/profiles?on_conflict=user_id`, { method: 'POST', headers: { ...SB_H, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ user_id: session.user.id, settings: profileSettings }) }); }
    catch (e) { console.warn('tag colors:', e); }
  }
  function rerenderEntry(word) {
    if (typeof currentDictEntry !== 'undefined' && currentDictEntry && currentDictWord === (word || '').toLowerCase()) renderEntry(currentDictEntry);
  }
  async function renameTagUi(word, category, index) {
    if (!require('Войдите, чтобы менять теги')) return;
    const tags = tagsFor(word, category).slice();
    const v = await uiPrompt({
      title: 'Изменить тег',
      message: `Слово «${word}». Оставьте поле пустым, чтобы убрать тег.`,
      label: 'Тег',
      value: tags[index] || '',
      allowEmpty: true,
      submitLabel: 'Сохранить'
    });
    if (v === null) return;
    const name = normTag(v);
    try {
      if (!name) tags.splice(index, 1);
      else { if (tags.some((t, i) => t === name && i !== index)) { showToast('Такой тег у слова уже есть'); return; } tags[index] = name; await ensureColor(name); }
      await setTags(word, tags); rerenderEntry(word);
    } catch (e) { showToast('⚠ ' + e.message); }
  }
  async function addTagUi(word, category) {
    if (!require('Войдите, чтобы добавлять теги')) return;
    const v = await uiPrompt({
      title: 'Новый тег',
      message: `Добавится к слову «${word}».`,
      label: 'Тег',
      placeholder: 'например: cucina',
      submitLabel: 'Добавить'
    });
    if (v === null) return;
    const name = normTag(v); if (!name) return;
    const tags = tagsFor(word, category).slice();
    if (tags.includes(name)) { showToast('Такой тег у слова уже есть'); return; }
    try { await ensureColor(name); await setTags(word, [...tags, name]); rerenderEntry(word); }
    catch (e) { showToast('⚠ ' + e.message); }
  }

  // Запуск: восстановить сессию, обработать ссылку из письма, подтянуть профиль и теги
  const fromLink = /access_token=/.test(location.hash); // по ссылке из письма сессию ставит handleHash
  load();
  apply();
  handleHash();
  (async () => {
    if (fromLink) return;
    // Просроченный токен обновляем прежде, чем трогать личные таблицы: иначе первые запросы страницы
    // уходят с мёртвым токеном и возвращают 401 «JWT expired»
    const stale = !!(session && session.expires_at < Date.now());
    if (stale) await refresh(); else scheduleRefresh();
    if (!session) return;
    await pullProfile();
    if (window.Cards && Cards.processPendingShare) Cards.processPendingShare();
    // Пока токен обновлялся, главная и колоды успели загрузиться анонимом — перечитываем
    if (stale) {
      if (window.Cards && Cards.reload) await Cards.reload().catch(() => {});
      if (window.refreshHomeDue) refreshHomeDue();
    }
  })();
  // Ссылка на чужую колоду (?share=токен): запоминаем и обрабатываем после входа
  try {
    const shareToken = new URLSearchParams(location.search).get('share');
    if (shareToken) {
      localStorage.setItem('dizionario_pending_share', shareToken);
      history.replaceState(null, '', location.pathname);
      if (!session) setTimeout(() => require('Войдите или создайте аккаунт, чтобы добавить колоду по ссылке'), 300);
    }
  } catch (e) {}

  window.Auth = { user: () => session && session.user, isAdmin, require, ensureFresh, forceRefresh, signIn, signUp, signOut, resetPassword, changePassword, pushProfile, pullProfile, logView, renderUi, signInUi, signUpUi, resetUi, changePasswordUi, showSql, copySql,
    tagsFor, renameTagUi, addTagUi, loadTags };
})();
