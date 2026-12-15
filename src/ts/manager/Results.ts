import { Detail, postURL } from './Protocol'
import {
  actionTitle,
  counts,
  labels,
  reason,
  stages,
  stamp,
  states,
  summary,
} from './ViewModel'
import { article, button, element, View } from './Commands'
import type { Kind } from '../auto/AutoTypes'

type Row = {
  post: string
  name: string
  receipt: string
  state: string
  reason: string | null
}
export type IssueList = { items: (Row & { website: string })[]; more: boolean }
export type Run = (
  job: Detail | undefined,
  action: string,
  receipt?: string,
) => void

export class Results extends View {
  private job?: Detail
  private page = 0
  private filterChosen = false
  private selected = new Set<string>()
  private blocked = false

  constructor(
    root: ShadowRoot,
    private run: Run,
  ) {
    super(root)
    this.el('filter').onchange = () => {
      this.filterChosen = true
      this.page = 0
      this.rows()
    }
    this.el('prevFile').onclick = () => {
      this.page--
      this.rows()
    }
    this.el('nextFile').onclick = () => {
      this.page++
      this.rows()
    }
  }

  selection() {
    return [...this.selected]
  }

  show(job: Detail | undefined, blocked = false) {
    if (this.job?.id !== job?.id) {
      this.page = 0
      this.selected.clear()
      this.el<HTMLDetailsElement>('files').open = false
      this.filterChosen = false
    }
    this.job = job
    this.blocked = blocked
    this.hide('result', !job)
    if (!job) return
    const {
      total,
      articles,
      registered,
      saved,
      waiting,
      attention,
      candidates,
    } = counts(job)
    const { files, posts } = job
    if (!this.filterChosen && !this.el<HTMLDetailsElement>('files').open) {
      this.el<HTMLSelectElement>('filter').value = attention
        ? 'issues'
        : files.new
          ? 'new'
          : waiting
            ? 'waiting'
            : candidates
              ? 'candidate'
              : total
                ? 'all'
                : 'articles'
    }
    const inspected = articles - (posts.inspect || 0)
    const complete =
      job.phase === 'finished' &&
      total > 0 &&
      total === registered &&
      !posts.failed
    const title =
      job.spec.scope === 'none' && job.confirmed
        ? '新着設定を送信しました'
        : job.pause
          ? '一時停止中'
          : complete
            ? '全件をEagleで確認しました'
            : job.phase === 'finished' && waiting
              ? '取得終了・Eagle登録待ち'
              : stages[job.phase]
    this.text('phase', title)
    this.text('spec', summary(job.spec))
    this.text('time', '最終進捗 ' + stamp(job.updated))
    const info = ['restricted', 'filtered', 'empty', 'failed']
      .filter((k) => posts[k])
      .map((k) => states[k] + ' ' + posts[k])
    this.text(
      'articles',
      job.spec.scope === 'none'
        ? 'この作者だけに反映します。'
        : [
            job.phase === 'listing'
              ? articles + ' 記事を検出'
              : inspected + ' / ' + articles + ' 記事を確認',
            ...info,
          ].join('　'),
    )
    const bar = this.el<HTMLProgressElement>('bar')
    bar.setAttribute(
      'aria-label',
      job.confirmed ? 'Eagle登録の進捗' : '対象確認の進捗',
    )
    bar.hidden = job.spec.scope === 'none'
    bar.max = Math.max(1, job.confirmed ? total - candidates : articles)
    if (job.confirmed && total === candidates) bar.hidden = true
    if (['listing', 'delta'].includes(job.phase)) bar.removeAttribute('value')
    else bar.value = job.confirmed ? registered : inspected
    this.el('stats').replaceChildren()
    if (job.spec.scope !== 'none') {
      const values: [string, number][] = [
        ['対象', total],
        ['未保存', files.new || 0],
        ['既存候補', candidates],
      ]
      if (files.lookup) values.push(['検索中', files.lookup])
      if (job.confirmed || waiting || files.held)
        values.push(['保存済み', saved])
      values.push(['Eagle登録済み', registered])
      if (job.confirmed || waiting) values.push(['登録待ち', waiting])
      if (job.confirmed || attention) values.push(['要確認', attention])
      for (const [name, n] of values) {
        const value = element(
          'span',
          name,
          name === '要確認' && n ? 'warn' : '',
        )
        value.prepend(element('strong', String(n), n ? '' : 'zero'))
        this.el('stats').append(value)
      }
    }
    const kinds = Object.keys(labels) as Kind[]
    this.text(
      'types',
      kinds
        .flatMap((k) => {
          const items = job.items.filter(
            (f) => f.kind === k && f.state !== 'excluded',
          )
          if (!items.length) return []
          const progress = job.confirmed
            ? items.filter((f) => f.state === 'done').length + '/'
            : ''
          return [labels[k] + ' ' + progress + items.length]
        })
        .join('　'),
    )
    this.text(
      'progress',
      [
        job.active_post && '記事 ' + job.active_post,
        job.progress &&
          (job.items
            .find(
              (f) =>
                f.fileId === job.progress?.fileId && f.post === job.active_post,
            )
            ?.name.split('/')
            .pop() || '') +
            ' ' +
            (job.progress.bytes / 1048576).toFixed(1) +
            ' MiB 転送済み',
        job.retry_at > Date.now() && stamp(job.retry_at) + ' 以降に再試行',
      ]
        .filter(Boolean)
        .join(' ／ '),
    )
    const damaged = job.items.filter(
      (f) => f.state === 'candidate' && f.reason === 'damaged_name',
    ).length
    this.text(
      'candidates',
      candidates
        ? '既存候補は一括取得から除外します。必要な分だけ原本を照合できます。'
        : '',
    )
    const notices = [
      damaged &&
        '既存候補のうち ' + damaged + ' 件はEagleの名前に文字化けがあります。',
      files.previous &&
        '従来の画像受付 ' +
          files.previous +
          '件は原寸未確認です。登録済みの原本数に含めず、再取得も行いません。',

      reason(job.pause || job.last_error),
      job.offline &&
        'Eagle未接続で調べた ' + job.offline + '件は登録前に照合します。',
      files.held &&
        'Eagleで未確認 ' + files.held + '件。下の詳細から照合できます。',
      files.failed &&
        '未保存の失敗 ' + files.failed + '件。該当分のみ再試行できます。',
    ]
    const note =
      !job.confirmed &&
      job.phase === 'ready' &&
      !files.new &&
      job.spec.watch === 'keep'
        ? '新たに取得する対象がありません。'
        : job.selected
          ? '選択したファイルだけが取得対象です。'
          : ''
    this.text('scopeNote', note)
    this.text('reason', notices.filter(Boolean).join(' '))
    this.actions()
    this.rows()
  }

  private actions() {
    const job = this.job!
    const container = this.el('actions')
    container.replaceChildren()
    const add = (
      title: string,
      action: string,
      primary = false,
      disabled = false,
    ) => {
      const el = button(title, () => this.run(job, action), primary)
      el.disabled = disabled
      container.append(el)
    }
    if (job.phase === 'cancelled') return
    if (job.phase !== 'finished')
      add(job.confirmed ? '残りを取り消す' : '依頼を取り消す', 'cancel')
    if (job.pause) return add('再開', 'resume', true)
    if (!['ready', 'finished'].includes(job.phase))
      return add('一時停止', 'pause')
    if (job.posts.restricted && !job.selected)
      add('閲覧制限を再確認', 'recheck')
    if (job.files.failed || (job.posts.failed && !job.selected))
      add('失敗分だけ再試行', 'retry')
    if (job.phase === 'ready') {
      const n = this.selected.size
      const canRun = job.spec.watch !== 'keep' || !!job.files.new
      if (canRun)
        add(
          n ? '選択した ' + n + ' 件を取り込む' : actionTitle(job.spec),
          'confirm',
          true,
          this.blocked,
        )
    }
  }

  private row(item: Row, url: string, job?: Detail) {
    const row = element('div', '', 'line')
    row.append(article(url, item.post))
    const text = element('span', item.name.split('/').pop()!)
    text.title = item.name
    text.append(
      element(
        'small',
        [states[item.state], reason(item.reason)].filter(Boolean).join(' ／ '),
      ),
    )
    row.append(text)
    const add = (caption: string, action: string) =>
      row.append(button(caption, () => this.run(job, action, item.receipt)))
    if (item.state === 'held') {
      add('再照合', 'check')
      add('未登録を確認して再送…', 'resubmit')
    }
    if (
      item.state === 'candidate' &&
      job &&
      (job.phase === 'finished' ||
        (job.phase === 'ready' && job.spec.watch === 'keep'))
    )
      add('この原本を取得して照合…', 'verify')
    if (
      item.state === 'new' &&
      job?.phase === 'ready' &&
      job.spec.watch === 'keep'
    ) {
      const label = element('label', '選択')
      const check = element('input', '')
      check.type = 'checkbox'
      check.checked = this.selected.has(item.receipt)
      check.onchange = () => {
        if (check.checked) this.selected.add(item.receipt)
        else this.selected.delete(item.receipt)
        this.actions()
      }
      label.prepend(check)
      row.append(label)
    }
    return row
  }

  private rows() {
    const job = this.job
    if (!job) return
    const filter = this.el<HTMLSelectElement>('filter').value
    const articles = filter === 'articles'
    const items = articles
      ? job.articles
      : job.items.filter(
          (f) =>
            filter === 'all' ||
            filter === f.state ||
            (filter === 'issues' &&
              ['failed', 'held', 'previous'].includes(f.state)) ||
            (filter === 'waiting' &&
              ['pending', 'retry', 'checking', 'submitting'].includes(f.state)),
        )
    if (filter === 'candidate')
      items.sort(
        (a, b) =>
          Number(a.reason === 'existing') - Number(b.reason === 'existing'),
      )
    const total = Math.max(1, Math.ceil(items.length / 25))
    this.page = Math.max(0, Math.min(this.page, total - 1))
    this.disable('prevFile', this.page === 0)
    this.disable('nextFile', this.page + 1 === total)
    this.text(
      'page',
      items.length + ' 件 ／ ' + (this.page + 1) + ' / ' + total,
    )
    const root = this.el('rows')
    root.replaceChildren()
    if (!items.length)
      root.append(element('p', '該当する項目はありません', 'note'))
    for (const item of items.slice(this.page * 25, (this.page + 1) * 25)) {
      const url = postURL(job.creator, item.post)
      if ('receipt' in item) root.append(this.row(item, url, job))
      else {
        const row = element('div', '', 'line')
        row.append(
          article(url, item.post),
          element(
            'span',
            [states[item.state], reason(item.reason)]
              .filter(Boolean)
              .join(' ／ '),
          ),
        )
        root.append(row)
      }
    }
  }

  issues(data: IssueList, offset: number) {
    const list = this.el('issueList')
    list.replaceChildren(
      ...data.items.map((item) => this.row(item, item.website)),
    )
    if (!data.items.length)
      list.append(element('p', '登録待ち・要確認はありません', 'note'))
    this.disable('prevIssue', !offset)
    this.disable('nextIssue', !data.more)
  }
}
