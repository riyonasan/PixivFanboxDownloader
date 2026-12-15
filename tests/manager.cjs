// Synthetic FANBOX data only. No Chrome, network, production state or Eagle.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const path = require('node:path')
const fs = require('node:fs')
const ts = require('typescript')

function loader(mocks = {}, globals = {}) {
  const cache = new Map(Object.entries(mocks))
  function load(name) {
    if (cache.has(name)) return cache.get(name)
    const file = path.join(__dirname, '../src/ts', name + '.ts')
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText
    const exports = {}
    cache.set(name, exports)
    vm.runInNewContext(
      code,
      {
        exports,
        URL,
        Date,
        AbortSignal,
        crypto,
        Blob,
        navigator: { userAgent: '' },
        chrome: { runtime: { onMessage: { addListener() {} } } },
        window: { addEventListener() {} },
        setTimeout: (fn) => queueMicrotask(fn),
        clearTimeout() {},
        ...globals,
        require: (dep) =>
          load(
            path.posix.normalize(
              path.posix.join(path.posix.dirname(name), dep),
            ),
          ),
      },
      { filename: file },
    )
    return exports
  }
  return load
}
const load = loader()
const { range, counts, defaults, actionTitle } = load('manager/ViewModel')
const { withinRange, classify } = load('manager/Protocol')
const { getSupportingCreators } = load('SupportingCreators')
const profile = {
  creatorId: 'artist',
  name: '作者',
  free: true,
  pay: true,
  minFee: 100,
  maxFee: 500,
}
const spec = {
  id: 'a'.repeat(32),
  revision: 'f'.repeat(64),
  profile,
  kinds: ['image', 'zip'],
  scope: 'one',
  postId: '42',
  watch: 'keep',
}
const plain = (x) => JSON.parse(JSON.stringify(x))

test('plans: old, nested and current responses share a duplicate-free creator list, unknown is not empty', () => {
  const creator = { creatorId: 'artist', user: { name: '作者' } }
  for (const body of [
    [creator],
    { supportingPlans: [creator] },
    { plans: [{ plans: [creator, creator] }] },
  ]) {
    assert.deepEqual(plain(getSupportingCreators(body)), [
      { creatorId: 'artist', name: '作者' },
    ])
  }
  assert.equal(getSupportingCreators({ plans: [] }).length, 0)
  for (const bad of [{}, null, { plans: [{}] }])
    assert.throws(() => getSupportingCreators(bad))
})
test('range is inclusive through the last day in JST without imposing a cutoff on new posts', () => {
  const period = {
    ...spec,
    scope: 'range',
    ...range('2024-02-29', '2024-03-01'),
  }
  assert.equal(period.from, Date.parse('2024-02-28T15:00:00Z'))
  assert.equal(withinRange(period, period.from - 1), false)
  assert.equal(withinRange(period, period.from), true)
  assert.equal(withinRange(period, period.until - 1), true)
  assert.equal(withinRange(period, period.until), false)
  assert.equal(withinRange({ ...period, scope: 'all' }, period.until + 1), true)
  assert.throws(() => range('2025-02-29', '2025-03-01'))
  assert.throws(() => range('2024-02-05', '2024-02-04'))
})
test('existing defaults do not quietly add new types or enable a watcher', () => {
  const data = {
    rules: { artist: { kinds: ['zip'] } },
    value: { settings: { compressed: true, saveText: false, ps: true } },
  }
  assert.deepEqual(plain(defaults(data, 'other')), ['zip', 'ps'])
  assert.deepEqual(plain(defaults(data, 'artist')), ['zip'])
  assert.match(actionTitle(spec), /この記事だけ/)
  assert.match(
    actionTitle({ ...spec, scope: 'none', watch: 'enable' }),
    /自動取得/,
  )
})
test('saved and registered counts overlap, held ZIPs remain unresolved', () => {
  assert.deepEqual(
    plain(
      counts({
        files: { done: 1032, held: 6, excluded: 2 },
        posts: { planned: 145, empty: 1 },
      }),
    ),
    {
      total: 1038,
      registered: 1032,
      saved: 1038,
      candidates: 0,
      attention: 6,
      waiting: 0,
      articles: 146,
    },
  )
  const preview = counts({
    files: { candidate: 25, new: 1, lookup: 4 },
    posts: { planned: 73 },
  })
  assert.equal(preview.total, 30)
  assert.equal(preview.candidates, 25)
  assert.equal(preview.attention, 0)
  assert.equal(preview.registered, 0)
  for (const [status, reason] of [
    [429, 'rate'],
    [401, 'auth'],
    [403, 'auth'],
    [404, 'missing'],
    [502, 'network'],
  ])
    assert.equal(classify({ status }), reason)
})

test('native page boundaries tolerate overlaps around 300 and never trust arbitrary URLs or a truncated middle page', async () => {
  let count = 301
  let truncated = false
  let rogue = false
  const { pageList, pagePosts } = loader({
    API: {
      API: {
        request: async (value) => {
          const url = new URL(value)
          if (url.pathname === '/post.paginateCreator')
            return {
              body: {
                pageUrls: Array.from(
                  { length: Math.ceil(count / 10) },
                  (_, i) =>
                    (rogue
                      ? 'https://example.invalid'
                      : 'https://api.fanbox.cc') +
                    '/post.listCreator?creatorId=artist&maxId=' +
                    (count - 10 * i) +
                    '&limit=10',
                ),
              },
            }
          const start = Number(url.searchParams.get('maxId'))
          const n = Math.min(
            start,
            truncated ? 6 : Number(url.searchParams.get('limit')),
          )
          return {
            body: {
              posts: Array.from({ length: n }, (_, i) => ({
                id: String(start - i),
                publishedDatetime: '2025-01-01',
                feeRequired: 0,
              })),
            },
          }
        },
      },
    },
  })('manager/Pages')
  for (count of [0, 1, 299, 300, 301]) {
    const pages = await pageList('artist')
    const ids = new Set()
    for (let i = 0; i < pages.length; i++)
      for (const post of await pagePosts(pages, i, 1)) ids.add(post.id)
    assert.equal(ids.size, count)
  }
  truncated = true
  await assert.rejects(pagePosts(await pageList('artist'), 0, 1), /page/)
  rogue = true
  await assert.rejects(pageList('artist'), /page/)
})

function reader(settings, api = {}) {
  const dependencies = {
    'setting/Settings': { settings },
    API: { API: api },
    Store: {
      store: {
        addResult() {
          throw new Error('preview mutated store')
        },
      },
    },
    Tools: { Tools: { createFileId: () => 'synthetic' } },
    EVT: { EVT: { list: {} } },
    Log: {},
    Lang: {},
    MsgBox: {},
    RenderCommentsText: { renderCommentsText: { render() {} } },
    States: { states: { settingInitialized: true } },
    FileName: {
      fileName: {
        getFileName: (f, prefs, date) =>
          (prefs.userSetName === '{task_date}'
            ? date.toISOString()
            : 'fanbox/作者/記事') +
          '/' +
          f.name +
          '.' +
          f.ext,
      },
    },
    'download/CreateHtmlDocument': {
      createHtmlDocument: {
        create: async (_p, _r, remote) => {
          assert.equal(remote, true)
          return '<html></html>'
        },
      },
    },
  }
  return loader(dependencies, {
    FileReader: class {
      readAsDataURL(blob) {
        this.result = 'data:' + blob.type + ';base64,QQ=='
        this.onload()
      }
    },
  })('manager/Reader').parseArticle
}
const post = {
  id: '42',
  title: '記事',
  creatorId: 'artist',
  user: { userId: '7', name: '作者' },
  feeRequired: 200,
  isRestricted: false,
  tags: ['sample'],
  publishedDatetime: '2024-01-01T12:00:00+09:00',
  type: 'article',
  body: {
    blocks: [
      { type: 'p', text: 'https://example.invalid/' },
      { type: 'image', imageId: 'abc' },
      { type: 'file', fileId: 'zip' },
      { type: 'file', fileId: 'alt' },
    ],
    embedMap: {},
    urlEmbedMap: {},
    imageMap: {
      abc: {
        id: 'abc',
        extension: 'png',
        originalUrl:
          'https://downloads.fanbox.cc/images/post/42/abc.png?test=1',
        thumbnailUrl: 'small',
      },
    },
    fileMap: {
      zip: {
        id: 'abc',
        name: '資料',
        extension: 'zip',
        size: 5,
        url: 'https://downloads.fanbox.cc/files/post/42/test.zip',
      },
      alt: {
        id: 'alt',
        name: '別形式',
        extension: '7z',
        size: 5,
        url: 'https://downloads.fanbox.cc/files/post/42/test.7z',
      },
    },
  },
}
const inspect = { op: 'inspect', request: spec, postId: '42' }
test('same extraction for preview and collection: typed IDs, original images, no source URL outside extension', async () => {
  const settings = {
    saveLink: true,
    saveText: true,
    textFormat: 'html',
    compressed: false,
    pay: false,
    imageSize: 'thumbnail',
    feeSwitch: true,
    fee: 900,
    postDate: true,
    postDateStart: 1999999999999,
    idRangeSwitch: true,
    idRangeInput: 999,
  }
  const before = structuredClone(settings)
  const parse = reader(settings)
  const preview = await parse(inspect, post)
  assert.deepEqual(plain(preview.files.map((f) => f.fileId)), [
    'image:abc',
    'file:abc',
  ])
  assert.doesNotMatch(JSON.stringify(preview), /https:|test=1/)
  const collected = await parse(
    {
      ...inspect,
      op: 'collect',
      files: preview.files.map((f) => ({ file_id: f.fileId })),
    },
    post,
  )
  assert.match(collected.sources[0].url, /images\/post/)
  assert.equal(collected.sources[0].registration.imageIndex, 1)
  assert.equal(collected.sources[1].fileName, '資料.zip')
  assert.deepEqual(settings, before)
  assert.deepEqual(
    plain(
      (
        await parse({ ...inspect, request: { ...spec, kinds: ['zip'] } }, post)
      ).files.map((f) => f.kind),
    ),
    ['zip'],
  )
  assert.equal(
    (await parse(inspect, { ...post, feeRequired: 999 })).state,
    'filtered',
  )
  assert.equal(
    (await parse(inspect, { ...post, isRestricted: true, body: null })).state,
    'restricted',
  )
  await assert.rejects(parse(inspect, { ...post, body: null }), /auth/)
  await assert.rejects(
    parse(inspect, { ...post, creatorId: 'another' }),
    /changed/,
  )
  await assert.rejects(parse(inspect, { ...post, id: '41' }), /changed/)
})
test('HTML uses remote references, whereas a name exclusion and an empty selection do not generate a file', async () => {
  const parse = reader({
    fileNameExcludeSwitch: true,
    fileNameExclude: ['資料'],
    textFormat: 'html',
    saveText: false,
  })
  const request = { ...spec, kinds: ['text', 'zip'] }
  const preview = await parse({ ...inspect, request }, post)
  assert.deepEqual(plain(preview.files.map((f) => f.fileId)), [
    'file:text-html',
  ])
  const data = await parse(
    {
      request,
      op: 'collect',
      postId: '42',
      files: [{ file_id: 'file:text-html' }],
    },
    post,
  )
  assert.match(data.sources[0].url, /^data:text\/html/)
  assert.equal(
    (await parse({ ...inspect, request: { ...spec, kinds: ['zip'] } }, post))
      .state,
    'empty',
  )
})

function transferHarness({
  role = 'collector',
  wrongTab = false,
  redirected = false,
  wrongCreator = false,
  failComments = false,
  failImage = !failComments,
  op = 'collect',
} = {}) {
  const saved = [],
    requests = [],
    tabs = new Map(),
    session = {}
  const request = { ...spec, kinds: ['image', 'zip'] }
  const step = {
    op,
    request,
    postId: '42',
    lease: 'c'.repeat(32),
    files: ['image:abc', 'file:abc'].map((file_id, i) => ({
      file_id,
      name: 'fanbox/作者/記事/' + (i ? 'A.zip' : 'abc.png'),
      size: i ? 5 : null,
    })),
  }
  if (failComments) {
    step.preferences = { saveComment: true }
    request.kinds.push('text')
    step.files.push({
      file_id: 'file:text-txt',
      name: 'fanbox/作者/記事/42.txt',
      size: null,
    })
  }
  let fullScans = 0
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '5.2.1' }),
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: {
        get: async () => ({
          spoolCollectionEnabled: true,
          fanboxSetting: { downloadInterval: 0 },
          spoolAppliedRevision: spec.revision,
        }),
      },
      session: {
        get: async () => ({ ...session }),
        set: async (value) => Object.assign(session, value),
        remove: async (key) => {
          delete session[key]
        },
      },
    },
    tabs: {
      create: async (options) => {
        const t = { ...options, status: 'complete', id: 7 }
        if (redirected) t.url = 'https://artist.fanbox.cc/posts/42'
        tabs.set(t.id, t)
        return t
      },
      get: async (id) => tabs.get(id),
      remove: async (id) => tabs.delete(id),
      sendMessage: async (id, message) => {
        const url = tabs.get(id).url
        if (message.msg === 'auto_scan') fullScans++
        assert.equal(message.msg, 'manager_read')
        if (op === 'inspect') {
          assert.match(url, /fanbox\.cc\/\?pfdImport=/)
          return {
            state: 'planned',
            published: 111,
            files: [{ name: 'a.png' }],
            url: 'never retained',
            sources: ['never retained'],
          }
        }
        assert.match(url, /\/@artist\/posts\/42\?pfdImport=/)
        if (
          failComments &&
          message.step.files.some((f) => f.file_id === 'file:text-txt')
        )
          return { error: 'network' }
        if (wrongTab) tabs.get(id).url = 'https://www.fanbox.cc/@other/posts/77'
        return {
          sources: step.files.map(({ file_id, name, size }) => ({
            fileId: file_id,
            postId: '42',
            expectedSize: size,
            url: 'https://downloads.fanbox.cc/files/post/42/test.zip?not-persisted',
            registration: {
              fileName: name,
              website:
                'https://www.fanbox.cc/@' +
                (wrongCreator ? 'another' : 'artist') +
                '/posts/42',
            },
          })),
        }
      },
    },
  }
  const load = loader(
    {
      'spool/SpoolRuntime': {
        localSpoolConfig: async () => ({ role }),
        notifySpoolAuthentication: async () => {},
        spoolRequest: async (route, data) => {
          requests.push({ route, data })
          if (route.endsWith('heartbeat'))
            return { protocol: 1, revision: spec.revision, waitUntil: 0 }
          if (route.endsWith('claim')) return step
          return {}
        },
      },
      'spool/SpoolClient': {
        SpoolAuthError: class extends Error {},
        TransferError: class extends Error {},
        saveSpoolFile: async (file) => {
          saved.push(file.fileId)
          if (failImage && file.fileId === 'image:abc') throw Error('lost')
        },
      },
      TotalDownload: {
        totalDownload: { today: async () => 0, addDownload() {} },
      },
    },
    {
      chrome,
      setTimeout: (fn, ms) => {
        if (ms !== 70000) queueMicrotask(fn)
      },
      Date: class extends Date {
        static time = 0
        static now() {
          return (this.time += 10000)
        }
      },
    },
  )
  return {
    saved,
    requests,
    tabs,
    fullScans: () => fullScans,
    ...load('manager/Collector'),
  }
}
test('managed retrieval checks the exact article and records a failed file after three attempts, continuing with the ZIP', async () => {
  const h = transferHarness()
  assert.equal(await h.heartbeat(), true)
  await h.takeImportStep()
  assert.equal(h.fullScans(), 0)
  assert.deepEqual(h.saved, ['image:abc', 'image:abc', 'image:abc', 'file:abc'])
  assert.deepEqual(plain(h.requests.at(-1).data.failures), {
    'image:abc': 'transfer',
  })
  assert.equal(h.tabs.size, 0)
  assert.doesNotMatch(
    JSON.stringify(h.requests),
    /downloads\.fanbox|not-persisted/,
  )
})
test('management, listing and unrelated tabs cannot transfer; preview sends allowlisted metadata only', async () => {
  const main = transferHarness({ role: 'manager' })
  assert.equal(await main.heartbeat(), false)
  assert.equal(await main.takeImportStep(), false)
  assert.deepEqual(main.requests, [])
  for (const options of [
    { wrongTab: true },
    { wrongCreator: true },
    { op: 'inspect' },
  ]) {
    const h = transferHarness(options)
    await h.takeImportStep()
    assert.deepEqual(h.saved, [])
    assert.doesNotMatch(JSON.stringify(h.requests), /never retained/)
    if (options.wrongTab) {
      assert.equal(h.tabs.size, 1)
      assert.equal(h.requests.at(-1).data.error, 'changed')
    }
    if (options.wrongCreator)
      assert.equal(h.requests.at(-1).data.failures['image:abc'], 'changed')
    if (options.op === 'inspect')
      assert.equal(h.requests.at(-1).data.state, 'planned')
  }
})

test('canonical logged-out redirects pause for authentication and release just the owned tab', async () => {
  const h = transferHarness({ redirected: true })
  await h.takeImportStep()
  assert.equal(h.requests.at(-1).data.error, 'auth')
  assert.equal(h.tabs.size, 0)
  assert.deepEqual(h.saved, [])
})
test('settings and task date are frozen while collection moves between tabs after midnight', async () => {
  const current = {
    userSetName: 'today',
    fileNameExcludeSwitch: true,
    fileNameExclude: ['資料'],
    savePostCover: true,
  }
  const parse = reader(current)
  const step = {
    ...inspect,
    taskTime: Date.parse('2025-02-01T14:59:59Z'),
    preferences: {
      userSetName: '{task_date}',
      fileNameExcludeSwitch: false,
      savePostCover: false,
    },
  }
  const plan = await parse(step, post)
  assert.equal(plan.files.length, 2)
  current.titleCannotTextSwitch = true
  current.titleCannotText = ['記事']
  current.userSetName = 'new global naming'
  const next = await parse(
    {
      ...step,
      preferences: { ...step.preferences, titleCannotTextSwitch: false },
      op: 'collect',
      files: plan.files.map((f) => ({ file_id: f.fileId })),
    },
    post,
  )
  assert.equal(next.sources[1].registration.fileName, plan.files[1].name)
  assert.match(plan.files[1].name, /2025-02-01/)
  assert.equal(next.sources[0].registration.quality, 'original')
})
test('comment-enabled body acquisition follows the comment endpoint and deduplicates page boundaries', async () => {
  const paged = []
  const parse = reader(
    {},
    {
      getPostComments: async (id, offset) => {
        paged.push([id, offset])
        return {
          body: {
            commentList: {
              items: [{ id: '1' }, { id: String(offset + 2) }],
              nextUrl: offset ? null : 'more',
            },
          },
        }
      },
    },
  )
  const data = { ...post, commentCount: 3 }
  const step = {
    ...inspect,
    request: { ...spec, kinds: ['text', 'zip'] },
    preferences: { saveComment: true, textFormat: 'html' },
  }
  const plan = await parse(step, data)
  assert.equal(plan.files.length, 2)
  await parse(
    { ...step, op: 'collect', files: [{ file_id: 'file:abc' }] },
    data,
  )
  assert.deepEqual(paged, [])
  let progress = 0
  await parse(
    {
      ...step,
      op: 'collect',
      files: [
        {
          file_id: 'file:text-html',
          name: plan.files.find((f) => f.kind === 'text').name,
        },
      ],
    },
    data,
    async () => {
      progress++
    },
  )
  assert.equal(progress, 2)
  assert.deepEqual(paged, [
    ['42', 0],
    ['42', 2],
  ])
  assert.equal(data.commentList.items.length, 3)
})

test('a comment endpoint fault occurs after both selected media receipts, never before', async () => {
  const h = transferHarness({ failComments: true })
  await h.takeImportStep()
  assert.deepEqual(h.saved, ['image:abc', 'file:abc'])
  assert.equal(h.requests.at(-1).data.error, 'network')
  assert.equal(h.tabs.size, 0)
})

test('comment failure does not mask a separate file that exhausted its retries', async () => {
  const h = transferHarness({ failComments: true, failImage: true })
  await h.takeImportStep()
  assert.equal(h.requests.at(-1).data.error, 'network')
  assert.deepEqual(plain(h.requests.at(-1).data.failures), {
    'image:abc': 'transfer',
  })
})

test('an explicit long crawl interval renews the lease without shortening the delay', async () => {
  const spans = []
  const { waitInterval } = loader(
    {},
    {
      setTimeout(fn, ms) {
        spans.push(ms)
        queueMicrotask(fn)
      },
    },
  )('manager/Pages')
  let ticks = 0
  await waitInterval(91000, async () => {
    ticks++
  })
  assert.equal(ticks, 6)
  assert.equal(Math.max(...spans), 15000)
  assert.equal(
    spans.reduce((a, b) => a + b),
    91000,
  )
})
