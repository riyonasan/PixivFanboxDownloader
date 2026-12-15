export async function request<T>(msg: string, values: object): Promise<T> {
  const response = await chrome.runtime.sendMessage({ msg, ...values })
  if (!response?.result)
    throw new Error(response?.error || 'ミニPCからの応答を確認できませんでした')
  return response.result
}
export function command<T>(verb: string, body: object = {}) {
  return request<T>('manager_command', { verb, body })
}
export function id() {
  return crypto.randomUUID().replace(/-/g, '')
}
export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
  className = '',
) {
  const el = document.createElement(tag)
  el.className = className
  el.textContent = text
  return el
}

export function button(text: string, run: () => void, primary = false) {
  const el = element('button', text, primary ? 'primary' : '')
  el.type = 'button'
  el.onclick = run
  return el
}

export function article(url: string, post: string) {
  const el = element('a', '記事 ' + post)
  if (/^https:\/\/www\.fanbox\.cc\/@[A-Za-z0-9_-]+\/posts\/\d+$/.test(url))
    el.href = url
  el.target = '_blank'
  el.rel = 'noopener noreferrer'
  return el
}

export class View {
  constructor(protected readonly root: ShadowRoot) {}
  el<T extends HTMLElement = HTMLElement>(name: string) {
    return this.root.getElementById(name) as T
  }
  input(name: string) {
    return this.el<HTMLInputElement>(name)
  }
  hide(name: string, hidden: boolean) {
    this.el(name).hidden = hidden
  }
  disable(name: string, disabled: boolean) {
    this.el<HTMLButtonElement>(name).disabled = disabled
  }
  text(name: string, value: string) {
    this.el(name).textContent = value
  }
}
