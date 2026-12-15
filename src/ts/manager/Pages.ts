import { API } from '../API'
import { Problem } from './Protocol'

interface ListedPost {
  id: string
  feeRequired: number
  publishedDatetime: string
  creatorId?: string
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Only renew during a configured wait, never during an unresponsive request.
export async function waitInterval(ms: number, progress?: () => Promise<void>) {
  while (progress && ms > 15000) {
    await delay(15000)
    await progress()
    ms -= 15000
  }
  await delay(ms)
}

// Follow every native FANBOX page instead of assuming exactly 30 pages fit in 300.
// Request a small overlap. If the service caps a page short, never advance silently.
export async function pageList(creator: string) {
  const data = await API.request<{ body: { pageUrls: string[] } }>(
    'https://api.fanbox.cc/post.paginateCreator?creatorId=' +
      encodeURIComponent(creator),
    20000,
  )
  const urls = data?.body?.pageUrls
  if (!Array.isArray(urls) || new Set(urls).size !== urls.length)
    throw new Problem('page')
  return urls.map((value) => {
    const url = new URL(value)
    if (
      url.origin !== 'https://api.fanbox.cc' ||
      url.username ||
      url.password ||
      url.pathname !== '/post.listCreator' ||
      url.searchParams.get('creatorId') !== creator
    )
      throw new Problem('page')
    return url
  })
}

export async function pagePosts(
  pages: URL[],
  page: number,
  delayMs: number,
  progress?: () => Promise<void>,
) {
  const url = new URL(pages[page].href)
  const native = Number(url.searchParams.get('limit') || 10)
  if (!Number.isSafeInteger(native) || native < 1 || native > 300)
    throw new Problem('page')
  url.searchParams.set('limit', String(Math.min(300, native + 1)))
  await waitInterval(delayMs, progress)
  const data = await API.request<{ body: { posts: ListedPost[] } }>(
    url.href,
    20000,
  )
  const posts = data?.body?.posts
  if (
    !Array.isArray(posts) ||
    posts.length > 300 ||
    (page + 1 < pages.length && posts.length < native) ||
    posts.some(
      (p) =>
        !/^\d{1,30}$/.test(p.id) ||
        !Number.isFinite(Date.parse(p.publishedDatetime)) ||
        !Number.isFinite(p.feeRequired) ||
        (p.creatorId && p.creatorId !== url.searchParams.get('creatorId')),
    )
  )
    throw new Problem('page')
  const boundary = pages[page + 1]?.searchParams.get('maxId')
  if (
    boundary &&
    posts.length > native &&
    !posts.some((p) => String(p.id) === boundary)
  )
    throw new Problem('page')
  return posts
}
