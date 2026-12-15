import { API } from '../API'
import {
  AutoCreatorProfile,
  AutoPendingPost,
  matchesAutoFee,
} from './AutoTypes'

import { pageList, pagePosts } from '../manager/Pages'
import { classify } from '../manager/Protocol'

async function findNewPosts(
  profile: AutoCreatorProfile,
  until: number,
  delayMs: number,
) {
  const pages = await pageList(profile.creatorId)
  const result: AutoPendingPost[] = []
  const seen = new Set<string>()
  for (let page = 0; page < pages.length; page++) {
    const posts = await pagePosts(pages, page, delayMs)
    for (const post of posts) {
      const published = Date.parse(post.publishedDatetime)
      if (!Number.isFinite(published)) {
        throw new Error('FANBOX returned an invalid post date')
      }
      if (
        !seen.has(post.id) && published > profile.since &&
        published <= until &&
        matchesAutoFee(profile, post.feeRequired)
      ) {
        seen.add(post.id)
        result.push({
          creatorId: profile.creatorId,
          postId: post.id,
          fee: post.feeRequired,
        })
      }
    }
    if (
      posts.length > 0 &&
      posts.every((post) => Date.parse(post.publishedDatetime) <= profile.since)
    ) {
      break
    }
  }
  return result
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.msg !== 'auto_scan') return
  if (
    !message.profile ||
    typeof message.profile.creatorId !== 'string' ||
    typeof message.profile.since !== 'number' ||
    typeof message.until !== 'number'
  ) {
    sendResponse({ error: 'Invalid automatic scan request' })
    return
  }
  void findNewPosts(message.profile, message.until, message.delayMs)
    .then((posts) => sendResponse({ posts }))
    .catch((error) =>
      sendResponse({
        error: classify(error),
      }),
    )
  return true
})
