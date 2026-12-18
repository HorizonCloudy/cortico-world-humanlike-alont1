/**
 * 授权、回执与主动联系面板的浏览器端产物（预构建 ESM，无 import）。
 *
 * 宿主按 package.json 的 cortico.webUiClient 加载本文件，把 default 导出的
 * panels[panelId].mount(ctx) 挂到 World 页。这里只经 ctx.invoke 调壳的面板 RPC：
 * 不读文件、不拼 HTML（全部 textContent）、不碰 ctx.root 以外的 DOM。
 *
 * 授权面板方法（由壳的 AuthorizationService.invoke 提供）：
 * state / pending / grants / tools / confirm / deny / revoke / grant / export /
 * modules / setModule。modules 列出当前包声明过的模块开关，setModule 逐项停用或启用；
 * 开关按包保存，换包不沿用上一包的停用状态。
 * 回执面板方法（由壳的 ReceiptStore 查询提供）：state / recent / get。
 * 主动联系面板方法（由壳的 invokeProactive 提供）：state / pending / history /
 * feedback / cancel。反馈只从这里进，模型文本改不了退避计数；
 * feedback 与 cancel 返回 {ok, text}，失败时按 ok=false 显示错误，不冒充成功。
 */

const PANEL = 'authorization';
const RECEIPTS = 'receipts';
const PROACTIVE = 'proactive';

function scopeText(scope) {
  if (!scope || typeof scope !== 'object') return '未知范围';
  if (scope.kind === 'session') return `会话 ${scope.sessionId}`;
  if (scope.kind === 'enablement') return `启用期 ${scope.enablementId}`;
  return '未知范围';
}

/**
 * 各面板共用的状态行与 RPC 包装：每个面板一份，不各抄一段。
 * act 负责按钮防重与错误上屏；fn 抛错就显示在状态行里。
 */
function panelKit(ctx, status) {
  const showError = (error) => {
    status.textContent = String(error);
    status.classList.add('bad');
  };
  const showOk = (text) => {
    status.textContent = text;
    status.classList.remove('bad');
  };
  const call = async (method, args) => ctx.invoke(method, args === undefined ? [] : args);
  const act = async (button, fn) => {
    const release = ctx.ui.disable(button);
    try {
      await fn();
    } catch (error) {
      showError(error);
    } finally {
      release.dispose();
    }
  };
  return { showError, showOk, call, act };
}

/**
 * 可展开的正文块：默认收起，长结果不占满面板。
 * textContent 渲染，不拼 HTML。
 */
function detailBlock(ui, label, body) {
  const node = ui.h('details');
  node.append(ui.h('summary', null, label), ui.h('pre', null, body));
  return node;
}

function mount(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '授权',
    desc: '确认或拒绝待处理请求；查看与撤销授权；授予 A 级会话授权。B/C 级只能在待确认里处理。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const actions = ui.rowbar();
  const exportButton = ui.button('导出备份', {
    size: 'sm',
    onClick: () =>
      act(exportButton, async () => {
        const data = await call('export');
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `humanlike-remake-authorization-${Date.now()}.json`;
        link.click();
        URL.revokeObjectURL(url);
        showOk('已导出授权与待确认队列。');
      }),
  });
  actions.append(ui.button('刷新', { size: 'sm', onClick: () => void load() }), exportButton, status);
  sheet.body.append(actions);

  const pendingSection = ui.section('待确认', '确认或拒绝后立即生效；同一请求只处理一次。');
  const pendingList = ui.h('div');
  pendingSection.append(pendingList);

  const grantsSection = ui.section('已授权', '撤销立即生效；过期的记录不会再放行。');
  const grantsList = ui.h('div');
  grantsSection.append(grantsList);

  const modulesSection = ui.section(
    '模块开关',
    '逐项停用后该模块不再挂载、不注入提示词；重新启用不需要重新授权（授权记录保留）。',
  );
  const modulesList = ui.h('div');
  modulesSection.append(modulesList);

  const grantSection = ui.section('授予 A 级授权', 'A 级只覆盖一个会话；TTL 按 A 级上限封顶。');
  const grantForm = ui.h('div');
  grantSection.append(grantForm);

  sheet.body.append(pendingSection, grantsSection, modulesSection, grantSection);

  let tools = [];
  let formState = { toolId: '', sessionId: '', ttlMs: 60 * 60 * 1000 };

  const { showError, showOk, call, act } = panelKit(ctx, status);

  function renderPending(list) {
    pendingList.replaceChildren();
    if (list.length === 0) {
      pendingList.append(ui.placeholder('没有待确认请求。'));
      return;
    }
    for (const request of list) {
      const row = ui.rowbar();
      const info = ui.h('div');
      info.append(
        ui.h('strong', null, `${request.tool.toolId}（${request.level} 级）`),
        ui.h('div', null, request.reason),
        ui.h(
          'div',
          null,
          `${scopeText(request.scope)} · ${request.status === 'denied' ? '已拒绝' : '待确认'} · 到期 ${request.expiresAt}`,
        ),
      );
      row.append(info);
      if (request.status === 'pending') {
        const confirm = ui.button('确认', {
          variant: 'primary',
          size: 'sm',
          onClick: () =>
            act(confirm, async () => {
              await call('confirm', [request.id]);
              showOk(`已确认：${request.tool.toolId}`);
              await load();
            }),
        });
        const deny = ui.button('拒绝', {
          variant: 'danger',
          size: 'sm',
          onClick: () =>
            act(deny, async () => {
              await call('deny', [request.id]);
              showOk(`已拒绝：${request.tool.toolId}`);
              await load();
            }),
        });
        row.append(confirm, deny);
      } else {
        row.append(ui.pill('已拒绝', 'off'));
      }
      pendingList.append(row);
    }
  }

  function renderGrants(list) {
    grantsList.replaceChildren();
    if (list.length === 0) {
      grantsList.append(ui.placeholder('没有授权记录。'));
      return;
    }
    for (const grant of list) {
      const row = ui.rowbar();
      row.append(
        ui.pill(grant.level, 'on'),
        ui.h('span', null, `${grant.tool.toolId} · ${scopeText(grant.scope)} · 到期 ${grant.expiresAt}`),
      );
      const revoke = ui.button('撤销', {
        variant: 'danger',
        size: 'sm',
        onClick: () =>
          act(revoke, async () => {
            await call('revoke', [grant.key]);
            showOk(`已撤销：${grant.tool.toolId}`);
            await load();
          }),
      });
      row.append(revoke);
      grantsList.append(row);
    }
  }

  function renderModules(list) {
    modulesList.replaceChildren();
    if (list.length === 0) {
      modulesList.append(ui.placeholder('当前包没有可停用的模块。'));
      return;
    }
    for (const item of list) {
      const row = ui.rowbar();
      row.append(
        ui.pill(item.enabled ? '启用' : '停用', item.enabled ? 'on' : 'off'),
        ui.h('span', null, item.key),
      );
      const toggle = ui.button(item.enabled ? '停用' : '启用', {
        variant: item.enabled ? 'danger' : 'primary',
        size: 'sm',
        onClick: () =>
          act(toggle, async () => {
            await call('setModule', [{ key: item.key, enabled: !item.enabled }]);
            showOk(`${item.key} 已${item.enabled ? '停用' : '启用'}`);
            await load();
          }),
      });
      row.append(toggle);
      modulesList.append(row);
    }
  }

  function renderGrantForm() {
    grantForm.replaceChildren();
    const aTools = tools.filter((tool) => tool.level === 'A');
    if (aTools.length === 0) {
      grantForm.append(ui.placeholder('当前包没有 A 级工具。'));
      return;
    }
    if (!aTools.some((tool) => tool.toolId === formState.toolId)) formState.toolId = aTools[0].toolId;

    const toolSelect = ui.select({
      value: formState.toolId,
      options: aTools.map((tool) => ({
        value: tool.toolId,
        label: `${tool.moduleId}/${tool.toolId}`,
      })),
      onChange: (value) => {
        formState.toolId = value;
      },
    });
    const sessionInput = ui.input({
      value: formState.sessionId,
      placeholder: '会话 id（exec 回执里给出）',
      onInput: (value) => {
        formState.sessionId = value;
      },
    });
    const ttlSelect = ui.select({
      value: String(formState.ttlMs),
      options: [
        { value: String(60 * 60 * 1000), label: '1 小时' },
        { value: String(8 * 60 * 60 * 1000), label: '8 小时' },
        { value: String(24 * 60 * 60 * 1000), label: '24 小时（A 级上限）' },
      ],
      onChange: (value) => {
        formState.ttlMs = Number(value);
      },
    });
    const grant = ui.button('授予', {
      variant: 'primary',
      size: 'sm',
      onClick: () =>
        act(grant, async () => {
          if (formState.sessionId.trim() === '') {
            showError('请填写会话 id：A 级按会话授权，不默认全放行。');
            return;
          }
          await call('grant', [
            {
              toolId: formState.toolId,
              sessionId: formState.sessionId.trim(),
              ttlMs: formState.ttlMs,
            },
          ]);
          showOk(`已授予：${formState.toolId}`);
          await load();
        }),
    });
    const row = ui.rowbar();
    row.append(
      ui.field('工具', toolSelect),
      ui.field('会话', sessionInput),
      ui.field('期限', ttlSelect),
      grant,
    );
    grantForm.append(row);
  }

  async function load() {
    try {
      const [state, pending, grants, toolList, modules] = await Promise.all([
        call('state'),
        call('pending'),
        call('grants'),
        call('tools'),
        call('modules'),
      ]);
      tools = toolList;
      const pack = state.pack === null ? '未挂载' : `${state.pack.id}@${state.pack.version}`;
      const error = state.ledgerError ?? state.pendingError;
      if (error !== null) showError(error);
      else showOk(`包 ${pack} · 启用期 ${state.enablement ?? '未开始'} · ${state.clock}`);
      renderPending(pending);
      renderGrants(grants);
      renderModules(modules);
      renderGrantForm();
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

function mountReceipts(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '回执',
    desc: '按 operationId 查回执（状态、时间、摘要），并列出最近若干条。结果未知的操作不会重发副作用。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const list = ui.h('div');
  let operationId = '';

  const { showOk, call, act } = panelKit(ctx, status);

  /**
   * 与壳的 RECEIPT_STATUS_POLICY（src/receipts.ts）同一文案。
   * 浏览器端产物不能 import 壳代码，改动时两边一起改。
   */
  const STATUS_TEXT = { succeeded: '成功', failed: '确定失败', unknown: '结果未知', running: '未完成' };
  const statusText = (value) => STATUS_TEXT[value] ?? String(value);

  /** 一行回执：身份、状态、时间与摘要；get 的结果正文与错误可展开。 */
  function receiptRow(row) {
    const line = ui.rowbar();
    const tool = row.tool ?? {};
    const pack = tool.pack ?? {};
    const modulePrefix = tool.moduleId === undefined ? '' : `${tool.moduleId}/`;
    line.append(
      ui.pill(statusText(row.status), row.status === 'succeeded' ? 'on' : 'off'),
      ui.h(
        'span',
        null,
        `${row.operationId} · 会话 ${row.sessionId} · ${pack.id ?? '未知包'}@${pack.version ?? '?'} · ${modulePrefix}${tool.toolId ?? '?'}`,
      ),
      ui.h('div', null, `${row.summary || '（无摘要）'} · 创建 ${row.createdAt} · 更新 ${row.updatedAt}`),
    );
    if (typeof row.text === 'string' && row.text !== '') {
      line.append(detailBlock(ui, '结果正文', row.text));
    }
    if (typeof row.error === 'string' && row.error !== '') {
      line.append(detailBlock(ui, '错误', row.error));
    }
    return line;
  }

  function render(rows, note) {
    list.replaceChildren();
    showOk(note);
    if (rows.length === 0) {
      list.append(ui.placeholder('没有回执。'));
      return;
    }
    for (const row of rows) list.append(receiptRow(row));
  }

  async function loadRecent() {
    try {
      const rows = await call('recent', [20]);
      render(rows, `最近 ${rows.length} 条回执。`);
    } catch (error) {
      showError(error);
    }
  }

  const input = ui.input({
    value: '',
    placeholder: 'operationId',
    onInput: (value) => {
      operationId = value;
    },
  });
  const query = ui.button('查询', {
    variant: 'primary',
    size: 'sm',
    onClick: () =>
      act(query, async () => {
        const id = operationId.trim();
        if (id === '') {
          await loadRecent();
          return;
        }
        const rows = await call('get', [id]);
        render(rows, `operationId ${id} 命中 ${rows.length} 条。`);
      }),
  });
  const refresh = ui.button('最近 20 条', { size: 'sm', onClick: () => void loadRecent() });
  const actions = ui.rowbar();
  actions.append(input, query, refresh, status);
  sheet.body.append(actions, list);

  void loadRecent();
}

function mountProactive(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '主动联系',
    desc: '壳统一调度：静默时段、最小间隔、每日额度与婉拒退避都不可绕过；包只能登记意图。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const summary = ui.h('div');
  const pendingSection = ui.section('待发意图', '到点且硬限制允许时由调度器发送；这里可以撤销。');
  const pendingList = ui.h('div');
  pendingSection.append(pendingList);
  const historySection = ui.section('最近记录', '接受会清零退避；婉拒会把下一次间隔拉长。');
  const historyList = ui.h('div');
  historySection.append(historyList);

  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => void load() });
  actions.append(refresh, status);
  sheet.body.append(actions, summary, pendingSection, historySection);

  const { showError, showOk, call, act } = panelKit(ctx, status);

  function renderSummary(state) {
    summary.replaceChildren();
    const cfg = state.config;
    const interval = state.interval;
    const lines = [
      `时区 ${state.timezone} · 现在 ${state.now}`,
      cfg === null
        ? `配置不可用：${state.configError}`
        : `开关 ${cfg.enabled ? '开' : '关'} · 静默 ${cfg.quietStart}–${cfg.quietEnd} · 基础间隔 ${cfg.minIntervalMinutes} 分钟 · 每日额度 ${cfg.dailyQuota} · 退避 ${cfg.backoffMinutes} 分钟`,
      `今日已发 ${state.quota.used}/${state.quota.limit ?? '?'}（${state.quota.day ?? '未记录'}） · 连续婉拒 ${interval.declines} 次 · 当前间隔 ${interval.effectiveMinutes ?? '?'} 分钟`,
      interval.nextAllowedAt === null ? '下一次：没有间隔限制' : `下一次最早：${interval.nextAllowedAt}`,
      state.blockReason === null ? '现在可以发送。' : `现在不发送：${state.blockReason}`,
    ];
    for (const line of lines) summary.append(ui.h('div', null, line));
  }

  function renderPending(list) {
    pendingList.replaceChildren();
    if (list.length === 0) {
      pendingList.append(ui.placeholder('没有待发意图。'));
      return;
    }
    for (const intent of list) {
      const row = ui.rowbar();
      row.append(
        ui.h('div', null, `${intent.id} · 事件 ${intent.eventKey} · 包 ${intent.pack.id}@${intent.pack.version}`),
        ui.h('div', null, `${intent.reason} · 不早于 ${intent.notBefore ?? '无'} · 过期 ${intent.expiresAt ?? '无'}`),
        ui.h('div', null, intent.content),
      );
      const cancel = ui.button('撤销', {
        variant: 'danger',
        size: 'sm',
        onClick: () =>
          act(cancel, async () => {
            const result = await call('cancel', [intent.eventKey]);
            if (!result.ok) {
              showError(result.text);
              return;
            }
            showOk(result.text);
            await load();
          }),
      });
      row.append(cancel);
      pendingList.append(row);
    }
  }

  function renderHistory(list) {
    historyList.replaceChildren();
    if (list.length === 0) {
      historyList.append(ui.placeholder('还没有发送记录。'));
      return;
    }
    // 与壳的 ProactiveRecordOutcome（src/proactive/state.ts）同一组含义；
    // 浏览器端不能 import 壳代码，改动时两边一起改。
    const OUTCOME_TEXT = {
      sent: '已发送',
      unknown: '结果未知',
      dropped: '已丢弃',
      cancelled: '已撤销',
      declined: '已婉拒',
    };
    for (const record of list) {
      const row = ui.rowbar();
      row.append(
        ui.pill(OUTCOME_TEXT[record.outcome] ?? String(record.outcome), record.outcome === 'sent' ? 'on' : 'off'),
        ui.h(
          'span',
          null,
          `${record.eventKey} · ${record.at}${record.cursor === undefined ? '' : ` · 游标 ${record.cursor}`}`,
        ),
        ui.h('div', null, record.note ?? record.reason),
      );
      if (record.outcome === 'sent' || record.outcome === 'unknown') {
        for (const [label, accepted] of [['接受', true], ['婉拒', false]]) {
          const button = ui.button(label, {
            size: 'sm',
            variant: accepted ? 'primary' : 'danger',
            onClick: () =>
              act(button, async () => {
                const result = await call('feedback', [record.eventKey, accepted]);
                if (!result.ok) {
                  showError(result.text);
                  return;
                }
                showOk(result.text);
                await load();
              }),
          });
          row.append(button);
        }
      }
      historyList.append(row);
    }
  }

  async function load() {
    try {
      // state 已带 pending 与 history，不再重复取；历史只显示最近 20 条（新的在前）。
      const state = await call('state');
      if (state.ledgerError !== null) showError(state.ledgerError);
      else if (state.configError !== null) showError(state.configError);
      else showOk(`待发 ${state.pending.length} 条 · 记录 ${state.history.length} 条`);
      renderSummary(state);
      renderPending(state.pending);
      renderHistory([...state.history].slice(-20).reverse());
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

export default {
  panels: {
    [PANEL]: { mount },
    [RECEIPTS]: { mount: mountReceipts },
    [PROACTIVE]: { mount: mountProactive },
  },
};
