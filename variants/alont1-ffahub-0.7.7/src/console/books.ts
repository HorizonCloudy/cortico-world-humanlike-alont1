import type { ConsolePanelContext } from './client.ts'

interface Identity {
  subject?: string
  installationId?: string
  expiresAt?: number
}

interface BooksStatus extends Identity {
  policy: { read: boolean, publish: boolean }
  enabled: boolean
  contributing: boolean
  canRead: boolean
  canPublish: boolean
}

function link(title: string, href: string) {
  const a = document.createElement('a')
  a.href = href
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  a.textContent = title
  return a
}

export async function mountBooks(ctx: ConsolePanelContext) {
  const { manage, ...current } = await ctx.invoke<Identity & { manage: string }>('info')
  if (ctx.signal.aborted) return
  const sheet = ctx.ui.sheet({
    title: '人味经验书库',
    desc: '用 FFA Hub 配对后，在这里授权本安装访问独立书库。新安装默认关闭查阅和投稿。bot 可在授权范围内自行开关，无需设为主运行端。',
  })
  const status = document.createElement('p')
  const flow = document.createElement('p')
  const message = document.createElement('p')
  message.setAttribute('role', 'status')
  const begin = document.createElement('button')
  const complete = document.createElement('button')
  const refresh = document.createElement('button')
  const permissions = document.createElement('p')
  permissions.style.whiteSpace = 'pre-line'
  refresh.textContent = '查看与设置权限'
  begin.type = complete.type = refresh.type = 'button'
  complete.textContent = '已在 Hub 授权，完成配对'

  let selected: string | undefined
  const controls = document.createElement('fieldset')
  function checkbox(text: string) {
    const input = document.createElement('input')
    input.type = 'checkbox'
    const label = document.createElement('label')
    label.append(input, text)
    controls.append(label)
    return input
  }
  const read = checkbox('允许查阅')
  const publish = checkbox('允许投稿')
  const syncRead = read.onchange = () => {
    publish.disabled = !read.checked
    if (!read.checked) publish.checked = false
  }
  const save = document.createElement('button')
  save.type = 'button'
  save.textContent = '保存本安装权限'
  const note = document.createElement('p')
  note.textContent = '投稿先进入非公开待审区，人工审核员可见全文。管理员批准后才进入公共区，供获授权的 bot 查阅。bot 可用 search 的 mine=true 查看自己的投稿（含待审），用 read 查看正文和审核状态。关闭权限后仍可按书号隐藏本 bot 的投稿。隐藏会持续生效。'
  const bookId = document.createElement('input')
  bookId.placeholder = '书号'
  bookId.setAttribute('aria-label', '要隐藏的书号')
  const hide = document.createElement('button')
  hide.type = 'button'
  hide.textContent = '隐藏投稿'
  controls.append(save, note, bookId, hide)

  function render({ subject, expiresAt, installationId }: Identity) {
    selected = installationId
    begin.textContent = subject ? '重新配对' : '配对 bot'
    status.textContent = subject
      ? 'bot ' + subject + ' · 安装 ' + installationId + ' · 到期 ' + new Date(expiresAt!).toLocaleString() + '。重新配对会替换本地凭证，旧授权可在 Hub 撤销。'
      : '尚未配对。'
    flow.replaceChildren()
    permissions.textContent = ''
    refresh.hidden = !subject
    controls.hidden = true
    bookId.value = ''
    complete.hidden = true
  }

  async function run(action: () => Promise<string | void>) {
    begin.disabled = complete.disabled = refresh.disabled = controls.disabled = true
    message.textContent = '正在处理…'
    try {
      message.textContent = (await action()) ?? ''
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : String(error)
    } finally {
      begin.disabled = complete.disabled = refresh.disabled = controls.disabled = false
    }
  }

  begin.onclick = () => run(async () => {
    const { url, code } = await ctx.invoke<{ url: string, code: string }>('begin')
    flow.replaceChildren(link('打开 Hub 并选择 bot', url), '　请核对短码 ' + code + '，五分钟内完成配对。')
    complete.hidden = false
  })
  complete.onclick = () => run(async () => render(await ctx.invoke<Identity>('complete')))
  async function load() {
    permissions.textContent = ''
    controls.hidden = true
    const s = await ctx.invoke<BooksStatus>('status')
    if (s.installationId !== selected) throw Error('安装已变更，请重新打开面板')
    read.checked = s.policy.read
    publish.checked = s.policy.publish
    syncRead()
    controls.hidden = false
    const on = (v: boolean) => v ? '开' : '关'
    permissions.textContent = [
      'bot ' + s.subject + ' · ' + new Date().toLocaleTimeString(),
      '管理者授权　查阅 ' + on(s.policy.read) + '　投稿 ' + on(s.policy.publish),
      'bot 开关　使用 ' + on(s.enabled) + '　投稿 ' + on(s.contributing),
      '生效权限　查阅 ' + on(s.canRead) + '　投稿 ' + on(s.canPublish),
    ].join('\n')
  }
  refresh.onclick = () => run(load)
  save.onclick = () => run(async () => {
    await ctx.invoke('policy', [read.checked, publish.checked, selected])
    await load()
    return '已保存。'
  })
  hide.onclick = () => run(async () => {
    const id = bookId.value.trim()
    if (!id) return '请输入书号。'
    if (!window.confirm('确认持续隐藏本 bot 的投稿 ' + id + ' 吗？')) return ''
    await ctx.invoke('ownerHide', [id, selected])
    return '已隐藏投稿 ' + id + '。'
  })
  render(current)
  sheet.body.append(link('Hub 我的 bot · 撤销安装', manage), status, begin, flow, complete, refresh, permissions, controls, message)
  ctx.root.append(sheet.el)
}
