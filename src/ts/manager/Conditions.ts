import { API } from '../API'
import type { CreatorData, ListFollowing } from '../CrawlResult'
import type { AutoCreatorProfile, Kind } from '../auto/AutoTypes'
import { getSupportingCreators } from '../SupportingCreators'
import { element, id, View } from './Commands'
import { Dashboard, Profile, Spec } from './Protocol'
import {
  defaults,
  exclusions,
  labels,
  range,
  valueOfProfile,
} from './ViewModel'

type Author = { creatorId: string; name: string; supported?: boolean }
export function current() {
  const path = location.pathname
  const sub = /^([A-Za-z0-9_-]+)\.fanbox\.cc$/.exec(location.hostname)?.[1]
  const creator =
    /^\/@([A-Za-z0-9_-]+)(?:\/|$)/.exec(path)?.[1] ||
    (sub && !['www', 'api', 'downloads'].includes(sub) ? sub : '')
  return { creator, post: /\/posts\/(\d+)\/?$/.exec(path)?.[1] }
}

export async function authors() {
  const { creator } = current()
  if (creator) {
    const { body } = await API.request<CreatorData>(
      'https://api.fanbox.cc/creator.get?creatorId=' +
        encodeURIComponent(creator),
      15000,
    )
    if (body?.creatorId !== creator) throw new Error()
    return [
      { creatorId: creator, name: body.user.name, supported: body.isSupported },
    ]
  }
  if (location.pathname === '/creators/following') {
    const data = await API.request<ListFollowing>(
      'https://api.fanbox.cc/creator.listFollowing',
      15000,
    )
    return data.body.creators.map((item) => ({
      creatorId: item.creatorId,
      name: item.user.name,
    }))
  }
  const data = await API.request<{ body: unknown }>(
    'https://api.fanbox.cc/plan.listSupporting',
    15000,
  )
  return getSupportingCreators(data.body).map((item) => ({
    ...item,
    supported: true,
  }))
}

export class Conditions extends View {
  private config?: Dashboard
  private author?: Author
  private local?: AutoCreatorProfile
  private remote?: Profile
  private pageAuthors: Author[] = []

  constructor(root: ShadowRoot) {
    super(root)
    for (const key of Object.keys(labels) as Kind[]) {
      const label = element('label', labels[key])
      const field = element('input', '')
      field.type = 'checkbox'
      field.id = key
      label.prepend(field)
      this.el(['music', 'ps'].includes(key) ? 'extraKinds' : 'kinds').append(
        label,
      )
    }
  }

  list(
    items: Author[],
    config: Dashboard | undefined,
    local: AutoCreatorProfile[],
    selected: string,
  ) {
    const select = this.el<HTMLSelectElement>('creator')
    const all = new Map<string, Author>()
    this.pageAuthors = items
    if (selected) all.set(selected, { creatorId: selected, name: selected })
    for (const author of [
      ...items,
      ...(config?.value?.profiles || []),
      ...local,
    ]) {
      if (
        !all.has(author.creatorId) ||
        all.get(author.creatorId)?.name === author.creatorId
      )
        all.set(author.creatorId, author)
    }
    select.replaceChildren(new Option('作者を選択（履歴は全員）', ''))
    for (const a of all.values()) {
      select.add(
        new Option(
          a.name === a.creatorId
            ? '@' + a.creatorId
            : a.name + '　@' + a.creatorId,
          a.creatorId,
        ),
      )
    }
    select.value = selected
  }

  select(
    config: Dashboard | undefined,
    local: AutoCreatorProfile[],
    author: string,
  ) {
    this.config = config
    this.remote = config?.value?.profiles.find((p) => p.creatorId === author)
    this.local = local.find((p) => p.creatorId === author)
    this.author =
      this.pageAuthors.find((p) => p.creatorId === author) ||
      this.remote ||
      this.local ||
      (author ? { creatorId: author, name: author } : undefined)
    this.text(
      'support',
      !author
        ? ''
        : this.author?.supported === true
          ? '支援中'
          : this.author?.supported === false
            ? '未支援'
            : '支援状況は未確認',
    )
    const p = this.remote || this.local
    const settings = config?.value?.settings || {}
    const isPost = !!current().post && current().creator === author
    this.hide('single', !isPost)
    this.root.querySelector<HTMLInputElement>(
      'input[value="' + (isPost ? 'one' : 'all') + '"]',
    )!.checked = true
    this.input('watch').checked = false
    this.input('free').checked = p?.free ?? settings.free !== false
    this.input('pay').checked = p?.pay ?? settings.pay !== false
    this.input('min').value = String(p?.minFee ?? '')
    this.input('max').value = String(p?.maxFee ?? '')
    const kinds = config?.value ? defaults(config, author) : []
    for (const k of Object.keys(labels) as Kind[])
      this.input(k).checked = kinds.includes(k)
    this.text(
      'watchLabel',
      this.remote ? '新着にも今回の条件を反映する' : '新着も自動で取得する',
    )
    this.text(
      'watchHelp',
      this.remote ? 'オフなら今の条件で継続' : 'オフなら今回のみ',
    )
    this.hide('stopRow', !this.remote)
    this.text(
      'destination',
      author
        ? 'ミニPCで取得 → Eagle ／ FANBOX ／ ' + this.author!.name + ' ／ 記事'
        : '作者ページを開くか、一覧から作者を選択してください。',
    )
    this.text(
      'names',
      '画像　' +
        (settings.userSetName || '共通設定') +
        '　 添付　' +
        (settings.nameruleForNonImages || '共通設定'),
    )
    this.text(
      'exclusions',
      exclusions(settings) +
        (settings.savePostCover ? ' ／ 画像に表紙を含む' : ''),
    )
    this.status(config)
  }

  status(config?: Dashboard) {
    const p = this.author
    const different = valueOfProfile(this.local) !== valueOfProfile(this.remote)
    const state =
      !config || config.revision !== this.config?.revision
        ? '状態不明・更新してください'
        : different
          ? 'メインで変更あり'
          : config.appliedRevision !== config.revision
            ? '送信済み・適用待ち'
            : '適用済み'
    this.text(
      'applied',
      p
        ? '新着 ' +
            (config ? (this.remote ? '有効' : '無効') : '不明') +
            ' ／ ' +
            state
        : '',
    )
  }

  private get scope() {
    return this.root.querySelector<HTMLInputElement>(
      'input[name=scope]:checked',
    )!.value as Spec['scope']
  }
  read(stop = false): Spec {
    if (!this.author) throw new Error('作者を選択してください')
    if (!this.config?.value)
      throw new Error('ミニPCの設定を取得してから操作できます')
    const min = this.input('min')
    const max = this.input('max')
    const { creatorId, name } = this.author
    const profile = stop
      ? this.remote!
      : {
          creatorId,
          name,
          free: this.input('free').checked,
          pay: this.input('pay').checked,
          minFee: min.value === '' ? null : min.valueAsNumber,
          maxFee: max.value === '' ? null : max.valueAsNumber,
        }
    const kinds = stop
      ? defaults(this.config, creatorId)
      : (Object.keys(labels) as Kind[]).filter((k) => this.input(k).checked)
    const scope = stop ? 'none' : this.scope
    const watch = stop
      ? 'disable'
      : this.input('watch').checked
        ? 'enable'
        : 'keep'
    if (scope === 'none' && watch === 'keep')
      throw new Error('過去分を選ぶか、新着の自動取得を有効にしてください')
    if (!profile || (!profile.free && !profile.pay) || !kinds.length)
      throw new Error('投稿の条件と形式を各1つ以上選んでください')
    if (
      !stop &&
      (!min.validity.valid ||
        !max.validity.valid ||
        (profile.minFee !== null &&
          profile.maxFee !== null &&
          profile.minFee > profile.maxFee))
    )
      throw new Error('有料記事の金額の範囲を確認してください')
    const period =
      scope === 'range'
        ? range(this.input('first').value, this.input('last').value)
        : { from: null, until: null }
    const postId = scope === 'one' ? current().post || null : null
    if (scope === 'one' && (!postId || creatorId !== current().creator))
      throw new Error('記事ページを開き直してください')
    return {
      id: id(),
      revision: this.config.revision,
      profile,
      kinds,
      scope,
      watch,
      postId,
      ...period,
    }
  }
  hint(enabled: boolean) {
    this.hide('range', this.scope !== 'range')
    this.disable('stop', !enabled)
    this.disable('preview', true)
    try {
      const spec = this.read()
      const extra = spec.kinds
        .filter((k) => ['music', 'ps'].includes(k))
        .map((k) => labels[k])
        .join('・')
      const text =
        spec.scope === 'none'
          ? '新着の設定だけを確認します。'
          : spec.scope === 'range' && spec.watch === 'enable'
            ? '期間外の過去分は取得しません。新着には終了日を設けません。'
            : '確認だけでは取得や設定変更は始まりません。'
      this.text('hint', text + (extra ? ' ' + extra + 'も選択中。' : ''))
      this.text(
        'preview',
        spec.scope === 'one' ? 'この記事をEagleへ・対象を確認' : '対象を確認',
      )
      this.disable('preview', !enabled)
    } catch (error) {
      this.text('hint', (error as Error).message)
    }
  }
}
