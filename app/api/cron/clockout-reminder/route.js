import { timingSafeEqual } from 'node:crypto'
import { adminDB, currentStore } from '@/lib/admin-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// 退勤忘れの自動メンション（2026-12-01、ユーザー依頼）。
// 毎日 4:00（日本時間）に Supabase の pg_cron（ops.dispatch_clockout_reminder）から合言葉つきで呼ばれる。
// 前日の勤務記録で退勤が押されていないもののうち、本人の Discord が登録済み（staff_discord_links）で
// まだ送っていないものに、Stamp Bot から本人スレッドへメンションを送る。1つの勤務記録に1回だけ。
// ?dry_run=1 のときは送らずに対象だけを返す。SQL・確認方法・戻し方は docs/ops/clockout-reminder.sql。

function authorized(request) {
  const secret = process.env.CLOCKOUT_REMINDER_SECRET
  if (!secret) return false
  const given = Buffer.from(request.headers.get('authorization') || '')
  const expected = Buffer.from(`Bearer ${secret}`)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

// 営業日は朝4時（日本時間）で切り替える。対象は、切り替わったばかりの前日。
function previousBusinessDay(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000 - 4 * 3600 * 1000)
  jst.setUTCDate(jst.getUTCDate() - 1)
  return jst.toISOString().slice(0, 10)
}

const md = day => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`

function reminderMessage(link, session) {
  const day = md(session.work_date)
  return {
    content: `<@${link.discord_user_id}>　${day} の退勤が押されていません。下の「修正」ボタンから、${day}を指定して退勤時刻を入力してください。`,
    allowed_mentions: { users: [link.discord_user_id] },
    components: [
      {
        type: 1,
        components: [
          // 押すと、対象日が最初から入った勤務時間修正の画面が開く（interactions の staff:fix:）
          { type: 2, style: 1, label: '修正', custom_id: `staff:fix:${session.user_id}:${session.work_date}` },
        ],
      },
    ],
  }
}

function discord(path, init = {}) {
  const token = process.env.DISCORD_STAMP_BOT_TOKEN
  if (!token) throw new Error('Discord の設定が不足しています。')
  return fetch(`https://discord.com/api/v10${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bot ${token}` },
    signal: AbortSignal.timeout(8000),
  })
}

async function discordError(res) {
  const text = await res.text().catch(() => '')
  return new Error(`Discord ${res.status} ${text.slice(0, 300)}`)
}

// 従業員のスレッドはプライベートスレッド。ボットは「ボタンへの返事」以外では書き込めないため、
// 送る前にスレッドに参加する（#スタンプ更新 で Stamp Bot に「スレッドの管理」権限が必要。2026-12-05）。
async function joinThread(channelId) {
  const res = await discord(`/channels/${channelId}/thread-members/@me`, { method: 'PUT' })
  if (!res.ok && res.status !== 204) throw await discordError(res)
}

async function sendToThread(channelId, payload) {
  await joinThread(channelId)
  const res = await discord(`/channels/${channelId}/messages`, { method: 'POST', body: JSON.stringify(payload) })
  if (!res.ok) throw await discordError(res)
}

// 確認用（dry_run）：登録済みの各スレッドを、ボットが見られるかだけを確かめる。書き込みも参加もしない。
async function checkAccess(db, userIds, nameByUser) {
  const { data: links, error } = await db
    .from('staff_discord_links')
    .select('user_id, thread_channel_id')
    .in('user_id', userIds)
  if (error) throw error
  const results = []
  for (const link of links || []) {
    const name = nameByUser.get(String(link.user_id))
    try {
      const res = await discord(`/channels/${link.thread_channel_id}`)
      if (!res.ok) throw await discordError(res)
      const channel = await res.json()
      results.push({ name, ok: true, archived: !!channel?.thread_metadata?.archived })
    } catch (e) {
      results.push({ name, ok: false, error: String(e?.message || e).slice(0, 200) })
    }
  }
  return results
}

async function run({ dryRun, day }) {
  const db = adminDB()
  const store = await currentStore(db, { activeOnly: true })
  // 確認用：dry_run のときだけ、対象日を ?day=YYYY-MM-DD で変えられる（送信はしない）
  const targetDay = dryRun && /^\d{4}-\d{2}-\d{2}$/.test(day || '') ? day : previousBusinessDay()

  const { data: employees, error: employeeError } = await db
    .from('employee_profiles')
    .select('user_id, staff_code, employee_name, employment_status')
    .eq('store_id', store.store_id)
  if (employeeError) throw employeeError
  const userIds = (employees || []).map(e => Number(e.user_id))
  if (!userIds.length) return { target_day: targetDay, results: [] }
  const nameByUser = new Map((employees || []).map(e => [String(e.user_id), e.employee_name || e.staff_code]))
  const access = dryRun ? { access: await checkAccess(db, userIds, nameByUser) } : {}

  const { data: sessions, error: sessionError } = await db
    .from('staff_work_sessions')
    .select('work_session_id, user_id, work_date')
    .eq('status', 'open')
    .eq('work_date', targetDay)
    .in('user_id', userIds)
  if (sessionError) throw sessionError
  if (!(sessions || []).length) return { target_day: targetDay, results: [], ...access }

  const sessionIds = sessions.map(s => s.work_session_id)
  const [{ data: links, error: linkError }, { data: done, error: doneError }] = await Promise.all([
    db.from('staff_discord_links').select('user_id, discord_user_id, thread_channel_id').in('user_id', sessions.map(s => s.user_id)),
    db.from('staff_clockout_reminders').select('work_session_id').in('work_session_id', sessionIds),
  ])
  if (linkError) throw linkError
  if (doneError) throw doneError

  const linkByUser = new Map((links || []).map(l => [String(l.user_id), l]))
  const doneIds = new Set((done || []).map(d => String(d.work_session_id)))

  const results = []
  for (const session of sessions) {
    const name = nameByUser.get(String(session.user_id))
    const base = { work_session_id: session.work_session_id, name, work_date: session.work_date }
    if (doneIds.has(String(session.work_session_id))) { results.push({ ...base, result: 'already_sent' }); continue }
    const link = linkByUser.get(String(session.user_id))
    if (!link) { results.push({ ...base, result: 'not_registered' }); continue }
    if (dryRun) { results.push({ ...base, result: 'would_send' }); continue }

    // 先に記録を作る（同時に2回呼ばれても二重に送らない）
    const { data: claimed, error: claimError } = await db
      .from('staff_clockout_reminders')
      .upsert(
        { work_session_id: session.work_session_id, user_id: session.user_id, work_date: session.work_date, status: 'failed', error: '送信中' },
        { onConflict: 'work_session_id', ignoreDuplicates: true }
      )
      .select('work_session_id')
    if (claimError) throw claimError
    if (!claimed?.length) { results.push({ ...base, result: 'already_sent' }); continue }

    try {
      await sendToThread(link.thread_channel_id, reminderMessage(link, session))
      await db.from('staff_clockout_reminders')
        .update({ status: 'sent', error: null, sent_at: new Date().toISOString() })
        .eq('work_session_id', session.work_session_id)
      results.push({ ...base, result: 'sent' })
    } catch (error) {
      const message = String(error?.message || error).slice(0, 500)
      await db.from('staff_clockout_reminders')
        .update({ status: 'failed', error: message, sent_at: new Date().toISOString() })
        .eq('work_session_id', session.work_session_id)
      console.error('clockout reminder failed', { work_session_id: session.work_session_id })
      results.push({ ...base, result: 'failed', error: message })
    }
  }
  return { target_day: targetDay, results, ...access }
}

export async function POST(request) {
  if (!authorized(request)) return Response.json({ error: 'unauthorized' }, { status: 401 })
  try {
    const params = new URL(request.url).searchParams
    const dryRun = params.get('dry_run') === '1'
    return Response.json({ ok: true, dry_run: dryRun, ...(await run({ dryRun, day: params.get('day') })) })
  } catch (error) {
    console.error('clockout reminder run failed', error?.message)
    return Response.json({ ok: false, error: '退勤忘れの送信に失敗しました。' }, { status: 500 })
  }
}
