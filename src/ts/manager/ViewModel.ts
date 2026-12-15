import type { Kind } from '../auto/AutoTypes'
import type { Dashboard, Job, Profile, Spec } from './Protocol'

export const labels: Record<Kind, string> = {
  image: '画像',
  zip: 'ZIP',
  video: '動画',
  text: '本文',
  other: 'その他',
  music: '音声',
  ps: 'PSD・CLIP',
}
export const stages: Record<string, string> = {
  listing: '記事一覧を確認中',
  preview: '記事の内容を確認中',
  ready: '対象を確認済み',
  delta: '確認中に増えた記事を検索中',
  running: 'ミニPCに保存中',
  finished: '取得処理終了',
  cancelled: '取り消し済み',
}
export const states: Record<string, string> = {
  new: '未保存',
  candidate: '既存候補',
  previous: '過去の受付あり・原寸未確認',
  lookup: 'Eagleの既存候補を検索中',
  pending: '登録待ち',
  retry: '接続待ち',
  checking: 'Eagle照合中',
  submitting: '送信中',
  done: '登録済み',
  held: '要確認',
  failed: '取得失敗',
  excluded: '選択外',
  inspect: '未調査',
  empty: '対象なし',
  restricted: '閲覧制限',
  planned: '対象あり',
  filtered: '条件外',
}
const reasons: Record<string, string> = {
  user: '一時停止中',
  auth: '専用ブラウザでログインと閲覧権限を確認後、再開してください',
  daily: '日次上限に到達しました。翌日以降に再開してください',
  capacity: '空き容量を確保して再開してください',
  rate: 'アクセス制限が解除されるまで待機中',
  restricted: '支援プランを確認してください',
  changed: '投稿内容や保存先が変わりました。対象を確認し直してください',
  page: '記事一覧を再確認してください',
  network: '通信失敗',
  timeout: '進捗なし',
  invalid: '投稿の形式を確認できません',
  transfer: '転送失敗',
  missing: '削除または非公開の可能性があります',
  offline: 'Eagle未接続。登録前に再確認します',
  existing: '名前・形式と元記事が一致。原本は未照合',
  ambiguous: '同名の別ファイルの可能性があります。原本は未照合です',
  damaged_name:
    'Eagleの名前に文字化けがあります。元記事と連番は一致、原本は未照合',
  ambiguous_registration: '登録候補が複数あります',
  ambiguous_duplicate: '同名の候補が複数あります',
  registration_unconfirmed:
    'Eagleで登録を確認できません。形式と元記事を確認してください',
  post_outcome_unknown: '送信結果が不明です。再送せず照合中です',
  destination_unavailable: 'Eagleまたは共有先への接続待ち',
  eagle_metadata_mismatch: '元記事・形式・サイズまたは登録情報の不一致',
  eagle_library_changed: 'Eagleライブラリが異なります',
  folder_not_confirmed: '保存先フォルダを確認できません',
  ambiguous_folder: '同名フォルダが複数あります',
  original_mismatch: '原本不一致',
  file_mismatch: 'ファイルの内容が一致しません',
}
export const reason = (key?: string | null) => (key ? reasons[key] || key : '')
export const stamp = (ms: number) =>
  ms
    ? new Date(ms).toLocaleString('ja-JP', {
        timeZone: 'Asia/Tokyo',
        hour12: false,
      })
    : '未応答'
const date = (ms: number) =>
  new Date(ms + 9 * 3600000).toISOString().slice(0, 10)
const day = 86400000

export function range(first: string, last: string) {
  const from = Date.parse(first + 'T00:00:00+09:00')
  const until = Date.parse(last + 'T00:00:00+09:00') + day
  if (
    !(from >= 0 && until > from) ||
    date(from) !== first ||
    date(until - 1) !== last
  )
    throw new Error('期間の開始日と終了日を確認してください')
  return { from, until }
}

export function defaults(config: Dashboard, author: string) {
  const value = config.value.settings
  const keys: Partial<Record<Kind, string>> = {
    text: 'saveText',
    zip: 'compressed',
  }
  return (
    config.rules[author]?.kinds ??
    (Object.keys(labels) as Kind[]).filter(
      (kind) => value[keys[kind] || kind] === true,
    )
  )
}
export function valueOfProfile(p: Profile | undefined) {
  return p ? JSON.stringify([p.free, p.pay, p.minFee, p.maxFee]) : ''
}
export function actionTitle(spec: Spec) {
  if (spec.watch === 'disable') return 'この作者の新着取得を停止する'
  if (spec.scope === 'none') return '新着の自動取得を有効にする'
  const target = spec.scope === 'one' ? 'この記事' : '過去分'
  return spec.watch === 'keep'
    ? target + 'だけを取り込む'
    : target + 'を取り込み、新着も有効にする'
}
export function summary(spec: Spec) {
  const target =
    spec.scope === 'all'
      ? '全期間'
      : spec.scope === 'range'
        ? date(spec.from!) + ' 〜 ' + date(spec.until! - 1) + '（日本時間）'
        : spec.scope === 'one'
          ? '記事 ' + spec.postId
          : '過去分なし'
  const p = spec.profile
  const fees = [
    p.free && '無料',
    p.pay &&
      (p.minFee === null && p.maxFee === null
        ? '有料'
        : '有料 ' + (p.minFee ?? 1) + '〜' + (p.maxFee ?? '') + '円'),
  ].filter(Boolean)
  return (
    p.name +
    ' ／ ' +
    (spec.watch === 'disable'
      ? '新着を停止'
      : [
          target,
          fees.join('・'),
          spec.kinds.map((k) => labels[k]).join('・'),
          spec.watch === 'enable' ? '新着も同条件' : '新着は変更なし',
        ].join(' ／ '))
  )
}

export function counts(job: Job) {
  const sum = (values: Record<string, number>) =>
    Object.values(values).reduce((a, b) => a + b, 0)
  const files = job.files
  const waiting = ['pending', 'retry', 'checking', 'submitting'].reduce(
    (n, key) => n + (files[key] || 0),
    0,
  )
  const registered = files.done || 0
  const attention =
    (files.held || 0) + (files.failed || 0) + (files.previous || 0)
  const candidates = files.candidate || 0
  return {
    total: sum(files) - (files.excluded || 0),
    articles: sum(job.posts),
    waiting,
    registered,
    candidates,
    attention,
    saved: registered + waiting + (files.held || 0) + (files.previous || 0),
  }
}
export function exclusions(values: Record<string, unknown>) {
  const rules = [
    { key: 'titleMustText', text: 'タイトルに含む' },
    { key: 'titleCannotText', text: 'タイトルから除外' },
    { key: 'fileNameInclude', text: 'ファイル名に含む' },
    { key: 'fileNameExclude', text: 'ファイル名から除外' },
  ]
  const lines = rules.flatMap(({ key, text }) => {
    const list = values[key]
    return values[key + 'Switch'] && Array.isArray(list) && list.length
      ? [text + '「' + list.join('、') + '」']
      : []
  })
  return lines.length
    ? lines.join(' ／ ')
    : 'タイトル・ファイル名の絞り込みなし'
}
