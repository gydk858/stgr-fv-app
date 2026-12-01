-- 退勤忘れの自動メンション（2026-12-01、ユーザー依頼）
-- 毎日 4:00（日本時間）に、前日の勤務記録で退勤が押されていない人へ、Discord の本人スレッドでメンションする。
--
-- 流れ
--   1. 本人がスレッドで「出勤」ボタンを押すと、Discord ユーザー ID とスレッド ID を staff_discord_links に記録する
--      （Discord の「管理者」権限を持つ人が押した場合は記録しない）。app/api/discord/stamp/interactions/route.js
--   2. pg_cron（UTC 19:00 = 日本時間 4:00）が ops.dispatch_clockout_reminder() を実行し、
--      本番の /api/cron/clockout-reminder を合言葉つきで呼ぶ。
--   3. API は、前日の status=open の勤務記録のうち、登録済みで未送信のものに Stamp Bot から送信し、
--      結果を staff_clockout_reminders に残す（1つの勤務記録に1回だけ）。
--
-- ============================================================
-- (1) 表（apply_migration clockout_reminder_tables_20261201 で作成）
-- ============================================================
create table if not exists public.staff_discord_links (
  user_id bigint primary key references public.users(user_id) on delete cascade,
  discord_user_id text not null,
  thread_channel_id text not null,
  registered_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.staff_clockout_reminders (
  work_session_id bigint primary key references public.staff_work_sessions(work_session_id) on delete cascade,
  user_id bigint not null,
  work_date date not null,
  status text not null check (status in ('sent', 'failed')),
  error text,
  sent_at timestamptz not null default now()
);

alter table public.staff_discord_links enable row level security;
alter table public.staff_clockout_reminders enable row level security;
revoke all on public.staff_discord_links from public, anon, authenticated;
revoke all on public.staff_clockout_reminders from public, anon, authenticated;

-- ============================================================
-- (2) 合言葉（ユーザーが Supabase の SQL Editor で実行する。値は Vercel の CLOCKOUT_REMINDER_SECRET と同じにする）
-- ============================================================
-- select vault.create_secret('<合言葉>', 'clockout_reminder_secret', '退勤忘れメンション API の合言葉');

-- ============================================================
-- (3) 呼び出し関数と定期実行（合言葉の登録と本番反映の後に実行）
-- ============================================================
create or replace function ops.dispatch_clockout_reminder(p_dry_run boolean default false)
returns bigint
language sql
security definer
set search_path = ''
as $$
  select net.http_post(
    url := 'https://bistro-bambi-stamp.vercel.app/api/cron/clockout-reminder' || case when p_dry_run then '?dry_run=1' else '' end,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'clockout_reminder_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
$$;
revoke all on function ops.dispatch_clockout_reminder(boolean) from public, anon, authenticated;

-- select cron.schedule('clockout-reminder', '0 19 * * *', $$select ops.dispatch_clockout_reminder(false)$$);

-- ============================================================
-- 確認用
-- ============================================================
-- 送らずに対象だけを確かめる： select ops.dispatch_clockout_reminder(true);  → net._http_response の content を見る
-- select * from cron.job where jobname = 'clockout-reminder';
-- select * from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'clockout-reminder') order by start_time desc limit 5;
-- select id, status_code, timed_out, created from net._http_response order by created desc limit 5;
-- select * from public.staff_clockout_reminders order by sent_at desc limit 20;
-- select user_id, registered_at, updated_at from public.staff_discord_links order by user_id;

-- ============================================================
-- 戻し方
-- ============================================================
-- select cron.unschedule('clockout-reminder');
-- drop function if exists ops.dispatch_clockout_reminder(boolean);
-- delete from vault.secrets where name = 'clockout_reminder_secret';
-- drop table if exists public.staff_clockout_reminders;
-- drop table if exists public.staff_discord_links;
