import {
  localSpoolConfig,
  notifySpoolAuthentication,
  spoolRequest,
} from '../spool/SpoolRuntime'
import {
  saveSpoolFile,
  SpoolAuthError,
  SpoolFile,
  TransferError,
} from '../spool/SpoolClient'
import { totalDownload } from '../TotalDownload'
import { classify, Issue, postURL, Problem, Step } from './Protocol'

const call = (verb: string, data: object) =>
  spoolRequest('/v1/import/' + verb, data)
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const alarm = 'fanboxImport'
let backoff = 0
let failures = 0
let nextHeartbeat = 0
let revision = ''
let nextFile = 0
export const throttled = () => Date.now() < backoff

export async function coolDown() {
  backoff = Date.now() + 360000
  if (await enabled()) await call('rate', {})
}

async function enabled() {
  return (
    (await localSpoolConfig()).role === 'collector' &&
    !!(await chrome.storage.local.get('spoolCollectionEnabled'))
      .spoolCollectionEnabled
  )
}

export function installImportAlarm(wake: () => Promise<void>) {
  chrome.alarms.onAlarm.addListener((event) => {
    if (event.name === alarm) void wake().catch(() => {})
  })
  void localSpoolConfig()
    .then(async (config) => {
      if (config.role !== 'collector') return
      if (!(await chrome.alarms.get(alarm)))
        await chrome.alarms.create(alarm, { periodInMinutes: 1 })
      await wake()
    })
    .catch(() => {})
}

export async function heartbeat() {
  if (!(await enabled()) || Date.now() < nextHeartbeat) return false
  nextHeartbeat = Date.now() + 30000
  try {
    const status = await call('heartbeat', {
      protocol: 1,
      version: chrome.runtime.getManifest().version,
    })
    if (status.protocol !== 1) throw new Error()
    backoff = status.waitUntil
    failures = 0
    revision = status.revision
    return true
  } catch {
    nextHeartbeat = Date.now() + Math.min(15, 2 ** failures++) * 60000
    return false
  }
}

export async function settingsPending() {
  return (
    revision &&
    (await chrome.storage.local.get('spoolAppliedRevision'))
      .spoolAppliedRevision !== revision
  )
}

type OwnedTab = { id: number; url: string }
const tabKey = 'fanboxImportTab'
// FANBOX redirects a logged-out article to the author's subdomain.
// Only recognize that same article for diagnosis and cleanup, never for intake.
function redirected(ref: OwnedTab, value?: string) {
  const match =
    /^https:\/\/www\.fanbox\.cc\/@([A-Za-z0-9_-]+)\/posts\/(\d+)\?pfdImport=/.exec(
      ref.url,
    )
  if (!value || !match) return false
  const url = new URL(value)
  return (
    url.origin === 'https://' + match[1].toLowerCase() + '.fanbox.cc' &&
    url.pathname === '/posts/' + match[2] &&
    (!url.search || url.search === new URL(ref.url).search)
  )
}
async function ownTab(cleanup = false) {
  const ref = (await chrome.storage.session.get(tabKey))[tabKey] as
    OwnedTab | undefined
  if (!ref) return
  const tab = await chrome.tabs.get(ref.id).catch(() => undefined)
  const value = tab?.pendingUrl || tab?.url
  if (value === ref.url || (cleanup && redirected(ref, value))) return ref
}
async function closeTab() {
  const ref = await ownTab(true)
  if (ref) await chrome.tabs.remove(ref.id).catch(() => {})
  await chrome.storage.session.remove(tabKey)
}
async function open(step: Step) {
  const address =
    step.op === 'collect'
      ? postURL(step.request.profile.creatorId, step.postId)
      : 'https://www.fanbox.cc/'
  const current = await ownTab()
  if (current?.url.startsWith(address + '?pfdImport=')) return current
  await closeTab()
  const url = address + '?pfdImport=' + crypto.randomUUID()
  const tab = await chrome.tabs.create({ url, active: false })
  if (tab.id === undefined) throw new Problem('page')
  const ref = { url, id: tab.id }
  await chrome.storage.session.set({ [tabKey]: ref })
  return ref
}

async function read(ref: OwnedTab, step: Step) {
  for (let i = 0; i < 25; i++) {
    const tab = await chrome.tabs.get(ref.id)
    if (tab.status === 'complete' && redirected(ref, tab.url))
      throw new Problem('auth')
    if (tab.status === 'complete' && tab.url === ref.url) {
      let timer: ReturnType<typeof setTimeout>
      let reset!: () => void
      const timeout = new Promise<never>((_, reject) => {
        reset = () => {
          clearTimeout(timer)
          timer = setTimeout(() => reject(new Problem('timeout')), 70000)
        }
        reset()
      })
      const onProgress: Parameters<
        typeof chrome.runtime.onMessage.addListener
      >[0] = (message, sender, reply) => {
        if (
          message.msg !== 'manager_read_progress' ||
          message.lease !== step.lease ||
          sender.tab?.id !== ref.id ||
          sender.frameId !== 0 ||
          sender.url !== ref.url
        )
          return false
        void call('touch', { id: step.request.id, lease: step.lease })
          .then(({ pause }) => {
            reset()
            reply({ accepted: !pause })
          })
          .catch(() => reply({ accepted: false }))
        return true
      }
      chrome.runtime.onMessage.addListener(onProgress)
      const value = await Promise.race([
        chrome.tabs.sendMessage(
          ref.id,
          { msg: 'manager_read', step },
          { frameId: 0 },
        ),
        timeout,
      ]).finally(() => {
        clearTimeout(timer)
        chrome.runtime.onMessage.removeListener(onProgress)
      })
      if (!value) throw new Problem('invalid')
      if (value.error) throw new Problem(value.error)
      return value
    }
    await delay(1000)
  }
  throw new Problem('timeout')
}

type Collection = Extract<Step, { op: 'collect' }>
export function matchesSource(
  step: Collection,
  expected: Collection['files'][number],
  file: SpoolFile,
) {
  return (
    file.postId === step.postId &&
    file.fileId === expected.file_id &&
    file.registration.website ===
      postURL(step.request.profile.creatorId, step.postId) &&
    file.registration.fileName === expected.name &&
    (expected.size === null || file.expectedSize === expected.size)
  )
}

async function collect(
  step: Collection,
  ref: OwnedTab,
  sources: SpoolFile[],
  failed: Record<string, Issue>,
) {
  const token = { id: step.request.id, lease: step.lease }
  const stored = await chrome.storage.local.get('fanboxSetting')
  const config = stored.fanboxSetting as {
    totalDownloadLimitSwitch: boolean
    totalDownloadLimitByte: number
    downloadInterval: number
  }
  for (const expected of step.files) {
    const file = sources.find((f) => f.fileId === expected.file_id)
    if (!file || !matchesSource(step, expected, file)) {
      failed[expected.file_id] = 'changed'
      continue
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      const until = Math.max(nextFile, Date.now() + (attempt - 1) * 3000)
      while (until > Date.now()) {
        await delay(Math.min(15000, until - Date.now()))
        if (until > Date.now() && (await call('touch', token)).pause) return
      }
      if (!(await enabled()) || (await ownTab())?.url !== ref.url)
        throw new Problem('changed')
      const touch = (bytes: number) =>
        call('touch', { ...token, fileId: file.fileId, bytes })
      if ((await touch(0)).pause) return
      let last = Date.now()
      try {
        const remaining = config.totalDownloadLimitSwitch
          ? config.totalDownloadLimitByte - (await totalDownload.today())
          : Infinity
        await saveSpoolFile(
          file,
          async (bytes) => {
            totalDownload.addDownload(bytes)
            await notifySpoolAuthentication(false)
          },
          {
            remaining,
            progress: async (bytes) => {
              if (Date.now() - last >= 10000) {
                await touch(bytes)
                last = Date.now()
              }
            },
          },
        )
        nextFile = Date.now() + Math.max(0, config.downloadInterval || 0) * 1000
        break
      } catch (error) {
        if (error instanceof SpoolAuthError) throw new Problem('auth')
        const issue =
          error instanceof TransferError
            ? error.issue
            : classify(error) === 'timeout'
              ? 'timeout'
              : 'transfer'
        if (['capacity', 'rate', 'daily'].includes(issue))
          throw new Problem(issue)
        if (attempt === 3 || issue === 'missing') {
          failed[file.fileId] = issue
          break
        }
      }
    }
  }
}

// Called under the same scheduler lock as a normal automatic post.
export async function takeImportStep() {
  if (throttled() || !(await enabled())) return false
  const step = (await call('claim', {})) as Step
  if (!step.lease) {
    await closeTab()
    return false
  }
  let result: object
  const failures: Record<string, Issue> = {}
  try {
    const ref = await open(step)
    if (step.op === 'collect') {
      // Save selected media before requesting paged comments. Failure of the text
      // request cannot discard completed attachments or prevent their transfer.
      const isText = (file: Collection['files'][number]) =>
        file.file_id.startsWith('file:text-')
      const groups = step.preferences?.saveComment
        ? [step.files.filter((f) => !isText(f)), step.files.filter(isText)]
        : [step.files]
      for (const files of groups) {
        if (!files.length) continue
        if (
          (await call('touch', { id: step.request.id, lease: step.lease }))
            .pause
        )
          break
        const part = { ...step, files }
        const data = await read(ref, part)
        await collect(part, ref, data.sources, failures)
      }
      result = { failures }
    } else {
      const data = await read(ref, step)
      if (step.op === 'list') {
        const { posts, end, anchor, restart } = data
        result = { posts, end, anchor, restart }
      } else {
        const { state, published, files } = data
        result = { state, published, files }
      }
    }
  } catch (error) {
    const issue = classify(error)
    if (issue === 'auth') await notifySpoolAuthentication(true)
    if (issue === 'rate') backoff = Date.now() + 360000
    result = { error: issue, ...(step.op === 'collect' ? { failures } : {}) }
    await closeTab()
  } finally {
    if (step.op === 'collect') await closeTab()
  }
  // If the response is lost, the lease expires. Never report again against a new lease.
  await call('report', { id: step.request.id, lease: step.lease, ...result })
  return true
}
