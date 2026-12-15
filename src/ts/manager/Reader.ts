import { API } from '../API'
import { CommentData, PostBody } from '../CrawlResult'
import { SaveData } from '../SaveData'
import { Result } from '../StoreType'
import { fileName } from '../FileName'
import { kindOf } from '../Filter'
import { states } from '../States'
import { settings } from '../setting/Settings'
import { matchesAutoFee } from '../auto/AutoTypes'
import { createHtmlDocument } from '../download/CreateHtmlDocument'
import { spoolFile } from '../spool/SpoolIdentity'
import { SpoolFile } from '../spool/SpoolClient'
import {
  classify,
  Planned,
  postURL,
  Problem,
  Step,
  withinRange,
} from './Protocol'
import { pageList, pagePosts, waitInterval } from './Pages'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
let cache: { key: string; pages: URL[]; anchor: string } | undefined

async function list(
  step: Extract<Step, { op: 'list' }>,
  interval: number,
  progress: () => Promise<void>,
) {
  const key = step.request.id + ':' + step.before
  if (cache?.key !== key || !step.page) {
    const pages = await pageList(step.request.profile.creatorId)
    // Only a numeric public post ID is retained on the mini PC, never the URLs.
    const anchor = pages[0]?.searchParams.get('maxId') || '0'
    if (!/^\d{1,30}$/.test(anchor)) throw new Problem('page')
    cache = { key, pages, anchor }
  }
  const { pages, anchor } = cache
  const restart =
    !!step.page && (step.anchor !== anchor || step.page >= pages.length)
  const page = restart ? 0 : step.page
  if (!pages.length) return { posts: [], end: true, anchor, restart }
  const entries = await pagePosts(pages, page, interval, progress)
  const posts = entries
    .filter((post) => {
      const published = Date.parse(post.publishedDatetime)
      return (
        published <= step.before &&
        (step.after === null || published > step.after)
      )
    })
    .map((p) => String(p.id))
  const end =
    page + 1 === pages.length ||
    (step.after !== null &&
      entries.length > 0 &&
      entries.every((p) => Date.parse(p.publishedDatetime) <= step.after!))
  return { posts, end, anchor, restart }
}

function dataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Problem('invalid'))
    reader.readAsDataURL(blob)
  })
}

// post.info no longer includes all comments. Use the same page cap as ordinary saving.
export async function readComments(
  post: PostBody,
  interval: number,
  progress: () => Promise<void>,
) {
  const result = new Map<string, CommentData>()
  let offset = 0
  for (let page = 0; page < 20; page++) {
    await waitInterval(interval, progress)
    await progress()
    const data = await API.getPostComments(post.id, offset, 50, 20000)
    const list = data?.body?.commentList
    if (!Array.isArray(list?.items)) throw new Problem('invalid')
    const before = result.size
    for (const comment of list.items)
      if (comment?.id) result.set(comment.id, comment)
    if (!list.nextUrl && list.items.length < 50) break
    if (result.size === before) throw new Problem('page')
    offset += list.items.length
  }
  post.commentList = { items: [...result.values()], nextUrl: null }
}

export async function parseArticle(
  step: Exclude<Step, { op: 'list' }>,
  data: PostBody,
  progress: () => Promise<void> = async () => {},
) {
  const spec = step.request
  const profile = { ...spec.profile, since: 0, kinds: spec.kinds }
  if (
    !data ||
    String(data.id) !== step.postId ||
    data.creatorId !== profile.creatorId
  )
    throw new Problem('changed')
  const published = Date.parse(data.publishedDatetime)
  if (!Number.isFinite(published) || !Number.isFinite(data.feeRequired))
    throw new Problem('invalid')
  const skipped = (state: string) => {
    if (step.op === 'collect')
      throw new Problem(state === 'restricted' ? 'restricted' : 'changed')
    return { state, published, files: [] }
  }
  if (
    !withinRange(spec, published) ||
    !matchesAutoFee(profile, data.feeRequired)
  )
    return skipped('filtered')
  if (data.isRestricted) return skipped('restricted')
  if (!data.body) throw new Problem('auth')
  // Use the plan's snapshot even when global filters change between tabs.
  const prefs = {
    ...settings,
    ...step.preferences,
    saveText: spec.kinds.includes('text'),
    imageSize: 'original' as const,
  }
  const comments = prefs.saveText && prefs.saveComment && data.commentCount > 0
  if (
    comments &&
    step.op === 'collect' &&
    step.files.some((item) => item.file_id.startsWith('file:text-'))
  ) {
    await readComments(
      data,
      Math.max(1, Number(prefs.crawlInterval || 1)) * 1000,
      progress,
    )
  }
  const result = new SaveData(profile, prefs).parsePost(data)
  if (!result) return skipped('filtered')
  const { files, textContent, ...common } = result
  const parts: Result[] = files.map((file) => ({ ...common, ...file }))
  if (
    textContent.htmlData ||
    textContent.text.length ||
    (comments && step.op === 'inspect')
  )
    parts.push({ ...common, ...textContent })
  const planned: Planned[] = []
  const sources: SpoolFile[] = []
  const ids = new Set<string>()
  for (const part of parts) {
    const path = fileName.getFileName(part, prefs, new Date(step.taskTime))
    const file = spoolFile(part, path, part.url)
    if (ids.has(file.fileId)) continue
    ids.add(file.fileId)
    const kind = 'text' in part ? 'text' : kindOf(part.ext)
    if (!spec.kinds.includes(kind)) throw new Problem('changed')
    if (step.op === 'inspect') {
      planned.push({ fileId: file.fileId, size: part.size, name: path, kind })
    } else if (step.files.some((p) => p.file_id === file.fileId)) {
      if ('text' in part) {
        // Comments may contain the first URL. Preserve the approved text path
        // even if a new links- prefix would otherwise be inferred after preview.
        const approved = step.files.find((f) => f.file_id === file.fileId)!
        if (comments && approved.name.endsWith('.' + part.ext))
          file.registration.fileName = approved.name
        const html = part.htmlData
        const value = html
          ? await createHtmlDocument.create(
              html,
              result,
              true,
              prefs,
              new Date(step.taskTime),
            )
          : part.text.join('\r\n')
        const blob = new Blob([value], {
          type: html ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8',
        })
        file.url = await dataURL(blob)
        file.expectedSize = blob.size
      }
      sources.push(file)
    }
  }
  if (step.op === 'collect') return { sources }
  return {
    state: planned.length ? 'planned' : 'empty',
    files: planned,
    published,
  }
}

async function read(step: Step) {
  for (let i = 0; !states.settingInitialized && i < 100; i++) await wait(100)
  if (!states.settingInitialized || states.busy) throw new Problem('timeout')
  const meta = document.head
    .querySelector('meta#metadata')
    ?.getAttribute('content')
  if (meta && JSON.parse(meta)?.context?.user?.userId === null)
    throw new Problem('auth')
  const interval = Math.max(1, Number(settings.crawlInterval || 1)) * 1000
  const progress = async () => {
    const response = await chrome.runtime.sendMessage({
      msg: 'manager_read_progress',
      lease: step.lease,
    })
    if (!response?.accepted) throw new Problem('timeout')
  }
  if (step.op === 'list') return list(step, interval, progress)
  if (
    step.op === 'collect' &&
    location.origin + location.pathname !==
      postURL(step.request.profile.creatorId, step.postId)
  )
    throw new Problem('changed')
  await waitInterval(interval, progress)
  const raw = await API.getPost(step.postId, 20000)
  if (!raw.body) throw new Problem('missing')
  return parseArticle(step, raw.body.post || raw.body, progress)
}

// No links or credentials leave the extension. A listing tab can never send file bytes.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (
    sender.id !== chrome.runtime.id ||
    message?.msg !== 'manager_read' ||
    !new URL(location.href).searchParams.has('pfdImport')
  )
    return false
  void read(message.step)
    .then(reply)
    .catch((error) => reply({ error: classify(error) }))
  return true
})
