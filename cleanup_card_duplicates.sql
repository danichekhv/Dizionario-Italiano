-- Dizionario: безопасная очистка дублей cards после ошибки автоматического восстановления.
--
-- Порядок:
-- 1. Сначала опубликуйте исправлённые cards.js и auth.js, чтобы сайт перестал создавать новые копии.
-- 2. В Supabase SQL Editor запустите этот файл целиком от имени владельца базы.
-- 3. После проверки сайта резервные таблицы можно удалить вручную, но сразу это делать не обязательно.
--
-- Скрипт сохраняет исходные cards и reviews в таблицах с суффиксом _backup_20261210_before_dedup.
-- Повторный запуск не перезаписывает уже созданные резервные копии.
-- На время транзакции cards и reviews блокируются, чтобы исключить одновременные изменения с сайта.

begin;

lock table public.cards in access exclusive mode;
lock table public.reviews in access exclusive mode;

create table if not exists public.cards_backup_20261210_before_dedup as
select * from public.cards;

create table if not exists public.reviews_backup_20261210_before_dedup as
select * from public.reviews;

-- Резервные копии содержат личные данные: через anon/authenticated API они недоступны.
alter table public.cards_backup_20261210_before_dedup enable row level security;
alter table public.reviews_backup_20261210_before_dedup enable row level security;

-- Для каждой пары (note_id, direction) оставляем карточку с наибольшим прогрессом.
-- Приоритет: состояние SRS, число ответов, интервал, объём истории, затем самая ранняя карточка.
-- duplicate_id -> keeper_id используется и для переноса истории, и для удаления копий.
-- Не используем временную таблицу ON COMMIT DROP: Supabase SQL Editor может завершать
-- транзакцию между операторами, из-за чего такая таблица исчезает до UPDATE.
drop table if exists public.cards_dedup_map_20261210;
create table public.cards_dedup_map_20261210 as
with review_counts as (
  select card_id, count(*) as review_count
  from public.reviews
  group by card_id
),
ranked as (
  select
    c.id,
    c.note_id,
    c.direction,
    row_number() over (
      partition by c.note_id, c.direction
      order by
        case c.state
          when 'review' then 4
          when 'relearning' then 3
          when 'learning' then 2
          when 'new' then 1
          else 0
        end desc,
        coalesce(c.reps, 0) desc,
        coalesce(c.interval_days, 0) desc,
        coalesce(rc.review_count, 0) desc,
        c.created_at asc nulls last,
        c.id asc
    ) as rn
  from public.cards c
  left join review_counts rc on rc.card_id = c.id
),
keepers as (
  select id, note_id, direction
  from ranked
  where rn = 1
)
select r.id as duplicate_id, k.id as keeper_id
from ranked r
join keepers k
  on k.note_id = r.note_id
 and k.direction = r.direction
where r.rn > 1;

alter table public.cards_dedup_map_20261210 enable row level security;

-- Сначала переносим историю: иначе удаление карточки удалило бы её reviews каскадно.
update public.reviews r
set card_id = m.keeper_id
from public.cards_dedup_map_20261210 m
where r.card_id = m.duplicate_id;

delete from public.cards c
using public.cards_dedup_map_20261210 m
where c.id = m.duplicate_id;

-- После очистки база сама запрещает новые копии, в том числе при гонке двух вкладок.
create unique index if not exists cards_note_direction_uidx
on public.cards(note_id, direction);

select count(*) as deleted_duplicate_cards
from public.cards_dedup_map_20261210;

drop table public.cards_dedup_map_20261210;

commit;

-- Проверка 1: запрос не должен вернуть ни одной строки.
select user_id, note_id, direction, count(*) as copies
from public.cards
group by user_id, note_id, direction
having count(*) > 1;

-- Проверка 2: cards должно стать равно expected_cards (по две карточки на слово).
select
  (select count(*) from public.notes) as notes,
  (select count(*) from public.cards) as cards,
  (select count(*) from public.notes) * 2 as expected_cards;
