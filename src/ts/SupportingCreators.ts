// Accept legacy and current plan.listSupporting responses (upstream 4a51913).
export function getSupportingCreators(body: unknown) {
  const root = body as {
    supportingPlans?: unknown
    plans?: unknown
  } | null
  const entries = Array.isArray(body)
    ? body
    : Array.isArray(root?.supportingPlans)
      ? root.supportingPlans
      : Array.isArray(root?.plans)
        ? root.plans
        : null
  if (!entries) throw new Error('支援中の一覧の形式を読み取れませんでした')

  const creators: { creatorId: string; name: string }[] = []
  for (const entry of entries) {
    const plans = Array.isArray(entry?.plans) ? entry.plans : [entry]
    for (const plan of plans) {
      if (typeof plan?.creatorId !== 'string') continue
      creators.push({
        creatorId: plan.creatorId,
        name: plan.user?.name || entry?.user?.name || plan.creatorId,
      })
    }
  }
  if (entries.length > 0 && creators.length === 0) {
    throw new Error('支援中のクリエイター情報を読み取れませんでした')
  }
  return [...new Map(creators.map((c) => [c.creatorId, c])).values()]
}
