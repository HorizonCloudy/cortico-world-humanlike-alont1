/**
 * 人味工坊面板的浏览器端产物（预构建 ESM，无 import、零第三方请求）。
 *
 * 宿主按 package.json 的 cortico.webUiClient 加载本文件，把 default 导出的
 * panels[panelId].mount(ctx) 挂到 World 页。这里只经 ctx.invoke 调工坊的面板 RPC：
 * 不读文件、不拼 HTML（全部 textContent）、不碰 ctx.root 以外的 DOM。
 *
 * 登录边界由 World 侧负责：本文件从不接触 token，也不写浏览器本地存储或 URL。
 * 它只显示账户名、授权链接与一次性设备码，并把用户粘贴的回调地址原样交给 World 解析。
 * 网络请求只发生在 World 进程里，且必须先由用户勾选同意。
 * 登录方式的显示名也由 World 的 state 下发，浏览器不另维护一张 provider 表。
 */

const STATUS = 'status';
const ACCOUNT = 'account';
const EDITOR = 'editor';
const DEVELOPER = 'developer';

/** 各面板共用的状态行与 RPC 包装：不各抄一段。 */
function panelKit(ctx, status) {
  const showError = (error) => {
    status.textContent = String(error);
    status.classList.add('bad');
  };
  const showOk = (text) => {
    status.textContent = text;
    status.classList.remove('bad');
  };
  const call = (method, args) => ctx.invoke(method, args === undefined ? [] : args);
  return { showError, showOk, call };
}

/** 失败回执是 {ok:false, code, reason}：面板显示码与原因，不显示上游原文。 */
function errorText(result) {
  const code = typeof result?.code === 'string' ? result.code : '错误';
  const reason = typeof result?.reason === 'string' ? result.reason : '未知原因';
  return `${code}：${reason}`;
}

function mountStatus(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '状态',
    desc: '启用状态、草稿目录、制作者身份（author）与来源（authorSource）。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const body = ui.h('div');
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => void load() });
  const actions = ui.rowbar();
  actions.append(refresh, status);
  sheet.body.append(actions, body);

  const { showError, showOk, call } = panelKit(ctx, status);

  function render(state) {
    body.replaceChildren();
    const login = state.login ?? {};
    const lines = [
      `World ${state.world} · ${state.enabled ? '已启用' : '未启用'}`,
      `草稿目录：${state.draftsRoot ?? '不可用'}`,
      `制作者身份：${state.author || '（未填写）'}（${state.authorSourceLabel ?? state.authorSource}）`,
      `共享实现：${Array.isArray(state.implementations) ? state.implementations.length : 0} 个`,
      `账户登录：${
        login.account
          ? `已登录 ${login.account}`
          : login.supported
            ? '未登录'
            : `未支持（${login.unavailableReason ?? '未配置'}）`
      }`,
    ];
    if (state.draftsRootError) {
      lines.push(`草稿目录错误：${state.draftsRootError.code} ${state.draftsRootError.reason}`);
    }
    for (const line of lines) body.append(ui.h('div', null, line));
  }

  async function load() {
    try {
      render(await call('state'));
      showOk('已刷新。');
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

function mountAccount(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '账户',
    desc: '登录只给 author 一个可改的默认值：不覆盖手填配置，登出也不清手填值。token 只在 World 内存里用一次，绝不进入浏览器、URL 或本地存储。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const summary = ui.h('div');
  const consent = ui.checkbox(
    '我同意本次登录只连接所选的登录服务（GitHub 或 FFA Hub），不上传包内容、草稿或提示词。',
  );
  const consentRow = ui.rowbar();
  consentRow.append(consent.el);
  const loginBody = ui.h('div');
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => void load() });
  const actions = ui.rowbar();
  actions.append(refresh, status);

  sheet.body.append(actions, summary, consentRow, loginBody);

  const { showError, showOk, call } = panelKit(ctx, status);

  /** 当前这一轮尝试：{provider:'ffa', url} 或 {provider:'github', userCode, verificationUri}。 */
  let attempt = null;
  let login = null;
  let pollHandle = null;
  let pollInFlight = false;

  function stopPoll() {
    if (pollHandle !== null) {
      pollHandle.dispose();
      pollHandle = null;
    }
  }

  /** 结束一轮尝试：停轮询、清显示、复位同意勾选。成功、失败、取消、登出都走这里。 */
  function resetAttempt() {
    stopPoll();
    attempt = null;
    consent.setChecked(false);
  }

  /**
   * 跑一个需要联网的动作：进行中禁用按钮，结束（无论成败）都复位同意勾选。
   * 失败只显示在状态行，不把异常抛给宿主。
   */
  async function attemptAction(button, fn) {
    const release = ctx.ui.disable(button);
    try {
      await fn();
    } catch (error) {
      showError(error);
    } finally {
      consent.setChecked(false);
      release.dispose();
    }
  }

  function renderSummary() {
    summary.replaceChildren();
    if (login === null) {
      summary.append(ui.placeholder('尚未加载。'));
      return;
    }
    summary.append(
      ui.h('div', null, `登录方式：${login.providerLabel} · ${login.enabled ? '已启用' : '未启用'}`),
      ui.h('div', null, `当前账户：${login.account ?? '未登录'}`),
    );
    if (!login.supported) {
      summary.append(ui.pill('未支持', 'off'));
      summary.append(ui.placeholder(`未支持：${login.unavailableReason ?? '未配置'}`));
    }
    if (login.account) {
      const logout = ui.button('登出', {
        variant: 'danger',
        size: 'sm',
        onClick: () =>
          attemptAction(logout, async () => {
            await call('logout');
            resetAttempt();
            renderLogin();
            showOk('已登出；手填的 author 不受影响。');
            await load();
          }),
      });
      summary.append(logout);
    }
  }

  function renderFfa() {
    const start = ui.button('生成 FFA 授权链接', {
      variant: 'primary',
      size: 'sm',
      onClick: () =>
        attemptAction(start, async () => {
          if (!consent.checked) throw new Error('先勾选同意，再开始登录。');
          const result = await call('ffaStart', [true]);
          if (!result.ok) throw new Error(errorText(result));
          attempt = { provider: 'ffa', url: result.url };
          renderLogin();
          showOk('已生成授权链接：在浏览器打开它完成授权，再把跳回的地址粘贴到下面。');
        }),
    });
    const row = ui.rowbar();
    row.append(start);
    loginBody.append(row);
    start.disabled = attempt !== null;
    if (attempt === null || attempt.provider !== 'ffa') return;

    const ffaUrl = attempt.url;
    let callback = '';
    const callbackInput = ui.input({
      value: '',
      placeholder: '粘贴授权后跳回的完整地址（含 code 与 state）',
      onInput: (value) => {
        callback = value;
      },
    });
    const finish = ui.button('完成 FFA 登录', {
      size: 'sm',
      onClick: () =>
        attemptAction(finish, async () => {
          const result = await call('ffaComplete', [callback]);
          if (!result.ok) throw new Error(errorText(result));
          resetAttempt();
          renderLogin();
          showOk(`已登录：${result.account}`);
          await load();
        }),
    });
    loginBody.append(
      ui.h('pre', 'mono', ffaUrl),
      ui.copyButton(() => ffaUrl),
      ui.field('回调地址', callbackInput),
      finish,
    );
  }

  function renderGithub() {
    const start = ui.button('开始 GitHub 设备登录', {
      variant: 'primary',
      size: 'sm',
      onClick: () =>
        attemptAction(start, async () => {
          if (!consent.checked) throw new Error('先勾选同意，再开始登录。');
          const result = await call('githubStart', [true]);
          if (!result.ok) throw new Error(errorText(result));
          attempt = {
            provider: 'github',
            userCode: result.userCode,
            verificationUri: result.verificationUri,
          };
          renderLogin();
          showOk('已取得一次性代码；在 GitHub 验证页输入它。');
          startPoll(result.interval);
        }),
    });
    const row = ui.rowbar();
    row.append(start);
    loginBody.append(row);
    start.disabled = attempt !== null;
    if (attempt === null || attempt.provider !== 'github') return;

    loginBody.append(
      ui.h('div', null, `一次性代码：${attempt.userCode}`),
      ui.h('div', null, `验证页：${attempt.verificationUri}`),
      ui.copyButton(attempt.userCode),
    );
    const cancel = ui.button('取消登录', {
      variant: 'danger',
      size: 'sm',
      onClick: () =>
        attemptAction(cancel, async () => {
          await call('cancel');
          resetAttempt();
          renderLogin();
          showOk('已取消这次登录。');
        }),
    });
    loginBody.append(cancel);
  }

  function renderLogin() {
    loginBody.replaceChildren();
    if (login === null || !login.supported) return;
    if (login.provider === 'ffa') {
      renderFfa();
      return;
    }
    if (login.provider === 'github') {
      renderGithub();
      return;
    }
    loginBody.append(ui.placeholder('未选择登录方式：在设置里把 provider 改成 github 或 ffa。'));
  }

  function startPoll(seconds) {
    stopPoll();
    const every = Math.max(5, Number(seconds) || 5);
    pollHandle = ctx.interval(() => {
      void poll();
    }, every * 1000);
  }

  /** 一次轮询：重叠调用直接忽略（in-flight 守卫），终态统一收尾。 */
  async function poll() {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const result = await call('githubPoll');
      if (result.status === 'authorized') {
        resetAttempt();
        renderLogin();
        showOk(`已登录：${result.account}`);
        await load();
        return;
      }
      if (result.status === 'pending') {
        showOk(result.waitSeconds ? `等待授权…（约 ${result.waitSeconds} 秒）` : '等待授权…');
        return;
      }
      if (result.status === 'slow_down') {
        showOk('GitHub 要求放慢轮询，间隔 +5 秒。');
        startPoll(result.interval);
        return;
      }
      resetAttempt();
      renderLogin();
      showError(result.reason ?? result.status);
      await load();
    } catch (error) {
      resetAttempt();
      renderLogin();
      showError(error);
    } finally {
      pollInFlight = false;
    }
  }

  async function load() {
    try {
      const state = await call('state');
      // null 与 undefined 都当成「没有登录段」，渲染函数只判 null。
      login = state.login ?? null;
      renderSummary();
      renderLogin();
      if (login !== null && login.supported) showOk('账户面板已刷新。');
      else showOk(`未支持：${login?.unavailableReason ?? '未配置'}`);
    } catch (error) {
      showError(error);
    }
  }

  void load();
}


/* ── 表单与节点编辑（#63 / 18a、#64 / 18b）──────────────────────
 *
 * 两种视图共用同一份草稿、同一组未保存改动与同一条保存通道：
 * - 表单视图：按文件分节、按分组排列字段；改动只存在内存里，离开字段后经
 *   面板 RPC 交给共享校验器即时提示；保存前可预览；未覆盖字段只读标明。
 * - 节点视图：条件树 / 状态机 / UI 布局的节点画布；结构动作（加子节点、加状态、
 *   加迁移、删除、上移 / 下移）由共享包预先算成一条改动，这里只渲染与收集意图。
 *   切换视图不丢未保存改动；折叠状态与当前视图只进 ctx.memo，不写进 Playbook。
 * 不 import 共享包或 yaml：YAML 的解析、序列化、节点读写与字段校验全部在 World 进程里。
 */

/** 一次改动的稳定键：文件 + 文档内字段名。 */
function editKey(file, key) {
  return `${file}\u0000${key}`;
}

/** 字段值的短文本：列表用顿号连接，未声明与空列表分开显示。 */
function editorValueText(value) {
  if (value === undefined) return '（未声明）';
  if (Array.isArray(value)) return value.length === 0 ? '（空列表）' : value.join('、');
  return String(value);
}

/** 面板局部存储：不可用时只是不记忆，不抛错、不退回浏览器本地存储。 */
function memoGet(ctx, key, fallback) {
  try {
    return ctx.memo ? ctx.memo.get(key, fallback) : fallback;
  } catch {
    return fallback;
  }
}

function memoSet(ctx, key, value) {
  try {
    ctx.memo?.set(key, value);
  } catch {
    // 存储不可用：这次改动仍然生效，只是不跨导航记忆。
  }
}

/** 节点改动的一行签名：去重用。 */
function nodeEditSignature(edit) {
  return JSON.stringify([edit.file, edit.path, edit.op, edit.from, edit.to, edit.value]);
}

function mountEditor(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '表单与节点编辑',
    desc: '用表单或节点画布改草稿里的 Playbook：两种视图共享同一份草稿与保存通道；改动后由共享校验器即时提示；保存前可预览，未覆盖字段只读标明。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const draftSelect = ui.select({ options: [], onChange: (value) => void open(value) });
  const refresh = ui.button('刷新草稿', { size: 'sm', onClick: () => void loadDrafts() });
  const toolbar = ui.rowbar();
  toolbar.append(draftSelect, refresh, status);

  const viewBar = ui.rowbar();
  const formTab = ui.button('表单视图', { size: 'sm', onClick: () => switchView('form') });
  const nodeTab = ui.button('节点视图', { size: 'sm', onClick: () => switchView('node') });
  viewBar.append(formTab, nodeTab);

  const body = ui.h('div');
  const previewBody = ui.h('div');
  const previewButton = ui.button('预览（不落盘）', { size: 'sm', onClick: () => void preview() });
  const saveButton = ui.button('保存', { variant: 'primary', size: 'sm', onClick: () => void save() });
  const actions = ui.rowbar();
  actions.append(previewButton, saveButton);
  sheet.body.append(toolbar, viewBar, body, actions, previewBody);

  const { showError, showOk, call } = panelKit(ctx, status);

  /** 最近一次 read 回执：{ name, hash, model, nodeModel, ... }。 */
  let current = null;
  /** 表单视图的未保存改动：editKey → FormValue。 */
  let edits = new Map();
  /** 节点视图的未保存改动：按提交顺序排列的 NodeEdit。 */
  let nodeEdits = [];
  /** 最近一次服务端给的节点树（已含待保存改动）。 */
  let nodeModel = null;
  /** 字段级错误：editKey → { code, reason }。 */
  let errors = new Map();
  /** 节点字段错误：节点字段键 → { code, reason }。 */
  let nodeErrors = new Map();
  /** 防抖计时器与每个字段的代数（丢弃过期回执）。 */
  let timers = new Map();
  let generations = new Map();
  let nodeTimers = new Map();
  let nodeGenerations = new Map();
  let loadSequence = 0;
  let nodeSequence = 0;
  /** 当前视图：'form' | 'node'；只记在 ctx.memo，不进 Playbook。 */
  let view = memoGet(ctx, 'editor.view', 'form') === 'node' ? 'node' : 'form';

  const pendingCount = () => edits.size + nodeEdits.length;

  // 离开拦截：有未保存改动时先提示（宿主没有 guardLeave 时退化为仅提示）。
  ctx.guardLeave?.(() =>
    pendingCount() === 0
      ? null
      : `还有 ${pendingCount()} 处未保存改动，确定离开？`,
  );

  function switchView(next) {
    if (next === view) return;
    view = next;
    memoSet(ctx, 'editor.view', next);
    // 未保存改动不清：两种视图共用同一份草稿与保存通道。
    render();
    if (pendingCount() > 0) showOk(`已切换视图；${pendingCount()} 处未保存改动仍在。`);
  }

  function editList() {
    return [...edits.entries()].map(([key, value]) => {
      const split = key.indexOf('\u0000');
      return { file: key.slice(0, split), key: key.slice(split + 1), value };
    });
  }

  async function loadDrafts() {
    try {
      const result = await call('drafts');
      if (!result.ok) throw new Error(errorText(result));
      const names = (result.drafts ?? []).map((entry) =>
        typeof entry === 'string' ? entry : entry.name,
      );
      draftSelect.replaceChildren(
        ...names.map((name) => {
          const option = ui.h('option', null, name);
          option.value = name;
          return option;
        }),
      );
      if (names.length === 0) {
        body.replaceChildren(ui.placeholder('草稿目录里还没有草稿：先用导入或模板建一个。'));
        previewBody.replaceChildren();
        showOk('草稿目录为空。');
        return;
      }
      const first = names[0];
      draftSelect.value = first;
      await open(first);
    } catch (error) {
      showError(error);
    }
  }

  async function open(name) {
    if (!name) return;
    const mine = ++loadSequence;
    try {
      const result = await call('read', [{ name }]);
      if (mine !== loadSequence) return;
      if (!result.ok) throw new Error(errorText(result));
      current = result;
      edits = new Map();
      nodeEdits = [];
      nodeModel = result.nodeModel ?? { files: [] };
      errors = new Map();
      nodeErrors = new Map();
      for (const timer of timers.values()) clearTimeout(timer);
      timers = new Map();
      generations = new Map();
      for (const timer of nodeTimers.values()) clearTimeout(timer);
      nodeTimers = new Map();
      nodeGenerations = new Map();
      render();
      const issues = Array.isArray(result.issues) ? result.issues.length : 0;
      showOk(`已读取 ${name}：${result.files?.length ?? 0} 个文件，${issues} 处校验问题。`);
    } catch (error) {
      showError(error);
    }
  }

  function render() {
    body.replaceChildren();
    previewBody.replaceChildren();
    // 只加 / 去 active，不覆盖宿主给的按钮类名。
    for (const [tab, active] of [
      [formTab, view === 'form'],
      [nodeTab, view === 'node'],
    ]) {
      if (active) tab.classList.add('active');
      else tab.classList.remove('active');
    }
    if (current === null) return;
    if (view === 'node') {
      renderNodeCanvas();
      return;
    }
    for (const section of current.model?.sections ?? []) renderSection(section);
  }

  function renderSection(section) {
    const card = ui.sheet({ title: section.label, desc: section.description });
    body.append(card.el);
    if (section.problem) {
      card.body.append(ui.msgline(`${section.problem.code}：${section.problem.reason}`, true));
      return;
    }
    card.body.append(ui.h('div', 'file-path mono', section.file));
    for (const group of section.groups ?? []) {
      card.body.append(ui.h('h4', 'group-title', group.label));
      if (group.description) card.body.append(ui.h('div', 'group-desc', group.description));
      for (const field of group.fields ?? []) card.body.append(renderField(section.file, field));
    }
    if ((section.uncovered ?? []).length > 0) {
      card.body.append(ui.h('h4', 'group-title', '未覆盖字段（进阶模式编辑）'));
      for (const item of section.uncovered) {
        card.body.append(
          ui.h('div', 'uncovered mono', `${item.key}（${item.label}）：${item.valueText}`),
        );
      }
    }
  }

  /** 校验一个字段（防抖后走 RPC）；回执过期就丢弃，不覆盖更新的结果。 */
  function schedule(file, fieldKey, key, value, showFieldError) {
    const pending = timers.get(key);
    if (pending !== undefined) clearTimeout(pending);
    const generation = (generations.get(key) ?? 0) + 1;
    generations.set(key, generation);
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        void validateOne(file, fieldKey, key, value, generation, showFieldError);
      }, 180),
    );
  }

  async function validateOne(file, fieldKey, key, value, generation, showFieldError) {
    if (current === null) return;
    const name = current.name;
    try {
      const result = await call('validateField', [{ name, file, key: fieldKey, value }]);
      if (generations.get(key) !== generation) return;
      showFieldError(result.ok ? null : result);
    } catch (error) {
      if (generations.get(key) !== generation) return;
      showFieldError({ code: '错误', reason: String(error?.message ?? error) });
    }
  }

  function renderField(file, field) {
    const key = editKey(file, field.key);
    const value = edits.has(key) ? edits.get(key) : field.value;
    const wrap = ui.h('div', 'form-field');

    if (!field.editable) {
      wrap.append(
        ui.h('div', 'field-label', field.label),
        ui.h('div', 'field-desc', field.description),
        ui.h(
          'div',
          'field-readonly',
          `${field.note ?? '普通模式不覆盖'} 当前值：${editorValueText(field.value)}`,
        ),
      );
      return wrap;
    }

    const errorLine = ui.h('div', 'field-error');
    const showFieldError = (result) => {
      if (result === null) {
        errorLine.textContent = '';
        errorLine.classList.remove('bad');
        errors.delete(key);
        return;
      }
      errorLine.textContent = `${result.code}：${result.reason}`;
      errorLine.classList.add('bad');
      errors.set(key, result);
    };
    const known = errors.get(key);
    if (known) showFieldError(known);

    /** 记录改动并排一次校验；清空即撤回改动（不写空值）。 */
    const update = (next) => {
      if (next === undefined) {
        edits.delete(key);
        showFieldError(null);
        return;
      }
      edits.set(key, next);
      schedule(file, field.key, key, next, showFieldError);
    };

    if (field.type === 'boolean') {
      const box = ui.checkbox(field.label, {
        checked: value === true,
        ...(field.description ? { title: field.description } : {}),
        onChange: (checked) => update(checked),
      });
      wrap.append(box.el, errorLine);
      return wrap;
    }

    wrap.append(ui.h('div', 'field-label', field.required ? `${field.label} *` : field.label));
    if (field.description) wrap.append(ui.h('div', 'field-desc', field.description));

    let control;
    if (field.type === 'enum') {
      control = ui.select({
        value: value === undefined ? '' : String(value),
        options: [
          { value: '', label: '（未设置）' },
          ...(field.enumValues ?? []).map((item) => ({ value: item, label: item })),
        ],
        onChange: (next) => update(next === '' ? undefined : next),
      });
    } else if (field.type === 'list') {
      const items = Array.isArray(value) ? value : [];
      control = ui.textarea({
        value: items.join('\n'),
        rows: Math.min(8, Math.max(2, items.length + 1)),
        onInput: (text) =>
          update(
            text
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line !== ''),
          ),
      });
    } else if (field.type === 'number') {
      control = ui.input({
        type: 'number',
        value: value === undefined ? '' : String(value),
        onInput: (text) => {
          const trimmed = String(text).trim();
          if (trimmed === '') return update(undefined);
          const number = Number(trimmed);
          return update(Number.isFinite(number) ? number : trimmed);
        },
      });
    } else if (field.type === 'textarea') {
      control = ui.textarea({
        value: value === undefined ? '' : String(value),
        rows: 4,
        onInput: (text) => update(text),
      });
    } else {
      control = ui.input({
        value: value === undefined ? '' : String(value),
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        onInput: (text) => update(text),
      });
    }
    wrap.append(control, errorLine);
    return wrap;
  }

  async function preview() {
    if (current === null) {
      showError('先选择一个草稿。');
      return;
    }
    previewBody.replaceChildren(ui.placeholder('预览中…'));
    try {
      const result = await call('preview', [
        {
          name: current.name,
          edits: editList(),
          ...(nodeEdits.length === 0 ? {} : { nodeEdits }),
        },
      ]);
      if (result.nodeModel) nodeModel = result.nodeModel;
      previewBody.replaceChildren();
      const problems = result.problems ?? [];
      if (problems.length > 0) {
        previewBody.append(ui.h('h4', null, '改动无法写回'));
        for (const problem of problems) {
          previewBody.append(
            ui.h(
              'div',
              'issue bad',
              `${problem.code}${problem.field ? ` ${problem.field}` : ''}：${problem.reason}`,
            ),
          );
        }
        return;
      }
      const issues = result.issues ?? [];
      previewBody.append(
        ui.h(
          'h4',
          null,
          issues.length === 0 ? '预览：校验通过，可保存。' : `预览：${issues.length} 处问题（保存会被拒绝）`,
        ),
      );
      for (const issue of issues) {
        previewBody.append(
          ui.h(
            'div',
            'issue',
            `${issue.code}${issue.file ? ` ${issue.file}` : ''}${issue.field ? ` ${issue.field}` : ''}：${issue.message}`,
          ),
        );
      }
      for (const file of result.changed ?? []) {
        previewBody.append(ui.h('h4', 'mono', file.path));
        previewBody.append(ui.h('pre', 'mono', file.text));
      }
    } catch (error) {
      previewBody.replaceChildren(ui.msgline(String(error), true));
    }
  }

  async function save() {
    if (current === null) {
      showError('先选择一个草稿。');
      return;
    }
    const list = editList();
    if (list.length === 0 && nodeEdits.length === 0) {
      showOk('没有改动。');
      return;
    }
    const release = ui.disable(saveButton, previewButton);
    try {
      const result = await call('save', [
        {
          name: current.name,
          edits: list,
          ...(nodeEdits.length === 0 ? {} : { nodeEdits }),
          expectedHash: current.hash,
        },
      ]);
      if (!result.ok) {
        if (result.code === 'E_EDITOR_CONFLICT') {
          // 冲突不覆盖，也不清掉用户的改动（表单与节点两边都留着）：重新读草稿后再决定。
          showError(`${result.code}：${result.reason}`);
          return;
        }
        throw new Error(errorText(result));
      }
      showOk(`已保存：${result.name}（${String(result.hash).slice(0, 12)}…）`);
      await open(result.name);
    } catch (error) {
      showError(error);
    } finally {
      release.dispose();
    }
  }

  /* ── 节点画布：只渲染共享包给的节点树，动作就是一条现成的改动 ── */

  function pushNodeEdit(edit) {
    if (edit.op === 'set') {
      const pathText = JSON.stringify(edit.path);
      const index = nodeEdits.findIndex(
        (item) => item.op === 'set' && item.file === edit.file && JSON.stringify(item.path) === pathText,
      );
      if (index >= 0) {
        nodeEdits[index] = edit;
        return;
      }
    }
    const signature = nodeEditSignature(edit);
    if (nodeEdits.some((item) => nodeEditSignature(item) === signature)) return;
    nodeEdits.push(edit);
  }

  function renderNodeCanvas() {
    const files = nodeModel?.files ?? [];
    if (files.length === 0) {
      body.append(
        ui.placeholder('这份草稿没有节点结构：模块清单里没有 when / unless / rules / machine / uiView。'),
      );
      return;
    }
    body.append(
      ui.msgline(
        nodeEdits.length === 0
          ? '没有未保存的节点改动。'
          : `${nodeEdits.length} 处节点改动未保存（与表单改动共用同一条保存通道）。`,
      ),
    );
    for (const file of files) {
      const card = ui.sheet({ title: file.file, desc: '条件树 · 状态机 · UI 布局（同一份数据，不另立格式）' });
      body.append(card.el);
      if (file.problem) {
        card.body.append(ui.msgline(`${file.problem.code}：${file.problem.reason}`, true));
        continue;
      }
      if ((file.structures ?? []).length === 0) {
        card.body.append(ui.placeholder('这个文件没有可编辑的节点结构。'));
        continue;
      }
      for (const structure of file.structures) card.body.append(renderNode(structure, 0));
      if (file.truncated) card.body.append(ui.msgline('节点太多，只展开了前一部分。', true));
    }
  }

  function renderNode(node, depth) {
    const wrap = ui.h('div', 'node-card');
    const head = ui.rowbar();
    const collapsedKey = `editor.collapsed.${node.id}`;
    const collapsed = memoGet(ctx, collapsedKey, false) === true;
    const toggle = ui.button(collapsed ? '展开' : '收起', {
      size: 'sm',
      onClick: () => {
        memoSet(ctx, collapsedKey, !collapsed);
        render();
      },
    });
    head.append(
      ui.pill(node.role === '' ? '节点' : node.role, 'plain'),
      ui.h('span', 'node-title', `${'· '.repeat(Math.min(depth, 8))}${node.label}`),
      toggle,
    );
    if (node.summary) head.append(ui.h('span', 'node-summary', node.summary));
    wrap.append(head);
    if (collapsed) return wrap;

    for (const field of node.fields ?? []) wrap.append(renderNodeField(node, field));

    const nodeActions = node.actions ?? [];
    if (nodeActions.length > 0) {
      const row = ui.rowbar();
      for (const action of nodeActions) {
        row.append(ui.button(action.label, { size: 'sm', onClick: () => void submitNodeEdit(action.edit) }));
      }
      wrap.append(row);
    }
    for (const child of node.children ?? []) wrap.append(renderNode(child, depth + 1));
    return wrap;
  }

  function renderNodeField(node, field) {
    const key = `${node.id}\u0000${field.key}`;
    const errorLine = ui.h('div', 'field-error');
    const known = nodeErrors.get(key);
    if (known) {
      errorLine.textContent = `${known.code}：${known.reason}`;
      errorLine.classList.add('bad');
    }

    const update = (next) => {
      const path = [...node.path, ...field.path];
      const edit =
        next === undefined
          ? field.path.length === 0
            ? { file: node.file, path, op: 'set', value: field.type === 'list' ? [] : '' }
            : { file: node.file, path, op: 'remove' }
          : { file: node.file, path, op: 'set', value: next };
      pushNodeEdit(edit);
      scheduleNodeValidation(edit, errorLine, key);
    };

    const wrap = ui.h('div', 'node-field');
    if (field.type === 'boolean') {
      const box = ui.checkbox(field.label, {
        checked: field.value === true,
        onChange: (checked) => update(checked),
      });
      wrap.append(box.el, errorLine);
      return wrap;
    }

    wrap.append(ui.h('div', 'field-label', field.label));
    let control;
    if (field.type === 'enum') {
      control = ui.select({
        value: field.value === undefined ? '' : String(field.value),
        options: [
          { value: '', label: '（未设置）' },
          ...(field.enumValues ?? []).map((item) => ({ value: item, label: item })),
        ],
        onChange: (next) => update(next === '' ? undefined : next),
      });
    } else if (field.type === 'list') {
      const items = Array.isArray(field.value) ? field.value : [];
      control = ui.textarea({
        value: items.join('\n'),
        rows: Math.min(8, Math.max(2, items.length + 1)),
        onInput: (text) =>
          update(
            text
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line !== ''),
          ),
      });
    } else if (field.type === 'number') {
      control = ui.input({
        type: 'number',
        value: field.value === undefined ? '' : String(field.value),
        onInput: (text) => {
          const trimmed = String(text).trim();
          if (trimmed === '') return update(undefined);
          const number = Number(trimmed);
          return update(Number.isFinite(number) ? number : trimmed);
        },
      });
    } else if (field.type === 'textarea') {
      control = ui.textarea({
        value: field.value === undefined ? '' : String(field.value),
        rows: 3,
        onInput: (text) => update(text === '' ? undefined : text),
      });
    } else {
      control = ui.input({
        value: field.value === undefined ? '' : String(field.value),
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        onInput: (text) => update(text === '' ? undefined : text),
      });
    }
    wrap.append(control, errorLine);
    return wrap;
  }

  /** 节点字段：防抖后走 validateNode；回执过期就丢弃，不覆盖更新的结果。 */
  function scheduleNodeValidation(edit, errorLine, key) {
    const pending = nodeTimers.get(key);
    if (pending !== undefined) clearTimeout(pending);
    const generation = (nodeGenerations.get(key) ?? 0) + 1;
    nodeGenerations.set(key, generation);
    nodeTimers.set(
      key,
      setTimeout(() => {
        nodeTimers.delete(key);
        void validateNodeEdit(edit, errorLine, key, generation);
      }, 180),
    );
  }

  async function validateNodeEdit(edit, errorLine, key, generation) {
    if (current === null) return;
    const name = current.name;
    try {
      const result = await call('validateNode', [{ name, edit }]);
      if ((nodeGenerations.get(key) ?? 0) !== generation) return;
      if (result.ok) {
        nodeErrors.delete(key);
        errorLine.textContent = '';
        errorLine.classList.remove('bad');
        return;
      }
      const problem = { code: result.code ?? '错误', reason: result.reason ?? '未知原因' };
      nodeErrors.set(key, problem);
      errorLine.textContent = `${problem.code}：${problem.reason}`;
      errorLine.classList.add('bad');
    } catch (error) {
      if ((nodeGenerations.get(key) ?? 0) !== generation) return;
      errorLine.textContent = String(error);
      errorLine.classList.add('bad');
    }
  }

  /** 结构动作：先记改动，再让服务端在内存里应用并回传新节点树。 */
  async function submitNodeEdit(edit) {
    pushNodeEdit(edit);
    await syncNodeEdits();
  }

  async function syncNodeEdits() {
    if (current === null) return;
    const mine = ++nodeSequence;
    try {
      const result = await call('preview', [
        {
          name: current.name,
          edits: editList(),
          ...(nodeEdits.length === 0 ? {} : { nodeEdits }),
        },
      ]);
      if (mine !== nodeSequence) return;
      if ((result.problems ?? []).length > 0) {
        const first = result.problems[0];
        showError(`${first.code}：${first.reason}`);
        return;
      }
      if (result.hash) current = { ...current, hash: result.hash };
      if (result.nodeModel) nodeModel = result.nodeModel;
      render();
      const issues = result.issues ?? [];
      showOk(
        issues.length === 0
          ? `节点改动已预览（${nodeEdits.length} 处，未落盘）。`
          : `节点改动已预览：${issues.length} 处校验问题（保存会被拒绝）。`,
      );
    } catch (error) {
      showError(error);
    }
  }

  void loadDrafts();
}

/* ── 开发者模式：YAML 源码、SDK、受审代码、日志、测试、签名、审核准备 ── */

/**
 * 开发者模式面板：所有 YAML 解析 / 写回、分类、签名都在服务端（共享包），
 * 浏览器只收集文本与意图，经 ctx.invoke 走 RPC。不引 yaml、不写第二套解析器。
 */
function mountDeveloper(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '开发者模式',
    desc: '源码编辑走共享 Document API；这里只显示服务端的分类、清单、日志摘要与签名结果，不执行包内代码，也不能批准审核。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const draftSelect = ui.select({ options: [], onChange: (value) => void openDraft(value) });
  const refresh = ui.button('刷新草稿', { size: 'sm', onClick: () => void loadDrafts() });
  const toolbar = ui.rowbar();
  toolbar.append(draftSelect, refresh, status);

  const tabBar = ui.rowbar();
  const tabButtons = new Map();
  const TABS = [
    ['source', 'YAML 源码'],
    ['sdk', 'SDK'],
    ['reviewed', '受审代码'],
    ['logs', '日志'],
    ['tests', '测试'],
    ['signing', '签名'],
    ['review', '审核准备'],
  ];
  for (const [id, label] of TABS) {
    const button = ui.button(label, { size: 'sm', onClick: () => switchTab(id) });
    tabButtons.set(id, button);
    tabBar.append(button);
  }

  const body = ui.h('div');
  sheet.body.append(toolbar, tabBar, body);

  const { showError, showOk, call } = panelKit(ctx, status);
  let currentName = null;
  let source = null;
  let tab = memoGet(ctx, 'developer.tab', 'source');
  if (!TABS.some(([id]) => id === tab)) tab = 'source';

  function switchTab(next) {
    if (next === tab) return;
    tab = next;
    memoSet(ctx, 'developer.tab', next);
    render();
  }

  function requireDraft() {
    if (currentName === null) {
      showError('先选择一个草稿。');
      return null;
    }
    return currentName;
  }

  async function loadDrafts() {
    try {
      const result = await call('drafts');
      if (!result.ok) throw new Error(errorText(result));
      const names = (result.drafts ?? []).map((entry) =>
        typeof entry === 'string' ? entry : entry.name,
      );
      draftSelect.replaceChildren(
        ...names.map((name) => {
          const option = ui.h('option', null, name);
          option.value = name;
          return option;
        }),
      );
      if (names.length === 0) {
        currentName = null;
        source = null;
        body.replaceChildren(ui.placeholder('草稿目录里还没有草稿：先用导入或模板建一个。'));
        showOk('草稿目录为空。');
        return;
      }
      draftSelect.value = names[0];
      await openDraft(names[0]);
    } catch (error) {
      showError(error);
    }
  }

  async function openDraft(name) {
    currentName = name;
    source = null;
    render();
  }

  function render() {
    for (const [id, button] of tabButtons) {
      if (id === tab) button.classList.add('active');
      else button.classList.remove('active');
    }
    body.replaceChildren();
    if (currentName === null) {
      body.append(ui.placeholder('先选一个草稿。'));
      return;
    }
    if (tab === 'source') void renderSource();
    else if (tab === 'sdk') void renderSdk();
    else if (tab === 'reviewed') void renderReviewed();
    else if (tab === 'logs') renderLogs();
    else if (tab === 'tests') renderTests();
    else if (tab === 'signing') renderSigning();
    else void renderReview();
  }

  async function renderSource() {
    const name = requireDraft();
    if (name === null) return;
    if (source === null || source.name !== name) {
      const result = await call('source', [{ name }]);
      if (!result.ok) {
        body.append(ui.msgline(errorText(result), true));
        return;
      }
      source = result;
    }
    for (const file of source.files ?? []) {
      const card = ui.sheet({ title: file.file, desc: `${file.bytes} 字节` });
      body.append(card.el);
      const problem = file.outline?.problem;
      if (problem) {
        card.body.append(
          ui.msgline(
            `${problem.code}${problem.line ? ` 第 ${problem.line} 行第 ${problem.column} 列` : ''}：${problem.reason}`,
            true,
          ),
        );
      }
      const area = ui.textarea({ value: file.text, rows: 10 });
      const save = ui.button('保存原文', {
        size: 'sm',
        onClick: () => void saveSourceText(file.file, area.value),
      });
      const saveRow = ui.rowbar();
      saveRow.append(save);
      card.body.append(area, saveRow);

      const pathInput = ui.input({ placeholder: '路径 JSON，如 ["when", 0]' });
      const opSelect = ui.select({ options: ['set', 'remove', 'insert'], value: 'set' });
      const valueArea = ui.textarea({ rows: 2, placeholder: '值（JSON；set / insert 必填）' });
      const apply = ui.button('结构化写回', {
        size: 'sm',
        onClick: () => void applySourceEdit(file.file, pathInput.value, opSelect.value, valueArea.value),
      });
      const editRow = ui.rowbar();
      editRow.append(pathInput, opSelect, apply);
      card.body.append(
        ui.h('div', 'field-desc', '结构化改动走 yaml Document API：只动这一条路径，注释、键序与未知字段保留。'),
        editRow,
        valueArea,
      );
    }
  }

  async function saveSourceText(file, text) {
    try {
      const result = await call('sourceReplace', [
        { name: currentName, file, text, expectedHash: source?.hash },
      ]);
      if (!result.ok) throw new Error(errorText(result));
      showOk(`已保存 ${file}（${String(result.hash).slice(0, 12)}…）`);
      source = null;
      render();
    } catch (error) {
      showError(error);
    }
  }

  async function applySourceEdit(file, pathText, op, valueText) {
    let path;
    try {
      path = JSON.parse(pathText);
    } catch {
      showError('路径必须是 JSON 数组，如 ["when", 0]。');
      return;
    }
    let value;
    if (op !== 'remove') {
      try {
        value = JSON.parse(valueText);
      } catch {
        showError('值必须是合法 JSON。');
        return;
      }
    }
    try {
      const result = await call('sourceSave', [
        {
          name: currentName,
          edits: [{ file, path, op, ...(op === 'remove' ? {} : { value }) }],
          expectedHash: source?.hash,
        },
      ]);
      if (!result.ok) throw new Error(errorText(result));
      showOk(`已写回 ${file}（${String(result.hash).slice(0, 12)}…）`);
      source = null;
      render();
    } catch (error) {
      showError(error);
    }
  }

  async function renderSdk() {
    const result = await call('sdk');
    if (!result.ok) {
      body.append(ui.msgline(errorText(result), true));
      return;
    }
    body.append(
      ui.h('h4', null, `context 的键：${(result.contextKeys ?? []).join('、')}`),
      ui.h('pre', 'mono', String(result.text ?? '')),
    );
  }

  async function renderReviewed() {
    const name = requireDraft();
    if (name === null) return;
    const result = await call('reviewed', [{ name }]);
    if (!result.ok) {
      body.append(ui.msgline(errorText(result), true));
      return;
    }
    body.append(ui.h('pre', 'mono', String(result.text ?? '')));
  }

  function renderLogs() {
    const pathInput = ui.input({ placeholder: '外部日志路径（可选；不给就只看工坊自己的记录）' });
    const rootsArea = ui.textarea({ rows: 2, placeholder: 'allowedRoots：每行一个目录（外部日志必填）' });
    const readButton = ui.button('读取日志', {
      size: 'sm',
      onClick: () => void loadLogs(pathInput.value, rootsArea.value, output),
    });
    const row = ui.rowbar();
    row.append(readButton);
    const output = ui.h('div');
    body.append(pathInput, rootsArea, row, output);
    void loadLogs('', '', output);
  }

  async function loadLogs(pathText, rootsText, output) {
    const roots = rootsText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const external =
      pathText.trim() === '' ? undefined : [{ path: pathText.trim(), allowedRoots: roots }];
    try {
      const result = await call('logs', [external === undefined ? {} : { external }]);
      if (!result.ok) throw new Error(errorText(result));
      const workshop = result.workshop ?? [];
      const lines = [
        `工坊自己的运行记录：${workshop.length} 条`,
        ...workshop.map(
          (entry) =>
            `- ${entry.at}｜${entry.op}｜${entry.ok ? 'ok' : '失败'}${entry.code ? `｜${entry.code}` : ''}`,
        ),
        '',
        `外部日志摘要：${(result.external ?? []).length} 个（只有 basename 与错误码）`,
        ...(result.external ?? []).map((entry) =>
          entry.ok
            ? `- ${entry.basename}｜${entry.bytes} 字节｜${entry.lines} 行｜错误码 ${(entry.codes ?? []).join('、') || '（无）'}｜脱敏行 ${entry.sensitiveLines}`
            : `- ${entry.basename}｜拒绝 ${entry.code}：${entry.reason}`,
        ),
        '',
        result.note ?? '',
      ];
      output.replaceChildren(ui.h('pre', 'mono', lines.join('\n')));
    } catch (error) {
      output.replaceChildren(ui.msgline(String(error), true));
    }
  }

  function renderTests() {
    const name = requireDraft();
    if (name === null) return;
    const counter = ui.checkbox('同时跑工坊反例集');
    const runButton = ui.button('运行静态用例', {
      size: 'sm',
      onClick: () => void runTests(name, counter.checked, output),
    });
    const row = ui.rowbar();
    row.append(counter.el, runButton);
    const output = ui.h('div');
    body.append(row, output);
  }

  async function runTests(name, counterexamples, output) {
    try {
      const result = await call('tests', [{ name, counterexamples }]);
      if (!result.ok) throw new Error(errorText(result));
      output.replaceChildren(
        ui.msgline(
          `${result.passed ? '通过' : '有失败'}：通过 ${result.summary?.passed ?? 0} / 失败 ${result.summary?.failed ?? 0} / 跳过 ${result.summary?.skipped ?? 0}；因运行时键跳过 ${result.skippedForRuntime ?? 0}`,
        ),
        ui.h('pre', 'mono', String(result.text ?? '')),
      );
    } catch (error) {
      output.replaceChildren(ui.msgline(String(error), true));
    }
  }

  function renderSigning() {
    const output = ui.h('div');
    const keyArea = ui.textarea({
      rows: 3,
      placeholder: '粘贴一次单行私钥：只经宿主 storeSecret 写入，不回显、不落明文',
    });
    const saveKey = ui.button('保存密钥', {
      size: 'sm',
      onClick: () => void saveSigningKey(keyArea, output),
    });
    const checkKey = ui.button('检查密钥', { size: 'sm', onClick: () => void loadSigning(output) });
    const keyRow = ui.rowbar();
    keyRow.append(saveKey, checkKey);

    const outInput = ui.input({ placeholder: '导出路径（相对工坊导出目录；留空只回签名文本）' });
    const signButton = ui.button('签名并打包', {
      size: 'sm',
      onClick: () => void signCurrent(outInput.value, output),
    });
    const signRow = ui.rowbar();
    signRow.append(signButton);

    body.append(keyArea, keyRow, outInput, signRow, output);
    void loadSigning(output);
  }

  async function loadSigning(output) {
    const result = await call('signing');
    if (!result.ok) {
      output.replaceChildren(ui.msgline(errorText(result), true));
      return;
    }
    output.replaceChildren(ui.h('pre', 'mono', String(result.text ?? '')));
  }

  async function saveSigningKey(keyArea, output) {
    try {
      const result = await call('key', [{ value: keyArea.value }]);
      // 无论成败都清掉输入框：私钥不留在界面上。
      keyArea.value = '';
      if (!result.ok) throw new Error(errorText(result));
      showOk(`密钥已保存：指纹 ${result.fingerprint}`);
      output.replaceChildren(ui.h('pre', 'mono', String(result.text ?? '')));
    } catch (error) {
      showError(error);
    }
  }

  async function signCurrent(out, output) {
    const name = requireDraft();
    if (name === null) return;
    try {
      const result = await call('sign', [{ name, out: out.trim(), overwrite: false }]);
      if (!result.ok) throw new Error(errorText(result));
      const summary = `${result.id}@${result.version}｜文件 ${result.files} 个｜格式 v${result.formatVersion}｜清单 ${result.digest}｜指纹 ${String(result.fingerprint).slice(0, 16)}…${
        result.out ? `｜已写入 ${result.out}` : ''
      }`;
      output.replaceChildren(
        ui.msgline(`已签名：${summary}`),
        ui.copyButton(result.text ?? summary),
      );
    } catch (error) {
      showError(error);
    }
  }

  async function renderReview() {
    const name = requireDraft();
    if (name === null) return;
    const result = await call('review', [{ name }]);
    if (!result.ok) {
      body.append(ui.msgline(errorText(result), true));
      return;
    }
    body.append(ui.h('pre', 'mono', String(result.text ?? '')));
  }

  void loadDrafts();
}

/**
 * UI 沙箱规则（与共享 schema 的 sandbox.ts 同一语义，测试逐项对照，防漂移）：
 * 包提供的 HTML/SVG/JS 只进 sandbox="allow-scripts" + srcdoc 的 iframe，
 * 不加 allow-same-origin / allow-top-navigation / allow-popups 等任何放宽令牌；
 * srcdoc 自带 CSP 挡网络；两端校验 event.source 与消息 schema，不按 origin 白名单。
 */
/** 双引号属性值的转义：单引号原样保留（CSP 里全是单引号）。 */
function escapeSandboxAttribute(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeSandboxHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const sandbox = {
  iframeSandbox: 'allow-scripts',
  forbiddenTokens: [
    'allow-same-origin',
    'allow-top-navigation',
    'allow-top-navigation-by-user-activation',
    'allow-popups',
    'allow-popups-to-escape-sandbox',
    'allow-forms',
    'allow-modals',
    'allow-downloads',
  ],
  messageType: 'humanlike-sandbox',
  messageIdPattern: /^[A-Za-z0-9._-]{1,64}$/,
  /** 动作名：小写字母开头，只含小写字母、数字、点、下划线、连字符。 */
  actionPattern: /^[a-z][a-z0-9._-]{0,63}$/,
  /**
   * 桥永不转发的动作：授权确认/拒绝/授予/撤销只能由壳绘制。
   * 与共享 sandbox.ts 的 SANDBOX_FORBIDDEN_ACTIONS 同一份，测试逐项对照。
   */
  forbiddenActions: ['confirm', 'deny', 'grant', 'revoke', 'authorize', 'approve', 'reject'],
  /** 父页发往帧的单条消息上限：只发展示所需的最小数据。 */
  maxMessageBytes: 64 * 1024,
  csp(nonce) {
    const script =
      typeof nonce === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(nonce)
        ? `script-src 'nonce-${nonce}'`
        : "script-src 'none'";
    return [
      "default-src 'none'",
      'img-src data:',
      "style-src 'unsafe-inline'",
      script,
      "connect-src 'none'",
      "font-src 'none'",
      "media-src 'none'",
      "object-src 'none'",
      "frame-src 'none'",
      "child-src 'none'",
      "worker-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      // 纵深防御：支持的实现上禁止帧自我导航外带（主流浏览器暂不支持）。
      "navigate-to 'none'",
    ].join('; ');
  },
  document(options = {}) {
    const { html, svg, script, scripts = [], style, nonce, title = '沙箱内容' } = options;
    const nonceAttribute = nonce === undefined ? '' : ` nonce="${escapeSandboxHtml(nonce)}"`;
    // 单段 script 与多段 scripts 共用同一条出口：每段都带同一个 nonce。
    const allScripts = [...(script === undefined ? [] : [script]), ...scripts];
    return [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<meta charset="utf-8">',
      `<meta http-equiv="Content-Security-Policy" content="${escapeSandboxAttribute(this.csp(nonce))}">`,
      `<title>${escapeSandboxHtml(title)}</title>`,
      ...(style === undefined ? [] : [`<style>${style}</style>`]),
      '</head>',
      '<body>',
      ...(html === undefined ? [] : [html]),
      ...(svg === undefined ? [] : [svg]),
      ...allScripts.map((text) => `<script${nonceAttribute}>${text}</script>`),
      '</body>',
      '</html>',
    ].join('\n');
  },
  isMessage(data) {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
    const extra = Object.keys(data).filter((key) => !['type', 'id', 'payload'].includes(key));
    if (extra.length > 0) return false;
    return (
      data.type === 'humanlike-sandbox' &&
      typeof data.id === 'string' &&
      this.messageIdPattern.test(data.id)
    );
  },
  acceptMessage(data, check = {}) {
    if (!check.sourceMatches) return { ok: false, reason: '消息不是来自本沙箱帧，丢弃' };
    if (!this.isMessage(data)) return { ok: false, reason: '消息不符合沙箱协议，丢弃' };
    if (check.expectedId !== undefined && data.id !== check.expectedId) {
      return { ok: false, reason: '消息 id 不匹配，丢弃' };
    }
    return { ok: true, message: data };
  },
  /* ── 动作桥的负载协议：ready / action / reply ─────────────────── */
  isReadyPayload(payload) {
    return (
      typeof payload === 'object' &&
      payload !== null &&
      !Array.isArray(payload) &&
      Object.keys(payload).length === 1 &&
      payload.kind === 'ready'
    );
  },
  isActionPayload(payload) {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
    const extra = Object.keys(payload).filter((key) => !['kind', 'action', 'args'].includes(key));
    if (extra.length > 0) return false;
    if (payload.kind !== 'action' || typeof payload.action !== 'string') return false;
    if (!this.actionPattern.test(payload.action)) return false;
    return payload.args === undefined || Array.isArray(payload.args);
  },
  isReplyPayload(payload) {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
    const extra = Object.keys(payload).filter((key) => !['kind', 'ok', 'result', 'error'].includes(key));
    if (extra.length > 0) return false;
    if (payload.kind !== 'reply' || typeof payload.ok !== 'boolean') return false;
    return payload.error === undefined || typeof payload.error === 'string';
  },
  /** 授权类动作硬拒：不依赖白名单是否写错。 */
  isForbiddenAction(action) {
    return this.forbiddenActions.includes(action);
  },
  /**
   * 父页收帧内请求的唯一判据：来源窗口、信封 schema、负载 schema、动作白名单、
   * 授权类动作硬拒。不看 origin。
   */
  acceptAction(data, check = {}) {
    if (!check.sourceMatches) return { ok: false, reason: '消息不是来自本沙箱帧，丢弃' };
    if (!this.isMessage(data)) return { ok: false, reason: '消息不符合沙箱协议，丢弃' };
    if (!this.isActionPayload(data.payload)) {
      return { ok: false, reason: '负载不是合法的动作请求，丢弃' };
    }
    if (this.isForbiddenAction(data.payload.action)) {
      return { ok: false, reason: `动作 ${data.payload.action} 属于授权入口，桥不转发` };
    }
    if (!(check.allowedActions ?? []).includes(data.payload.action)) {
      return { ok: false, reason: `动作 ${data.payload.action} 不在白名单，丢弃` };
    }
    return { ok: true, message: data };
  },
  /**
   * 每次挂载一个帧用的 CSP nonce：16 字节安全随机数的十六进制。
   * 没有安全随机源时抛错，不退回 Math.random。
   */
  nonce(randomBytes) {
    const draw =
      randomBytes ??
      ((length) => {
        const bytes = new Uint8Array(length);
        globalThis.crypto.getRandomValues(bytes);
        return bytes;
      });
    const bytes = draw(16);
    if (bytes.length !== 16) throw new Error('nonce 需要 16 字节随机数');
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  },
  /**
   * 帧内桥引导脚本：只做 postMessage 收发，不暴露 ctx、invoke 或 ui。
   * 与共享 sandbox.ts 的 sandboxBridgeScript 同一语义。
   */
  bridgeScript() {
    return [
      '(function () {',
      "  'use strict';",
      '  var parentWindow = window.parent;',
      '  var pending = new Map();',
      '  var seq = 0;',
      '  function randomPart() {',
      '    var bytes = new Uint8Array(8);',
      "    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {",
      '      window.crypto.getRandomValues(bytes);',
      '    } else {',
      '      for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);',
      '    }',
      "    var text = '';",
      '    for (var j = 0; j < bytes.length; j += 1) text += bytes[j].toString(16).padStart(2, "0");',
      '    return text;',
      '  }',
      '  function nextId() {',
      '    seq += 1;',
      "    return 'f' + seq.toString(36) + '-' + randomPart();",
      '  }',
      '  function send(payload) {',
      "    parentWindow.postMessage({ type: 'humanlike-sandbox', id: nextId(), payload: payload }, '*');",
      '  }',
      '  function action(name, args) {',
      '    return new Promise(function (resolve, reject) {',
      "      if (typeof name !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(name)) {",
      "        reject(new Error('动作名不合法'));",
      '        return;',
      '      }',
      '      var id = nextId();',
      '      pending.set(id, { resolve: resolve, reject: reject });',
      "      parentWindow.postMessage({ type: 'humanlike-sandbox', id: id, payload: { kind: 'action', action: name, args: Array.isArray(args) ? args : [] } }, '*');",
      '    });',
      '  }',
      "  window.addEventListener('message', function (event) {",
      '    if (event.source !== parentWindow) return;',
      '    var data = event.data;',
      '    if (!data || typeof data !== "object" || Array.isArray(data)) return;',
      '    if (data.type !== "humanlike-sandbox" || typeof data.id !== "string") return;',
      '    if (!/^[A-Za-z0-9._-]{1,64}$/.test(data.id)) return;',
      '    var payload = data.payload;',
      '    if (!payload || typeof payload !== "object" || payload.kind !== "reply") return;',
      '    var entry = pending.get(data.id);',
      '    if (!entry) return;',
      '    pending.delete(data.id);',
      '    if (payload.ok === true) entry.resolve(payload.result);',
      '    else entry.reject(new Error(typeof payload.error === "string" ? payload.error : "请求失败"));',
      '  });',
      '  Object.defineProperty(window, "humanlike", {',
      '    value: Object.freeze({ action: action }),',
      '    writable: false,',
      '    configurable: false,',
      '  });',
      "  send({ kind: 'ready' });",
      '})();',
    ].join('\n');
  },
  /**
   * 真 iframe 挂载：sandbox="allow-scripts"、srcdoc、消息监听。
   * ui 是面板的 DOM 助手（ctx.ui）；返回 { frame, handle, onMessage, post, dispose }。
   * 只校验 event.source 是否就是本帧的 contentWindow 与消息 schema，不看 origin。
   */
  createFrame(ui, options = {}) {
    const rules = this;
    const frame = ui.h('iframe');
    frame.setAttribute('sandbox', rules.iframeSandbox);
    frame.setAttribute('title', options.title ?? '沙箱内容');
    frame.setAttribute('srcdoc', rules.document(options));
    const expectedId = options.expectedId;
    let handler;
    const view = frame.ownerDocument?.defaultView;
    const handle = (event) => {
      if (event.source !== frame.contentWindow) {
        return { ok: false, reason: '消息不是来自本沙箱帧，丢弃' };
      }
      const result = rules.acceptMessage(event.data, {
        sourceMatches: true,
        ...(expectedId === undefined ? {} : { expectedId }),
      });
      if (result.ok && handler !== undefined) handler(result.message);
      return result;
    };
    view?.addEventListener('message', handle);
    return {
      frame,
      handle,
      onMessage(fn) {
        handler = fn;
      },
      post(message) {
        const data = { type: rules.messageType, ...message };
        if (!rules.isMessage(data)) throw new Error('沙箱消息不符合协议');
        // 只发 JSON 可表示、有上限的数据：函数/符号等宿主对象不发给帧，
        // 也不允许一次塞进整份台账或聊天原文。createFrame 自己不发送任何东西。
        const text = JSON.stringify(data);
        if (text === undefined) throw new Error('沙箱消息不能序列化');
        if (new TextEncoder().encode(text).length > rules.maxMessageBytes) {
          throw new Error('沙箱消息超过上限：只发展示所需的最小数据');
        }
        frame.contentWindow?.postMessage(JSON.parse(text), '*');
      },
      dispose() {
        view?.removeEventListener('message', handle);
      },
    };
  },
  /**
   * 带动作桥的真 iframe：包 UI 文档 + 桥引导脚本 + 包声明的 .js UI 脚本，
   * 全部内联进 srcdoc（每段都带 nonce），绝不 import 进世界进程。
   * 帧只能发 ready / action；父页按白名单转发，并把回应按 id 回给帧。
   * options: { title, html, svg, scripts, nonce, allowedActions, onAction, onReady }
   */
  createActionFrame(ui, options = {}) {
    const rules = this;
    const allowedActions = Array.isArray(options.allowedActions) ? [...options.allowedActions] : [];
    const handle = rules.createFrame(ui, {
      title: options.title,
      html: options.html,
      svg: options.svg,
      nonce: options.nonce ?? rules.nonce(),
      scripts: [rules.bridgeScript(), ...(options.scripts ?? [])],
    });
    const reply = (message, payload) => {
      try {
        handle.post({ id: message.id, payload });
      } catch {
        // 结果过大或不可序列化：只回一句错误，不把原始结果塞回去。
        try {
          handle.post({ id: message.id, payload: { kind: 'reply', ok: false, error: '回应超过上限或不可序列化' } });
        } catch {
          // 帧已经不在：没有可回的对象。
        }
      }
    };
    handle.onMessage((message) => {
      if (rules.isReadyPayload(message.payload)) {
        options.onReady?.();
        return;
      }
      const check = rules.acceptAction(message, { sourceMatches: true, allowedActions });
      if (!check.ok) {
        reply(message, { kind: 'reply', ok: false, error: check.reason });
        return;
      }
      const request = check.message.payload;
      Promise.resolve()
        .then(() =>
          options.onAction === undefined
            ? Promise.reject(new Error('这个界面没有可执行的动作'))
            : options.onAction({ action: request.action, args: request.args ?? [] }),
        )
        .then(
          (result) => reply(message, { kind: 'reply', ok: true, result: result === undefined ? null : result }),
          (error) => reply(message, { kind: 'reply', ok: false, error: String(error?.message ?? error) }),
        );
    });
    return handle;
  },
};

export default {
  panels: {
    [STATUS]: { mount: mountStatus },
    [ACCOUNT]: { mount: mountAccount },
    [EDITOR]: { mount: mountEditor },
    [DEVELOPER]: { mount: mountDeveloper },
  },
  sandbox,
};
