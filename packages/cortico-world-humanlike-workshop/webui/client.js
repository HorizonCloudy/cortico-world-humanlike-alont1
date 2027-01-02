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

/** 状态行的读屏角色：常态 polite，报错按 alert 立刻播报。 */
function announce(node, bad) {
  node.setAttribute?.('role', bad === true ? 'alert' : 'status');
  node.setAttribute?.('aria-live', bad === true ? 'assertive' : 'polite');
}

/** 内联报错行：同样要能被读屏软件听到。 */
function badLine(ui, text) {
  const node = ui.msgline(text, true);
  announce(node, true);
  return node;
}

/** 各面板共用的状态行与 RPC 包装：不各抄一段。 */
function panelKit(ctx, status) {
  announce(status, false);
  const showError = (error) => {
    status.textContent = String(error);
    status.classList.add('bad');
    announce(status, true);
  };
  const showOk = (text) => {
    status.textContent = text;
    status.classList.remove('bad');
    announce(status, false);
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
            await load({ quiet: true });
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
          await load({ quiet: true });
        }),
    });
    loginBody.append(
      ui.h('pre', 'mono', ffaUrl),
      ui.copyButton(() => ffaUrl),
      ui.field('回调地址', callbackInput),
      finish,
    );
    // 没有取消口时，一次失败的回调就把「生成链接」永久禁用了。
    const cancelFfa = ui.button('取消登录', {
      variant: 'danger',
      size: 'sm',
      onClick: () =>
        attemptAction(cancelFfa, async () => {
          await call('cancel');
          resetAttempt();
          renderLogin();
          showOk('已取消这次登录。');
        }),
    });
    loginBody.append(cancelFfa);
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
        await load({ quiet: true });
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
      await load({ quiet: true });
    } catch (error) {
      resetAttempt();
      renderLogin();
      showError(error);
    } finally {
      pollInFlight = false;
    }
  }

  /** quiet：动作刚报过结果，这次刷新只更新数据，不覆盖状态行。 */
  async function load(options) {
    try {
      const state = await call('state');
      // null 与 undefined 都当成「没有登录段」，渲染函数只判 null。
      login = state.login ?? null;
      renderSummary();
      renderLogin();
      if (options?.quiet === true) return;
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

/** 目标始终是编辑器当前草稿。候选和预览只活在当前视图内，取消时没有要回滚的写入。 */
function renderMix(ui, body, { target, names, active, dirty, call, write, showOk, showError }) {
  const sources = new Map();
  const history = ui.h('div', 'bd-note');
  const selection = ui.h('div', 'bd-rail');
  const preview = ui.h('div', 'bd-embedded');
  let lastMerge;
  const bar = ui.rowbar();
  let generation = 0;
  const button = (text, fn, primary = false) =>
    ui.button(text, { size: 'sm', ...(primary ? { variant: 'primary' } : {}), onClick: fn });
  const note = (text) => ui.h('div', 'bd-registry-meta bd-receipt-confirm', text);
  const destination = { name: target.name, expectedHash: target.hash };
  let fusionToken;
  const discardFusion = token => call('mixFusion', [{ action: 'cancel', token }]).catch(() => {});
  const invalidate = () => {
    if (fusionToken) void discardFusion(fusionToken);
    fusionToken = undefined;
    generation += 1;
    preview.replaceChildren();
    dirty(sources.size);
  };
  const read = async (method, payload) => {
    const result = await call(method, [payload]);
    if (!result.ok) throw new Error(errorText(result));
    return result;
  };
  const sourceNames = names.filter((name) => name !== target.name);
  const picker = ui.select({ options: sourceNames, value: sourceNames[0] ?? '' });
  picker.setAttribute('aria-label', '选择来源草稿');
  const pickBar = ui.rowbar();
  const addPack = button('添加整包', () => add('pack'));
  const addModule = button('选择模块', () => add('module'));
  pickBar.append(picker, addPack, addModule);
  body.append(
    ui.h('h4', null, `合入草稿「${target.name}」`),
    note('先把来源包导入为其他草稿。添加整包会选中所有模块，可逐项去掉。最多选择 32 份来源。'),
    note('只合入纯数据模块。来源的全局提示、定时任务、使用者设置、凭据和授权都不会带入。'),
    history,
    sourceNames.length ? pickBar : ui.placeholder('请先导入或创建另一份草稿，再刷新列表。'),
    selection, bar, preview,
  );

  async function add(kind) {
    const name = picker.value;
    if (!name || sources.has(name)) return showError('请选择还没有添加的来源。');
    const mine = ++generation;
    preview.replaceChildren();
    const release = ui.disable(picker, addPack, addModule);
    try {
      const info = await read('mixSource', { name });
      if (!active() || mine !== generation) return;
      const modules = info.modules.map((m) => ({ ...m, chosen: kind === 'pack', to: m.id, conflictGroupOverride: '' }));
      sources.set(name, { info, kind, modules, fields: new Map() });
      const next = sourceNames.find((n) => !sources.has(n));
      if (next) picker.value = next;
      paint();
      showOk(`已添加「${name}」，请核对选中的模块和权限。`);
    } catch (error) {
      if (active() && mine === generation) showError(error);
    } finally {
      release.dispose();
    }
  }

  function textField(label, name, value, update) {
    const input = ui.input({ value, onInput: (text) => { update(text.trim()); invalidate(); } });
    input.setAttribute('aria-label', name);
    return ui.field(label, input);
  }

  function renderSource({ info, modules, fields }) {
    const { name, id, version, license } = info;
    const card = ui.sheet({ title: name });
    card.el.classList.add('bd-registry-row');
    const row = ui.rowbar();
    row.append(ui.pill(`${id} · ${version}`), ui.pill(license || '未声明许可'),
      button('移除来源', () => { sources.delete(name); paint(); }));
    card.body.append(row, note(`来源摘要 ${info.sourceDigest.slice(0, 12)}…`));
    if (info.excluded.length) card.body.append(note(`跳过${info.excluded.join('、')}。`));
    for (const mod of modules) {
      const flag = ui.checkbox(mod.id, {
        checked: mod.chosen,
        onChange: (checked) => { mod.chosen = checked; paint(); },
      });
      const section = ui.h('div', 'mix-module bd-registry-row');
      const dependencies = ui.rowbar();
      dependencies.append(note(`模块依赖（必需）　${mod.requires.join('、') || '无'}`),
        note(`弱关联（可选）　${mod.usesIfActive.join('、') || '无'}`));
      section.append(flag.el, dependencies, note(`资源　${mod.resources.join('、')}`),
        note(`权限　${mod.permissions.join('、') || '无'}`));
      if (mod.conflictGroup) {
        section.append(note(`原冲突组　${mod.conflictGroup}　优先级　${mod.priority ?? '未设置'}`));
      }
      if (mod.timed) section.append(note('这个模块的定时任务将跳过。'));
      if (mod.credentials?.length) section.append(note('这个模块的凭据绑定将跳过。'));
      if (mod.chosen) {
        const keys = ui.rowbar();
        const prefix = `${name} 的 ${mod.id}`;
        keys.append(textField('目标编号', `${prefix} 目标编号`, mod.to, (v) => { mod.to = v; }),
          textField('冲突组（留空沿用原值）', `${prefix} 冲突组`, mod.conflictGroupOverride,
            (v) => { mod.conflictGroupOverride = v; }));
        section.append(keys);
      }
      card.body.append(section);
    }
    if (info.panelKeys.length) {
      const keys = ui.h('details', 'bd-note');
      keys.append(ui.h('summary', 'bd-rail-title', `面板键改名 · ${info.panelKeys.length} 项`),
        note('只带入选中模块实际使用的字段和依赖。重名时为不同来源指定不同的键。'));
      for (const key of info.panelKeys) {
        keys.append(textField(key, `${name} 的面板键 ${key}`, fields.get(key) ?? key, (v) => {
          if (v === key) fields.delete(key);
          else fields.set(key, v);
        }));
      }
      card.body.append(keys);
    }
    return card.el;
  }

  function paint() {
    invalidate();
    if (lastMerge) renderHistory(lastMerge);
    selection.replaceChildren(...[...sources.values()].map(renderSource));
    bar.replaceChildren();
    if (!sources.size) return;
    const count = [...sources.values()].reduce((n, s) => n + s.modules.filter((m) => m.chosen).length, 0);
    bar.append(ui.pill(`已选 ${count} 个模块`),
      button('预览混搭', () => showPreview(false), true),
      button('辅助融合', () => showPreview(true)),
      button('清空选择', () => { sources.clear(); paint(); showOk('已清空选择，保留原稿。'); }));
  }

  async function showPreview(fusion) {
    if (lastMerge?.archiveId) return showError('请先备份损坏记录，或恢复记录后刷新。当前选择会保留到备份完成。');
    const choices = [];
    for (const [name, source] of sources) {
      const selections = source.modules.filter((m) => m.chosen).map((m) => ({
        from: m.id, to: m.to, ...(m.conflictGroupOverride ? { conflictGroup: m.conflictGroupOverride } : {}),
      }));
      if (!selections.length) return showError(`请在「${name}」勾选模块或移除这个来源。`);
      choices.push({ name, hash: source.info.hash, kind: source.kind, selections,
        panelNames: Object.fromEntries(source.fields) });
    }
    const request = { ...destination, sources: choices };
    invalidate();
    const mine = generation;
    try {
      if (fusion) {
        const scope = await read('mixFusion', { action: 'scope', ...request });
        if (!active() || mine !== generation) return discardFusion(scope.token);
        fusionToken = scope.token;
        return renderFusion(scope, mine);
      }
      const result = await read('mixPreview', request);
      if (active() && mine === generation) renderPreview(result, request, mine);
    } catch (error) {
      if (active() && mine === generation) showError(error);
    }
  }

  function renderFusion(scope, mine) {
    let busy = false;
    let choices;
    let comparison;
    const alive = () => active() && generation === mine;
    const cancel = () => { invalidate(); showOk('已取消融合，原稿未改变。'); };
    const actions = (...items) => {
      const row = ui.rowbar();
      row.append(...items, button('取消融合', cancel));
      preview.append(row);
    };
    const step = async (action, args, render) => {
      if (!alive() || busy) return;
      busy = true;
      try {
        const result = await read('mixFusion', { action, token: fusionToken, ...args });
        if (!alive()) return discardFusion(result.token);
        fusionToken = result.token;
        preview.replaceChildren();
        render(result);
      } catch (error) {
        if (alive()) showError(error);
      } finally {
        busy = false;
      }
    };
    const list = (items) => items.join('、') || '无';
    const trigger = (m) => `when ${JSON.stringify(m.when)} · unless ${JSON.stringify(m.unless)}`;
    const { offer, materials } = scope;
    preview.append(ui.h('h3', null, '第 1 步 / 共 4 步 · 范围与费用'),
      note('将所选来源融成一个新模块。只保留基础模块的工具和依赖。手工比较不发送材料，费用为零。'));
    if (offer) {
      preview.append(note(`${offer.model} · 上下文 ${offer.contextWindow} token · 比较和生成各 1 次，合计上限 ${offer.maxCostPerCall * 2} ${offer.currency}`),
        note('模型只收到下列触发条件、注入通道及你摘录的原文。生成时另发取舍和引导。请排除隐私和凭据。'));
    } else {
      preview.append(note('宿主未提供已授权且有费用上限的模型，本次仅用手工流程。'));
    }
    const excerpts = materials.map(m => {
      preview.append(note(`${m.label} · ${trigger(m)} · inject ${list(m.inject)}`));
      if (!offer) return;
      const details = ui.h('details', 'bd-note');
      details.append(ui.h('summary', null, '查看本地提示词'), note(m.prompt));
      const field = ui.textarea({ rows: 2, value: '' });
      field.setAttribute('aria-label', `${m.label} 摘录`);
      preview.append(details, ui.field('允许发送的原文摘录（留空不发正文）', field));
      return field;
    });
    const compare = (useModel) => step('compare', {
      confirmed: true, useModel, excerpts: useModel ? excerpts.map(e => e.value) : [],
    }, result => { comparison = result; showChoices(); });
    const manual = button('确认范围，手工比较', () => compare(false), true);
    if (offer) actions(manual, button('同意范围和费用，调用模型比较', () => compare(true)));
    else actions(manual);

    function showChoices() {
      const { modules, opinions, findings } = comparison;
      preview.append(ui.h('h3', null, '第 2 步 / 共 4 步 · 只读比较'),
        note('静态证据来自已通过校验的草稿。未运行模块，不能据此判断实际效果。'));
      modules.forEach((m, i) => {
        const card = ui.sheet({ title: m.label });
        if (i > 0) {
          card.body.append(note(`与首项相比，清单${m.sameManifest ? '相同' : '不同'}，提示词${m.samePrompt ? '相同' : '不同'}。下列字段中有差异的项 · ${list(m.changed)}`));
        }
        card.body.append(note(`${m.file} · ${trigger(m)} · inject ${list(m.inject)}`),
          note(`必需 ${list(m.requires)} · 弱关联 ${list(m.usesIfActive)} · 权限 ${list(m.permissions)}`),
          note(`${m.promptFile} · ${m.prompt}`));
        if (opinions[i]) card.body.append(note(`模型判断 · ${opinions[i]}`));
        preview.append(card.el);
      });
      for (const f of findings) preview.append(note(`静态证据 · ${f.evidence}`));
      preview.append(ui.h('h3', null, '第 3 步 / 共 4 步 · 引导与锁定'));
      const options = modules.map((m, i) => ({ value: String(i), label: m.label }));
      const pick = (label, index) => {
        const input = ui.select({ value: String(index), options });
        input.setAttribute('aria-label', label);
        preview.append(ui.field(label, input));
        return input;
      };
      const base = pick('基础模块', choices?.base ?? 0);
      const when = pick('触发条件来源', choices?.trigger ?? 0);
      const prompt = pick('提示词来源', choices?.prompt ?? 1);
      const lockTrigger = ui.checkbox('锁定触发条件', { checked: choices?.lockTrigger ?? true });
      const lockPrompt = ui.checkbox('锁定提示词原文', { checked: choices?.lockPrompt ?? !opinions.length });
      const noNew = ui.checkbox('禁止新增权限', { checked: choices?.noNewPermissions ?? true });
      const guide = ui.textarea({ value: choices?.guidance ?? '', rows: 2 });
      guide.setAttribute('aria-label', '融合引导');
      preview.append(lockTrigger.el, lockPrompt.el, noNew.el, ui.field('融合引导（手工模式只作记录）', guide));
      actions(button('锁定并检查方案', () => {
        choices = { base: Number(base.value), trigger: Number(when.value), prompt: Number(prompt.value),
          lockTrigger: lockTrigger.checked, lockPrompt: lockPrompt.checked,
          noNewPermissions: noNew.checked, guidance: guide.value };
        return step('lock', { choices }, showPlan);
      }, true));
    }

    const back = () => step('back', {}, showChoices);
    function showPlan({ impact, model }) {
      const label = i => comparison.modules[i].label;
      preview.append(ui.h('h3', null, '第 4 步 / 共 4 步 · 生成隔离候选'),
        note(`基础 ${label(choices.base)} → ${impact.target} · 必需 ${list(impact.requires)} · 弱关联 ${list(impact.usesIfActive)}`),
        note(`触发 ${label(choices.trigger)}${choices.lockTrigger ? '（锁定）' : ''} · 提示词 ${label(choices.prompt)}${choices.lockPrompt ? '（锁定）' : ''}`),
        note(`预计新增权限 ${list(impact.added)}${choices.noNewPermissions ? '（禁止新增）' : ''}`),
        note(`引导 · ${choices.guidance || '无'}`),
        note(model ? '开始融合将向已确认的模型发送材料、取舍和引导。' : '按取舍手工生成，不调用模型。'));
      const generate = manual => step('generate', { start: true, manual }, ({ preview: result }) => {
        renderPreview(result, { ...destination, action: 'adopt', token: fusionToken, confirmed: true }, mine, back);
      });
      const start = button('开始融合', () => generate(!model), true);
      const revise = button('返回调整', back);
      if (model) actions(start, button('改用手工生成', () => generate(true)), revise);
      else actions(start, revise);
    }
  }

  function renderPreview(result, request, mine, back) {
    const group = (title, lines, blocking = false, folded = false) => {
      if (!lines.length) return;
      const part = ui.h('details', 'bd-note');
      part.open = !folded;
      part.append(ui.h('summary', 'bd-rail-title', `${title} · ${lines.length} 项`));
      for (const line of lines) {
        const item = ui.h('div', 'bd-registry-row bd-receipt-confirm');
        item.append(blocking ? badLine(ui, line) : ui.h('div', 'bd-rail-line', line));
        part.append(item);
      }
      preview.append(part);
    };
    const title = back ? '隔离候选 · 尚未写入草稿' : result.blockers.length ? '需要调整后再预览' : '合并预览';
    if (result.blockers.length) showError('还有未解决的冲突，请检查下方预览。草稿未改变。');
    else showOk('已生成预览，草稿还未改变。');
    preview.append(ui.h('h3', null, title));
    if (back) {
      group('文件差异', result.differences);
      group('触发与依赖', [
        `when ${JSON.stringify(result.when)} · unless ${JSON.stringify(result.unless)}`,
        `必需 ${result.requires.join('、') || '无'} · 弱关联 ${result.usesIfActive.join('、') || '无'}`,
        `权限 ${result.permissions.join('、') || '无'}`,
      ]);
      if (result.originalPrompt !== undefined) group('基础模块提示词', [result.originalPrompt]);
      group('候选提示词全文', [result.prompt]);
    }
    group('待解决', result.blockers, true);
    group('来源与目标', result.mapping.map((m) => `${m.sourceId} ${m.sourceVersion} · ${m.from} → ${m.to}`));
    group('新增权限', result.added);
    group('自动修改的引用', result.changes);
    group('未带入的内容', result.notes);
    const headings = { name: '同名', implementation: '同一实现', effect: '写入和发消息', similarity: '功能对照' };
    for (const [kind, label] of Object.entries(headings)) {
      const lines = result.findings.filter((f) => f.kind === kind && !f.blocking).map((f) => f.evidence);
      group(label, lines, false, kind === 'similarity' && lines.length > 1);
    }
    group('人工清单 · 原文保留', result.manual);
    const row = ui.rowbar();
    if (result.previewId) {
      let reviewed = !result.manual.length;
      const conflicts = result.findings.filter((entry) => entry.needsReview);
      const kept = new Set();
      const ready = () => reviewed && kept.size === conflicts.length;
      const apply = button(back ? '确认采纳' : '确认合并', () => {
        if (!ready() || mine !== generation) return;
        const keepExclusive = conflicts.map((entry) => entry.modules);
        return write(back ? 'mixFusion' : 'mixApply', { ...request, previewId: result.previewId, reviewed, keepExclusive });
      }, true);
      apply.disabled = !ready();
      if (!reviewed) {
        const check = ui.checkbox('已核对人工清单', {
          checked: false, onChange: (on) => { reviewed = on; apply.disabled = !ready(); },
        });
        preview.append(check.el);
      }
      if (conflicts.length) {
        preview.append(ui.h('h4', null, '主动联系取舍'), note('这些模块可能主动发消息。可以按冲突组保留，也可取消预览，返回来源只选一份。'));
        for (const entry of conflicts) {
          const choice = ui.checkbox(`保留 ${entry.modules.join('、')}，按冲突组互斥`, {
            checked: false,
            onChange: (on) => {
              if (on) kept.add(entry);
              else kept.delete(entry);
              apply.disabled = !ready();
            },
          });
          preview.append(choice.el);
        }
      }
      row.append(apply);
    }
    if (back) row.append(button('返回调整', back));
    row.append(button('取消预览', () => { invalidate(); showOk('已取消预览，保留原稿和本次选择。'); }));
    preview.append(row);
  }

  function renderHistory(result) {
    lastMerge = result;
    history.replaceChildren();
    if (!result.ok) {
      history.append(badLine(ui, result.reason));
      if (result.archiveId) {
        const recovery = ui.rowbar();
        recovery.append(button('备份损坏记录', () => {
          recovery.replaceChildren(
            note('草稿内容不变。损坏的记录将原样移到备份文件，这份损坏记录里的来源映射和撤销快照不再使用。如果有完好的记录，也可取消后自行还原再刷新。'),
            button('确认备份并重新记录', async () => {
              if (!active() || result !== lastMerge) return;
              const done = await write('mixArchiveHistory', { ...destination, archiveId: result.archiveId });
              if (done?.ok && active()) {
                invalidate();
                await loadHistory();
              }
            }),
            button('取消备份', () => renderHistory(result)),
          );
        }));
        history.append(recovery);
      }
    }
    if (result.mapping?.length) {
      const details = ui.h('details');
      details.append(ui.h('summary', null, `已合入的来源记录 · ${result.mapping.length} 项`));
      for (const m of result.mapping) {
        details.append(note(`${m.sourceId} ${m.sourceVersion} · ${m.sourceDigest.slice(0, 12)}… · ${m.from} → ${m.to}`));
      }
      history.append(details);
    }
    const row = ui.rowbar();
    const exportButton = button('导出当前纯数据包', () => {
      if (!sources.size) return write('mixExport', destination);
    });
    exportButton.disabled = sources.size > 0;
    row.append(exportButton);
    if (sources.size) row.append(note('请先确认合并或清空选择，再导出已保存的草稿。'));
    if (result.canUndo && !sources.size) {
      row.append(button('撤销整次混搭', () => {
        if (sources.size) return showError('请先清空本次选择，再撤销上次混搭。');
        row.replaceChildren(note('将恢复上次合并前的全部草稿文件，无法逐个撤销。'),
          button('确认撤销', () => { if (!sources.size) return write('mixUndo', destination); }),
          button('保留当前草稿', () => renderHistory(result)));
      }));
    }
    history.append(row);
  }

  async function loadHistory() {
    try {
      const result = await call('mixHistory', [destination]);
      if (active()) renderHistory(result);
    } catch (error) {
      if (active()) history.replaceChildren(badLine(ui, String(error)));
    }
  }
  void loadHistory();
}

function mountEditor(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '表单、节点与混搭',
    desc: '用表单或节点画布编辑草稿，也可以从其他草稿选入模块。先预览再保存。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const draftSelect = ui.select({
    options: [],
    onChange: (value) => {
      if (!confirmDiscard()) {
        draftSelect.value = current === null ? value : current.name;
        return;
      }
      void open(value);
    },
  });
  draftSelect.setAttribute('aria-label', '选择草稿');
  const refresh = ui.button('刷新草稿', { size: 'sm', onClick: () => void loadDrafts() });
  const toolbar = ui.rowbar();
  toolbar.append(draftSelect, refresh, status);

  const viewBar = ui.rowbar();
  const formTab = ui.button('表单视图', { size: 'sm', onClick: () => switchView('form') });
  const nodeTab = ui.button('节点视图', { size: 'sm', onClick: () => switchView('node') });
  const mixTab = ui.button('混搭', { size: 'sm', onClick: () => switchView('mix') });
  viewBar.append(formTab, nodeTab, mixTab);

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
  const removals = new Set();
  /** 节点视图的未保存改动：按提交顺序排列的 NodeEdit。 */
  let nodeEdits = [];
  const pendingNodeFields = new Map();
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
  let saving = false;
  let draftNames = [];
  let mixGeneration = 0;
  let mixPending = 0;

  function setReading(reading) {
    // 选草稿可以抢先发起新读取；读完前不允许继续改写旧草稿。
    body.inert = viewBar.inert = actions.inert = reading || saving;
  }

  function invalidatePreview() {
    nodeSequence += 1;
    previewBody.replaceChildren();
  }

  function resetDraft(result) {
    mixGeneration += 1;
    mixPending = 0;
    current = result;
    edits = new Map();
    removals.clear();
    nodeEdits = [];
    pendingNodeFields.clear();
    nodeModel = result?.nodeModel ?? { files: [] };
    errors = new Map();
    nodeErrors = new Map();
    for (const timer of [...timers.values(), ...nodeTimers.values()]) clearTimeout(timer);
    timers.clear();
    nodeTimers.clear();
    generations.clear();
    nodeGenerations.clear();
    invalidatePreview();
  }
  ctx.signal?.addEventListener('abort', () => {
    loadSequence += 1;
    resetDraft(null);
  }, { once: true });
  /** 只记打开的页签，重新打开混搭时不恢复旧选择或确认。 */
  const lastView = memoGet(ctx, 'editor.view', 'form');
  let view = lastView === 'node' || lastView === 'mix' ? lastView : 'form';

  const pendingCount = () => edits.size + nodeEdits.length + removals.size + mixPending;

  /** 切草稿与刷新都会丢掉未保存改动：先问一句（宿主没有 confirm 时不拦）。 */
  function confirmDiscard() {
    if (saving) return false;
    if (pendingCount() === 0) return true;
    if (typeof confirm !== 'function') return true;
    return confirm(`还有 ${pendingCount()} 处未保存改动，切换或刷新草稿会丢掉。确定继续？`);
  }

  // 离开拦截：有未保存改动时先提示（宿主没有 guardLeave 时退化为仅提示）。
  ctx.guardLeave?.(() =>
    pendingCount() === 0
      ? null
      : `还有 ${pendingCount()} 处未保存改动，确定离开？`,
  );

  function switchView(next) {
    if (next === view || viewBar.inert) return;
    if (next === 'mix' && pendingCount()) {
      showError('表单或节点还有未保存的改动，请先保存或刷新。');
      return;
    }
    if (view === 'mix' && mixPending && !confirmDiscard()) return;
    if (next === 'mix') invalidatePreview();
    mixPending = 0;
    view = next;
    memoSet(ctx, 'editor.view', next);
    // 表单与节点共用未保存改动。混搭单独预览和确认，不能覆盖两边正在编辑的内容。
    render();
    if (pendingCount() > 0) showOk(`已切换视图；${pendingCount()} 处未保存改动仍在。`);
  }

  function editList() {
    return [...edits.entries()].map(([key, value]) => {
      const split = key.indexOf('\u0000');
      return { file: key.slice(0, split), key: key.slice(split + 1), value };
    });
  }

  function draftChanges() {
    return {
      name: current.name,
      edits: editList(),
      ...(nodeEdits.length ? { nodeEdits } : {}),
      ...(removals.size ? { removeUnknown: [...removals] } : {}),
    };
  }

  async function loadDrafts() {
    if (!confirmDiscard()) return;
    const mine = ++loadSequence;
    setReading(true);
    try {
      const result = await call('drafts');
      if (mine !== loadSequence) return;
      if (!result.ok) throw new Error(errorText(result));
      const names = (result.drafts ?? []).map((entry) =>
        typeof entry === 'string' ? entry : entry.name,
      );
      draftNames = names;
      draftSelect.replaceChildren(
        ...names.map((name) => {
          const option = ui.h('option', null, name);
          option.value = name;
          return option;
        }),
      );
      if (names.length === 0) {
        // 目录空了就不能再留着上一份草稿的未保存改动与保存通道。
        resetDraft(null);
        draftSelect.value = '';
        body.replaceChildren(ui.placeholder('草稿目录里还没有草稿：先用导入或模板建一个。'));
        previewBody.replaceChildren();
        showOk('草稿目录为空。');
        return;
      }
      // 刷新不跳草稿：当前草稿还在列表里就留在它上面。
      const next = current !== null && names.includes(current.name) ? current.name : names[0];
      draftSelect.value = next;
      await open(next);
    } catch (error) {
      if (mine === loadSequence) showError(error);
    } finally {
      if (mine === loadSequence) setReading(false);
    }
  }

  async function open(name) {
    if (!name) return;
    const mine = ++loadSequence;
    setReading(true);
    invalidatePreview();
    try {
      const result = await call('read', [{ name }]);
      if (mine !== loadSequence) return;
      if (!result.ok) throw new Error(errorText(result));
      resetDraft(result);
      draftSelect.value = name;
      render();
      const issues = Array.isArray(result.issues) ? result.issues.length : 0;
      showOk(`已读取 ${name}：${result.files?.length ?? 0} 个文件，${issues} 处校验问题。`);
    } catch (error) {
      if (mine !== loadSequence) return;
      // 读失败时 current 还是旧草稿：下拉不能停在新名字上，否则保存会写错草稿。
      draftSelect.value = current?.name ?? '';
      showError(error);
    } finally {
      if (mine === loadSequence) setReading(false);
    }
  }

  function render() {
    body.replaceChildren();
    previewBody.replaceChildren();
    // 同时告诉读屏软件当前选中的视图，保留宿主添加的按钮类名。
    for (const [tab, active] of [
      [formTab, view === 'form'],
      [nodeTab, view === 'node'],
      [mixTab, view === 'mix'],
    ]) {
      tab.setAttribute('aria-pressed', String(active));
      for (const cls of ['active', 'is-primary']) {
        if (active) tab.classList.add(cls);
        else tab.classList.remove(cls);
      }
    }
    const mine = ++mixGeneration;
    if (current === null) return;
    if (view === 'mix') {
      actions.replaceChildren();
      renderMix(ui, body, {
        target: current, names: draftNames, showOk, showError, call,
        active: () => mine === mixGeneration,
        dirty: (n) => { if (mine === mixGeneration) mixPending = n; },
        write: (method, arg) => { if (mine === mixGeneration) return saveMix(method, arg); },
      });
      return;
    }
    actions.replaceChildren(previewButton, saveButton);
    if (view === 'node') {
      renderNodeCanvas();
      return;
    }
    renderRepairs();
    for (const section of current.model?.sections ?? []) renderSection(section);
  }

  async function saveMix(method, arg) {
    if (saving || body.inert) return;
    saving = true;
    setReading(false);
    const release = ui.disable(draftSelect, refresh);
    try {
      const result = await call(method, [arg]);
      if (ctx.signal?.aborted) return;
      if (!result.ok) throw new Error(errorText(result));
      if (method === 'mixArchiveHistory') {
        showOk(`已备份到 mix-history/${result.backup}。草稿内容不变，可重新预览混搭。`);
        return result;
      }
      if (method === 'mixExport') {
        showOk(`已导出当前已保存的纯数据包，未签名。文件在 ${result.file}`);
      } else {
        await open(arg.name);
        if (current?.hash === result.digest) {
          const done = method === 'mixUndo' ? '已还原合并前的草稿。' : '已合并并保存。可撤销最近一次混搭。';
          const backup = result.leftoverBackup ? ` 旧备份尚在 ${result.leftoverBackup}` : '';
          if (result.historyWarning) showError(result.historyWarning + backup);
          else showOk(done + backup);
        }
      }
    } catch (error) {
      showError(error);
    } finally {
      saving = false;
      setReading(false);
      release.dispose();
    }
  }

  function issueText(issue) {
    const field = issue.fieldPath?.join(' › ') ?? issue.field;
    const where = [issue.file, field].filter(Boolean).join(' · ');
    return `${issue.code} ${where}：${issue.message}${issue.remedy ?? ''}`;
  }

  function renderRepairs() {
    const problems = (current.issues ?? []).filter(issue => issue.remedy);
    if (!problems.length) return;
    const card = ui.sheet({
      title: '需要核对的字段',
      desc: '这里列出打开草稿时发现的问题。只有未知字段可以标记删除，保存前可预览或撤销，保存时连同内容一起删除。',
    });
    body.append(card.el);
    for (const issue of problems) {
      card.body.append(ui.h('div', 'issue', issueText(issue)));
      if (!issue.file || !issue.fieldPath) continue;
      // 旧版服务端没有操作标志，只在这时按它能处理的两种诊断回退。
      const removable = issue.canRemoveUnknown ?? (issue.code === 'E_UNKNOWN_FIELD' || issue.code === 'E_TOOL_SHAPE');
      if (!removable) continue;
      const id = JSON.stringify([issue.file, ...issue.fieldPath]);
      const label = () => removals.has(id) ? '撤销删除' : '标记删除';
      const button = ui.button(label(), {
        size: 'sm',
        onClick: () => {
          if (saving) return;
          if (!removals.delete(id)) removals.add(id);
          invalidatePreview();
          update();
          showOk(`已标记删除 ${removals.size} 个未知字段。保存前可预览核对。`);
        },
      });
      function update() {
        button.textContent = label();
        button.setAttribute('aria-label', `${label()} · ${issue.file} · ${issue.fieldPath.join(' › ')}`);
        button.setAttribute('aria-pressed', String(removals.has(id)));
      }
      update();
      card.body.append(button);
    }
  }

  function renderSection(section) {
    const card = ui.sheet({ title: section.label, desc: section.description });
    body.append(card.el);
    if (section.problem) {
      card.body.append(badLine(ui, `${section.problem.code}：${section.problem.reason}`));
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
    const draft = current;
    const name = draft.name;
    try {
      const result = await call('validateField', [{ name, file, key: fieldKey, value }]);
      if (current !== draft || generations.get(key) !== generation) return;
      showFieldError(result.ok ? null : result);
    } catch (error) {
      if (current !== draft || generations.get(key) !== generation) return;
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
    announce(errorLine, false);
    const showFieldError = (result) => {
      if (result === null) {
        errorLine.textContent = '';
        errorLine.classList.remove('bad');
        announce(errorLine, false);
        errors.delete(key);
        return;
      }
      errorLine.textContent = `${result.code}：${result.reason}`;
      errorLine.classList.add('bad');
      announce(errorLine, true);
      errors.set(key, result);
    };
    const known = errors.get(key);
    if (known) showFieldError(known);

    /** 记录改动并排一次校验；清空即撤回改动（不写空值）。 */
    const update = (next) => {
      invalidatePreview();
      if (next === undefined) {
        clearTimeout(timers.get(key));
        timers.delete(key);
        generations.set(key, (generations.get(key) ?? 0) + 1);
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
    // 旁边那行 div 不是 label：控件自己要有可读名字，读屏才念得出来。
    control.setAttribute('aria-label', field.label);
    wrap.append(control, errorLine);
    return wrap;
  }

  async function preview() {
    if (current === null) {
      showError('先选择一个草稿。');
      return;
    }
    const mine = ++nodeSequence;
    previewBody.replaceChildren(ui.placeholder('预览中…'));
    try {
      const result = await call('preview', [draftChanges()]);
      if (mine !== nodeSequence) return;
      // 结构化失败既没有 problems 也没有 issues：不能落到「校验通过」那条分支。
      if (result.ok !== true && !Array.isArray(result.problems) && !Array.isArray(result.issues)) {
        previewBody.replaceChildren(badLine(ui, errorText(result)));
        return;
      }
      if (result.nodeModel && !result.problems?.length) {
        nodeModel = result.nodeModel;
        pendingNodeFields.clear();
      }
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
        previewBody.append(ui.h('div', 'issue', issueText(issue)));
      }
      for (const file of result.changed ?? []) {
        previewBody.append(ui.h('h4', 'mono', file.path));
        previewBody.append(ui.h('pre', 'mono', file.text));
      }
    } catch (error) {
      if (mine === nodeSequence) previewBody.replaceChildren(badLine(ui, String(error)));
    }
  }

  async function save() {
    if (current === null) {
      showError('先选择一个草稿。');
      return;
    }
    if (!pendingCount()) {
      showOk('没有改动。');
      return;
    }
    if (saving || actions.inert) return;
    saving = true;
    setReading(false);
    const release = ui.disable(saveButton, previewButton, draftSelect, refresh);
    try {
      const result = await call('save', [{ ...draftChanges(), expectedHash: current.hash }]);
      if (!result.ok) {
        if (result.code === 'E_EDITOR_CONFLICT') {
          // 冲突不覆盖，也不清掉用户的改动（表单与节点两边都留着）：重新读草稿后再决定。
          showError(`${result.code}：${result.reason}`);
          return;
        }
        if (result.issues?.length) {
          previewBody.replaceChildren(...result.issues.map(issue => ui.h('div', 'issue', issueText(issue))));
        }
        throw new Error(errorText(result));
      }
      showOk(`已保存：${result.name}（${String(result.hash).slice(0, 12)}…）`);
      if (!ctx.signal?.aborted) await open(result.name);
    } catch (error) {
      showError(error);
    } finally {
      saving = false;
      setReading(false);
      release.dispose();
    }
  }

  /* ── 节点画布：只渲染共享包给的节点树，动作就是一条现成的改动 ── */

  function pushNodeEdit(edit) {
    invalidatePreview();
    // set/remove 说的是「这个字段最后是什么」：先摘掉同一字段的旧 set/remove 再追加。
    // 原地替换会留下尾部的 remove，把「输入→清空→再输入」刚打的字删掉。
    if (edit.op === 'set' || edit.op === 'remove') {
      const pathText = JSON.stringify(edit.path);
      nodeEdits = nodeEdits.filter(
        (item) =>
          !(
            (item.op === 'set' || item.op === 'remove') &&
            item.file === edit.file &&
            JSON.stringify(item.path) === pathText
          ),
      );
      nodeEdits.push(edit);
      return;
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
        card.body.append(badLine(ui, `${file.problem.code}：${file.problem.reason}`));
        continue;
      }
      if ((file.structures ?? []).length === 0) {
        card.body.append(ui.placeholder('这个文件没有可编辑的节点结构。'));
        continue;
      }
      for (const structure of file.structures) card.body.append(renderNode(structure, 0));
      if (file.truncated) card.body.append(badLine(ui, '节点太多，只展开了前一部分。'));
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
    // 单字段输入尚未拿到新节点树；切视图或折叠时也显示将要保存的值。
    const key = `${node.id}\u0000${field.key}`;
    if (pendingNodeFields.has(key)) field = { ...field, value: pendingNodeFields.get(key) };
    const errorLine = ui.h('div', 'field-error');
    announce(errorLine, false);
    const known = nodeErrors.get(key);
    if (known) {
      errorLine.textContent = `${known.code}：${known.reason}`;
      errorLine.classList.add('bad');
      announce(errorLine, true);
    }

    const update = (next) => {
      const path = [...node.path, ...field.path];
      const edit =
        next === undefined
          ? field.path.length === 0
            ? { file: node.file, path, op: 'set', value: field.type === 'list' ? [] : '' }
            : { file: node.file, path, op: 'remove' }
          : { file: node.file, path, op: 'set', value: next };
      pendingNodeFields.set(key, next);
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
    // 旁边那行 div 不是 label：控件自己要有可读名字，读屏才念得出来。
    control.setAttribute('aria-label', field.label);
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
    const draft = current;
    const name = draft.name;
    try {
      const result = await call('validateNode', [{ name, edit }]);
      if (current !== draft || nodeGenerations.get(key) !== generation) return;
      if (result.ok) {
        nodeErrors.delete(key);
        errorLine.textContent = '';
        errorLine.classList.remove('bad');
        announce(errorLine, false);
        return;
      }
      const problem = { code: result.code ?? '错误', reason: result.reason ?? '未知原因' };
      nodeErrors.set(key, problem);
      errorLine.textContent = `${problem.code}：${problem.reason}`;
      errorLine.classList.add('bad');
      announce(errorLine, true);
    } catch (error) {
      if (current !== draft || nodeGenerations.get(key) !== generation) return;
      errorLine.textContent = String(error);
      errorLine.classList.add('bad');
      announce(errorLine, true);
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
      const result = await call('preview', [draftChanges()]);
      if (mine !== nodeSequence) return;
      if (result.ok !== true && !Array.isArray(result.problems) && !Array.isArray(result.issues)) {
        showError(errorText(result));
        return;
      }
      if ((result.problems ?? []).length > 0) {
        const first = result.problems[0];
        showError(`${first.code}：${first.reason}`);
        return;
      }
      // 不采纳 result.hash：那是当前磁盘哈希，采纳它就抹掉了乐观并发检查。
      if (result.nodeModel && !result.problems?.length) {
        nodeModel = result.nodeModel;
        pendingNodeFields.clear();
      }
      render();
      const issues = result.issues ?? [];
      showOk(
        issues.length === 0
          ? `节点改动已预览（${nodeEdits.length} 处，未落盘）。`
          : `节点改动已预览：${issues.length} 处校验问题（保存会被拒绝）。`,
      );
    } catch (error) {
      if (mine === nodeSequence) showError(error);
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
  draftSelect.setAttribute('aria-label', '选择草稿');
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
  // 按文件保留原文和结构化表单的原始输入，不把 JSON 解析结果写回表单。
  const rawEdits = new Map();
  const structuredEdits = new Map();
  const dirtyFiles = () => new Set([...rawEdits.keys(), ...structuredEdits.keys()]);
  // 写成功不代表已经读回。核对前不能用旧哈希写下一份，也不能把刚提交的文本丢掉。
  let pendingRead = null;
  const conflicts = new Set();
  function resetSource() {
    rawEdits.clear();
    structuredEdits.clear();
    conflicts.clear();
    source = pendingRead = null;
  }
  let sourceBusy = false;
  function setSourceBusy(busy) {
    sourceBusy = busy;
    draftSelect.disabled = refresh.disabled = body.inert = tabBar.inert = busy;
  }
  function discardSource() {
    const count = dirtyFiles().size;
    return !sourceBusy && (count === 0 ||
      (typeof confirm === 'function' && confirm(`有 ${count} 份源码未保存，切换或刷新草稿会丢掉。确定继续？`)));
  }
  ctx.guardLeave?.(() => {
    const count = dirtyFiles().size;
    return count ? `还有 ${count} 份源码未保存，确定离开？` : null;
  });
  /** 渲染代数：换页签或换草稿后，在途回执一律丢弃，不画进新的 body。 */
  let renderSeq = 0;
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
    if (!discardSource()) return;
    setSourceBusy(true);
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
        resetSource();
        renderSeq += 1;
        body.replaceChildren(ui.placeholder('草稿目录里还没有草稿：先用导入或模板建一个。'));
        showOk('草稿目录为空。');
        return;
      }
      selectDraft(names.includes(currentName) ? currentName : names[0]);
    } catch (error) {
      showError(error);
    } finally {
      setSourceBusy(false);
    }
  }

  function openDraft(name) {
    if (!discardSource()) {
      draftSelect.value = currentName ?? '';
      return;
    }
    selectDraft(name);
  }

  function selectDraft(name) {
    resetSource();
    currentName = draftSelect.value = name;
    render();
  }

  /** 异步渲染统一收错：失败要上屏，不能变成未处理的 promise 拒绝。 */
  function renderAsync(mine, run) {
    void run().catch((error) => {
      if (mine === renderSeq) body.append(badLine(ui, String(error)));
    });
  }

  function render() {
    for (const [id, button] of tabButtons) {
      if (id === tab) button.classList.add('active');
      else button.classList.remove('active');
    }
    body.replaceChildren();
    const mine = ++renderSeq;
    if (currentName === null) {
      body.append(ui.placeholder('先选一个草稿。'));
      return;
    }
    if (tab === 'source') renderAsync(mine, () => renderSource(mine));
    else if (tab === 'sdk') renderAsync(mine, () => renderSdk(mine));
    else if (tab === 'reviewed') renderAsync(mine, () => renderReviewed(mine));
    else if (tab === 'logs') renderLogs();
    else if (tab === 'tests') renderTests();
    else if (tab === 'signing') renderSigning();
    else renderAsync(mine, () => renderReview(mine));
  }

  async function renderSource(mine) {
    const name = requireDraft();
    if (name === null) return;
    if (source === null || source.name !== name) {
      const result = await call('source', [{ name }]);
      if (mine !== renderSeq) return;
      if (!result.ok) {
        body.append(badLine(ui, errorText(result)));
        return;
      }
      source = result;
    }
    if (mine !== renderSeq) return;
    if (pendingRead) {
      const retry = ui.button('重新核对源码', { size: 'sm', onClick: () => void retrySource() });
      body.append(ui.msgline(pendingRead.note, true), retry);
    }
    if (source.truncated) body.append(ui.msgline(source.note, true));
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
      const pending = ui.msgline();
      const showPending = () => {
        pending.textContent = rawEdits.has(file.file) ? '原文有改动，尚未保存。' : '';
      };
      const area = ui.textarea({
        value: rawEdits.get(file.file) ?? file.text,
        rows: 10,
        onInput: (text) => {
          if (text === file.text && !pendingRead && !conflicts.has(file.file)) rawEdits.delete(file.file);
          else rawEdits.set(file.file, text);
          showPending();
        },
      });
      area.setAttribute('aria-label', `${file.file} 原文`);
      showPending();
      const save = ui.button('保存原文', {
        size: 'sm',
        onClick: () => void saveSourceText(file.file, area.value),
      });
      if (conflicts.has(file.file)) {
        const keep = ui.button('保留我的输入', { size: 'sm', onClick: () => {
          conflicts.delete(file.file);
          if (area.value === file.text) rawEdits.delete(file.file);
          render();
        } });
        const take = ui.button('采用磁盘原文', { size: 'sm', onClick: () => {
          if (typeof confirm !== 'function' || !confirm('放弃这份文件的输入，改用下面的磁盘原文？')) return;
          conflicts.delete(file.file);
          rawEdits.delete(file.file);
          render();
        } });
        card.body.append(
          ui.msgline('磁盘上的原文也变了。请核对下面的磁盘版本和你的输入。保留输入后仍需手动保存。', true),
          ui.h('pre', 'mono', file.text), keep, take,
        );
      }
      const saveRow = ui.rowbar();
      saveRow.append(save, pending);
      card.body.append(area, saveRow);

      const edit = structuredEdits.get(file.file);
      const baseHash = edit?.baseHash ?? source.hash;
      function rememberEdit() {
        const input = { baseHash, pathText: pathInput.value, op: opSelect.value, valueText: valueArea.value };
        if (input.pathText || input.valueText || input.op !== 'set') structuredEdits.set(file.file, input);
        else structuredEdits.delete(file.file);
        return input;
      }
      const pathInput = ui.input({
        placeholder: '路径 JSON，如 ["when", 0]', value: edit?.pathText ?? '', onInput: rememberEdit,
      });
      const opSelect = ui.select({
        options: ['set', 'remove', 'insert'], value: edit?.op ?? 'set', onChange: rememberEdit,
      });
      const valueArea = ui.textarea({
        rows: 2, placeholder: '值（JSON；set / insert 必填）', value: edit?.valueText ?? '', onInput: rememberEdit,
      });
      const apply = ui.button('结构化写回', {
        size: 'sm',
        onClick: () => void applySourceEdit(file.file, rememberEdit()),
      });
      save.disabled = pendingRead !== null || conflicts.has(file.file);
      apply.disabled = save.disabled || baseHash !== source.hash;
      if (baseHash !== source.hash) {
        const confirmPath = ui.button('已核对结构化路径', { size: 'sm', onClick: () => {
          if (sourceBusy || pendingRead || conflicts.has(file.file)) return;
          const current = structuredEdits.get(file.file);
          if (current) current.baseHash = source.hash;
          render();
        } });
        confirmPath.disabled = save.disabled;
        card.body.append(
          ui.msgline('结构化输入基于旧版，列表下标可能已变化。请对照最新原文核对路径，确认后仍需手动写回。', true),
          confirmPath,
        );
      }
      const editRow = ui.rowbar();
      editRow.append(pathInput, opSelect, apply);
      card.body.append(
        ui.h('div', 'field-desc', '结构化改动走 yaml Document API：只动这一条路径，注释、键序与未知字段保留。'),
        editRow,
        valueArea,
      );
    }
  }

  async function checkSource(manual) {
    const { file, hash, submitted } = pendingRead;
    try {
      const next = await call('source', [{ name: currentName }]);
      if (!next.ok) throw new Error(errorText(next));
      if (next.name !== currentName || !next.hash || !Array.isArray(next.files)) throw new Error('草稿回执不完整');
      if (!manual && next.hash !== hash) throw new Error('草稿又有变化');
      const disk = new Map(next.files.map((item) => [item.file, item.text]));
      // 读回可能被截断。看不见的待保存项不能因为换了缓存而从编辑器消失。
      if (!disk.has(file) || [...dirtyFiles()].some((key) => !disk.has(key))) {
        throw new Error('文件已移走或本次读取被截断，请先复制输入再刷新草稿');
      }
      const previous = new Map(source.files.map((item) => [item.file, item.text]));
      for (const [key, text] of rawEdits) {
        if (disk.get(key) === text) {
          rawEdits.delete(key);
          conflicts.delete(key);
        } else if (key === file || disk.get(key) !== previous.get(key)) {
          conflicts.add(key);
        }
      }
      // 只清掉已写入且核对通过的那次输入，保留等待重读时的新改动。
      if (submitted && next.hash === hash && structuredEdits.get(file) === submitted) structuredEdits.delete(file);
      // 仅正常读回本次写入时，其他原文完全未变的文件可以沿用当前路径。
      if (!manual) {
        for (const [key, edit] of structuredEdits) {
          if (edit.baseHash === source.hash && disk.get(key) === previous.get(key)) edit.baseHash = next.hash;
        }
      }
      source = next;
      pendingRead = null;
      if (conflicts.size) showError('已读到新的磁盘版本，请逐份核对有冲突的原文。');
      else showOk(`已核对 ${file}（${next.hash.slice(0, 12)}…）`);
    } catch (error) {
      const state = pendingRead.written ? '已写入，但尚未核对' : '本次未写入';
      pendingRead.note = `${file} ${state}。当前保留原输入和上次读取的内容。\n${String(error)}`;
      showError(pendingRead.note);
    }
    render();
  }

  async function retrySource() {
    if (sourceBusy || !pendingRead) return;
    setSourceBusy(true);
    try {
      await checkSource(true);
    } finally {
      setSourceBusy(false);
    }
  }

  async function commitSource(file, method, change) {
    if (sourceBusy || pendingRead || conflicts.has(file) || !source?.hash || source.name !== currentName) return;
    setSourceBusy(true);
    try {
      const submitted = method === 'sourceSave' ? structuredEdits.get(file) : undefined;
      const result = await call(method, [{ name: currentName, ...change, expectedHash: source.hash }]);
      if (!result.ok) {
        if (result.code === 'E_EDITOR_CONFLICT') {
          pendingRead = { file, note: '草稿已经变动，本次未写入。请重新核对磁盘版本。' };
          render();
        }
        throw new Error(errorText(result));
      }
      pendingRead = { file, hash: result.hash, written: true, submitted };
      await checkSource(false);
    } catch (error) {
      showError(error);
    } finally {
      setSourceBusy(false);
    }
  }

  function saveSourceText(file, text) {
    return commitSource(file, 'sourceReplace', { file, text });
  }

  async function applySourceEdit(file, { baseHash, pathText, op, valueText }) {
    if (baseHash !== source?.hash) return;
    if (rawEdits.has(file)) {
      showError('这份文件有未保存的原文，请先保存原文再做结构化改动。');
      return;
    }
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
    await commitSource(file, 'sourceSave', {
      edits: [{ file, path, op, ...(op === 'remove' ? {} : { value }) }],
    });
  }

  async function renderSdk(mine) {
    const result = await call('sdk');
    if (mine !== renderSeq) return;
    if (!result.ok) {
      body.append(badLine(ui, errorText(result)));
      return;
    }
    body.append(
      ui.h('h4', null, `context 的键：${(result.contextKeys ?? []).join('、')}`),
      ui.h('pre', 'mono', String(result.text ?? '')),
    );
  }

  async function renderReviewed(mine) {
    const name = requireDraft();
    if (name === null) return;
    const result = await call('reviewed', [{ name }]);
    if (mine !== renderSeq) return;
    if (!result.ok) {
      body.append(badLine(ui, errorText(result)));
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
      output.replaceChildren(badLine(ui, String(error)));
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
      output.replaceChildren(badLine(ui, String(error)));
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
    try {
      const result = await call('signing');
      if (!result.ok) {
        output.replaceChildren(badLine(ui, errorText(result)));
        return;
      }
      output.replaceChildren(ui.h('pre', 'mono', String(result.text ?? '')));
    } catch (error) {
      output.replaceChildren(badLine(ui, String(error)));
    }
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

  async function renderReview(mine) {
    const name = requireDraft();
    if (name === null) return;
    const result = await call('review', [{ name }]);
    if (mine !== renderSeq) return;
    if (!result.ok) {
      body.append(badLine(ui, errorText(result)));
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

/* ── 装订台（3.0）──────────────────────────────────────────────────
 *
 * 工坊自己一张台面：它是另一个 World，宿主另给一页。原件与把手名与壳同一套。
 * 原 4 个面板的 mount 一个都没删：抽屉按去处把它们挂进自己的容器，
 * invoke 经壳的 call 转发回原面板 id。
 *
 * 工坊没有授权台账，也没有后台队列：登录同意与未保存改动都是当轮的浏览器端状态，
 * 所以后端给的「等你」队列是空的，台面不假造一个。
 */


/** 原 4 个面板各自的去处。一个都没丢。 */
const DESK_HOME = {
  [ACCOUNT]: 'waiting',
  [DEVELOPER]: 'records',
  [EDITOR]: 'content',
  [STATUS]: 'settings',
};

/** 白话名。原面板名进 sheet 的 en 小注。 */
const DESK_PLAIN = {
  [STATUS]: '工坊能不能用',
  [ACCOUNT]: '你是谁',
  [EDITOR]: '改草稿',
  [DEVELOPER]: '签名打包',
};

const DESK_MOUNT = {
  [STATUS]: mountStatus,
  [ACCOUNT]: mountAccount,
  [EDITOR]: mountEditor,
  [DEVELOPER]: mountDeveloper,
};

function deskPanelsOf(handle) {
  return Object.keys(DESK_HOME).filter((panel) => DESK_HOME[panel] === handle);
}

/**
 * 给原面板一个子上下文：root 换成抽屉容器，invoke 经 call 转发到它自己的 id。
 * memo / interval / guardLeave 原样透传：生命周期归抽屉面板，卸载时一起收。
 */
function deskSubCtx(ctx, panel, root) {
  const plain = DESK_PLAIN[panel] ?? panel;
  let outer = true;
  const ui = {
    ...ctx.ui,
    sheet: (opts) => {
      // 只有最外层用抽屉名；里面的分区标题、文件名要原样显示。
      if (!outer) return ctx.ui.sheet(opts);
      outer = false;
      return ctx.ui.sheet({ ...opts, title: plain, en: opts.title });
    },
    button: (label, opts) => {
      const el = ctx.ui.button(label, opts);
      el.classList.add('bd-stamp');
      if (opts?.variant === 'primary') el.classList.add('is-primary');
      if (opts?.variant === 'danger') el.classList.add('is-danger');
      return el;
    },
  };
  return {
    ...ctx,
    root,
    ui,
    invoke: (method, args) => ctx.invoke('call', [panel, method, args === undefined ? [] : args]),
  };
}

/** 五个把手的图标。与壳同一套描线图标，20px，跟着把手的文字色走。 */
const DESK_ICON_PATHS = {
  now: ['M3 13h4l2 3h6l2-3h4', 'M5 6h14l2 7v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Z'],
  waiting: ['M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8', 'M13.7 21a2 2 0 0 1-3.4 0'],
  records: ['M6 3h12v18l-3-2-3 2-3-2-3 2Z', 'M9 8h6', 'M9 12h6'],
  content: ['m12 2 9 5v10l-9 5-9-5V7Z', 'm3 7 9 5 9-5', 'M12 12v10'],
  settings: ['M4 7h10', 'M18 7h2', 'M4 17h4', 'M12 17h8', 'M14 4v6', 'M8 14v6'],
};

function deskIcon(doc, handle) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('bd-handle-icon');
  for (const d of DESK_ICON_PATHS[handle] ?? []) {
    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** 右栏解说卡：白底一张、墨绿底一张。只解释，不放写操作。 */
function deskRailCard(ui, title, lines, dark) {
  const card = ui.h('div', dark === true ? 'bd-rail-card is-dark' : 'bd-rail-card');
  card.append(ui.h('div', 'bd-rail-title', title));
  for (const line of lines) card.append(ui.h('div', 'bd-rail-line', line));
  return card;
}

/** 58 词白话词典：按抽屉分组，四列小卡，白话名在前，原词写在下面。 */
function deskGlossary(ui, glossary, handles) {
  const box = ui.h('details', 'bd-glossary');
  box.append(ui.h('summary', null, `白话词典（${glossary.length} 个词，每个一句话）`));
  const names = new Map(handles.map((item) => [item.id, item]));
  const groups = new Map();
  for (const item of glossary) {
    if (!groups.has(item.handle)) groups.set(item.handle, []);
    groups.get(item.handle).push(item);
  }
  for (const [handle, items] of groups) {
    const spec = names.get(handle);
    const group = ui.h('div', 'bd-term-group');
    const head = ui.h('div', 'bd-term-group-head');
    const lamp = ui.h('span', `bd-lamp is-${handle === 'waiting' ? 'wait' : handle === 'security' ? 'bad' : 'on'}`);
    head.append(
      lamp,
      ui.h('span', 'bd-term-group-name', spec?.title ?? '安全'),
      ui.h('span', 'bd-term-group-note', `${spec?.question ?? '只读告警'} · ${items.length} 个词`),
    );
    const grid = ui.h('div', 'bd-term-grid');
    for (const item of items) {
      const card = ui.h('div', 'bd-term');
      card.append(
        ui.h('span', 'bd-term-plain', item.plain),
        ui.h('span', 'bd-term-note', item.note),
        ui.h('span', 'bd-term-raw', item.term),
      );
      grid.append(card);
    }
    group.append(head, grid);
    box.append(group);
  }
  return box;
}

/** 装订台本体。抽屉懒挂一次后留在 DOM 里，切回来时未保存改动还在原处。 */
function mountDesk(ctx) {
  // 宿主只有一个面板了，抽屉记在面板局部存储里：重挂后回到上次那格。
  const remembered = ctx.memo?.get('desk-handle', 'now');
  const initialHandle = ['now', 'waiting', 'records', 'content', 'settings'].includes(remembered)
    ? remembered
    : 'now';
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '装订台',
    en: 'binding desk',
    desc: '在「内容」里改草稿，到「记录」查看源码、运行测试和签名打包。',
  });
  root.append(sheet.el);
  const desk = ui.h('div', 'bd-desk');
  sheet.body.append(desk);

  const bar = ui.h('div', 'bd-handles');
  bar.setAttribute('role', 'tablist');
  const barNote = ui.h('div', 'bd-handles-note');
  const moment = ui.h('div', 'bd-moment');
  const status = ui.msgline();
  status.classList.add('bd-status');
  announce(status, false);
  const footer = ui.h('div', 'bd-footer');
  const footerLeft = ui.h('span', 'bd-footer-left');
  footer.append(footerLeft, ui.h('span', 'bd-footer-right', '安装和启用请到「人味·重制」'));
  const body = ui.h('div', 'bd-drawers');
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => void load() });
  refresh.classList.add('bd-stamp');
  desk.append(bar, moment, status, body, footer);

  let copy = null;
  let snapshot = null;
  let requestId = 0;
  let readFailed = false;
  let active = initialHandle;
  const built = new Map();
  const buttons = new Map();

  function show(handle) {
    active = handle;
    for (const [name, el] of built) el.hidden = name !== handle;
    for (const [name, el] of buttons) {
      el.classList.toggle('is-current', name === handle);
      el.setAttribute('aria-selected', name === handle ? 'true' : 'false');
    }
    if (!built.has(handle)) build(handle);
    desk.dataset.handle = handle;
    ctx.memo?.set('desk-handle', handle);
  }

  function build(handle) {
    const box = ui.h('div', `bd-drawer bd-drawer--${handle}`);
    box.setAttribute('role', 'tabpanel');
    built.set(handle, box);
    body.append(box);
    const spec = copy?.handles.find((item) => item.id === handle);
    if (spec !== undefined && handle !== 'now') {
      // 抽屉的问题与去处折成一行小注：台面上不摆第二块解说，抢亮卡的眼。
      const note = ui.h('details', 'bd-note');
      note.append(ui.h('summary', 'bd-note-q', `${spec.question} 白话：${spec.plain}`));
      if (snapshot?.drawerContent?.[handle] !== undefined) {
        note.append(ui.h('div', 'bd-note-map', snapshot.drawerContent[handle]));
      }
      box.append(note);
    }
    if (handle === 'now') {
      const stage = ui.h('div', 'bd-stage');
      stage.append(ui.h('div', 'bd-lit'), ui.h('div', 'bd-rail'));
      box.append(stage);
    }
    for (const panel of deskPanelsOf(handle)) {
      const holder = ui.h('div', 'bd-embedded bd-panel-card');
      box.append(holder);
      try {
        DESK_MOUNT[panel](deskSubCtx(ctx, panel, holder));
      } catch (error) {
        holder.append(badLine(ui, String(error)));
      }
    }
    if (handle === 'settings' && copy !== null) {
      box.append(deskGlossary(ui, copy.glossary, copy.handles));
      const rules = ui.h('details', 'bd-rules');
      rules.append(ui.h('summary', null, '八条台面规则'));
      for (const [index, rule] of copy.rules.entries()) {
        rules.append(ui.h('div', 'bd-rule', `${String(index + 1).padStart(2, '0')} ${rule}`));
      }
      box.append(rules);
    }
    render();
  }

  /** 时刻自己的两个动作：都是去某个抽屉或重读，不在这里做写操作。 */
  function momentAction(id, which) {
    if (which === 'secondary') {
      if (id === 'error') {
        ui.drawer('出错原文', snapshot?.facts?.error ?? snapshot?.why ?? '没有原文');
        return;
      }
      status.textContent = '先不。回来时它还在原处。';
      status.classList.remove('bad');
      announce(status, false);
      return;
    }
    if (id === 'empty' || id === 'ok') return show('content');
    if (id === 'done') return show('records');
    if (id === 'locked') return show('settings');
    if (id === 'waiting') return show('waiting');
    void load();
  }

  /** 亮位摆当前时刻这张卡：工坊没有待确认队列，台面只说状态。 */
  function momentSlip(spec) {
    const slip = ui.h('div', 'bd-slip is-lit');
    const head = ui.h('div', 'bd-slip-head');
    head.append(ui.h('span', 'bd-family', '台面 · 当前时刻'), ui.h('span', 'bd-slip-at', `${spec.no} / 08`));
    const titleLine = ui.h('div', 'bd-slip-head');
    titleLine.append(ui.h('span', 'bd-slip-title', spec.title), ui.h('span', 'bd-slip-no', spec.no));
    const plain = spec.id === 'ok' ? '在「内容」编辑草稿，在「记录」查看 YAML 源码。'
      : (spec.id === 'locked' || spec.id === 'empty') ? snapshot.why : spec.plain;
    slip.append(head, titleLine, ui.h('div', 'bd-slip-plain', `白话：${plain}`));
    const actions = ui.rowbar();
    actions.classList.add('bd-slip-actions');
    const label = { ok: '打开草稿', empty: '打开草稿', locked: '查看设置', done: '查看记录' }[spec.id];
    const primary = ui.button(label ?? spec.primary, { variant: 'primary' });
    primary.classList.add('bd-stamp', 'is-primary');
    primary.addEventListener('click', () => momentAction(spec.id, 'primary'));
    actions.append(primary);
    if (spec.secondary !== undefined) {
      const secondary = ui.button(spec.secondary);
      secondary.classList.add('bd-stamp');
      secondary.addEventListener('click', () => momentAction(spec.id, 'secondary'));
      actions.append(secondary);
    }
    slip.append(actions);
    return slip;
  }

  function render() {
    moment.replaceChildren();
    const nowBox = built.get('now');
    const spec =
      snapshot === null
        ? copy?.moments.find((item) => item.id === 'starting')
        : copy?.moments.find((item) => item.id === snapshot.moment);
    if (spec !== undefined) {
      const chip = ui.h('span', `bd-lamp-chip is-${spec.lamp}`);
      const lamp = ui.h('i', 'bd-lamp');
      lamp.setAttribute('role', 'img');
      lamp.setAttribute('aria-label', spec.title);
      chip.append(lamp, ui.h('span', null, spec.title));
      const acts = ui.h('div', 'bd-moment-actions');
      acts.append(refresh);
      moment.append(chip, ui.h('span', 'bd-moment-line', spec.line), acts);
    } else {
      moment.append(ui.placeholder(status.classList.contains('bad') ? '读取失败，可重试。' : '正在读台面…'), refresh);
    }
    const lit = nowBox?.querySelector('.bd-lit');
    const rail = nowBox?.querySelector('.bd-rail');
    if (lit != null && rail != null) {
      lit.replaceChildren();
      rail.replaceChildren();
      if (snapshot === null || spec === undefined) {
        lit.append(ui.placeholder('正在读台面…'));
      } else {
        lit.append(momentSlip(spec));
        rail.append(deskRailCard(ui, '为什么是这个状态', [snapshot.why], false));
        rail.append(
          deskRailCard(
            ui,
            '工坊是什么',
            ['用表单或节点编辑草稿，或从其他草稿混搭模块。先预览再保存。', '改草稿不会自动替换正在运行的包。'],
            true,
          ),
        );
      }
    }
    footerLeft.textContent = snapshot === null ? '正在读工坊状态…' : snapshot.footer;
  }

  async function load() {
    const id = ++requestId;
    try {
      const nextCopy = copy ?? await ctx.invoke('copy');
      if (id !== requestId) return;
      const next = await ctx.invoke('snapshot');
      if (id !== requestId || ctx.signal?.aborted) return;
      copy = nextCopy;
      if (readFailed) {
        status.textContent = '';
        status.classList.remove('bad');
        announce(status, false);
        readFailed = false;
      }
      snapshot = next;
      if (buttons.size === 0) {
        for (const spec of copy.handles) {
          const button = ui.button('');
          button.classList.add('bd-handle');
          button.setAttribute('role', 'tab');
          button.append(deskIcon(root.ownerDocument, spec.id), ui.h('span', 'bd-handle-label', spec.title));
          const badge = ui.h('span', 'bd-badge');
          button.append(badge);
          button.addEventListener('click', () => show(spec.id));
          buttons.set(spec.id, button);
          bar.append(button);
        }
        bar.append(barNote);
        // 工坊没有待确认队列，右端只报抽屉数，不编一个计数。
        barNote.textContent = `${copy.handles.length} 个抽屉`;
      }
      show(active);
      render();
    } catch (error) {
      if (id !== requestId || ctx.signal?.aborted) return;
      readFailed = true;
      status.textContent = String(error);
      status.classList.add('bad');
      announce(status, true);
      render();
    }
  }

  void load();
}
export default {
  panels: {
    // 装订台：宿主只声明这一个面板。下面 4 个原 mount 保留，由抽屉的 call 转发进去。
    desk: { mount: (ctx) => mountDesk(ctx) },
    [STATUS]: { mount: mountStatus },
    [ACCOUNT]: { mount: mountAccount },
    [EDITOR]: { mount: mountEditor },
    [DEVELOPER]: { mount: mountDeveloper },
  },
  sandbox,
};
