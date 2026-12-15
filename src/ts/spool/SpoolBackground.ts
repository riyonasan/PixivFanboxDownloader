import { coolDown } from '../manager/Collector'
import { ProofFile, SpoolFile, SpoolAuthError, saveProofFile, saveSpoolFile } from './SpoolClient'
import { localSpoolConfig, spoolRequest, acquisitionKeys, notifySpoolAuthentication } from './SpoolRuntime'
import { AutoCreatorProfile } from '../auto/AutoTypes'
import { totalDownload } from '../TotalDownload'

let sync: Promise<unknown> = Promise.resolve()
async function syncAuthor(id: string) {
  const job = await spoolRequest('/v1/import/dashboard', { id }, true)
  if (job.spec.watch === 'keep' || !job.confirmed) return
  const remote = await spoolRequest('/v1/config', undefined, true)
  const latest = remote.value.profiles.find((p: AutoCreatorProfile) => p.creatorId === job.creator)
  const { autoCreatorProfiles } = await chrome.storage.local.get('autoCreatorProfiles')
  const list = (autoCreatorProfiles || []) as AutoCreatorProfile[]
  const i = list.findIndex(p => p.creatorId === job.creator)
  if (latest) {
    const rule = remote.rules[job.creator]
    const profile = { ...latest, since: list[i]?.since ?? rule?.since ?? job.confirmed, kinds: rule?.kinds }
    if (i < 0) list.push(profile)
    else list[i] = profile
  } else if (i >= 0) list.splice(i, 1)
  await chrome.storage.local.set({ autoCreatorProfiles: list })
}

async function command(verb: string, body: Record<string, unknown>) {
  const manager = (await localSpoolConfig()).role === 'manager'
  if (verb === 'role') return { manager, version: chrome.runtime.getManifest().version }
  if (!manager) throw new Error('管理用の拡張で開いてください')
  if (verb === 'check' && typeof body?.receipt === 'string' && /^[a-f0-9]{64}$/.test(body.receipt)) {
    return spoolRequest('/v1/held/' + body.receipt + '/check', {}, true)
  }
  if (!['dashboard','preview','action','issues'].includes(verb)) throw new Error('操作を確認してください')
  const result = await spoolRequest('/v1/import/' + verb, body, true)
  if (verb === 'action' && body.action === 'confirm') {
    sync = sync.catch(() => {}).then(() => syncAuthor(result.id))
    try {
      await sync
    } catch {
      return { ...result, localPending: true }
    }
  }
  return result
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!['manager_command', 'spool_proof_save', 'spool_proof_options', 'spool_save', 'spool_apply', 'spool_status', 'spool_resubmit'].includes(message?.msg)) return false
  let source: URL
  try {
    source = new URL(sender.url || '')
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || sender.tab?.id === undefined ||
        source.protocol !== 'https:' ||
        !(source.hostname === 'fanbox.cc' || source.hostname.endsWith('.fanbox.cc'))) return false
  } catch { return false }
  if (message.msg === 'manager_command') {
    void command(message.verb, message.body).then(result => sendResponse({ result }))
      .catch(error => sendResponse({ error: error instanceof Error && /^[ぁ-んァ-ン一-龠]/.test(error.message)
        ? error.message : 'ミニPCから応答を確認できません。再送前に依頼履歴を確認してください。' }))
    return true
  }
  if (message.msg === 'spool_proof_options') {
    void chrome.runtime.openOptionsPage()
    return false
  }
  if (['spool_apply','spool_status','spool_resubmit'].includes(message.msg)) {
    const action = async () => {
      if (message.msg === 'spool_status') return spoolRequest('/v1/status', undefined, true)
      if (message.msg === 'spool_resubmit') {
        if (!/^[a-f0-9]{64}$/.test(message.receiptId) || message.confirmNotRegistered !== true) throw new Error('登録されていないことの確認が必要です')
        return spoolRequest(`/v1/held/${message.receiptId}/resubmit`, { confirmNotRegistered: true }, true)
      }
      const stored = await chrome.storage.local.get(['fanboxSetting','autoCreatorProfiles'])
      const localSettings = (stored.fanboxSetting || {}) as Record<string, unknown>
      const settings: Record<string, unknown> = {}
      for (const key of acquisitionKeys) if (key in localSettings) settings[key] = localSettings[key]
      const profiles = ((stored.autoCreatorProfiles || []) as AutoCreatorProfile[]).map(({ creatorId,name,free,pay,minFee,maxFee }) => ({ creatorId,name,free,pay,minFee,maxFee }))
      if (message.confirmAll !== true || (message.expected !== null && typeof message.expected !== 'string'))
        throw new Error('一括反映の確認が必要です')
      const applied = await spoolRequest('/v1/config', { expected: message.expected, value: { settings, profiles } }, true)
      const readback = await spoolRequest('/v1/config', undefined, true)
      if (!applied.revision || applied.revision !== readback.revision) throw new Error('設定の読み戻しが一致しません。もう一度確認してください')
      return readback
    }
    void action().then(result => sendResponse({ result })).catch(() => sendResponse({ error: 'ミニPCとの接続または設定の読み戻しに失敗しました。接続設定と状態を確認してください' }))
    return true
  }
  const file = message.file as ProofFile | undefined
  const postId = /\/posts\/(\d+)(?:\/|$)/.exec(source.pathname)?.[1]
  if (!file || file.postId !== postId) {
    sendResponse({ error: '現在の投稿に属するファイルを選択してください' })
    return false
  }
  const save = async () => {
    if (message.msg !== 'spool_save') return saveProofFile(file)
    if ((await localSpoolConfig()).role !== 'collector' ||
        !(await chrome.storage.local.get('spoolCollectionEnabled')).spoolCollectionEnabled) throw new Error('この専用環境の収集は停止中です')
    if (typeof message.id !== 'string' || !Number.isSafeInteger(message.taskBatch) || typeof message.originalURL !== 'string') throw new Error('保存タスクの情報が不正です')
    const receipt = await saveSpoolFile(file as SpoolFile, async bytes => {
      totalDownload.addDownload(bytes)
      await notifySpoolAuthentication(false)
    })
    await chrome.tabs.sendMessage(sender.tab!.id!, {
      msg: 'downloaded', data: { url: message.originalURL, id: message.id, tabId: sender.tab!.id!,
        uuid: false, size: receipt.size, source: 'spool', taskBatch: message.taskBatch },
    })
    return receipt
  }
  void save()
    .then((receipt) => sendResponse({ receipt }))
    .catch((error: unknown) => {
      if (error instanceof SpoolAuthError) void notifySpoolAuthentication(true)
      if ((error as { issue?: string })?.issue === 'rate') void coolDown().catch(() => {})
      sendResponse({ error: error instanceof Error ? error.message : '保存に失敗しました' })
    })
  return true
})
