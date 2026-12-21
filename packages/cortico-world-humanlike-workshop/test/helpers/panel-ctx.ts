/**
 * 浏览器面板的测试桩：不引入 DOM 依赖，只用普通对象实现 webui/client.js 用到的那几个
 * WebUi 原语（sheet / rowbar / msgline / h / button / checkbox / input / field /
 * copyButton / pill / placeholder / disable）与 ctx.interval / ctx.invoke。
 *
 * 测试通过 checkboxes、intervals 与 invocations 观察面板做了什么；节点树可用 text
 * 或 find / findAll 断言。
 */

let counter = 0;

export class FakeElement {
  readonly tag: string;
  readonly children: FakeElement[] = [];
  readonly key = ++counter;
  className = '';
  textContent = '';
  disabled = false;
  label = '';
  value = '';
  type = '';
  placeholder = '';
  onClick: (() => unknown) | undefined;
  onInput: ((value: string) => void) | undefined;
  onChange: ((value: string) => void) | undefined;
  readonly attributes: Record<string, string> = {};

  constructor(tag: string) {
    this.tag = tag;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value);
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name]! : null;
  }

  get classList(): { add(name: string): void; remove(name: string): void } {
    const classes = (): string[] => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (name: string) => {
        if (!classes().includes(name)) this.className = [...classes(), name].join(' ');
      },
      remove: (name: string) => {
        this.className = classes()
          .filter((item) => item !== name)
          .join(' ');
      },
    };
  }

  append(...items: unknown[]): void {
    for (const item of items) {
      if (item === null || item === undefined) continue;
      if (item instanceof FakeElement) this.children.push(item);
      else {
        const text = new FakeElement('#text');
        text.textContent = String(item);
        this.children.push(text);
      }
    }
  }

  replaceChildren(...items: unknown[]): void {
    this.children.length = 0;
    this.append(...items);
  }

  /** 自身与后代的可见文本。 */
  get text(): string {
    return this.textContent + this.children.map((child) => child.text).join('');
  }

  find(predicate: (element: FakeElement) => boolean): FakeElement | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find(predicate);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  findAll(predicate: (element: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    if (predicate(this)) out.push(this);
    for (const child of this.children) child.findAll(predicate, out);
    return out;
  }
}

export interface FakeCheckbox {
  readonly el: FakeElement;
  readonly input: FakeElement;
  readonly checked: boolean;
  setChecked(checked: boolean): void;
}

export interface FakeInterval {
  readonly fn: () => void;
  readonly ms: number;
  disposed: boolean;
}

export interface FakeInvocation {
  readonly method: string;
  readonly args: unknown[] | undefined;
}

export interface PanelContextOptions {
  readonly invoke?: (method: string, args: unknown[] | undefined) => unknown;
}

export function makePanelContext(options: PanelContextOptions = {}) {
  const root = new FakeElement('root');
  const checkboxes: FakeCheckbox[] = [];
  const intervals: FakeInterval[] = [];
  const invocations: FakeInvocation[] = [];
  const memoStore = new Map<string, unknown>();
  const guards: Array<() => string | null> = [];

  const h = (tag: string, cls?: string | null, text?: string | null): FakeElement => {
    const element = new FakeElement(tag);
    if (cls !== null && cls !== undefined) element.className = cls;
    if (text !== null && text !== undefined) element.textContent = text;
    return element;
  };

  const button = (label: string, opts: { onClick?: () => unknown } = {}): FakeElement => {
    const element = h('button');
    element.label = label;
    element.onClick = opts.onClick;
    return element;
  };

  const ui = {
    h,
    sheet: (opts: { title: string; desc?: string }) => {
      const el = h('div', 'sheet');
      const title = h('h3', null, opts.title);
      const body = h('div', 'sheet-body');
      el.append(title, body);
      return { el, body, note: h('div'), desc: opts.desc === undefined ? null : h('div', null, opts.desc) };
    },
    rowbar: () => h('div', 'rowbar'),
    // 与宿主 msgline(doc, text, bad) 一致：带文案时就要渲染出来。
    msgline: (text?: string, bad?: boolean) => h('div', bad === true ? 'msgline bad' : 'msgline', text ?? ''),
    button,
    copyButton: (text: string | (() => string)) => {
      const element = h('button', null, '复制');
      element.onClick = () => (typeof text === 'function' ? text() : text);
      return element;
    },
    pill: (text: string, tone?: string) => h('span', `pill ${tone ?? ''}`.trim(), text),
    placeholder: (text: string) => h('div', 'placeholder', text),
    input: (
      opts: {
        value?: string;
        type?: string;
        placeholder?: string;
        onInput?: (value: string) => void;
      } = {},
    ) => {
      const element = h('input');
      element.value = opts.value ?? '';
      element.type = opts.type ?? 'text';
      element.placeholder = opts.placeholder ?? '';
      element.onInput = opts.onInput;
      return element;
    },
    select: (
      opts: {
        value?: string;
        options?: readonly (string | { value: string; label?: string })[];
        onChange?: (value: string) => void;
        onInput?: (value: string) => void;
      } = {},
    ) => {
      const element = h('select');
      element.value = opts.value ?? '';
      element.onChange = opts.onChange;
      element.onInput = opts.onInput;
      for (const option of opts.options ?? []) {
        const item = typeof option === 'string' ? { value: option, label: option } : option;
        const node = h('option', null, item.label ?? item.value);
        node.value = item.value;
        element.append(node);
      }
      return element;
    },
    textarea: (
      opts: { value?: string; rows?: number; onInput?: (value: string) => void } = {},
    ) => {
      const element = h('textarea');
      element.value = opts.value ?? '';
      element.onInput = opts.onInput;
      return element;
    },
    field: (label: string, control: FakeElement) => {
      const element = h('label');
      element.append(h('span', null, label), control);
      return element;
    },
    checkbox: (
      label: string,
      opts: { checked?: boolean; onChange?: (checked: boolean) => void } = {},
    ): FakeCheckbox => {
      let checked = opts.checked ?? false;
      const el = h('label', 'check');
      const input = h('input');
      el.append(input, h('span', null, label));
      const handle: FakeCheckbox = {
        el,
        input,
        get checked() {
          return checked;
        },
        setChecked(value: boolean) {
          checked = value;
        },
      };
      // 面板的 onChange 只在用户拨动时触发；setChecked 不触发（与宿主一致）。
      input.onChange = () => {
        checked = !checked;
        opts.onChange?.(checked);
      };
      checkboxes.push(handle);
      return handle;
    },
    disable: (...elements: Array<{ disabled: boolean } | null | undefined>) => {
      const previous = elements.map((element) => element?.disabled);
      for (const element of elements) if (element !== null && element !== undefined) element.disabled = true;
      return {
        dispose: () => {
          elements.forEach((element, index) => {
            if (element !== null && element !== undefined) element.disabled = previous[index] ?? false;
          });
        },
      };
    },
  };

  const ctx = {
    root,
    ui,
    invoke: (method: string, args?: unknown[]) => {
      invocations.push({ method, args });
      return Promise.resolve(options.invoke?.(method, args));
    },
    interval: (fn: () => void, ms: number): { dispose(): void } => {
      const record: FakeInterval = { fn, ms, disposed: false };
      intervals.push(record);
      return {
        dispose: () => {
          record.disposed = true;
        },
      };
    },
    // 面板局部存储：与宿主一样按 page:panel 隔离的键值；测试用 memoStore 观察。
    memo: {
      get<T>(key: string, fallback: T): T {
        return memoStore.has(key) ? (memoStore.get(key) as T) : fallback;
      },
      set(key: string, value: unknown): void {
        memoStore.set(key, value);
      },
    },
    // 离开拦截：测试可读取已登记的守卫并调用它，看有未保存改动时是否提示。
    guardLeave: (fn: () => string | null): { dispose(): void } => {
      guards.push(fn);
      return {
        dispose: () => {
          const index = guards.indexOf(fn);
          if (index >= 0) guards.splice(index, 1);
        },
      };
    },
  };

  return { ...ctx, checkboxes, intervals, invocations, memoStore, guards };
}

/** 让挂载时 `void load()` 这类没有返回的异步链跑完。 */
export async function flush(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
