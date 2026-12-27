// 单会话中的不同来信。只用 WorldHost.pushEvent，不改宿主和壳的代码。
import { networkInterfaces } from 'node:os'

const id = 'humanlike-scope-probe'
const sources = {
  a: ['private:member-a', 'member-a', '今天种花吗？'],
  b: ['private:member-b', 'member-b', '还有些花吗？'],
  work: ['private:member-a', 'member-a', '请检查这个单元测试。'],
  group: ['group:club', 'member-a', '大家周末去种花？'],
  peer: ['group:other', 'member-b', '今天来了几个人？'],
}

export default {
  id, label: '隔离来信', defaults: () => ({ enabled: false }),
  describe: { tools: [], events: [{ type: id + '.message', description: { zh: '测试来信', en: 'Test message' }, trigger: 'flush' }] },
  create() {
    let host
    return {
      id, tools: () => [], envPromptVars: () => null,
      async start(value) {
        if (process.env.CORTICO_COMPANION_DATA !== '/lab/profile' || Object.keys(networkInterfaces()).some(key => key !== 'lo')) {
          throw Error('只允许在隔离验收环境中启用')
        }
        host = value
      },
      async stop() { host = undefined },
      webUi: () => ({
        panels: [{ id: 'test', title: '验收' }],
        async invoke(panel, method, [source, tag]) {
          if (!host || panel !== 'test') throw Error('未启用测试面板')
          if (method === 'samples') {
            for (const subject of ['种花', '看书']) {
              await host.pushEvent({
                type: id + '.message', ts: new Date().toISOString(), source: id, origin: 'external',
                text: `总的来说，${subject}很有趣。值得注意的是，先准备好。总而言之，希望对你有帮助！`,
                senderKey: 'test-bot', meta: { direction: 'outbound', conv: { kind: 'private', id: 'member-a' } },
              }, { trigger: 'piggyback' })
            }
            return true
          }
          if (method !== 'send' || !Object.hasOwn(sources, source)) throw Error('未知测试')
          const [senderKey, senderId, text] = sources[source]
          await host.pushEvent({
            type: id + '.message', ts: new Date().toISOString(), source: id, origin: 'external',
            text: text + tag, senderKey, meta: { sessionId: 'main', senderId },
          }, { trigger: 'flush' })
          return true
        },
      }),
    }
  },
}
