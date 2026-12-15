import type { Result } from '../StoreType'
import type { SpoolFile } from './SpoolClient'

// Preview, automatic acquisition and explicit imports share the same receipt key.
export function spoolFile(
  result: Result,
  path: string,
  url: string,
): SpoolFile {
  const generated = 'text' in result
  // A PNG attachment is still a file; keep the same identity as the proof intake.
  const image =
    !generated &&
    (result.index === 0 ||
      new URL(result.url).pathname.includes('/images/post/'))
  const fileId = generated
    ? `file:text-${result.ext}`
    : `${image ? 'image' : 'file'}:${result.index === 0 ? 'cover' : result.fileID}`
  return {
    postId: result.postId,
    fileId,
    fileName: generated
      ? `text.${result.ext}`
      : image
        ? `${result.postId}-${result.index === 0 ? 'cover' : result.fileID}.${result.ext}`
        : `${result.name}.${result.ext}`,
    expectedSize: result.size,
    url,
    registration: {
      fileName: path,
      website: `https://www.fanbox.cc/@${encodeURIComponent(result.createID)}/posts/${encodeURIComponent(result.postId)}`,
      tags: result.tags ? result.tags.split(',').filter(Boolean) : [],
      ...(image ? { imageIndex: result.index } : {}),
      ...(image && result.quality ? { quality: result.quality } : {}),
    },
  }
}
