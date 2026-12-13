/**
 * QQ 的会话地址用于路由，只有消息的结构化发言人字段才能把群聊记到个人。
 * undefined 表示其他平台，空数组表示 QQ 消息没有可核验的个人归属。
 * 调用方先检查外层事件是否为可用的入站消息。这里不读 text、昵称或 @。
 */
type Meta = Record<string, unknown>
type Input = { source?: unknown; type?: unknown; senderKey?: unknown; meta?: Meta }
export interface QQMessage {
  account: string
  room: string
  messageId?: string
  atMe: boolean
}

function record(value: unknown): value is Meta {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function qqId(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  return typeof value === 'string' && /^[1-9]\d{0,21}$/.test(value) ? value : undefined
}
function messageId(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value !== 0 ? String(value) : undefined
  return typeof value === 'string' && /^-?[1-9]\d{0,21}$/.test(value) ? value : undefined
}
const ADDRESS = /^(?:group|private):[1-9]\d{0,21}$/
function address(conv: unknown): string | undefined {
  if (typeof conv === 'string' && ADDRESS.test(conv)) return conv
  if (!record(conv) || (conv.kind !== 'private' && conv.kind !== 'group')) return
  const id = qqId(conv.id)
  if (!id) return
  const key = conv.kind + ':' + id
  if (conv.address != null && conv.address !== key) return
  return key
}

function matches(meta: Meta, room: string): boolean {
  if (meta.channel != null && meta.channel !== 'qq') return false
  if (meta.direction != null && meta.direction !== 'inbound') return false
  if (meta.self === true || meta.isSelf === true || meta.bot === true || meta.fromSelf === true) return false
  if (
    meta.materialKind ||
    meta.sourceEvent ||
    meta.notice_type ||
    meta.noticeType ||
    meta.pokeFrom != null ||
    meta.backfill === true ||
    meta.history === true ||
    meta.replay === true ||
    meta.ephemeral === true ||
    meta.contextDelivery === 'archive-only'
  )
    return false
  if (meta.type != null && meta.type !== 'message' && meta.type !== 'qq.message') return false
  if (meta.conv != null && address(meta.conv) !== room) return false
  if (
    meta.group_id != null &&
    meta.group_id !== 0 &&
    meta.group_id !== '0' &&
    'group:' + qqId(meta.group_id) !== room
  )
    return false
  if ((meta.message_type === 1 || meta.message_type === '1') && !room.startsWith('group:')) return false
  if ((meta.message_type === 0 || meta.message_type === '0') && !room.startsWith('private:')) return false
  if (
    meta.message_type != null &&
    (meta.message_type === 'group' || meta.message_type === 'private') &&
    !room.startsWith(meta.message_type + ':')
  )
    return false
  return true
}

/** QQ Final 使用 user 和 senderPrivate，Better 使用 user，内置 QQ 使用 user_id。 */
function sender(meta: Meta, fallback?: string): string | undefined {
  const fields = [meta.user_id, meta.senderId, meta.userId, meta.sender_id, fallback]
  if (record(meta.user)) fields.push(meta.user.id, meta.user.user_id)
  else fields.push(meta.user)
  if (record(meta.sender)) fields.push(meta.sender.user_id, meta.sender.id)
  if (meta.senderPrivate != null) {
    if (typeof meta.senderPrivate !== 'string' || !meta.senderPrivate.startsWith('private:')) return
    fields.push(meta.senderPrivate.slice(8))
  }
  const ids = fields.filter((value) => value != null).map(qqId)
  const id = ids[0]
  if (!id || ids.some((value) => value !== id) || [meta.self_id, meta.selfId].some((v) => qqId(v) === id))
    return
  return id
}

function official(key: string, meta: Meta): QQMessage[] {
  const target = meta.target
  const id = record(meta.sender) ? meta.sender.openid : undefined
  if (typeof id !== 'string' || !id || id.length > 128 || /[\s:]/.test(id)) return []
  if (!record(target) || !['group', 'channel', 'c2c', 'dms'].includes(String(target.kind))) return []
  if (key !== 'qq-official.' + target.kind + ':' + target.id) return []
  return [{ account: id, room: key, atMe: meta.atMe === true || meta.mentioned === true }]
}

export function qqMessages(event: Input): QQMessage[] | undefined {
  const key = typeof event.senderKey === 'string' ? event.senderKey : ''
  const meta = event.meta ?? {}
  if (event.source === 'qq-official' && key.startsWith('qq-official.')) return official(key, meta)
  if (
    !['qq', 'qqbot', 'qq-final', 'qq-better', 'cortico-world-qq-final', 'cortico-world-qq-better'].includes(
      String(event.source),
    ) &&
    event.type !== 'qq.message'
  )
    return
  const raw = qqId(key)
  const route = key.replace(/^(?:qq|qqbot)[.:]/, '')
  const declared = address(meta.conv)
  const room = ADDRESS.test(route)
    ? route
    : raw
      ? (declared ?? 'private:' + raw)
      : !key
        ? declared
        : undefined
  if (!room || !matches(meta, room)) return []
  const group = room.startsWith('group:')
  const fallback = group ? raw : room.slice(8)
  if (!group && raw && raw !== fallback) return []
  const line = (m: Meta, account: string, id: unknown): QQMessage => ({
    account,
    room,
    messageId: messageId(id),
    atMe: m.atMe === true || m.mentioned === true,
  })

  // Final 的唤醒批次也有 messages，但 batch 为 false。通知同处于这个数组。
  if (
    group &&
    (meta.messages != null || meta.batch === true || meta.receiveKind != null || meta.batchCount != null)
  ) {
    if (!Array.isArray(meta.messages) || meta.batchCount === 0 || raw) return []
    if (meta.batchCount != null && (!Number.isSafeInteger(meta.batchCount) || Number(meta.batchCount) < 0))
      return []
    const allowed = Array.isArray(meta.messageIds)
      ? new Set(meta.messageIds.map(messageId).filter(Boolean))
      : null
    const lines: QQMessage[] = []
    const seen = new Map<string, string>()
    const conflicts = new Set<string>()
    for (const m of meta.messages) {
      if (!record(m) || !matches(m, room) || m.messages != null) continue
      const account = sender(m)
      if (!account || qqId(meta.selfId ?? meta.self_id) === account) continue
      const item = line(m, account, m.platformMessageId ?? m.message_id)
      const id = item.messageId
      if (id) {
        if (allowed && !allowed.has(id)) continue
        if (seen.has(id)) {
          if (seen.get(id) !== account) conflicts.add(id)
          continue
        }
        seen.set(id, account)
      } else if (allowed && m.platformMessageId !== '') continue
      lines.push(item)
    }
    const valid = conflicts.size
      ? lines.filter((item) => !item.messageId || !conflicts.has(item.messageId))
      : lines
    if (typeof meta.batchCount === 'number' && valid.length > meta.batchCount) return []
    return valid
  }

  const account = sender(meta, fallback)
  if (!account) return []
  // Better 的私聊聚合只在外层提供账号。子项仅能属于这一个人。
  if (!group && meta.messageTextBasis === 'aggregated-normalized-messages') {
    if (!Array.isArray(meta.messages) || !meta.messages.length) return []
    const lines: QQMessage[] = []
    for (const m of meta.messages) {
      if (!record(m) || !matches(m, room) || sender(m, account) !== account || typeof m.text !== 'string')
        return []
      lines.push(line(m, account, m.messageId))
    }
    return lines
  }
  return [line(meta, account, meta.platformMessageId ?? meta.message_id)]
}
