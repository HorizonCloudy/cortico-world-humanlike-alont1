/**
 * 当轮附注队列的状态机：代数（epoch）+ 在途标记（pending）。
 *
 * - 断开/重挂时代数递增：队列里还没渲染的旧项一律渲染成 null，不重复投递。
 * - pushDeferred 抛错时只记日志并清掉在途标记，不覆盖 render 的返回值，也不把 pending 卡死；
 *   下一次 arm（refresh 或 start）可以重新排队。
 * - 宿主还会静默丢弃延迟项（隐藏 World、租约已失效）：连续几次 arm 都没渲染就当成丢了，
 *   作废那一项再排一条，否则 pending 会永久卡住。
 * - 渲染失败同样只记日志并返回 null；成功与否都在 finally 里续挂下一条。
 */
import type { WorldHost } from 'cortico/core/types.ts';
import { TURN_NOTE_TAGS, TURN_NOTE_TYPE } from './turn.ts';
import { messageOf } from './util.ts';

/** 连续补挂几次还没渲染就当成被宿主丢弃：约等于三个刷新周期。 */
const NOTE_STALL_LIMIT = 3;

export class TurnNotePump {
  private epoch = 0;
  private pending = false;
  private stalled = 0;

  constructor(private readonly render: (host: WorldHost) => string | null) {}

  /** 挂下一条附注；已有在途项时什么都不做。 */
  arm(host: WorldHost): void {
    if (this.pending) {
      this.stalled += 1;
      if (this.stalled < NOTE_STALL_LIMIT) return;
      // 迟迟不渲染：当成已被丢弃。作废它再排一条（旧项按代数渲染成 null，不会重复投递）。
      this.epoch += 1;
      this.pending = false;
    }
    this.stalled = 0;
    const ticket = ++this.epoch;
    this.pending = true;
    try {
      host.pushDeferred(
        {
          type: TURN_NOTE_TYPE,
          origin: 'internal',
          tags: TURN_NOTE_TAGS,
          render: () => {
            // 代数已变：这是断开/重挂前的旧项，不渲染、也不碰新项的 pending。
            if (ticket !== this.epoch) return null;
            this.pending = false;
            this.stalled = 0;
            try {
              return this.render(host);
            } catch (error) {
              host.log.warn(`人味·重制：当轮附注渲染失败：${messageOf(error)}`);
              return null;
            } finally {
              // 只在这条仍是当前代数时续挂；断开后不再往旧宿主排队。
              if (ticket === this.epoch) this.arm(host);
            }
          },
        },
        { trigger: 'piggyback' },
      );
    } catch (error) {
      this.pending = false;
      host.log.warn(`人味·重制：当轮附注入队失败，下一轮再试：${messageOf(error)}`);
    }
  }

  /** 断开宿主：旧队列项全部作废。 */
  detach(): void {
    this.epoch += 1;
    this.pending = false;
    this.stalled = 0;
  }
}
