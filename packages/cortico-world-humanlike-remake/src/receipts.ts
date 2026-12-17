/**
 * 回执账本：同一会话里的同一 operationId 只执行一次，重复调用返回同一回执。
 * 键含会话：不同会话复用同一 operationId 不互相占位。
 * 文件读不了/有损坏记录时拒绝执行（无法确认是否重复），而不是当作空账本。
 */
import { readJsonFile, writeJsonFile } from './io.ts';
import { isRecord } from './util.ts';

const RECEIPT_LIMIT = 500;

export interface Receipt {
  readonly sessionId: string;
  readonly operationId: string;
  readonly dedupeKey: string;
  readonly createdAt: string;
  readonly packId: string;
  readonly packVersion: string;
  readonly moduleId: string;
  readonly toolId: string;
  readonly text: string;
}

interface ReceiptFile {
  version: 1;
  receipts: Receipt[];
}

const receiptKey = (sessionId: string, operationId: string): string => `${sessionId}\u0000${operationId}`;

export class ReceiptStore {
  private readonly path: string;
  private entries = new Map<string, Receipt>();
  private loaded = false;
  private loadError: string | undefined;

  constructor(receiptsPath: string) {
    this.path = receiptsPath;
  }

  /** 加载一次；读不了时返回原因，调用方必须据此拒绝执行。 */
  error(): string | undefined {
    this.load();
    return this.loadError;
  }

  count(): number {
    this.load();
    return this.entries.size;
  }

  get(sessionId: string, operationId: string): Receipt | undefined {
    this.load();
    return this.entries.get(receiptKey(sessionId, operationId));
  }

  put(receipt: Receipt): void {
    this.load();
    if (this.loadError !== undefined) throw new Error(this.loadError);
    this.entries.set(receiptKey(receipt.sessionId, receipt.operationId), receipt);
    const all = [...this.entries.values()].slice(-RECEIPT_LIMIT);
    this.entries = new Map(all.map((item) => [receiptKey(item.sessionId, item.operationId), item] as const));
    const body: ReceiptFile = { version: 1, receipts: all };
    writeJsonFile(this.path, body);
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const read = readJsonFile(this.path);
    if (!read.ok) {
      if (!read.missing) this.loadError = `回执账本不可读：${read.reason}`;
      return;
    }
    const list = isRecord(read.value) ? read.value['receipts'] : undefined;
    if (!Array.isArray(list)) {
      this.loadError = '回执账本不是合法设置文件：receipts 必须是数组';
      return;
    }
    const next = new Map<string, Receipt>();
    for (const item of list) {
      if (
        !isRecord(item) ||
        typeof item['sessionId'] !== 'string' ||
        typeof item['operationId'] !== 'string' ||
        typeof item['dedupeKey'] !== 'string' ||
        typeof item['text'] !== 'string'
      ) {
        this.loadError = '回执账本里有损坏的记录，拒绝执行（无法确认是否重复）';
        return;
      }
      const receipt = item as unknown as Receipt;
      next.set(receiptKey(receipt.sessionId, receipt.operationId), receipt);
    }
    this.entries = next;
  }
}
