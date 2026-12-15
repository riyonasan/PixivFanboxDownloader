import template from './Manager.html'
import { EVT } from '../EVT'
import type { AutoCreatorProfile } from '../auto/AutoTypes'
import { command, request, View } from './Commands'
import { authors, Conditions, current } from './Conditions'
import { Dashboard, Detail, Spec } from './Protocol'
import { IssueList, Results } from './Results'
import { stages, stamp } from './ViewModel'

type Tab = 'edit' | 'history' | 'advanced'

class ManagerPanel extends View {
  private config?: Dashboard
  private local: AutoCreatorProfile[] = []
  private conditions: Conditions
  private results: Results
  private tab: Tab = 'edit'
  private visible = false
  private working = false
  private timer?: number
  private author = ''
  private selected = ''
  private pending?: Spec
  private epoch = 0
  private offset = 0
  private issueOffset = 0
  private lastPage = ''
  private fingerprint = ''
  private applied = ''

  constructor(
    root: ShadowRoot,
    private legacy: HTMLElement[],
    private version: string,
  ) {
    super(root)
    root.innerHTML = template
    this.conditions = new Conditions(root)
    this.results = new Results(root, (job, action, key) =>
      this.perform(() => this.action(job, action, key)),
    )
    for (const name of ['edit', 'history', 'advanced'] as Tab[])
      this.el(name).onclick = () => this.switch(name)
    this.el('refresh').onclick = () => this.reload()
    this.el('creator').onchange = () => {
      this.author = this.el<HTMLSelectElement>('creator').value
      this.reset()
      this.conditions.select(this.config, this.local, this.author)
      void this.poll()
    }
    this.el('conditions').oninput = () => {
      this.reset()
      this.conditions.hint(this.enabled())
      this.timer = window.setTimeout(() => void this.poll(), 12000)
    }
    this.el('conditions').onsubmit = (event) => {
      event.preventDefault()
      this.perform(() => this.preview(false))
    }
    this.el('stop').onclick = () => this.perform(() => this.preview(true))
    this.el('jobs').onchange = () => {
      this.selected = this.el<HTMLSelectElement>('jobs').value
      this.fingerprint = ''
      void this.poll()
    }
    for (const [name, direction] of [
      ['previous', -1],
      ['next', 1],
      ['prevIssue', -1],
      ['nextIssue', 1],
    ] as const) {
      this.el(name).onclick = () => {
        if (name.endsWith('Issue'))
          this.issueOffset = Math.max(0, this.issueOffset + direction * 50)
        else {
          this.offset = Math.max(0, this.offset + direction * 10)
          this.selected = ''
        }
        void this.poll()
      }
    }
    this.el('outstanding').ontoggle = () => {
      if (this.visible) void this.poll()
    }
    this.switch('edit')
    const open = () => {
      if (this.visible && this.lastPage === location.href) return
      this.visible = true
      if (this.lastPage !== location.href) {
        this.lastPage = location.href
        this.author = current().creator
        this.visible = false
        this.switch('edit')
        this.visible = true
        this.reload()
      } else if (!this.config) this.reload()
      else void this.poll()
    }
    window.addEventListener(EVT.list.centerPanelOpened, open)
    window.addEventListener(EVT.list.pageSwitch, () => {
      if (this.visible) open()
    })
    window.addEventListener(EVT.list.centerPanelClosed, () => {
      this.visible = false
      this.epoch++
      clearTimeout(this.timer)
    })
    for (const evt of [EVT.list.crawlStart, EVT.list.resume]) {
      window.addEventListener(evt, () => this.switch('advanced'))
    }
    if (
      document.querySelector<HTMLElement>('.centerWrap')?.style.display ===
      'block'
    )
      open()
  }

  private switch(name: Tab) {
    this.tab = name
    for (const tab of ['edit', 'history', 'advanced'])
      this.el(tab).setAttribute('aria-pressed', String(tab === name))
    this.hide('editor', name !== 'edit')
    this.hide('target', name === 'advanced')
    this.hide('recents', name !== 'history')
    this.hide('outstanding', name !== 'history')
    this.hide('legacy', name !== 'advanced')
    for (const el of this.legacy)
      el.style.display = name === 'advanced' ? '' : 'none'
    this.reset()
    if (this.visible && name !== 'advanced') {
      if (!this.config) this.reload()
      else void this.poll()
    }
  }
  private reset() {
    clearTimeout(this.timer)
    this.epoch++
    this.fingerprint = this.selected = ''
    this.pending = undefined
    this.offset = this.issueOffset = 0
    this.results.show(undefined)
    this.el('issueList').replaceChildren()
    this.message('')
  }

  private enabled() {
    return !!(
      this.config?.protocol === 1 &&
      this.config.value &&
      this.config.revision === this.applied &&
      Date.now() - this.config.heartbeat <= 180000 &&
      !this.working
    )
  }
  private connection() {
    const config = this.config
    const alive =
      config && config.protocol === 1 && Date.now() - config.heartbeat <= 180000
    this.el('connection').className =
      alive && !config?.paused ? 'note good' : 'note warn'
    this.text(
      'connection',
      'v' +
        this.version +
        ' ｜ ミニPC ' +
        (!config
          ? '未接続'
          : config.paused
            ? '容量不足'
            : alive
              ? config.waitUntil > Date.now()
                ? 'アクセス制限中'
                : '接続中 ' + stamp(config.heartbeat).split(' ').pop()
              : '専用ブラウザ未応答'),
    )
    this.el('connection').title =
      '専用ブラウザ ' +
      (config?.version || '版不明') +
      ' ／ 最終応答 ' +
      stamp(config?.heartbeat || 0)
    this.conditions.status(config)
    this.conditions.hint(this.enabled())
  }
  private message(text: string, good = false) {
    this.text('message', text)
    this.el('message').className = good ? 'good' : 'warn'
  }

  private reload() {
    this.reset()
    this.applied = ''
    this.lastPage = location.href
    this.config = undefined
    this.connection()
    const epoch = this.epoch
    const items = authors().catch(() => {
      if (epoch === this.epoch)
        this.message('FANBOXから作者情報が届きません。支援状態は未確認です。')
      return []
    })
    void Promise.all([
      items,
      chrome.storage.local.get('autoCreatorProfiles'),
      command<Dashboard>('dashboard', {
        creator: this.author || undefined,
      }).catch(() => undefined),
    ])
      .then(([list, stored, data]) => {
        if (epoch !== this.epoch) return
        this.local = (stored.autoCreatorProfiles || []) as AutoCreatorProfile[]
        this.config = data
        this.applied = data?.revision || ''
        this.conditions.list(list, data, this.local, this.author)
        this.conditions.select(data, this.local, this.author)
        this.connection()
        if (!data)
          this.message(
            'ミニPCに接続できません。未送信です。接続を確認して更新してください。',
          )
        else if (data.protocol !== 1)
          this.message('ミニPCの保存サービスを更新してください。')
        else if (this.tab === 'edit' && this.author) {
          const job = data.jobs.find(
            (j) => !['cancelled', 'finished'].includes(j.phase),
          )
          if (job)
            this.message(
              '進行中または確認待ちの依頼があります。「履歴と復旧」から続けられます。',
              true,
            )
        }
        void this.poll()
      })
      .catch(() =>
        this.message(
          '拡張を再読み込みした場合は、このページを開き直してください。',
        ),
      )
  }

  private async poll() {
    clearTimeout(this.timer)
    if (!this.visible || this.working || this.tab === 'advanced') return
    const epoch = ++this.epoch
    let delay = 15000
    try {
      const data = await command<Dashboard>('dashboard', {
        creator: this.author || undefined,
        offset: this.offset,
      })
      if (epoch !== this.epoch) return
      if (!this.config && !this.applied && data.protocol === 1 && data.revision)
        return this.reload()
      this.config = data
      this.connection()
      if (this.applied !== data.revision)
        this.message(
          '作者設定が更新されました。「更新」で最新の条件を読み込んでください。',
        )
      if (this.tab === 'history') {
        const select = this.el<HTMLSelectElement>('jobs')
        const options = data.jobs.map(
          (j) =>
            new Option(
              j.spec.profile.name +
                ' ／ ' +
                (j.pause ? '一時停止中' : stages[j.phase]) +
                ' ／ ' +
                stamp(j.updated),
              j.id,
            ),
        )
        if (!options.length) options.push(new Option('依頼はありません', ''))
        if (
          Array.from(select.options)
            .map((x) => x.text + x.value)
            .join() !== options.map((x) => x.text + x.value).join()
        )
          select.replaceChildren(...options)
        if (!data.jobs.some((j) => j.id === this.selected))
          this.selected = data.jobs[0]?.id || ''
        select.value = this.selected
        this.disable('previous', !this.offset)
        this.disable('next', !data.more)
        if (this.el<HTMLDetailsElement>('outstanding').open) {
          const issues = await command<IssueList>('issues', {
            creator: this.author || undefined,
            offset: this.issueOffset,
          })
          if (epoch !== this.epoch) return
          this.results.issues(issues, this.issueOffset)
        }
      }
      if (this.selected) {
        const job = await command<Detail>('dashboard', {
          id: this.selected,
          creator: this.author || undefined,
        })
        if (epoch !== this.epoch) return
        const blocked =
          !this.enabled() ||
          (!job.confirmed && data.revision !== job.spec.revision)
        const key = JSON.stringify([job, blocked])
        if (this.fingerprint !== key) {
          this.results.show(job, blocked)
          this.fingerprint = key
        }
        if (
          !['ready', 'finished', 'cancelled'].includes(job.phase) ||
          job.files.pending ||
          job.files.checking ||
          job.files.submitting
        )
          delay = 3000
        if (
          !job.confirmed &&
          job.phase === 'ready' &&
          job.spec.revision !== data.revision
        )
          this.message(
            'この確認後に設定が変わっています。更新してから、もう一度対象を確認してください。',
          )
      } else this.results.show(undefined)
    } catch (error) {
      if (epoch !== this.epoch) return
      this.config = undefined
      this.connection()
      this.message((error as Error).message)
    } finally {
      if (epoch === this.epoch && this.visible)
        this.timer = window.setTimeout(() => void this.poll(), delay)
    }
  }

  private perform(run: () => Promise<void>) {
    if (this.working) return
    this.working = true
    const epoch = ++this.epoch
    this.disable('creator', true)
    this.el('conditions').inert = true
    this.el('result').inert = true
    this.message('ミニPCに確認しています…', true)
    void run()
      .catch((error) => {
        if (this.epoch === epoch)
          this.message(
            (error as Error).message +
              ' 「履歴と復旧」で受付状況を確認できます。',
          )
      })
      .finally(() => {
        this.working = false
        this.disable('creator', false)
        this.el('conditions').inert = false
        this.el('result').inert = false
        this.fingerprint = ''
        void this.poll()
      })
  }
  private async preview(stop: boolean) {
    const spec = this.conditions.read(stop)
    if (
      !this.config ||
      this.applied !== this.config.revision ||
      Date.now() - this.config.heartbeat > 180000
    )
      throw new Error('接続・設定を更新してください。未送信です。')
    if (
      this.pending &&
      JSON.stringify({ ...this.pending, id: spec.id }) === JSON.stringify(spec)
    )
      spec.id = this.pending.id
    this.pending = spec
    const result = await command<{ id: string }>('preview', spec)
    if (this.author !== spec.profile.creatorId || this.pending !== spec) return
    this.selected = result.id
    this.message(
      '確認依頼を受け付けました。実行するまで保存も設定変更も行いません。',
      true,
    )
    this.el('result').hidden = false
    this.el('result').scrollIntoView({ block: 'nearest' })
  }
  private async action(
    job: Detail | undefined,
    action: string,
    receipt?: string,
  ) {
    if (action === 'resubmit') {
      if (
        !window.confirm(
          '元記事とEagleの登録先を見て、この1件が未登録であることを確認しましたか？ 再送後に元の登録が届くと重複する場合があります。',
        )
      )
        return this.message('')
      await request('spool_resubmit', {
        receiptId: receipt,
        confirmNotRegistered: true,
      })
      return this.message('この1件の再送を受け付けました。', true)
    }
    if (action === 'check') {
      const result = await command<{ state: string }>('check', { receipt })
      return this.message(
        result.state === 'done'
          ? '原本の一致を確認しました。'
          : '再照合を受け付けました。再送せず、結果を詳細に表示します。',
        true,
      )
    }
    if (!job || job.id !== this.selected)
      return this.message('依頼を選び直してください。')
    if (
      action === 'verify' &&
      !window.confirm(
        'この原本1件だけを再取得して照合します。通信量が発生し、未登録の場合はEagleに登録されます。続けますか？',
      )
    )
      return this.message('')
    if (
      action === 'cancel' &&
      !window.confirm(
        'この依頼の残りを取り消します。保存済みの原本や新着設定は維持します。',
      )
    )
      return this.message('')
    if (
      job.confirmed &&
      ['recheck', 'retry'].includes(action) &&
      !window.confirm(
        '該当分を再確認し、取得できる未保存ファイルを取り込みます。続けますか？',
      )
    )
      return this.message('')
    const only = this.results.selection()
    const response = await command<{ id: string; localPending?: boolean }>(
      'action',
      {
        id: job.id,
        action,
        receipt,
        ...(action === 'confirm' && only.length ? { only } : {}),
      },
    )
    if (this.selected !== job.id) return
    this.pending = undefined
    if (action === 'confirm' && job.spec.watch !== 'keep') {
      this.switch('history')
      this.author = job.creator
      this.reload()
      if (response.localPending)
        this.message('ミニPCは受付済みです。メインPCの作者設定は未同期です。')
    } else
      this.message(
        action === 'confirm'
          ? '依頼を受け付けました。メインPCを閉じてもミニPCで処理します。'
          : '操作を受け付けました。',
        true,
      )
  }
}

void command<{ manager: boolean; version: string }>('role')
  .then(({ manager, version }) => {
    const content = document.querySelector<HTMLElement>('.centerWrap_con')
    if (!manager || !content) return
    const legacy = Array.from(content.children) as HTMLElement[]
    const host = document.createElement('div')
    content.prepend(host)
    new ManagerPanel(host.attachShadow({ mode: 'closed' }), legacy, version)
  })
  .catch(() => {})
