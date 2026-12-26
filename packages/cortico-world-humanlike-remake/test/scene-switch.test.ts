import assert from 'node:assert/strict';
import test from 'node:test';
import { corpusHarness } from './helpers/corpus-pack.ts';
import { emotionHarness } from './helpers/emotion-pack.ts';
import { familyAsk, type PackHarness } from './helpers/pack-harness.ts';
import { socialHarness } from './helpers/social-pack.ts';

const cases = [
  ['social', socialHarness, 'social_profile', '社交印象：你从聊天里'],
  ['emotion', emotionHarness, 'emotion_now', '此刻的情绪：'],
  ['corpus', corpusHarness, 'corpus_stats', '语料：你有一份用户导入的本地语料库'],
] as const;

const askIn = (h: PackHarness, senderKey: string): Promise<string | null> =>
  familyAsk(h, '今天种花吗？', { senderKey, sessionKey: 'main', sender: 'u-a' });

for (const [name, harness, alternate, marker] of cases) {
  for (const scene of ['private', 'group'] as const) {
    test(`附注场景：${name} 设为 ${scene}，同一会话切换位置时按最后来信裁剪静态正文`, async (t) => {
      const h = await harness(t, { panel: { [`${name}.scene`]: scene }, scopes: ['main'] });
      const group = (await askIn(h, 'group:club')) ?? '';
      const priv = (await askIn(h, 'private:u-a')) ?? '';
      assert.equal(group.includes(marker), scene === 'group', '群聊');
      assert.equal(priv.includes(marker), scene === 'private', '由群聊切回私聊');
    });
  }

  for (const tool of [`${name}_recall`, alternate]) {
    test(`附注场景：${name} 仅授权 ${tool} 时，quiet 仍收起整段静态正文`, async (t) => {
      const h = await harness(t, {
        scopes: ['main'], tools: [tool], panel: { [`${name}.scene`]: 'quiet' },
      });
      assert.equal(await askIn(h, 'private:u-a'), null);
      assert.equal(await askIn(h, 'group:club'), null);
    });
  }
}
