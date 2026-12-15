import type { settings } from '../setting/Settings'
import type { AutoCreatorProfile, Kind } from '../auto/AutoTypes'

export type Profile = Omit<AutoCreatorProfile, 'since' | 'kinds'>
export interface Spec {
  id: string
  revision: string
  profile: Profile
  kinds: Kind[]
  scope: 'all' | 'range' | 'one' | 'none'
  from: number | null
  until: number | null
  postId: string | null
  watch: 'keep' | 'enable' | 'disable'
}
export interface Planned {
  fileId: string
  name: string
  size: number | null
  kind: Kind
}
export type Step = {
  request: Spec
  lease: string
  taskTime: number
  preferences: Partial<typeof settings>
} & (
  | {
      op: 'list'
      page: number
      before: number
      after: number | null
      anchor?: string
    }
  | { op: 'inspect'; postId: string }
  | {
      op: 'collect'
      postId: string
      files: { file_id: string; name: string; size: number | null }[]
    }
)
export type Issue =
  | 'auth'
  | 'restricted'
  | 'rate'
  | 'daily'
  | 'capacity'
  | 'changed'
  | 'timeout'
  | 'missing'
  | 'network'
  | 'invalid'
  | 'page'
  | 'transfer'
export class Problem extends Error {
  constructor(readonly issue: Issue) {
    super(issue)
  }
}
export function classify(error: unknown): Issue {
  if (error instanceof Problem) return error.issue
  const e = error as {
    status?: number
    name?: string
    error?: { name?: string }
  }
  if (e?.status === 429) return 'rate'
  if (e?.status === 401 || e?.status === 403) return 'auth'
  if (e?.status === 404 || e?.status === 410) return 'missing'
  if (e?.name === 'TimeoutError' || e?.error?.name === 'TimeoutError')
    return 'timeout'
  return 'network'
}
export function postURL(creator: string, post: string) {
  return (
    'https://www.fanbox.cc/@' +
    encodeURIComponent(creator) +
    '/posts/' +
    encodeURIComponent(post)
  )
}
export function withinRange(spec: Spec, time: number) {
  return spec.scope !== 'range' || (time >= spec.from! && time < spec.until!)
}

export interface Job {
  id: string
  creator: string
  spec: Spec
  phase: string
  pause: string | null
  selected: number
  confirmed: number | null
  updated: number
  retry_at: number
  active_post: string | null
  last_error: string | null
  progress: { bytes: number; fileId: string } | null
  posts: Record<string, number>
  files: Record<string, number>
  kinds: Partial<Record<Kind, number>>
  offline: number
}
export interface Detail extends Job {
  items: (Planned & {
    receipt: string
    post: string
    state: string
    reason: string | null
  })[]
  articles: {
    post: string
    state: string
    reason: string | null
    published: number | null
  }[]
}
export interface Dashboard {
  protocol: number
  version?: string
  heartbeat: number
  waitUntil: number
  revision: string
  appliedRevision?: string
  value: { profiles: Profile[]; settings: Record<string, unknown> }
  rules: Record<string, { kinds: Kind[]; since: number }>
  jobs: Job[]
  paused: boolean
  more: boolean
}
