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
 * 模型与联网能力（#124，由壳的 invoke 提供）：capabilities / setCapabilities。
 * 声明了联网或模型代理的模块默认阻断，用户在这里显式允许后才生效。
 * 预设与面板偏好（由壳的 invoke 提供）：panel / previewPreset / applyPreset /
 * undoPreset / setPanelValue / resetPanelValue。预设切换必须预览后带令牌确认，可撤销。
 * 下拉选项、可恢复键与默认值都由 panel 下发，浏览器端不另抄一份。
 * 旧配置与旧档导入（由壳的 LegacyImporter 提供）：previewLegacyImport / importLegacy /
 * rollbackLegacy。预览只读；导入必须带预览令牌；回滚撤销上一次导入。
 * 回执面板查询完整与精简回执，核对未决、导出核对记录都须先预览再确认。
 * 主动联系面板方法（由壳的 invokeProactive 提供）：state / pending / history /
 * feedback / cancel。反馈只从这里进，模型文本改不了退避计数；
 * feedback 与 cancel 返回 {ok, text}，失败时按 ok=false 显示错误，不冒充成功。
 */

const PANEL = 'authorization';
const MODULE_LOCATION = '请到「内容」里的「模块开关」启用或停用模块。';
const FAMILY_SETTINGS_HINT = '保存后立即生效。' + MODULE_LOCATION;
const RECEIPTS = 'receipts';
const PROACTIVE = 'proactive';
const PACK_UI = 'pack-ui';
const STATE = 'state';
const COLLECTIONS = 'collections';
const PACKS = 'packs';

function scopeText(scope) {
  if (!scope || typeof scope !== 'object') return '未知范围';
  if (scope.kind === 'session') return `会话 ${scope.sessionId}`;
  if (scope.kind === 'enablement') return `启用期 ${scope.enablementId}`;
  return '未知范围';
}

/** 浏览器端导出 JSON 文件：各面板共用一份，不各抄一段。 */
function download(name, value) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * 家族面板共用的「场景 / 保留期 / 注入预算」设置渲染：依赖由调用方传入，
 * 不在两处逐字复制同一段（情绪与语料面板原本完全相同）。
 */
function renderFamilySettings(state, env) {
  const { body, ui, act, call, showOk, load } = env;
  body.replaceChildren();
  let scene = state.scene;
  let retention = state.retentionDays;
  let budget = state.budgetChars;
  const sceneSelect = ui.select({
    value: state.scene,
    options: state.scenes.map((name) => ({ value: name, label: name })),
    onChange: (value) => {
      scene = value;
    },
  });
  const sceneButton = ui.button('保存场景', {
    size: 'sm',
    onClick: () =>
      act(sceneButton, async () => {
        const result = await call('setScene', [scene]);
        showOk(result.text);
        await load();
      }),
  });
  const retentionInput = ui.input({
    value: String(state.retentionDays),
    placeholder: '保留天数（7–3650）',
    onInput: (value) => {
      retention = Number(value);
    },
  });
  const retentionButton = ui.button('保存保留期', {
    size: 'sm',
    onClick: () =>
      act(retentionButton, async () => {
        const result = await call('setRetention', [retention]);
        showOk(result.text);
        await load();
      }),
  });
  const budgetInput = ui.input({
    value: String(state.budgetChars),
    placeholder: '注入预算（80–1200 字）',
    onInput: (value) => {
      budget = Number(value);
    },
  });
  const budgetButton = ui.button('保存预算', {
    size: 'sm',
    onClick: () =>
      act(budgetButton, async () => {
        const result = await call('setBudget', [budget]);
        showOk(result.text);
        await load();
      }),
  });
  body.append(
    ui.field('场景预设', sceneSelect),
    sceneButton,
    ui.field('保留天数', retentionInput),
    retentionButton,
    ui.field('注入预算', budgetInput),
    budgetButton,
  );
}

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

/**
 * 各面板共用的状态行与 RPC 包装：每个面板一份，不各抄一段。
 * act 负责按钮防重与错误上屏；fn 抛错就显示在状态行里。
 */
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

function isolationOptions(options) {
  return options.map((option) => ({
    value: option.level,
    label: `${option.letter}. ${option.title}`,
  }));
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

  // 安全区：canary 次数、台账完整性密钥来源、启动基线与部署风险。
  // 只读告警；唯一的写操作是「确认并重建基线」（人工核对差异之后）。
  const securitySection = ui.section(
    '安全',
    '只读告警：防护 canary、启动基线与部署风险。基线与记录不一致时本 World 转只读，核对差异后可重建基线。',
  );
  const securityBody = ui.h('div');
  securitySection.append(securityBody);

  const pendingSection = ui.section('待确认', '确认或拒绝后立即生效；同一请求只处理一次。');
  const pendingList = ui.h('div');
  pendingSection.append(pendingList);

  const grantsSection = ui.section('已授权', '撤销立即生效；过期的记录不会再放行。');
  const grantsList = ui.h('div');
  grantsSection.append(grantsList);
  // #32：最近一次包升级的授权迁移报告（壳下发，原因文案由壳给）。
  const migrationList = ui.h('div');
  grantsSection.append(migrationList);

  const modulesSection = ui.section(
    '模块开关',
    '停用后不再挂载模块，保留档案和授权记录。若显示「预设未选」，可到「设置」里的「场景与面板」切换预设。',
  );
  const modulesList = ui.h('div');
  const moduleConfirmBox = ui.h('div');
  modulesSection.append(modulesList, moduleConfirmBox);

  // #14：八预设与面板偏好。预设只改有效选择，切换前先预览，确认后可撤销。
  const scenesSection = ui.section(
    '场景与面板',
    '在这里调整语感和面板偏好。' + MODULE_LOCATION,
  );
  const scenesBody = ui.h('div');
  const presetStatus = ui.msgline();
  const presetKit = panelKit(ctx, presetStatus);
  scenesSection.append(scenesBody);

  // #15：旧配置与旧档一次性导入。预览只读，导入带令牌，回滚撤销上一次导入。
  const legacySection = ui.section(
    '旧档导入',
    '从旧世界 humanlike 读配置与旧档：预览只读，确认后只写新命名空间，可回滚。敏感文件不会被导入。',
  );
  const legacyBody = ui.h('div');
  legacySection.append(legacyBody);

  // #36：脚本包隔离级别。读取与保存都显式点击；按「包 id + 内容哈希」保存。
  // #124：模型与联网能力默认阻断；用户显式允许后才生效，且只对当前包与当前内容有效。
  const capabilitySection = ui.section(
    '模型与联网能力（默认阻断）',
    '声明了联网或模型代理的模块默认阻断加载；在这里显式允许后才生效。允许只对当前包与当前内容有效，内容一变旧允许作废。',
  );
  const capabilityBody = ui.h('div');
  const capabilityStatus = ui.msgline();
  const capabilityKit = panelKit(ctx, capabilityStatus);
  capabilitySection.append(capabilityBody, capabilityStatus);

  // #159：常驻计时器可见性。后台自动运行的计划全部列出，可一键清除；清除后到点不再触发。
  const residentSection = ui.section(
    '常驻计时器（后台自动运行）',
    '常驻模块登记的计时器由壳持久化、到点自动运行包代码（无需每次确认）。这里列出全部计划；清除某条后它到点不再触发，常驻实例本身不受影响。',
  );
  const residentBody = ui.h('div');
  const residentStatus = ui.msgline();
  const residentKit = panelKit(ctx, residentStatus);
  residentSection.append(residentBody, residentStatus);

  const isolationSection = ui.section(
    '隔离级别（脚本包）',
    'worker 不是安全边界：不隔离文件、网络、密钥。子进程权限模型只挡它实际挡住的，不挡网络。',
  );
  const isolationBody = ui.h('div');
  const isolationStatus = ui.msgline();
  const isolationKit = panelKit(ctx, isolationStatus);
  isolationSection.append(isolationBody, isolationStatus);

  // #122：自动流程运行包代码的事前明示。固定警示与免责由壳下发，作者不能改写或隐藏。
  const flowConsentSection = ui.section(
    '自动流程中的包代码（事前明示）',
    '自动流程默认不能运行包自带代码；只有你明确同意当前包版本，且隔离级别为子进程档时才可能放行。',
  );
  const flowConsentBody = ui.h('div');
  const flowConsentStatus = ui.msgline();
  const flowConsentKit = panelKit(ctx, flowConsentStatus);
  flowConsentSection.append(flowConsentBody, flowConsentStatus);

  const grantSection = ui.section('授予 A 级授权', 'A 级只覆盖一个会话；TTL 按 A 级上限封顶。');
  const grantForm = ui.h('div');
  grantSection.append(grantForm);

  sheet.body.append(
    securitySection,
    pendingSection,
    grantsSection,
    scenesSection,
    legacySection,
    isolationSection,
    capabilitySection,
    residentSection,
    flowConsentSection,
    modulesSection,
    grantSection,
  );

  let tools = [];
  let formState = { toolId: '', packId: '', sessionId: '', ttlMs: 60 * 60 * 1000 };
  let panelState = null;
  let presetPreview = null;
  let previewRequest = 0;
  function discardPresetPreview() {
    previewRequest += 1;
    presetPreview = null;
    presetKit.showOk('');
  }

  function presetAction(button, method, args, onSuccess) {
    return presetKit.act(button, async () => {
      discardPresetPreview();
      const request = previewRequest;
      try {
        const result = await call(method, args);
        if (request === previewRequest) onSuccess(result);
      } catch (error) {
        if (request !== previewRequest) return;
        const message = String(error?.message ?? error);
        presetKit.showError(message.startsWith('Error: ') ? message.slice(7) : message);
      } finally {
        // 失败的旧令牌也不再展示。新的选择不受迟到的请求影响。
        if (request === previewRequest) renderScenes();
        if (method !== 'previewPreset') await load();
      }
    });
  }

  // 预览结果连同一次性令牌留在内存里：导入必须带同一个令牌，刷新页面即作废。
  let legacyPreview = null;
  // 用户在下拉里选了但还没确认的预设：刷新面板时不能把它重置回当前值。
  let wantedPreset = 'custom';
  let wantedDirty = false;

  const { showError, showOk, call, act } = panelKit(ctx, status);

  let isolationState = null;
  let isolationChoice = null;
  let isolationRequest = 0;

  // 读取、改选、再保存都使之前的响应失效，旧成功和旧错误都不能覆盖新提示。
  function isolationCall(button, method, args, render) {
    const request = ++isolationRequest;
    return isolationKit.act(button, async () => {
      try {
        const result = await call(method, args);
        if (request === isolationRequest) render(result);
      } catch (error) {
        if (request === isolationRequest) throw error;
      }
    });
  }

  /**
   * 隔离级别的读取与保存：懒加载，不打扰首屏。
   * 选项文案由壳下发（ISOLATION_OPTIONS），浏览器端不另抄一份。
   */
  function renderIsolation() {
    isolationBody.replaceChildren();
    const loadButton = ui.button('读取隔离级别', {
      size: 'sm',
      onClick: () =>
        isolationCall(loadButton, 'isolation', [], (result) => {
          isolationKit.showOk('');
          isolationState = result;
          isolationChoice =
            isolationState?.pack == null ? null : isolationState.choice.level;
          renderIsolation();
        }),
    });
    isolationBody.append(loadButton);
    if (isolationState === null) return;
    if (isolationState.pack == null) {
      isolationBody.append(ui.placeholder('没有启用的包。'));
      return;
    }
    if (isolationState.runnable === false) {
      isolationBody.append(ui.placeholder(`包 ${isolationState.pack.id} 没有代码或脚本，无需设置隔离级别。`));
      return;
    }
    const snapshot = isolationState;
    const choice = snapshot.choice;
    isolationBody.append(
      ui.placeholder(
        `包 ${isolationState.pack.id}@${isolationState.pack.version}；内容哈希 ${isolationState.pack.hash.slice(0, 12)}…；` +
          `${choice.needsPrompt ? '需要选择' : '沿用上次选择'}${choice.changed ? '（包内容变了，旧选择作废）' : ''}`,
      ),
    );
    // 已审代码到底跑没跑：没跑要说清楚，不能只报「保存成功」。
    for (const run of Array.isArray(isolationState.codeRuns) ? isolationState.codeRuns : []) {
      isolationBody.append(
        ui.placeholder(
          `模块 ${run.moduleId}：${run.ran === true ? '已执行已审代码' : `未执行（${run.reason ?? '原因未知'}）`}` +
            (run.output === undefined || run.output === '' ? '' : `；输出 ${run.output}`),
        ),
      );
    }
    const select = ui.select({
      value: isolationChoice ?? choice.level,
      options: isolationOptions(isolationState.options),
      onChange: (value) => {
        isolationRequest += 1;
        isolationChoice = value;
        isolationKit.showOk('选择尚未保存。');
        renderIsolation();
      },
    });
    const save = ui.button('保存隔离级别', {
      size: 'sm',
      variant: 'danger',
      onClick: () =>
        isolationCall(save, 'setIsolation', [{
          packId: snapshot.pack.id, hash: snapshot.pack.hash, level: isolationChoice,
        }], (result) => {
          isolationState = {
            ...isolationState,
            choice: result.choice,
            ...(result.codeRuns === undefined ? {} : { codeRuns: result.codeRuns }),
          };
          const saved = snapshot.options.find((option) => option.level === result.choice.level);
          isolationKit.showOk(`隔离级别已保存（${saved?.title ?? result.choice.level}）`);
          renderIsolation();
        }),
    });
    const row = ui.rowbar();
    row.append(select, save);
    isolationBody.append(row);
    const selected = isolationState.options.find(
      (option) => option.level === (isolationChoice ?? choice.level),
    );
    if (selected !== undefined) isolationBody.append(ui.placeholder(selected.notice));
  }
  renderIsolation();

  let capabilityState = null;
  let capabilityRequest = 0;

  // 读取与保存都使旧响应失效：旧成功/旧错误都不能覆盖新状态。
  function capabilityCall(button, method, args, render) {
    const request = ++capabilityRequest;
    return capabilityKit.act(button, async () => {
      try {
        const result = await call(method, args);
        if (request === capabilityRequest) render(result);
      } catch (error) {
        if (request === capabilityRequest) throw error;
      }
    });
  }

  let flowConsentState = null;
  let flowConsentRequest = 0;

  function saveFlowConsent(button, granted) {
    const snapshot = flowConsentState;
    if (snapshot?.pack == null) return Promise.resolve();
    const request = ++flowConsentRequest;
    return flowConsentKit.act(button, async () => {
      try {
        const result = await call('setFlowConsent', [{
          packId: snapshot.pack.id,
          hash: snapshot.pack.hash,
          granted,
        }]);
        if (request !== flowConsentRequest) return;
        flowConsentState = result;
        flowConsentKit.showOk(
          granted ? '已保存事前明示：只对当前包与当前内容有效。' : '已撤销自动运行许可。',
        );
        renderFlowConsent();
      } catch (error) {
        if (request === flowConsentRequest) throw error;
      }
    });
  }

  /**
   * 模型与联网能力声明与显式允许：懒加载，不打扰首屏。
   * 主机、用途与壳固定说明都由壳下发，浏览器端不另抄一份文案。
   */
  function renderCapabilities() {
    capabilityBody.replaceChildren();
    const loadButton = ui.button('读取能力声明', {
      size: 'sm',
      onClick: () =>
        capabilityCall(loadButton, 'capabilities', [], (result) => {
          capabilityKit.showOk('');
          capabilityState = result;
          renderCapabilities();
        }),
    });
    capabilityBody.append(loadButton);
    if (capabilityState === null) return;
    if (capabilityState.pack == null) {
      capabilityBody.append(ui.placeholder('没有启用的包。'));
      return;
    }
    const declarations = Array.isArray(capabilityState.declarations) ? capabilityState.declarations : [];
    if (declarations.length === 0) {
      capabilityBody.append(
        ui.placeholder(`包 ${capabilityState.pack.id} 没有模块声明联网或模型能力。`),
      );
      return;
    }
    const snapshot = capabilityState;
    const choice = snapshot.choice ?? { network: false, model: false, needsPrompt: true, changed: false };
    capabilityBody.append(
      ui.placeholder(
        `包 ${snapshot.pack.id}@${snapshot.pack.version}；内容哈希 ${snapshot.pack.hash.slice(0, 12)}…；` +
          `${choice.needsPrompt ? '当前默认阻断' : '已保存选择'}${choice.changed ? '（包内容变了，旧允许作废）' : ''}`,
      ),
    );
    let declaresNetwork = false;
    let declaresModel = false;
    for (const decl of declarations) {
      if (Array.isArray(decl.network) && decl.network.length > 0) {
        declaresNetwork = true;
        for (const item of decl.network) {
          capabilityBody.append(
            ui.h('div', null, `模块 ${decl.moduleId} 联网主机 ${item.host}：用途「${item.purpose}」`),
          );
        }
      }
      if (decl.model === true) {
        declaresModel = true;
        capabilityBody.append(ui.h('div', null, `模块 ${decl.moduleId} 申请模型代理`));
      }
    }
    if (declaresNetwork && snapshot.notices?.network) {
      capabilityBody.append(ui.placeholder(snapshot.notices.network));
    }
    if (declaresNetwork && snapshot.limits != null) {
      const limits = snapshot.limits;
      const kib = (bytes) => `${Math.round(Number(bytes) / 1024)} KiB`;
      const seconds = (ms) => `${Math.round(Number(ms) / 100) / 10} 秒`;
      capabilityBody.append(
        ui.placeholder(
          `联网数值上限：单次超时 ${seconds(limits.networkTimeoutMs)}；响应最多 ${kib(limits.networkMaxResponseBytes)}；` +
            `请求正文最多 ${kib(limits.networkMaxRequestBytes)}。`,
        ),
      );
    }
    if (declaresModel && snapshot.notices?.model) {
      capabilityBody.append(ui.placeholder(snapshot.notices.model));
    }
    if (declaresModel && snapshot.limits != null) {
      const limits = snapshot.limits;
      capabilityBody.append(
        ui.placeholder(
          `模型数值上限：每次运行最多 ${limits.modelMaxCallsPerRun} 次调用；` +
            `请求累计最多 ${limits.modelMaxRequestCharsPerRun} 字；返回累计最多 ${limits.modelMaxResponseCharsPerRun} 字。`,
        ),
      );
    }
    const row = ui.rowbar();
    const applyChoice = (allow) => (result) => {
      capabilityState = {
        ...snapshot,
        ...result,
        choice: result.choice,
        declarations: result.declarations ?? snapshot.declarations,
        usage: result.usage ?? snapshot.usage,
      };
      capabilityKit.showOk(result.saved === true ? '能力允许已保存' : '');
      renderCapabilities();
    };
    if (declaresNetwork) {
      const on = choice.network === true;
      const toggle = ui.button(on ? '撤销联网允许' : '允许联网', {
        size: 'sm',
        variant: on ? undefined : 'danger',
        onClick: () =>
          capabilityCall(toggle, 'setCapabilities', [{
            packId: snapshot.pack.id,
            hash: snapshot.pack.hash,
            allow: { network: !on },
          }], applyChoice()),
      });
      row.append(toggle);
    }
    if (declaresModel) {
      const on = choice.model === true;
      const toggle = ui.button(on ? '撤销模型代理允许' : '允许模型代理', {
        size: 'sm',
        variant: on ? undefined : 'danger',
        onClick: () =>
          capabilityCall(toggle, 'setCapabilities', [{
            packId: snapshot.pack.id,
            hash: snapshot.pack.hash,
            allow: { model: !on },
          }], applyChoice()),
      });
      row.append(toggle);
    }
    capabilityBody.append(row);
    const usage = snapshot.usage;
    if (usage !== undefined && usage !== null) {
      const parts = [];
      if (usage.networkCalls > 0) parts.push(`联网 ${usage.networkCalls} 次`);
      if (usage.modelCalls > 0) {
        parts.push(
          `模型调用 ${usage.modelCalls} 次（发送 ${usage.modelRequestChars} 字，返回 ${usage.modelResponseChars} 字）`,
        );
      }
      capabilityBody.append(ui.placeholder(`已累计：${parts.length === 0 ? '尚无调用' : parts.join('；')}`));
    }
  }
  renderCapabilities();

  let residentState = null;
  let residentRequest = 0;

  // 读取与清除共用：动作成功后自动重拉列表；旧响应不能覆盖新状态。
  function residentCall(button, method, args) {
    const request = ++residentRequest;
    return residentKit.act(button, async () => {
      try {
        if (method !== 'residentTimers') await call(method, args);
        if (request !== residentRequest) return;
        residentState = await call('residentTimers', []);
        renderResident();
        residentKit.showOk(method === 'residentTimers' ? '' : '计时器已清除。');
      } catch (error) {
        if (request === residentRequest) throw error;
      }
    });
  }

  /**
   * 常驻计时器列表与一键清除（#159）：懒加载，不打扰首屏。
   * 计划数据全部由壳下发（residentTimers），浏览器端只做展示与清除动作，不另抄文案。
   */
  function renderResident() {
    residentBody.replaceChildren();
    const loadButton = ui.button('读取常驻计时器', {
      size: 'sm',
      onClick: () => residentCall(loadButton, 'residentTimers', []),
    });
    residentBody.append(loadButton);
    if (residentState === null) return;
    const rows = Array.isArray(residentState.timers) ? residentState.timers : [];
    if (rows.length === 0) {
      residentBody.append(ui.placeholder('没有常驻计时器。'));
      return;
    }
    for (const row of rows) {
      for (const timer of Array.isArray(row.timers) ? row.timers : []) {
        const when = new Date(Number(timer.nextAt));
        residentBody.append(
          ui.h(
            'div',
            null,
            `${row.packId} / ${row.moduleId} · ${timer.id} · 每 ${timer.everyMs} 毫秒 · 下次到点 ${
              Number.isNaN(when.getTime()) ? timer.nextAt : when.toLocaleString()
            }`,
          ),
        );
        const rowBar = ui.rowbar();
        const clearButton = ui.button('清除这条计时器', {
          size: 'sm',
          variant: 'danger',
          onClick: () =>
            residentCall(clearButton, 'clearResidentTimer', [
              { packId: row.packId, moduleId: row.moduleId, id: timer.id },
            ]),
        });
        rowBar.append(clearButton);
        residentBody.append(rowBar);
      }
    }
  }
  renderResident();

  /**
   * 事前明示：懒加载，不打扰首屏。
   * 固定标签、警示与说明由壳下发（copy），浏览器端不另抄一份，也不从包里读。
   */
  function renderFlowConsent() {
    flowConsentBody.replaceChildren();
    const loadButton = ui.button('读取事前明示', {
      size: 'sm',
      onClick: () => {
        const request = ++flowConsentRequest;
        void flowConsentKit.act(loadButton, async () => {
          try {
            const result = await call('flowConsent', []);
            if (request === flowConsentRequest) {
              flowConsentState = result;
              renderFlowConsent();
            }
          } catch (error) {
            if (request === flowConsentRequest) throw error;
          }
        });
      },
    });
    flowConsentBody.append(loadButton);
    if (flowConsentState === null) return;
    const snapshot = flowConsentState;
    const copy = snapshot.copy;
    if (snapshot.pack == null) {
      flowConsentBody.append(ui.placeholder('没有启用的包。'));
      return;
    }
    const hasRecord = snapshot.consent?.granted === true || snapshot.consent?.stale === true;
    const revokeControl = () => {
      const revoke = ui.button(copy.revokeLabel, {
        size: 'sm',
        variant: 'danger',
        onClick: () => saveFlowConsent(revoke, false),
      });
      return revoke;
    };
    if (snapshot.runnable === false) {
      flowConsentBody.append(ui.placeholder(`包 ${snapshot.pack.id} 没有代码或脚本，不需要事前明示。`));
      if (hasRecord) {
        flowConsentBody.append(
          ui.placeholder(
            `旧的自动运行许可记录仍在（${snapshot.consent?.grantedAt ?? '时间未记录'}）` +
              (snapshot.consent?.stale === true ? '，已因内容变化失效' : '') +
              '；可撤销。',
          ),
          revokeControl(),
        );
      }
      return;
    }
    flowConsentBody.append(
      ui.placeholder(
        `包 ${snapshot.pack.id}@${snapshot.pack.version}；作者 ${snapshot.pack.author ?? '未注明'}；` +
          `内容哈希 ${snapshot.pack.hash.slice(0, 12)}…；隔离级别 ${snapshot.isolation?.level ?? 'block'}`,
      ),
    );
    const tools = Array.isArray(snapshot.tools) ? snapshot.tools : [];
    if (tools.length === 0) flowConsentBody.append(ui.placeholder('这个包没有 pack.run 工具。'));
    for (const tool of tools) {
      flowConsentBody.append(
        ui.placeholder(
          `工具 ${tool.moduleId}/${tool.toolId}：${
            tool.flowCallable ? '可被自动流程调用' : '不可被自动流程调用（callers 不含 flow）'
          }；权限 ${tool.permissions.length === 0 ? '无' : tool.permissions.join('、')}`,
        ),
      );
    }
    flowConsentBody.append(ui.placeholder(copy.label));
    const details = ui.h('details');
    details.append(
      ui.h('summary', null, '展开风险警示与说明'),
      ui.placeholder(copy.warning),
      ui.placeholder(copy.disclaimer),
    );
    flowConsentBody.append(details);
    if (snapshot.consent?.granted === true) {
      flowConsentBody.append(
        ui.placeholder(`当前：已允许此版本在自动流程中运行（${snapshot.consent.grantedAt ?? '时间未记录'}）。`),
        revokeControl(),
      );
      return;
    }
    flowConsentBody.append(ui.placeholder(`当前：${copy.keepBlockedLabel}（未允许自动流程运行包代码）。`));
    if (snapshot.consent?.stale === true) {
      flowConsentBody.append(
        ui.placeholder(
          `旧的自动运行许可记录仍在（${snapshot.consent?.grantedAt ?? '时间未记录'}），已因内容变化失效；可撤销。`,
        ),
        revokeControl(),
      );
    }
    for (const blocker of Array.isArray(snapshot.blockers) ? snapshot.blockers : []) {
      flowConsentBody.append(ui.placeholder(`前置条件：${blocker}`));
    }
    const allow = ui.button(copy.allowLabel, {
      size: 'sm',
      variant: 'danger',
      onClick: () => {
        if (allow.disabled) return;
        return saveFlowConsent(allow, true);
      },
    });
    const consent = ui.checkbox('我已阅读以上警示与说明，并确认信任这个包的作者', {
      checked: false,
      onChange: () => {
        allow.disabled = !snapshot.canGrant || !consent.checked;
      },
    });
    allow.disabled = !snapshot.canGrant || !consent.checked;
    flowConsentBody.append(consent.el, allow);
  }
  renderFlowConsent();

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

  /**
   * 最近一次包升级的授权迁移报告：逐行原样显示壳下发的文案（保留/重问/原因/不迁移），
   * 不在这里重新拼条数或猜模式。没有升级过或不显示时不渲染。
   */
  function renderMigration(migration) {
    migrationList.replaceChildren();
    if (!migration || typeof migration !== 'object') return;
    const lines = Array.isArray(migration.lines)
      ? migration.lines.filter((line) => typeof line === 'string' && line !== '')
      : [];
    for (const line of lines) migrationList.append(ui.placeholder(line));
  }

  // #118 启停连带确认：壳返回 needsConfirm 时不落盘，面板渲染「确认变更 / 取消」；取消只清提示、不写盘。
  // 确认提交期间同时禁掉「取消」，并带上用户看到的 shownConsent / shownAffected 供壳核对。
  function renderModuleConfirm(item, previewText, preview) {
    moduleConfirmBox.replaceChildren();
    const shownConsent =
      preview && Array.isArray(preview.consentNeeded) ? preview.consentNeeded.slice() : [];
    const shownAffected =
      preview && (Array.isArray(preview.enabled) || Array.isArray(preview.disabled))
        ? {
            enabled: Array.isArray(preview.enabled) ? preview.enabled.slice() : [],
            disabled: Array.isArray(preview.disabled) ? preview.disabled.slice() : [],
          }
        : undefined;
    const box = ui.rowbar();
    box.append(ui.placeholder(previewText || `变更 ${item.key} 会影响其它模块，确认后继续？`));
    let submitting = false;
    const confirmButton = ui.button('确认变更', {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        if (submitting) return;
        return act(confirmButton, async () => {
          submitting = true;
          cancelButton.disabled = true;
          try {
            const result = await call('setModule', [
              {
                key: item.key,
                enabled: !item.enabled,
                confirm: true,
                shownConsent,
                ...(shownAffected === undefined ? {} : { shownAffected }),
              },
            ]);
            if (result && result.needsConfirm === true) {
              renderModuleConfirm(item, result.text, result.preview);
              return;
            }
            if (result && result.ok === false) {
              showError(result.text || '未保存：变更被阻止。');
              return;
            }
            showOk(result && result.text ? result.text : `${item.key} 已${item.enabled ? '停用' : '启用'}`);
            await load();
          } finally {
            submitting = false;
            cancelButton.disabled = false;
          }
        });
      },
    });
    const cancelButton = ui.button('取消', {
      size: 'sm',
      onClick: () => {
        if (submitting || confirmButton.disabled) return;
        moduleConfirmBox.replaceChildren();
        showOk('已取消，模块开关与设置均未改动。');
      },
    });
    box.append(confirmButton, cancelButton);
    moduleConfirmBox.append(box);
  }

  function renderModules(list) {
    modulesList.replaceChildren();
    moduleConfirmBox.replaceChildren();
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
      // 非 custom 预设下，矩阵之外的模块不会被显式开启加回来：只显示状态，不给无效的「启用」按钮。
      // 矩阵之内的模块即使被显式关闭，也仍可重新启用。
      // 零工具的豁免模块（group）不占预设名额：壳在 cappedByPreset 里已排除它们，这里始终给开关。
      // 判定在壳（panel 的 modules[].cappedByPreset），浏览器端不再自己比对 matrix。
      const cappedByPreset = item.cappedByPreset === true;
      if (cappedByPreset) {
        row.append(ui.pill('预设未选', 'off'));
        modulesList.append(row);
        continue;
      }
      const toggle = ui.button(item.enabled ? '停用' : '启用', {
        variant: item.enabled ? 'danger' : 'primary',
        size: 'sm',
        onClick: () =>
          act(toggle, async () => {
            const result = await call('setModule', [{ key: item.key, enabled: !item.enabled }]);
            if (result && result.needsConfirm === true) {
              renderModuleConfirm(item, result.text, result.preview);
              return;
            }
            showOk(`${item.key} 已${item.enabled ? '停用' : '启用'}`);
            await load();
          }),
      });
      row.append(toggle);
      modulesList.append(row);
    }
  }

  /**
   * 安全区：canary 次数、密钥来源、启动基线与部署风险。
   * 基线异常时给出差异与「确认并重建基线」；其余全部只读。
   */
  function renderSecurity() {
    securityBody.replaceChildren();
    if (!panelState || typeof panelState !== 'object') {
      securityBody.append(ui.placeholder('面板状态尚未加载。'));
      return;
    }
    const guard = panelState.guard;
    if (guard) {
      securityBody.append(
        ui.placeholder(
          `防护 canary：[WL-GUARD] 已出现 ${guard.count} 次` +
            (guard.lastSource ? `（最近：${guard.lastSource}，${guard.lastAt}）` : '') +
            `。${guard.error ?? '计数带签名，被改过会报错。'}`,
        ),
      );
    }
    const integrity = panelState.integrity;
    if (integrity) {
      securityBody.append(
        ui.placeholder(
          integrity.source === 'host-secret'
            ? '台账完整性密钥：宿主 secret（不进文件、日志与导出）。'
            : `台账完整性密钥：本地密钥文件（0600）。${integrity.warning ?? ''}`,
        ),
      );
    }

    const baseline = panelState.baseline;
    if (baseline && baseline.state === 'anomaly') {
      const diffs = (baseline.differences ?? [])
        .map((diff) => `${diff.item}：${diff.before} → ${diff.after}\n  ${diff.hint}`)
        .join('\n');
      const accept = ui.button('确认并重建基线', {
        variant: 'primary',
        size: 'sm',
        onClick: () =>
          act(accept, async () => {
            await call('acceptBaseline');
            showOk('已重建启动基线。');
            await load();
          }),
      });
      const row = ui.rowbar();
      row.append(ui.h('pre', null, `${baseline.reason}\n${diffs}`), accept);
      securityBody.append(row);
    } else if (baseline && baseline.state === 'ok') {
      securityBody.append(
        ui.placeholder(`启动基线：${baseline.note ?? '与记录一致'}（${baseline.checkedAt}）。`),
      );
    } else if (baseline) {
      securityBody.append(ui.placeholder(`启动基线：${baseline.reason ?? baseline.state}。`));
    }

    if (panelState.riskError) {
      securityBody.append(ui.placeholder(`部署风险读取失败：${panelState.riskError}`));
    }
    const risks = Array.isArray(panelState.risks) ? panelState.risks : [];
    if (risks.length === 0 && !panelState.riskError) {
      securityBody.append(
        ui.placeholder('部署风险：未启用 workspace / world-operator / peer-stream。'),
      );
    } else if (risks.length === 0) {
      securityBody.append(ui.placeholder('部署风险：读不出来，状态未知（不等于安全）。'));
    }
    for (const risk of risks) {
      const row = ui.rowbar();
      row.append(
        ui.pill('已启用', 'off'),
        ui.h('div', null, `${risk.title}：${risk.risk}\n关闭方法：${risk.disable}`),
      );
      securityBody.append(row);
    }
  }

  /**
   * 场景与面板偏好：预设（预览 → 确认 → 撤销）、rpBoost、自定义提示词、
   * 迁移旧档、精简工具面与成本预览。每项都能恢复默认。
   */
  function renderScenes() {
    scenesBody.replaceChildren();
    if (!panelState || typeof panelState !== 'object' || panelState.pack === null || panelState.settings === undefined) {
      scenesBody.append(ui.placeholder('请先挂载一个包。默认包还支持切换预设。'));
      return;
    }
    const settings = panelState.settings;
    // 预设矩阵只属于默认包：壳在非默认包上隐藏它并拒绝相关 RPC，这里保持一致。
    const presetEditable = panelState.presetEditable !== false;
    if (presetEditable) {
      scenesBody.append(ui.placeholder('切换预设前先预览，确认后可撤销。切换会保留各模块的开关设置，切回「自定义」时按这些开关生效。'));
      const titleOf = (name) => panelState.presets.find((item) => item.name === name)?.title ?? name;
      const presetSelect = ui.select({
        value: wantedPreset,
        options: panelState.presets.map((item) => ({ value: item.name, label: item.title })),
        onChange: (value) => {
          wantedPreset = value;
          wantedDirty = true;
          // 选择变了，旧预览的差异与尚未返回的请求都作废。
          discardPresetPreview();
          renderScenes();
        },
      });
      const previewButton = ui.button('预览切换', {
        size: 'sm',
        onClick: () =>
          presetAction(previewButton, 'previewPreset', [wantedPreset], (next) => {
            if (next.preset !== wantedPreset) return;
            presetPreview = next;
            presetKit.showOk('已生成「' + titleOf(next.preset) + '」的预览，确认后才保存。');
          }),
      });
      const presetRow = ui.rowbar();
      presetRow.append(ui.field('预设', presetSelect), previewButton);
      if (panelState.undoAvailable) {
        const undo = ui.button('撤销上次切换', {
          variant: 'danger',
          size: 'sm',
          onClick: () =>
            presetAction(undo, 'undoPreset', [], () => {
              wantedDirty = false;
              presetKit.showOk('已撤销上一次预设切换。');
            }),
        });
        presetRow.append(undo);
      }
      scenesBody.append(presetRow, presetStatus);

      if (presetPreview) {
        const p = presetPreview;
        const lines = [
          `从「${titleOf(p.from)}」切到「${titleOf(p.to)}」`,
          `新挂载：${p.enabled.length === 0 ? '无' : p.enabled.join('、')}`,
          `不再挂载：${p.disabled.length === 0 ? '无' : p.disabled.join('、')}`,
          `工具新增：${p.toolsAdded.length === 0 ? '无' : p.toolsAdded.join('、')}`,
          `工具移除：${p.toolsRemoved.length === 0 ? '无' : p.toolsRemoved.join('、')}`,
          ...(p.rpBoostEffect === undefined ? [] : [p.rpBoostEffect.text]),
          ...p.retention,
          ...p.network,
          ...p.background,
        ];
        const confirm = ui.button('确认切换', {
          variant: 'primary',
          size: 'sm',
          onClick: () => {
            if (p !== presetPreview) return;
            return presetAction(confirm, 'applyPreset', [p.preset, p.token], () => {
              wantedDirty = false;
              presetKit.showOk('已切换到「' + titleOf(p.preset) + '」，可撤销。');
            });
          },
        });
        const cancel = ui.button('取消', {
          size: 'sm',
          onClick: () => {
            discardPresetPreview();
            renderScenes();
          },
        });
        const row = ui.rowbar();
        row.append(ui.h('pre', null, lines.join('\n')), confirm, cancel);
        scenesBody.append(row);
      }
    } else {
      scenesBody.append(ui.placeholder('这个包不支持预设切换和撤销。'));
    }

    const rpSelect = ui.select({
      value: settings.rpBoost,
      // 选项与标签由壳的 panel 下发：浏览器端不另抄一份枚举。
      options: panelState.rpBoostOptions,
      onChange: (value) =>
        void act(rpSelect, async () => {
          try {
            await saveSetting('rpBoost', value);
          } catch (error) {
            renderScenes();
            throw error;
          }
        }),
    });
    let promptDraft = settings.customPrompt;
    const promptInput = ui.input({
      value: promptDraft,
      placeholder: '自定义提示词（最多 3000 字）',
      onInput: (value) => {
        promptDraft = value;
      },
    });
    const savePrompt = ui.button('保存提示词', {
      size: 'sm',
      onClick: () => act(savePrompt, () => saveSetting('customPrompt', promptDraft)),
    });
    const rpRow = ui.rowbar();
    rpRow.append(ui.field('内置语感', rpSelect), ui.field('自定义提示词', promptInput), savePrompt);
    scenesBody.append(rpRow);
    // 当前模式会不会真的用上自定义提示词：不问就切，用户会以为它被静默丢弃。
    if (panelState.rpBoostEffect !== undefined) {
      scenesBody.append(ui.placeholder(panelState.rpBoostEffect.text));
    }

    const boolRow = ui.rowbar();
    for (const [key, label] of [
      ['migrateLegacyData', '导入旧版数据（只记录选择）'],
      ['compactTools', '精简工具面（旧配置兼容）'],
      ['costPreview', '成本预览'],
    ]) {
      const button = ui.button(`${label}：${settings[key] ? '开' : '关'}`, {
        size: 'sm',
        onClick: () => act(button, () => saveSetting(key, !settings[key])),
      });
      boolRow.append(button);
    }
    const resetButton = ui.button('恢复面板默认', {
      variant: 'danger',
      size: 'sm',
      onClick: () =>
        act(resetButton, async () => {
          // 可恢复项由壳的 panel 下发（preset 不在其中：它走预览/撤销）。
          for (const key of panelState.resetKeys) {
            await call('resetPanelValue', [key]);
          }
          showOk('已恢复面板默认（预设请用撤销或选回自定义）。');
          await load();
        }),
    });
    boolRow.append(resetButton);
    scenesBody.append(boolRow);

    const cost = panelState.cost;
    if (settings.costPreview !== false) {
      const turnEvent = cost?.channels?.turnEvent?.moduleTokens ?? 0;
      const onDemand = cost?.channels?.toolReceipt?.moduleTokens ?? 0;
      scenesBody.append(
        ui.placeholder(
          cost === null
            ? '成本预览不可用。'
            : `成本预览：${cost.moduleCount} 个模块、${cost.toolCount} 个工具，约 ${cost.totalTokens} tokens（前缀 ${cost.prefixTokens}，其中常驻 ${cost.residentTokens}；当轮附注 ${turnEvent}；按需正文 ${onDemand}；工具 ${cost.toolTokens}）。${cost.note}`,
        ),
      );
    }
  }

  /**
   * 旧档导入区：预览 → 带令牌确认 → 回滚。
   * 预览结果只放内存；导入/回滚后刷新面板状态，旧预览的令牌立即丢弃。
   */
  function renderLegacy() {
    legacyBody.replaceChildren();
    const row = ui.rowbar();
    const previewButton = ui.button('预览旧档', {
      size: 'sm',
      onClick: () =>
        act(previewButton, async () => {
          const result = await call('previewLegacyImport');
          if (result && result.ok) {
            legacyPreview = result;
            showOk(result.summary);
          } else {
            legacyPreview = null;
            showError(result?.error ?? '预览失败');
          }
          renderLegacy();
        }),
    });
    row.append(previewButton);

    if (legacyPreview !== null) {
      const importButton = ui.button('确认导入', {
        variant: 'primary',
        size: 'sm',
        onClick: () =>
          act(importButton, async () => {
            const result = await call('importLegacy', [legacyPreview.token]);
            legacyPreview = null;
            if (result && result.ok) showOk(result.text);
            else showError(result?.text ?? '导入失败');
            renderLegacy();
            await load();
          }),
      });
      const cancelButton = ui.button('取消预览', {
        size: 'sm',
        onClick: () => {
          legacyPreview = null;
          renderLegacy();
        },
      });
      row.append(importButton, cancelButton);
    }

    const rollbackButton = ui.button('回滚上次导入', {
      variant: 'danger',
      size: 'sm',
      onClick: () =>
        act(rollbackButton, async () => {
          const result = await call('rollbackLegacy');
          if (result && result.ok) showOk(result.text);
          else showError(result?.text ?? '回滚失败');
          legacyPreview = null;
          renderLegacy();
          await load();
        }),
    });
    row.append(rollbackButton);
    legacyBody.append(row);

    if (legacyPreview === null) {
      legacyBody.append(ui.placeholder('还没有预览。预览只读，不改任何文件。'));
      return;
    }

    const p = legacyPreview;
    legacyBody.append(ui.placeholder(`${p.summary} 令牌在 ${p.expiresAt} 前有效。`));
    if (p.previousImport !== undefined && p.previousImport !== null) {
      legacyBody.append(
        ui.placeholder(
          `上次导入 ${p.previousImport.importId}（${p.previousImport.complete ? '已完成' : '未完成'}）：再次导入前需先回滚。`,
        ),
      );
    }

    const blocks = [
      [
        '配置映射',
        p.configItems.map(
          (item) =>
            `${item.key} → ${
              item.action === 'import'
                ? `${item.target} = ${JSON.stringify(item.mapped)}`
                : '不导入'
            }${item.reason === undefined ? '' : `（${item.reason}）`}`,
        ),
      ],
      [
        '旧档文件',
        p.files.map((file) => `${file.name}（${file.bytes} 字节，来自 ${file.origin}）：${file.summary}`),
      ],
      [
        '不导入的文件',
        p.skippedFiles.map((file) => `${file.name}：${file.reason}`),
      ],
      [
        '将被覆盖的副本',
        p.overwrites.map(
          (file) => `${file.name}（现有 ${file.bytes} 字节${file.sameContent ? '，内容相同' : ''}）`,
        ),
      ],
      [
        '冲突',
        p.conflicts.map(
          (item) =>
            `${item.target}：现有 ${JSON.stringify(item.current)} → 旧档 ${JSON.stringify(item.incoming)}`,
        ),
      ],
      ['说明', [...p.notes]],
    ];
    for (const [title, lines] of blocks) {
      if (lines.length === 0) continue;
      const block = ui.h('div');
      block.append(ui.h('strong', null, title));
      for (const line of lines) block.append(ui.h('div', null, line));
      legacyBody.append(block);
    }

    const modules = p.modules;
    const effective = Object.entries(modules.effectiveAfter)
      .filter(([, on]) => on === true)
      .map(([id]) => id);
    legacyBody.append(
      ui.placeholder(
        `模块：预设 ${modules.presetBefore} → ${modules.presetAfter}；导入后有效模块 ${
          effective.length === 0 ? '无' : effective.join('、')
        }。`,
      ),
    );
  }

  async function saveSetting(key, value) {
    await call('setPanelValue', [{ key, value }]);
    showOk(`${key} 已保存。`);
    await load();
  }

  function renderGrantForm() {
    grantForm.replaceChildren();
    const aTools = tools.filter((tool) => tool.level === 'A');
    if (aTools.length === 0) {
      grantForm.append(ui.placeholder('当前包没有 A 级工具。'));
      return;
    }
    // 选项保留包 id，防止切包后把同名工具的授权记错。
    const optionValue = (tool) => JSON.stringify([tool.pack?.id ?? '', tool.toolId]);
    const current = aTools.find(
      (tool) => tool.toolId === formState.toolId && (tool.pack?.id ?? '') === formState.packId,
    );
    if (current === undefined) {
      formState.toolId = aTools[0].toolId;
      formState.packId = aTools[0].pack?.id ?? '';
    }

    const toolSelect = ui.select({
      value: JSON.stringify([formState.packId, formState.toolId]),
      options: aTools.map((tool) => ({
        value: optionValue(tool),
        label: `${tool.pack?.id === undefined ? '' : `${tool.pack.id}/`}${tool.moduleId}/${tool.toolId}${
          Array.isArray(tool.callers) && !tool.callers.includes('model') ? '（仅流程）' : ''
        }`,
      })),
      onChange: (value) => {
        const [packId, toolId] = JSON.parse(value);
        formState.packId = packId;
        formState.toolId = toolId;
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
              ...(formState.packId === '' ? {} : { packId: formState.packId }),
              sessionId: formState.sessionId.trim(),
              ttlMs: formState.ttlMs,
            },
          ]);
          showOk(`已授予：${formState.toolId}`);
          await load();
        }),
    });
    const row = ui.rowbar();
    const toolField = ui.field('工具', toolSelect);
    // 路径形的工具名可能比窄屏上的整行还宽。
    toolField.style.maxWidth = toolSelect.style.maxWidth = '100%';
    row.append(
      toolField,
      ui.field('会话', sessionInput),
      ui.field('期限', ttlSelect),
      grant,
    );
    grantForm.append(row);
  }

  async function load() {
    try {
      // panel 已带模块开关（modules），不再单独请求一遍。
      const [state, pending, grants, toolList, panel] = await Promise.all([
        call('state'),
        call('pending'),
        call('grants'),
        call('tools'),
        call('panel'),
      ]);
      tools = toolList;
      panelState = panel;
      // 只在下拉没有未确认的选择时同步：用户刚选好还没确认，刷新不能把它改掉。
      if (!wantedDirty && panel && typeof panel === 'object' && typeof panel.preset === 'string') {
        wantedPreset = panel.preset;
      }
      const pack = state.pack === null ? '未挂载' : `${state.pack.id}@${state.pack.version}`;
      const error = state.ledgerError ?? state.pendingError;
      if (error !== null) showError(error);
      else showOk(`包 ${pack} · 启用期 ${state.enablement ?? '未开始'} · ${state.clock}`);
      renderPending(pending);
      renderGrants(grants);
      renderMigration(state.migration);
      renderSecurity();
      renderScenes();
      renderModules(panel && Array.isArray(panel.modules) ? panel.modules : []);
      renderGrantForm();
      renderLegacy();
    } catch (error) {
      showError(error);
    }
  }

  ctx.onDeskRefresh?.(load);
  void load();
}

function mountReceipts(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '回执',
    desc: '按原操作号查询结果。未决的操作请先查实际执行情况，无法确认就留在待核对里。',
  });
  root.append(sheet.el);
  const status = ui.msgline();
  const capacity = ui.h('div', 'bd-receipt-capacity');
  const list = ui.h('div');
  const { showOk, showError, call, act } = panelKit(ctx, status);
  const STATUS_TEXT = { succeeded: '成功', failed: '确定失败', unknown: '结果未知', running: '未完成' };
  const statusText = (value) => STATUS_TEXT[value] ?? String(value);
  let operationId = '';
  let generation = 0;
  let busy = false;

  function renderCapacity(c) {
    capacity.replaceChildren();
    if (!c) return;
    const amount = (n) => n.toLocaleString('zh-CN');
    const quota = (q, unit = '') => `${amount(q.used)} / ${amount(q.limit)}${unit}，剩 ${amount(q.remaining)}${unit}`;
    const totals = ui.h('div', 'bd-receipt-title',
      `完整终态 ${amount(c.full)} 条 · 精简记录 ${amount(c.compact)} 条 · 未决 ${amount(c.pending.used)} 条`);
    capacity.append(totals, deskRow(ui, '写入名额', quota(c.writes)), deskRow(ui, '未决名额', quota(c.pending)));
    const details = ui.h('details', 'bd-rules');
    details.append(
      ui.h('summary', null, `容量明细与扩容（当前 ${c.scale} 倍）`),
      deskRow(ui, '精简记录', quota(c.compactBytes, ' 字节')),
      deskRow(ui, '完整及其他', quota(c.fullBytes, ' 字节')),
      ui.h('p', 'bd-receipt-sub', '用量包含在途、收尾和精简记录的预留空间。剩余字节放不下新操作时，会在执行前拒绝。完整终态和核对记录各留最近 500 条。'),
      ui.h('p', 'bd-receipt-sub', '在宿主配置 → 人味·重制 → 回执容量倍数中选择 1 到 4 的整数，重启生效。每倍可保护 10,000 笔写入，保留 256 条未决，精简记录 16 MiB，其余 48 MiB。'),
    );
    const stop = c.over ? `存量已超额：保留原件供查询，暂停新执行与结单。${c.over}`
      : !c.pending.remaining || !c.fullBytes.remaining ? '暂停新执行。已有回执仍可查，有未决记录时请先核对。'
      : !c.writes.remaining || !c.compactBytes.remaining ? '暂停新写入。已有结果仍可回放，可继续核对和只读查询。'
      : '';
    if (stop) {
      const help = c.over ? '' : c.scale < 4 ? '需要更多空间时，可在宿主配置中提高回执容量倍数并重启。'
        : '当前已达最高倍数。空间不足时继续暂停，不会删除写入保护。';
      capacity.append(ui.h('p', 'bd-receipt-notice', stop + help));
    }
    capacity.append(details);
  }

  /** 宿主确认框显示目标和后果。关闭、取消、切页均不提交旧预览。 */
  async function confirm(button, method, args, describe, submit, onStale) {
    if (busy) return;
    busy = true;
    const current = generation;
    const valid = () => !ctx.signal?.aborted && current === generation;
    try {
      await act(button, async () => {
        let plan;
        try {
          plan = await call(method, args);
        } catch (error) {
          // 预览因记录已变化被拒：刷新列表，别让用户对着旧行再点。
          if (onStale !== undefined && valid()) {
            await onStale(String(error?.message ?? error));
            return;
          }
          throw error;
        }
        const ok = valid() && await ui.confirm(describe(plan));
        if (!ok || !valid()) {
          if (!ctx.signal?.aborted) await call('cancelPreview', [plan.token]);
          if (valid()) showOk('已取消，记录未变。');
          return;
        }
        await submit(plan.token);
      });
    } finally {
      busy = false;
    }
  }

  const toolName = (tool) => [tool?.moduleId, tool?.toolId].filter(Boolean).join('/') || '旧档未记录工具';
  const packName = (tool) => tool?.pack?.id ? `${tool.pack.id}@${tool.pack.version || '?'}` : '旧档未记录包';

  const dateFormat = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  });
  const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  function time(value, format = dateFormat) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? format.format(date) : String(value ?? '—');
  }

  function confirmationText(...lines) {
    const body = ui.h('div', 'bd-receipt-confirm');
    for (const line of lines) body.append(ui.h('p', null, line));
    return body;
  }

  function reviewActions(row, blocked) {
    const actions = ui.rowbar();
    const inspect = ui.button('查看详情', {
      size: 'sm',
      onClick: () => act(inspect, async () => {
        const [hit] = await call('get', [row.operationId, row.sessionId]);
        if (!hit) throw new Error('回执已变化，请刷新待核对列表。');
        await ui.confirm({
          title: `${toolName(hit.tool)} · ${hit.operationId}`,
          body: confirmationText(statusText(hit.status), ...new Set([hit.summary, hit.text, hit.error].filter(Boolean))),
          ok: '关闭',
        });
      }),
    });
    actions.append(inspect);
    if (row.active || blocked) {
      actions.append(ui.h('span', 'bd-receipt-sub', row.active ? '仍在执行，结束后刷新再核对。' : '容量已超额，暂不能结单；请先恢复原容量倍数并重启。'));
      return actions;
    }
    for (const decision of ['executed', 'not-executed']) {
      const label = decision === 'executed' ? '已执行' : '未执行';
      const button = ui.button('预览' + label, {
        size: 'sm', variant: decision === 'executed' ? 'plain' : 'danger',
        onClick: () => confirm(button, 'previewReview', [row.sessionId, row.operationId, decision, row.version],
          (plan) => {
            // 确认框只展示服务端本次绑定的目标，不用浏览器缓存的旧行。
            const target = plan && typeof plan.target === 'object' && plan.target !== null ? plan.target : row;
            return {
              title: `核对为${label}？`, ok: '确认' + label, danger: true,
              body: confirmationText(
                `${packName(target.tool)} · ${toolName(target.tool)} · ${statusText(target.status)}`,
                `会话 ${target.sessionId}\n操作号 ${target.operationId}\n更新于 ${time(target.updatedAt)}`,
                plan.impact, '本次只记录结论，不会调用工具。仍不确定请取消。',
              ),
            };
          },
          async (token) => {
            const saved = await call('confirmReview', [token]);
            await load('pending', [], `已核对为${label}，核对编号 ${saved.id}。`);
          },
          async (reason) => {
            // 旧页的版本失配：刷新待核对列表并如实说明原因。
            await load('pending', [], `待核对列表已刷新（${reason}）。`);
          }),
      });
      actions.append(button);
    }
    return actions;
  }

  function receiptRow(row, reviewing, blocked) {
    const line = ui.h('div', 'bd-receipt');
    const updated = String(row.updatedAt ?? row.createdAt ?? '');
    const main = ui.h('div');
    main.append(
      ui.h('div', 'bd-receipt-title', `${toolName(row.tool)} · ${row.operationId}`),
      ui.h('div', 'bd-receipt-sub', `会话 ${row.sessionId} · ${packName(row.tool)}`),
      ui.h('div', 'bd-receipt-sub', `创建 ${time(row.createdAt)} · 更新 ${time(updated)}`),
    );
    if (row.reviewId) main.append(ui.h('div', 'bd-receipt-sub', '人工核对编号 ' + row.reviewId));
    line.append(
      ui.h('span', 'bd-receipt-at', time(updated, clockFormat)),
      main, ui.pill(statusText(row.status), row.status === 'succeeded' ? 'on' : 'off'),
    );
    const body = ui.h('div', 'bd-receipt-body');
    if (reviewing) body.append(reviewActions(row, blocked));
    else if (row.compact || row.reviewId) body.append(ui.h('div', null, row.summary));
    else {
      if (row.summary) body.append(detailBlock(ui, '摘要', row.summary));
      if (row.text) body.append(detailBlock(ui, '结果正文', row.text));
      if (row.error) body.append(detailBlock(ui, '错误', row.error));
    }
    if (body.childNodes.length > 0) line.append(body);
    return line;
  }

  function exportActions(rows) {
    const bar = ui.rowbar();
    for (const pack of new Set(rows.map((item) => item.tool.pack.id).filter(Boolean))) {
      const button = ui.button('导出 ' + pack, {
        size: 'sm',
        onClick: () => confirm(button, 'previewExport', [pack], (plan) => ({
          title: '导出核对记录？', ok: '确认导出',
          body: confirmationText(
            `导出 ${plan.pack} 的 ${plan.count} 条核对元数据。`,
            '包含核对编号、时间、工具、原状态、结论和来源。不会导出会话、操作号、正文或参数。',
            '此次导出将记入审计。',
          ),
        }), async (token) => {
          const data = await call('confirmExport', [token]);
          download(`humanlike-receipt-reviews-${Date.now()}.json`, data);
          showOk(`已生成 ${data.pack} 的 ${data.records.length} 条核对记录。`);
        }),
      });
      bar.append(button);
    }
    return bar;
  }

  function reviewRow(row, linked) {
    const line = ui.h('div', 'bd-receipt');
    const main = ui.h('div');
    main.append(
      ui.h('div', 'bd-receipt-title', `${packName(row.tool)} · ${toolName(row.tool)}`),
      ui.h('div', 'bd-receipt-sub', `${time(row.at)} · 面板核对 · 原状态 ${statusText(row.previous)} · 编号 ${row.id}`),
    );
    if (linked === null || linked === undefined) {
      main.append(ui.h('div', 'bd-receipt-sub', '对应回执已轮换或已淘汰，仅保留本条核对审计；导出字段不变。'));
    } else {
      main.append(ui.h('div', 'bd-receipt-sub',
        `对应回执仍可关联：${toolName(linked.tool)} · 会话 ${linked.sessionId} · 操作号 ${linked.operationId} · ${statusText(linked.status)}`));
    }
    const done = row.decision === 'executed';
    line.append(ui.h('span', 'bd-receipt-at', time(row.at, clockFormat)), main, ui.pill(done ? '已执行' : '未执行', done ? 'on' : 'off'));
    return line;
  }

  async function load(method, args, note = '') {
    const current = ++generation;
    try {
      const reviewing = method === 'pending';
      const audit = method === 'reviews';
      const [state, rows, links] = await Promise.all([
        call('state'),
        call(method, args),
        audit ? call('reviewLinks') : Promise.resolve(null),
      ]);
      if (current !== generation || ctx.signal?.aborted) return;
      if (state.error) throw new Error(state.error);
      renderCapacity(state.capacity);
      const title = reviewing ? '待核对' : audit ? '核对记录' : method === 'get' ? `操作号 ${args[0]} 命中` : '最近';
      list.replaceChildren();
      showOk(note + `${title} ${rows.length} 条。`);
      if (!rows.length) {
        list.append(ui.placeholder(reviewing ? '没有待核对的操作。' : audit ? '没有核对记录。' : '没有回执。'));
        return;
      }
      if (reviewing) list.append(ui.h('p', 'bd-stacked-note', '先查看详情并核实实际结果。仍然不确定就保留未决，不能仅凭超时认定未执行。'));
      if (audit) list.append(exportActions(rows));
      const linkOf = new Map(Array.isArray(links) ? links.map((item) => [item.id, item.receipt]) : []);
      const items = ui.h('div');
      list.append(items);
      let shown = 0;
      const more = ui.button('再显示 20 条', { size: 'sm', onClick: () => appendPage() });
      function appendPage() {
        for (const row of rows.slice(shown, shown + 20)) {
          items.append(audit ? reviewRow(row, linkOf.get(row.id) ?? null) : receiptRow(row, reviewing, !!state.capacity?.over));
        }
        shown += 20;
        more.hidden = shown >= rows.length;
      }
      appendPage();
      if (rows.length > shown) list.append(more);
    } catch (error) {
      if (current !== generation || ctx.signal?.aborted) return;
      capacity.replaceChildren();
      list.replaceChildren();
      showError(error);
    }
  }

  async function loadPackAudit() {
    const current = ++generation;
    try {
      const [state, rows] = await Promise.all([call('state'), call('packAudit', [50])]);
      if (current !== generation || ctx.signal?.aborted) return;
      list.replaceChildren();
      if (state?.error) {
        // 审计与回执台账相互独立：回执读不出来只单独提示，不丢已拿到的审计结果。
        capacity.replaceChildren();
        showError(`回执台账暂不可读：${state.error}。以下只显示受审代码审计。`);
      } else {
        renderCapacity(state?.capacity);
        showOk(`受审代码审计 ${rows.length} 条。`);
      }
      if (!rows.length) {
        list.append(ui.placeholder('还没有受审代码调用记录。'));
        return;
      }
      const outcomeText = { succeeded: '成功', refused: '确定失败', unknown: '结果未知' };
      const items = ui.h('div');
      for (const row of rows) {
        const item = ui.h('div', 'bd-receipt');
        item.append(
          ui.h('div', 'bd-receipt-title', `${row.packId}@${row.packVersion} · ${[row.moduleId, row.toolId].filter(Boolean).join('/')}`),
          ui.h('div', 'bd-receipt-sub', `${time(row.at)} · ${outcomeText[row.outcome] ?? row.outcome} · ${row.durationMs} ms · 会话 ${row.sessionId} · 操作号 ${row.operationId}`),
        );
        items.append(item);
      }
      list.append(items,
        ui.h('p', 'bd-receipt-sub', '由壳统一生成：只记结果码、耗时、包与工具标识与回执引用；不记参数、输出或凭据。'));
    } catch (error) {
      if (current !== generation || ctx.signal?.aborted) return;
      capacity.replaceChildren();
      list.replaceChildren();
      showError(error);
    }
  }

  const recent = () => load('recent', [20]);
  const input = ui.input({
    value: '', placeholder: 'operationId', onInput: (value) => { operationId = value; },
  });
  const query = ui.button('查询', {
    variant: 'primary', size: 'sm',
    onClick: () => operationId.trim() ? load('get', [operationId.trim()]) : recent(),
  });
  const actions = ui.rowbar();
  actions.append(input, query, ui.button('最近 20 条', { size: 'sm', onClick: recent }),
    ui.button('待核对', { size: 'sm', onClick: () => load('pending', []) }),
    ui.button('核对记录', { size: 'sm', onClick: () => load('reviews', []) }),
    ui.button('受审代码审计', { size: 'sm', onClick: () => loadPackAudit() }));
  sheet.body.append(capacity, actions, status, list);
  void recent();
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

  ctx.onDeskRefresh?.(load);
  void load();
}

const MEMORY = 'memory';

/**
 * 记忆维护面板：状态、搜索、审核、人物向量、关系边、维护与设置镜像。
 * 所有文字都用 textContent（经 ui.h/placeholder）；不拼 HTML，不读文件，不联网。
 */
function mountMemory(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '记忆维护',
    desc: '本地索引：不联网、不调模型。搜索与过滤走 hash 嵌入；人物向量与关系边只显示可解释的计数与 drift。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => act(refresh, load) });
  actions.append(refresh, status);

  const statusSection = ui.section('后端状态', '档案位置与计数由壳报告；旧档不可用时直接报错，不显示空表。');
  const statusBody = ui.h('div');
  statusSection.append(statusBody);

  const searchSection = ui.section('搜索与过滤', '查询留空时按时间列最近；过滤只收面板支持的字段。');
  const results = ui.h('div');
  let query = '';
  let kind = 'all';
  let person = '';
  const queryInput = ui.input({
    value: '',
    placeholder: '查询（语义 + 关键词）',
    onInput: (value) => {
      query = value;
    },
  });
  const kindSelect = ui.select({
    value: 'all',
    options: [
      { value: 'all', label: '全部' },
      { value: 'text', label: '文本' },
      { value: 'image', label: '图片' },
    ],
    onChange: (value) => {
      kind = value;
    },
  });
  const personInput = ui.input({
    value: '',
    placeholder: '人物 id（可选）',
    onInput: (value) => {
      person = value;
    },
  });
  const searchButton = ui.button('搜索', { size: 'sm', onClick: () => act(searchButton, doSearch) });
  const searchRow = ui.rowbar();
  searchRow.append(ui.field('查询', queryInput), ui.field('类型', kindSelect), ui.field('人物', personInput), searchButton);
  searchSection.append(searchRow, results);

  const reviewSection = ui.section('审核队列', '只有批准过的候选进提示词；拒绝的不再进。');
  const reviewBody = ui.h('div');
  reviewSection.append(reviewBody);

  const peopleSection = ui.section('人物向量', '质心、面、drift 与每周计数；向量本体不外发。');
  const peopleBody = ui.h('div');
  peopleSection.append(peopleBody);

  const edgesSection = ui.section('关系边', '同群、回复、@、共同梗的可解释计数。');
  const edgesBody = ui.h('div');
  edgesSection.append(edgesBody);

  const maintenanceSection = ui.section('维护', '重建索引是幂等的（先按保留期清理过期段）；导入只收本面板导出的 JSON。');
  const maintenanceBody = ui.h('div');
  const maintenanceRow = ui.rowbar();
  let importText = '';
  const importBox = ui.input({
    value: '',
    placeholder: '粘贴导出的 JSON 再导入',
    onInput: (value) => {
      importText = value;
    },
  });
  maintenanceBody.append(maintenanceRow, importBox);
  maintenanceSection.append(maintenanceBody);

  const settingsSection = ui.section('设置镜像', '这里仅显示当前值。面板偏好可在「场景与面板」里调整。' + MODULE_LOCATION);
  const settingsBody = ui.h('div');
  settingsSection.append(settingsBody);

  sheet.body.append(
    actions,
    statusSection,
    searchSection,
    reviewSection,
    peopleSection,
    edgesSection,
    maintenanceSection,
    settingsSection,
  );

  const { showError, showOk, call, act } = panelKit(ctx, status);

  function renderStatus(state) {
    statusBody.replaceChildren();
    const lines = [
      state.pack === null
        ? '没有挂载包。'
        : `包 ${state.pack.id}@${state.pack.version} · 模块 ${state.pack.moduleId} · ${state.pack.mounted ? '已挂载' : '未挂载'}`,
      `后端 ${state.backend.modelId}（${state.backend.dim} 维，${state.backend.embedding}）· 联网 ${state.backend.network ? '是' : '否'} · 调模型 ${state.backend.model ? '是' : '否'}`,
      `记录 ${state.counts.records}（图片 ${state.counts.images}）· 墓碑 ${state.counts.tombstones} · 人物 ${state.counts.people} · 关系边 ${state.counts.edges} · 快照 ${state.counts.snapshots}`,
      `审核 待 ${state.counts.review.pending} / 准 ${state.counts.review.approved} / 拒 ${state.counts.review.rejected}`,
      `保留期 ${state.limits.retentionDays} 天 · 上限 ${state.limits.maxRecords} 条 · 半衰期 ${state.limits.halfLifeDays} 天`,
      `周快照 ${state.weeks.length === 0 ? '暂无' : state.weeks.join('、')} · 重建于 ${state.derivedAt === null ? '未记录' : new Date(state.derivedAt).toISOString()}`,
      ...state.drift.map((line) => `提示：${line}`),
    ];
    for (const line of lines) statusBody.append(ui.h('div', null, line));
  }

  function renderSettings(settings) {
    settingsBody.replaceChildren(ui.h('pre', null, JSON.stringify(settings ?? {}, null, 2)));
  }

  function renderResults(list) {
    results.replaceChildren();
    if (list.length === 0) {
      results.append(ui.placeholder('没有结果。'));
      return;
    }
    for (const hit of list) {
      const row = ui.rowbar();
      row.append(
        ui.h(
          'div',
          null,
          `[${hit.id}] ${hit.kind === 'image' ? '[图] ' : ''}${hit.summary} · 分数 ${hit.score}${hit.pinned ? ' · 已固定' : ''}${hit.personId === null ? '' : ` · ${hit.personId}`}`,
        ),
      );
      const detail = ui.button('详情', {
        size: 'sm',
        onClick: () =>
          act(detail, async () => {
            const record = await call('get', [hit.id]);
            row.append(
              detailBlock(
                ui,
                `${hit.id} 详情`,
                [
                  record.text,
                  record.media === undefined ? '' : `图片标签：${record.media.tags.join(' ') || '（无）'} · ${record.media.contentHash}`,
                  record.mentions === undefined ? '' : `@：${record.mentions.join('、')}`,
                  record.replyTo === undefined ? '' : `回复：${record.replyTo}`,
                ]
                  .filter((line) => line !== '')
                  .join('\n'),
              ),
            );
          }),
      });
      const pin = ui.button(hit.pinned ? '取消固定' : '固定', {
        size: 'sm',
        onClick: () =>
          act(pin, async () => {
            await call('pin', [hit.id, !hit.pinned]);
            showOk(`已${hit.pinned ? '取消固定' : '固定'} ${hit.id}。`);
            await doSearch();
          }),
      });
      const neighbors = ui.button('邻域', {
        size: 'sm',
        onClick: () =>
          act(neighbors, async () => {
            const list = await call('neighbors', [hit.id, 5]);
            row.append(detailBlock(ui, `${hit.id} 邻域`, list.map((item) => `${item.id} ${item.score} ${item.summary}`).join('\n')));
          }),
      });
      const edit = ui.button('编辑', {
        size: 'sm',
        onClick: () =>
          act(edit, async () => {
            if (typeof prompt !== 'function') return;
            // 搜索结果里的正文是截断的：先取全文，否则一按确定就把原文剪成 160 字。
            const record = await call('get', [hit.id]);
            const text = prompt('新的正文', record.text);
            if (text === null || text.trim() === '') return;
            await call('edit', [hit.id, { text: text.trim() }]);
            showOk(`已编辑 ${hit.id}。`);
            await doSearch();
          }),
      });
      const merge = ui.button('合并', {
        size: 'sm',
        onClick: () =>
          act(merge, async () => {
            if (typeof prompt !== 'function') return;
            const into = prompt('合并到哪个 id？（保留那个，删掉当前这条）', '');
            if (into === null || into.trim() === '') return;
            await call('merge', [hit.id, into.trim()]);
            showOk(`已把 ${hit.id} 合并到 ${into.trim()}。`);
            await doSearch();
          }),
      });
      const remove = ui.button('删除', {
        variant: 'danger',
        size: 'sm',
        onClick: () =>
          act(remove, async () => {
            if (typeof confirm === 'function' && !confirm(`删除 ${hit.id}？正文会立即消失。`)) return;
            const removed = await call('remove', [hit.id]);
            if (removed?.cascadeError) showError(`已删除 ${hit.id}，但级联没做完：${removed.cascadeError}`);
            else showOk(`已删除 ${hit.id}。`);
            await load();
          }),
      });
      row.append(detail, pin, neighbors, edit, merge, remove);
      results.append(row);
    }
  }

  function renderReview(list) {
    reviewBody.replaceChildren();
    if (list.length === 0) {
      reviewBody.append(ui.placeholder('没有待审核的候选。'));
      return;
    }
    for (const item of list) {
      const row = ui.rowbar();
      row.append(
        ui.h('div', null, `[${item.id}] ${item.kind} · 置信度 ${item.confidence} · ${item.status}`),
        ui.h('div', null, item.text),
        ui.h('div', null, item.context),
      );
      if (item.status === 'pending') {
        for (const [label, method] of [
          ['批准', 'approve'],
          ['拒绝', 'reject'],
        ]) {
          const button = ui.button(label, {
            size: 'sm',
            variant: label === '批准' ? 'primary' : 'danger',
            onClick: () =>
              act(button, async () => {
                await call(method, [item.id]);
                showOk(`已${label} ${item.id}。`);
                await load();
              }),
          });
          row.append(button);
        }
      }
      reviewBody.append(row);
    }
  }

  function renderPeople(list) {
    peopleBody.replaceChildren();
    if (list.length === 0) {
      peopleBody.append(ui.placeholder('还没有人物向量。'));
      return;
    }
    for (const item of list) {
      peopleBody.append(
        ui.h(
          'div',
          null,
          `${item.personId} · ${item.sampleCount} 条 · drift ${item.drift} · 面 ${item.facets.map((facet) => `${facet.name}:${facet.count}`).join(' ') || '无'} · 词 ${item.topTerms.join('、') || '无'}`,
        ),
      );
    }
  }

  function renderEdges(list) {
    edgesBody.replaceChildren();
    if (list.length === 0) {
      edgesBody.append(ui.placeholder('还没有关系边。'));
      return;
    }
    for (const edge of list) {
      edgesBody.append(
        ui.h(
          'div',
          null,
          `${edge.a} ↔ ${edge.b} · ${edge.kinds.join('、') || '互动'} · ${edge.weight} 次 · drift ${edge.drift >= 0 ? '+' : ''}${edge.drift}`,
        ),
      );
    }
  }

  async function doSearch() {
    const filter = {};
    if (kind !== 'all') filter.kind = kind;
    if (person.trim() !== '') filter.person = person.trim();
    const list = await call('search', [query, filter]);
    renderResults(list);
    showOk(`找到 ${list.length} 条。`);
  }

  function addAction(label, run, variant) {
    const button = ui.button(label, {
      size: 'sm',
      ...(variant === undefined ? {} : { variant }),
      onClick: () => act(button, run),
    });
    maintenanceRow.append(button);
  }

  addAction('重建索引', async () => {
    const report = await call('rebuild');
    showOk(`重建完成：人物 ${report.people} · 关系边 ${report.edges} · 快照 ${report.snapshots}。`);
    await load();
  });
  addAction('压缩墓碑', async () => {
    const report = await call('compact');
    showOk(`已压缩：清掉 ${report.dropped} 条墓碑。`);
    await load();
  });
  addAction('导出全部', async () => {
    if (typeof confirm === 'function' && !confirm('导出全部范围（包级）？这次导出会记入审计。')) return;
    const bundle = await call('export', [{ confirmPack: true }]);
    download(`humanlike-memory-${Date.now()}.json`, bundle);
    showOk('已导出全部记忆（已记审计）。');
  });
  addAction('导出此人', async () => {
    if (person.trim() === '') throw new Error('先在「人物」输入框填一个 id');
    const bundle = await call('export', [person.trim()]);
    download(`humanlike-memory-${person.trim()}-${Date.now()}.json`, bundle);
    showOk(`已导出 ${person.trim()}。`);
  });
  addAction('删除预览', async () => {
    const selector = person.trim() === '' ? { all: true } : { person: person.trim() };
    const preview = await call('deletePreview', [selector]);
    showOk(
      `删除预览（${preview.scopeLabel}）：记录 ${preview.recordIds.length} 条 · 墓碑 ${preview.preview.tombstones} · 回执 ${preview.preview.receipts} · 主动联系 ${preview.preview.proactiveQueue + preview.preview.proactiveHistory}${
        preview.preview.refusal === undefined ? '' : ` · 注意：${preview.preview.refusal}`
      }`,
    );
  });
  addAction('导出审计', async () => {
    const entries = await call('exportAudit', [10]);
    showOk(
      entries.length === 0
        ? '还没有导出记录。'
        : entries
            .map((entry) => `${entry.at} ${entry.operator} ${entry.scope.pack} 记录 ${entry.records}`)
            .join(' · '),
    );
  });
  addAction('导入 JSON', async () => {
    const parsed = JSON.parse(importText);
    const report = await call('import', [parsed, 'merge']);
    showOk(`已导入 ${report.imported} 条（跳过 ${report.skipped} 条，${report.mode}）。`);
    await load();
  });
  addAction(
    '清空全部',
    async () => {
      if (typeof confirm === 'function' && !confirm('清空全部记忆、关系与审核队列？')) return;
      const cleared = await call('clear', ['all']);
      if (cleared?.cascadeError) showError(`已清空，但级联没做完：${cleared.cascadeError}`);
      else showOk('已清空。');
      await load();
    },
    'danger',
  );

  async function load() {
    try {
      const state = await call('status');
      renderStatus(state);
      renderSettings(state.settings);
      const [people, edges, review] = await Promise.all([
        call('people'),
        call('edges'),
        call('review', ['pending']),
      ]);
      renderPeople(people);
      renderEdges(edges);
      renderReview(review);
    } catch (error) {
      showError(error);
    }
  }

  ctx.onDeskRefresh?.(load);
  void load();
}

const SOCIAL = 'social';

/**
 * 社交画像面板：状态、人物、审核队列、场景/隐私设置、导出与删除。
 * 所有文字都经 ui.h/textContent；不读文件、不联网、不调模型。
 */
function mountSocial(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '社交画像',
    desc: '本地统计：零模型、零联网。候选只有审核批准后才进提示词；按人的数据只在本人私聊里使用。',
  });
  root.append(sheet.el);
  const status = ui.msgline();
  const { showError, showOk, call, act } = panelKit(ctx, status);
  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => act(refresh, load) });
  actions.append(refresh, status);

  const statusSection = ui.section('状态', '计数与设置都由壳报告，浏览器端不另算一份。');
  const statusBody = ui.h('div');
  statusSection.append(statusBody);

  const peopleSection = ui.section('人物', '最近活跃的画像；删除一个人会同时扣掉他在群统计里的贡献。');
  const peopleBody = ui.h('div');
  peopleSection.append(peopleBody);

  const reviewSection = ui.section('审核队列', '批准后才进提示词；拒绝后同一个词不再提议。');
  const reviewBody = ui.h('div');
  reviewSection.append(reviewBody);

  const settingsSection = ui.section('场景、隐私与预算', FAMILY_SETTINGS_HINT);
  const settingsBody = ui.h('div');
  settingsSection.append(settingsBody);

  const maintenanceSection = ui.section('维护与删除', '删除不可恢复；导出只处理一个明确的人。');
  const maintenanceBody = ui.h('div');
  let person = '';
  const personInput = ui.input({
    value: '',
    placeholder: '人物 id（导出/删除用）',
    onInput: (value) => {
      person = value;
    },
  });
  const maintenanceRow = ui.rowbar();
  const exportButton = ui.button('导出此人', {
    size: 'sm',
    onClick: () =>
      act(exportButton, async () => {
        const bundle = await call('exportPerson', [person.trim()]);
        download(`humanlike-social-${person.trim() || 'person'}-${Date.now()}.json`, bundle);
        showOk(`已导出 ${person.trim() || '（空 id）'}。`);
      }),
  });
  const deleteButton = ui.button('删除此人', {
    size: 'sm',
    variant: 'danger',
    onClick: () =>
      act(deleteButton, async () => {
        if (person.trim() === '') throw new Error('先填一个当前私聊对象的人物 id');
        if (typeof confirm === 'function' && !confirm(`删除 ${person.trim()} 的全部社交数据？不可恢复。`)) return;
        const result = await call('deletePerson', [person.trim()]);
        showOk(result.text);
        await load();
      }),
  });
  const maintainButton = ui.button('维护', {
    size: 'sm',
    onClick: () =>
      act(maintainButton, async () => {
        const result = await call('maintain');
        showOk(result.text);
        await load();
      }),
  });
  const clearButton = ui.button('清空全部', {
    size: 'sm',
    variant: 'danger',
    onClick: () =>
      act(clearButton, async () => {
        if (typeof confirm === 'function' && !confirm('清空全部社交档案、审核与墓碑？不可恢复。')) return;
        const result = await call('deleteAll', [true]);
        showOk(result.text);
        await load();
      }),
  });
  maintenanceRow.append(personInput, exportButton, deleteButton, maintainButton, clearButton);
  maintenanceBody.append(maintenanceRow);
  maintenanceSection.append(maintenanceBody);

  sheet.body.append(
    actions,
    statusSection,
    peopleSection,
    reviewSection,
    settingsSection,
    maintenanceSection,
  );

  function renderStatus(state) {
    statusBody.replaceChildren();
    const lines = [
      state.pack === null
        ? '没有挂载包。'
        : `包 ${state.pack.id}@${state.pack.version} · 模块 ${state.pack.moduleId} · ${state.pack.mounted ? '已挂载' : '未挂载'}`,
      `人物 ${state.counts.people} · 群 ${state.counts.groups} · 话题 ${state.counts.topics} · 词条 ${state.counts.lexicon}（已批准 ${state.counts.approved}）`,
      `审核 待 ${state.counts.pending} · 已拒绝 ${state.counts.rejected} · 墓碑 ${state.counts.tombstones}`,
      `场景预设 ${state.scene} · 注入预算 ${state.budgetChars} 字 · 保留 ${state.retentionDays} 天 · 黑名单 ${state.optOut === '' ? '（空）' : state.optOut}`,
      `零模型 ${state.facts.llm === 'off' ? '是' : '否'} · 零联网 ${state.facts.network === 'off' ? '是' : '否'} · 审核必过 ${state.facts.reviewRequired ? '是' : '否'}`,
    ];
    for (const line of lines) statusBody.append(ui.h('div', null, line));
  }

  function renderPeople(list) {
    peopleBody.replaceChildren();
    if (list.length === 0) {
      peopleBody.append(ui.placeholder('还没有人物画像。'));
      return;
    }
    for (const item of list) {
      peopleBody.append(
        ui.h('div', null, `${item.id}${item.name === item.id ? '' : `（${item.name}）`} · ${item.messages} 句 · ${item.summary}`),
      );
    }
  }

  function renderReview(list) {
    reviewBody.replaceChildren();
    if (list.length === 0) {
      reviewBody.append(ui.placeholder('没有待审核的候选。'));
      return;
    }
    for (const item of list) {
      const row = ui.rowbar();
      row.append(
        ui.h('div', null, `[${item.id}] 「${item.term}」 · ${item.kind} · 置信度 ${item.confidence} · ${item.scope}:${item.scopeId}`),
        ui.h('div', null, item.context.length === 0 ? '' : `语境：${item.context.join(' / ')}`),
      );
      for (const [label, method] of [
        ['批准', 'approve'],
        ['拒绝', 'reject'],
      ]) {
        const button = ui.button(label, {
          size: 'sm',
          variant: label === '批准' ? 'primary' : 'danger',
          onClick: () =>
            act(button, async () => {
              await call(method, [item.id]);
              showOk(`已${label} ${item.id}。`);
              await load();
            }),
        });
        row.append(button);
      }
      reviewBody.append(row);
    }
  }

  function renderSettings(state) {
    settingsBody.replaceChildren();
    let scene = state.scene;
    let optOut = state.optOut;
    let retention = state.retentionDays;
    let budget = state.budgetChars;
    const sceneSelect = ui.select({
      value: state.scene,
      options: state.scenes.map((name) => ({ value: name, label: name })),
      onChange: (value) => {
        scene = value;
      },
    });
    const sceneButton = ui.button('保存场景', {
      size: 'sm',
      onClick: () =>
        act(sceneButton, async () => {
          const result = await call('setScene', [scene]);
          showOk(result.text);
          await load();
        }),
    });
    const optOutInput = ui.input({
      value: state.optOut,
      placeholder: '黑名单：人/群 id，用竖线分隔',
      onInput: (value) => {
        optOut = value;
      },
    });
    const optOutButton = ui.button('保存黑名单', {
      size: 'sm',
      onClick: () =>
        act(optOutButton, async () => {
          const result = await call('setOptOut', [optOut]);
          showOk(result.text);
          await load();
        }),
    });
    const retentionInput = ui.input({
      value: String(state.retentionDays),
      placeholder: '保留天数（7–3650）',
      onInput: (value) => {
        retention = Number(value);
      },
    });
    const retentionButton = ui.button('保存保留期', {
      size: 'sm',
      onClick: () =>
        act(retentionButton, async () => {
          const result = await call('setRetention', [retention]);
          showOk(result.text);
          await load();
        }),
    });
    const budgetInput = ui.input({
      value: String(state.budgetChars),
      placeholder: '注入预算（80–2000 字）',
      onInput: (value) => {
        budget = Number(value);
      },
    });
    const budgetButton = ui.button('保存预算', {
      size: 'sm',
      onClick: () =>
        act(budgetButton, async () => {
          const result = await call('setBudget', [budget]);
          showOk(result.text);
          await load();
        }),
    });
    settingsBody.append(
      ui.field('场景预设', sceneSelect),
      sceneButton,
      ui.field('黑名单', optOutInput),
      optOutButton,
      ui.field('保留天数', retentionInput),
      retentionButton,
      ui.field('注入预算', budgetInput),
      budgetButton,
    );
  }

  async function load() {
    try {
      const state = await call('snapshot');
      renderStatus(state);
      renderPeople(state.people);
      renderReview(state.pending);
      renderSettings(state);
    } catch (error) {
      showError(error);
    }
  }

  ctx.onDeskRefresh?.(load);
  void load();
}

const EMOTION = 'emotion';

/**
 * 情绪面板：状态、按人感受、情绪记忆、场景/保留期/预算设置与导出、删除。
 * 所有文字都经 ui.h/textContent；不读文件、不联网、不调模型。
 */
function mountEmotion(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '情绪',
    desc: '本地情绪档案：零模型、零联网。按人的感受只在本人私聊里使用；删除不可恢复。',
  });
  root.append(sheet.el);
  const status = ui.msgline();
  const { showError, showOk, call, act } = panelKit(ctx, status);
  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => act(refresh, load) });
  actions.append(refresh, status);

  const statusSection = ui.section('状态', '计数与设置都由壳报告，浏览器端不另算一份。');
  const statusBody = ui.h('div');
  statusSection.append(statusBody);

  const peopleSection = ui.section('按人感受', '最近活跃的人；轴值只显示档位词。');
  const peopleBody = ui.h('div');
  peopleSection.append(peopleBody);

  const memoriesSection = ui.section('情绪记忆', '最近的事件归因；检索只在本机做关键词匹配。');
  const memoriesBody = ui.h('div');
  let query = '';
  const queryInput = ui.input({
    value: '',
    placeholder: '关键词（可空）',
    onInput: (value) => {
      query = value;
    },
  });
  const searchButton = ui.button('搜索', { size: 'sm', onClick: () => act(searchButton, loadMemories) });
  const searchRow = ui.rowbar();
  searchRow.append(ui.field('查询', queryInput), searchButton);
  memoriesSection.append(searchRow, memoriesBody);

  const settingsSection = ui.section('场景、保留期与预算', FAMILY_SETTINGS_HINT);
  const settingsBody = ui.h('div');
  settingsSection.append(settingsBody);

  const maintenanceSection = ui.section('维护与删除', '删除不可恢复；导出只处理一个明确的人。');
  const maintenanceBody = ui.h('div');
  let person = '';
  const personInput = ui.input({
    value: '',
    placeholder: '人物 id（导出/删除用）',
    onInput: (value) => {
      person = value;
    },
  });
  const maintenanceRow = ui.rowbar();
  const exportButton = ui.button('导出此人', {
    size: 'sm',
    onClick: () =>
      act(exportButton, async () => {
        const bundle = await call('exportPerson', [person.trim()]);
        download(`humanlike-emotion-${person.trim() || 'person'}-${Date.now()}.json`, bundle);
        showOk(`已导出 ${person.trim() || '（空 id）'}。`);
      }),
  });
  const deleteButton = ui.button('删除此人', {
    size: 'sm',
    variant: 'danger',
    onClick: () =>
      act(deleteButton, async () => {
        if (person.trim() === '') throw new Error('先填一个当前私聊对象的人物 id');
        if (typeof confirm === 'function' && !confirm(`删除 ${person.trim()} 的全部情绪数据？不可恢复。`)) return;
        const result = await call('deletePerson', [person.trim()]);
        showOk(result.text);
        await load();
      }),
  });
  const maintainButton = ui.button('维护', {
    size: 'sm',
    onClick: () =>
      act(maintainButton, async () => {
        const result = await call('maintain');
        showOk(result.text);
        await load();
      }),
  });
  const clearButton = ui.button('清空全部', {
    size: 'sm',
    variant: 'danger',
    onClick: () =>
      act(clearButton, async () => {
        if (typeof confirm === 'function' && !confirm('清空全部情绪档案、感受与墓碑？不可恢复。')) return;
        const result = await call('deleteAll', [true]);
        showOk(result.text);
        await load();
      }),
  });
  maintenanceRow.append(personInput, exportButton, deleteButton, maintainButton, clearButton);
  maintenanceBody.append(maintenanceRow);
  maintenanceSection.append(maintenanceBody);

  sheet.body.append(actions, statusSection, peopleSection, memoriesSection, settingsSection, maintenanceSection);

  function renderStatus(state) {
    statusBody.replaceChildren();
    const lines = [
      state.pack === null
        ? '没有挂载包。'
        : `包 ${state.pack.id}@${state.pack.version} · 模块 ${state.pack.moduleId} · ${state.pack.mounted ? '已挂载' : '未挂载'}`,
      `按人感受 ${state.counts.people} · 情绪记忆 ${state.counts.memories} · 墓碑 ${state.counts.tombstones} · 调节日志 ${state.counts.regulation}`,
      `场景预设 ${state.scene} · 保留 ${state.retentionDays} 天 · 注入预算 ${state.budgetChars} 字`,
      `零模型 ${state.facts.llm === 'off' ? '是' : '否'} · 零联网 ${state.facts.network === 'off' ? '是' : '否'}`,
    ];
    for (const line of lines) statusBody.append(ui.h('div', null, line));
  }

  function renderPeople(list) {
    peopleBody.replaceChildren();
    if (list.length === 0) {
      peopleBody.append(ui.placeholder('还没有按人的感受。'));
      return;
    }
    for (const item of list) {
      peopleBody.append(
        ui.h('div', null, `${item.id} · 样本 ${item.samples} · ${new Date(item.at).toISOString()}${item.summary === '' ? '' : ` · ${item.summary}`}`),
      );
    }
  }

  function renderMemories(list) {
    memoriesBody.replaceChildren();
    if (list.length === 0) {
      memoriesBody.append(ui.placeholder('没有情绪记忆。'));
      return;
    }
    for (const item of list) {
      memoriesBody.append(
        ui.h(
          'div',
          null,
          `[${item.id}] ${new Date(item.at).toISOString()} ${item.label}${item.why === '' ? '' : ` · 因为：${item.why}`}${item.personId === null ? '' : ` · 人：${item.personId}`}${item.groupId === null ? '' : ` · 群：${item.groupId}`}`,
        ),
      );
    }
  }

  function renderSettings(state) {
    // 与另一个家族面板逐字相同的设置段：实现只有顶层一份。
    renderFamilySettings(state, { body: settingsBody, ui, act, call, showOk, load });
  }

  async function loadMemories() {
    try {
      renderMemories(await call('memories', [query]));
    } catch (error) {
      showError(error);
    }
  }

  async function load() {
    try {
      const state = await call('snapshot');
      renderStatus(state);
      renderPeople(state.people);
      renderMemories(state.memories);
      renderSettings(state);
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

const CORPUS = 'corpus';

/**
 * 语料面板：来源与容量、场景/保留期/预算、保留期维护。
 * 所有文字都经 ui.h/textContent；不读文件、不联网、不调模型。
 */
function mountCorpus(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '语料库',
    desc: '本地导入的语料资料库：零模型。工具侧的导出与删除只作用于自己导入的部分。',
  });
  root.append(sheet.el);
  const status = ui.msgline();
  const { showError, showOk, call, act } = panelKit(ctx, status);
  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => act(refresh, load) });
  actions.append(refresh, status);

  const statusSection = ui.section('状态', '计数与设置都由壳报告，浏览器端不另算一份。');
  const statusBody = ui.h('div');
  statusSection.append(statusBody);

  const sourcesSection = ui.section('来源', '最近 50 个来源；原文只在数据目录里，这里只显示元信息。');
  const sourcesBody = ui.h('div');
  sourcesSection.append(sourcesBody);

  const settingsSection = ui.section('场景、保留期与预算', FAMILY_SETTINGS_HINT);
  const settingsBody = ui.h('div');
  settingsSection.append(settingsBody);

  const maintenanceSection = ui.section('维护', '按保留期清理来源、段落与墓碑；不可恢复。');
  const maintenanceBody = ui.h('div');
  const maintainButton = ui.button('立即维护', {
    size: 'sm',
    onClick: () =>
      act(maintainButton, async () => {
        const result = await call('maintain');
        showOk(result.text);
        await load();
      }),
  });
  maintenanceBody.append(maintainButton);
  maintenanceSection.append(maintenanceBody);

  sheet.body.append(actions, statusSection, sourcesSection, settingsSection, maintenanceSection);

  function renderStatus(state) {
    statusBody.replaceChildren();
    const lines = [
      state.pack === null
        ? '没有挂载包。'
        : `包 ${state.pack.id}@${state.pack.version} · 模块 ${state.pack.moduleId} · ${state.pack.mounted ? '已挂载' : '未挂载'}`,
      state.discarded === undefined
        ? null
        : `旧档不可用：${state.discarded}（已保留原档，写入会被拒绝）`,
      `来源 ${state.counts.sources} · 段落 ${state.counts.paragraphs} · 墓碑 ${state.counts.tombstones} · 共 ${state.counts.chars} 字 · 超期 ${state.counts.expired}`,
      `场景预设 ${state.scene} · 保留 ${state.retentionDays} 天 · 注入预算 ${state.budgetChars} 字`,
      `零模型 ${state.facts.llm === 'off' ? '是' : '否'} · 零联网 ${state.facts.network === 'off' ? '是' : '否'}`,
    ].filter((line) => line !== null);
    for (const line of lines) statusBody.append(ui.h('div', null, line));
  }

  function renderSources(list) {
    sourcesBody.replaceChildren();
    if (list.length === 0) {
      sourcesBody.append(ui.placeholder('还没有导入任何语料。'));
      return;
    }
    for (const item of list) {
      sourcesBody.append(
        ui.h(
          'div',
          null,
          `[${item.id}] ${item.label} · ${item.kind} · ${item.origin} · ${item.paragraphs} 段/${item.chars} 字 · ${new Date(item.at).toISOString()}${item.owner === null ? '' : ` · 导入者 ${item.owner}`}`,
        ),
      );
    }
  }

  function renderSettings(state) {
    // 与另一个家族面板逐字相同的设置段：实现只有顶层一份。
    renderFamilySettings(state, { body: settingsBody, ui, act, call, showOk, load });
  }

  async function load() {
    try {
      const state = await call('snapshot');
      renderStatus(state);
      renderSources(state.sources);
      renderSettings(state);
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

const HUMANIZER = 'humanizer';

/**
 * 口风校准面板：状态、场景/保留期/最少样本/一行条数/预算设置、档案列表与清理。
 * 所有文字都经 ui.h/textContent；不读文件、不联网、不调模型。
 * 每项设置都能恢复默认：默认值由壳的 snapshot 下发，浏览器端不另抄一份。
 */
function mountHumanizer(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '口风校准',
    desc: '本地统计：零模型、零联网。档案按谈话与模型家族保存键与模型名，不保存原文；删除不可恢复。',
  });
  root.append(sheet.el);
  const status = ui.msgline();
  const { showError, showOk, call, act } = panelKit(ctx, status);
  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => act(refresh, load) });
  actions.append(refresh, status);

  const statusSection = ui.section('状态', '计数与设置都由壳报告，浏览器端不另算一份。');
  const statusBody = ui.h('div');
  statusSection.append(statusBody);

  const settingsSection = ui.section('场景与限制', FAMILY_SETTINGS_HINT);
  const settingsBody = ui.h('div');
  settingsSection.append(settingsBody);

  const archiveSection = ui.section('档案', '超期档案只隐藏，清理要显式执行；认不出的条目会原样保留。');
  const archiveBody = ui.h('div');
  archiveSection.append(archiveBody);

  sheet.body.append(actions, statusSection, settingsSection, archiveSection);

  function renderStatus(state) {
    statusBody.replaceChildren();
    const lines = [
      state.pack === null
        ? '没有挂载包。'
        : `包 ${state.pack.id}@${state.pack.version} · 模块 ${state.pack.moduleId} · ${state.pack.mounted ? '已挂载' : '未挂载'}`,
      `场景预设 ${state.scene} · 保留 ${state.retentionDays} 天 · 最少样本 ${state.minSamples} · 一行最多 ${state.maxTells} 条 · 预算 ${state.promptBudget} 字`,
      `档案 ${state.profiles.length} 条 · 超期 ${state.expired} · 认不出 ${state.unreadable} · 游标 ${state.cursor}`,
      `零模型 ${state.facts.llm === 'off' ? '是' : '否'} · 零联网 ${state.facts.network === 'off' ? '是' : '否'}`,
    ];
    for (const line of lines) statusBody.append(ui.h('div', null, line));
  }

  function saveButton(label, run) {
    const button = ui.button(label, { size: 'sm', onClick: () => act(button, run) });
    return button;
  }

  function renderSettings(state) {
    settingsBody.replaceChildren();
    const defaults = state.defaults;

    let scene = state.scene;
    const sceneSelect = ui.select({
      value: state.scene,
      options: state.scenes.map((name) => ({ value: name, label: name })),
      onChange: (value) => {
        scene = value;
      },
    });
    const sceneSave = saveButton('保存场景', async () => {
      const result = await call('setScene', [scene]);
      showOk(result.text);
      await load();
    });
    const sceneReset = saveButton('恢复场景默认', async () => {
      const result = await call('setScene', [defaults.scene]);
      showOk(result.text);
      await load();
    });

    const numbers = [
      ['retentionDays', '保留天数', 'setRetention', 7, 3650],
      ['minSamples', '最少样本', 'setMinSamples', 1, 20],
      ['maxTells', '一行最多几条', 'setMaxTells', 1, 6],
      ['promptBudget', '提示预算（字）', 'setBudget', 40, 240],
    ];
    const rows = [ui.field('场景预设', sceneSelect), sceneSave, sceneReset];
    for (const [key, label, method, min, max] of numbers) {
      let draft = state[key];
      const input = ui.input({
        value: String(state[key]),
        placeholder: `${label}（${min}–${max}）`,
        onInput: (value) => {
          draft = Number(value);
        },
      });
      const save = saveButton(`保存${label}`, async () => {
        const result = await call(method, [draft]);
        showOk(result.text);
        await load();
      });
      const reset = saveButton(`恢复${label}`, async () => {
        const result = await call(method, [defaults[key]]);
        showOk(result.text);
        await load();
      });
      rows.push(ui.field(label, input), save, reset);
    }
    settingsBody.append(...rows);
  }

  function renderArchive(state) {
    archiveBody.replaceChildren();
    if (state.profiles.length === 0) {
      archiveBody.append(ui.placeholder('还没有档案：先在聊天里产生自己的回复。'));
    } else {
      for (const item of state.profiles) {
        archiveBody.append(
          ui.h(
            'div',
            null,
            `${item.label} · ${item.conversation} · ${item.family} · ${item.samples} 条 · ${item.summary}`,
          ),
        );
      }
    }
    const row = ui.rowbar();
    const prune = saveButton('清理超期档案', async () => {
      const result = await call('prune');
      showOk(`已清理 ${result.removed} 条。`);
      await load();
    });
    const clear = ui.button('清空全部档案', {
      size: 'sm',
      variant: 'danger',
      onClick: () =>
        act(clear, async () => {
          if (typeof confirm === 'function' && !confirm('清空全部口风档案（含认不出的条目）？不可恢复。')) return;
          const result = await call('reset', [{ all: true }]);
          showOk(`已删除 ${result.removed} 条。`);
          await load();
        }),
    });
    row.append(prune, clear);
    archiveBody.append(row);
  }

  async function load() {
    try {
      const state = await call('snapshot');
      renderStatus(state);
      renderSettings(state);
      renderArchive(state);
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

const FFA_PAIRING = 'ffa-pairing';

/** 把毫秒时间渲染成 ISO；非法值不抛 RangeError，只显示一句说明。 */
function ffaWhen(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '时间未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间无效';
  try {
    return date.toISOString();
  } catch {
    return '时间无效';
  }
}

/** 终态失败后不再保留浏览器端的短码/待保存授权；pending 类错误仍可重试。 */
const FFA_TERMINAL_CODES = [
  'pairing_denied',
  'pairing_expired',
  'pairing_superseded',
  'pairing_not_started',
  'request_aborted',
  'credential_expired',
  'credential_invalid',
];

function ffaTerminal(error) {
  const text = String(error?.message ?? error);
  return FFA_TERMINAL_CODES.some((code) => text.includes(`[${code}]`));
}

/**
 * FFA 配对面板：状态、发起配对（显示短码与授权地址）、轮询、确认保存、解除。
 * 每个动作前都要勾选同意，动作结束后自动复位；不把 true 硬编码进请求。
 * 令牌只在壳里，浏览器端只拿到主体、服务 id 与到期时间。
 */
function mountFfaPairing(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: 'FFA 配对',
    desc: '安装凭据只保存在宿主密钥里；面板与回执不显示令牌、pollingSecret 或 adminKey。',
  });
  root.append(sheet.el);
  const status = ui.msgline();
  const { showError, showOk, call, act } = panelKit(ctx, status);
  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => act(refresh, load) });
  actions.append(refresh, status);

  const consent = ui.checkbox('同意本次操作（联网或保存凭据）', {
    checked: false,
    title: '每次动作都单独同意，动作结束后自动复位。',
  });
  const consentRow = ui.rowbar();
  consentRow.append(consent.el);

  const statusSection = ui.section('状态', '只显示主体、服务 id、到期时间与是否过期；浏览器端不接触令牌。');
  const statusBody = ui.h('div');
  statusSection.append(statusBody);

  const pairSection = ui.section(
    '发起配对',
    '先在配置里填 Hub 基址与服务 id，并打开 FFA 配对；每次联网都要单独同意。',
  );
  const pairBody = ui.h('div');
  pairSection.append(pairBody);

  const pendingSection = ui.section('待授权', '在 Hub 里核对短码后授权；轮询按 Hub 要求的间隔进行。');
  const pendingBody = ui.h('div');
  pendingSection.append(pendingBody);

  const confirmSection = ui.section('确认保存', '只有轮询到 approved 后才能确认；到期需重新配对。');
  const confirmBody = ui.h('div');
  confirmSection.append(confirmBody);

  const releaseSection = ui.section('解除配对', '写入墓碑值覆盖旧凭据（不能删除宿主密钥里的键）。');
  const releaseBody = ui.h('div');
  releaseSection.append(releaseBody);

  sheet.body.append(
    actions,
    consentRow,
    statusSection,
    pairSection,
    pendingSection,
    confirmSection,
    releaseSection,
  );

  let pending = null;
  let approved = null;

  function requireConsent() {
    if (!consent.checked) throw new Error('请先勾选同意本次操作。');
  }

  function renderStatus(state) {
    statusBody.replaceChildren();
    if (!state.paired) {
      statusBody.append(ui.h('div', null, '未配对。'), ui.h('div', null, '没有保存的凭据。'));
      return;
    }
    const mismatch =
      state.audienceMatches === false
        ? '（与当前配置的服务 id 不一致：改回配置或重新配对）'
        : '';
    statusBody.append(
      ui.h('div', null, `已配对：${state.subject}`),
      ui.h('div', null, `服务 id：${state.audience ?? '未知'}${mismatch}`),
      ui.h('div', null, `到期：${ffaWhen(state.expiresAt)}${state.expired ? '（已过期）' : ''}`),
    );
  }

  function renderPending() {
    pendingBody.replaceChildren();
    if (pending === null) {
      pendingBody.append(ui.placeholder('没有进行中的配对。'));
      return;
    }
    const pollButton = ui.button('查询授权', {
      size: 'sm',
      onClick: () => act(pollButton, poll),
    });
    pendingBody.append(
      ui.h('div', null, `短码：${pending.code}`),
      ui.h('div', null, `授权地址：${pending.url}`),
      ui.h('div', null, `有效期至：${ffaWhen(pending.expiresAt)}`),
      ui.h('div', null, pending.notice),
      pollButton,
    );
  }

  function renderApproved() {
    confirmBody.replaceChildren();
    if (approved === null) {
      confirmBody.append(ui.placeholder('还没有可保存的授权。'));
      return;
    }
    const saveButton = ui.button('确认保存到宿主密钥', {
      size: 'sm',
      onClick: () => act(saveButton, save),
    });
    confirmBody.append(
      ui.h('div', null, `主体：${approved.subject}`),
      ui.h('div', null, `到期：${ffaWhen(approved.expiresAt)}`),
      ui.h('div', null, approved.notice),
      saveButton,
    );
  }

  async function load() {
    renderStatus(await call('status'));
  }

  async function begin() {
    // 同意书先核：没勾就抛出，不能顺手清掉服务端还持有的短码与待保存授权。
    requireConsent();
    try {
      pending = await call('begin', [true]);
      approved = null;
      renderPending();
      renderApproved();
      showOk('已发起配对：请在 Hub 核对短码。');
    } catch (error) {
      // 壳侧的 begin 一开始就作废旧配对：浏览器端也不留旧短码。
      pending = null;
      approved = null;
      renderPending();
      renderApproved();
      throw error;
    } finally {
      consent.setChecked(false);
    }
  }

  async function poll() {
    try {
      requireConsent();
      approved = await call('poll', [true]);
      pending = null;
      renderPending();
      renderApproved();
      showOk('Hub 已授权：确认后才会保存凭据。');
    } catch (error) {
      if (ffaTerminal(error)) {
        pending = null;
        approved = null;
        renderPending();
        renderApproved();
      }
      throw error;
    } finally {
      consent.setChecked(false);
    }
  }

  async function save() {
    try {
      requireConsent();
      const saved = await call('confirm', [true]);
      approved = null;
      renderApproved();
      showOk(`已保存：${saved.subject}`);
      await load();
    } catch (error) {
      if (ffaTerminal(error)) {
        approved = null;
        renderApproved();
      }
      throw error;
    } finally {
      consent.setChecked(false);
    }
  }

  const beginButton = ui.button('开始配对', {
    size: 'sm',
    onClick: () => act(beginButton, begin),
  });
  pairBody.append(beginButton);
  const releaseButton = ui.button('解除配对（写墓碑）', {
    size: 'sm',
    variant: 'danger',
    onClick: () =>
      act(releaseButton, async () => {
        const result = await call('release');
        // 只有壳侧真的解除了才清浏览器态：调用失败时短码与待保存授权还在。
        pending = null;
        approved = null;
        renderPending();
        renderApproved();
        showOk(result.notice);
        await load().catch(() => {});
      }),
  });
  releaseBody.append(releaseButton);
  renderPending();
  renderApproved();
  act(refresh, load);
}


/**
 * 状态变量面板（#52）：列出声明、当前范围的值与已存条目，可按范围调整/重置/导出/清理。
 * 所有判断都在壳的面板 RPC 里；这里只经 ctx.invoke 调用，不自己判定可见性或写权。
 */
function mountState(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '状态变量',
    desc: '模块声明的状态按作用域保存。这里只调用壳的 RPC：写操作由壳复核写权与模块停用判据，包级范围需要显式确认。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  let scopeText = '';
  let confirmPack = false;
  const scopeInput = ui.input({
    value: '',
    placeholder: '作用域（留空=包级；也可写 pack:p/group:g1/session:s/subject:u）',
    onInput: (value) => {
      scopeText = value;
    },
  });
  const confirmButton = ui.button('确认包级范围：否', {
    size: 'sm',
    onClick: () => {
      confirmPack = !confirmPack;
      confirmButton.textContent = `确认包级范围：${confirmPack ? '是' : '否'}`;
    },
  });
  const refreshButton = ui.button('刷新', { size: 'sm', onClick: () => void load() });
  const exportButton = ui.button('导出', {
    size: 'sm',
    onClick: () =>
      act(exportButton, async () => {
        const data = await call('export', [writeOptions()]);
        download(`humanlike-state-${Date.now()}.json`, data);
        showOk('已导出当前范围的状态。');
      }),
  });
  const sweepButton = ui.button('清理过期', {
    size: 'sm',
    onClick: () =>
      act(sweepButton, async () => {
        const result = await call('sweep', [writeOptions()]);
        showOk(result.note ?? `已清理 ${result.removed} 条。`);
        await load();
      }),
  });
  const actions = ui.rowbar();
  actions.append(scopeInput, confirmButton, refreshButton, exportButton, sweepButton, status);
  const list = ui.h('div');
  sheet.body.append(actions, list);

  const { showError, showOk, call, act } = panelKit(ctx, status);

  function scopeArg() {
    const text = scopeText.trim();
    return text === '' ? {} : { scope: text };
  }

  function writeOptions() {
    return { ...scopeArg(), confirmPack };
  }

  function parseValue(type, text) {
    // 空串与非有限数不是 0，TRUE 也不是 false：认不出就报错，别替用户改值。
    if (type === 'number') {
      const value = Number(text);
      if (text.trim() === '' || !Number.isFinite(value)) {
        throw new Error(`「${text}」不是数字：请填一个有限数。`);
      }
      return value;
    }
    if (type === 'boolean') {
      const word = text.trim().toLowerCase();
      if (word !== 'true' && word !== 'false') {
        throw new Error(`「${text}」不是布尔值：请填 true 或 false。`);
      }
      return word === 'true';
    }
    return text;
  }

  function stateRow(row) {
    const box = ui.h('div');
    const machine = row.machine;
    box.append(
      ui.h('strong', null, `${row.module}/${row.name}${row.label === undefined ? '' : `（${row.label}）`}`),
    );
    box.append(
      ui.h(
        'div',
        null,
        `类型 ${row.type} · 当前值 ${JSON.stringify(row.value)}${row.usedDefault ? '（默认）' : ''} · 声明作用域 ${row.scope.join('+')}${row.visible ? '' : ` · 不可见：${row.reason ?? '按作用域不可见'}`}`,
      ),
    );
    if (row.description !== undefined) box.append(ui.h('div', null, row.description));
    if (machine !== undefined) {
      box.append(
        ui.h(
          'div',
          null,
          `机器状态（${machine.id}，初始 ${machine.initial}）：${machine.writeHint ?? '由机器解释器维护，面板只读。'}`,
        ),
      );
    } else if (!row.writable) {
      box.append(ui.h('div', null, `只读：${row.writableReason ?? row.blocked ?? '写权不在本世界'}`));
    }
    let nextValue = String(row.value);
    const input = ui.input({
      value: String(row.value),
      placeholder: `新值（${row.type}）`,
      onInput: (value) => {
        nextValue = value;
      },
    });
    const bar = ui.rowbar();
    const saveButton = ui.button('保存', {
      size: 'sm',
      onClick: () =>
        act(saveButton, async () => {
          const result = await call('set', [
            { module: row.module, name: row.name, value: parseValue(row.type, nextValue), ...writeOptions() },
          ]);
          showOk(
            `${row.module}/${row.name} = ${JSON.stringify(result.value)}${result.note === undefined ? '' : `（${result.note}）`}`,
          );
          await load();
        }),
    });
    const resetButton = ui.button('重置', {
      size: 'sm',
      onClick: () =>
        act(resetButton, async () => {
          const result = await call('reset', [
            { module: row.module, name: row.name, ...writeOptions() },
          ]);
          showOk(result.removed ? '已删除当前范围的值。' : (result.reason ?? '当前范围没有已存值。'));
          await load();
        }),
    });
    if (machine === undefined) {
      bar.append(input, saveButton, resetButton);
    } else {
      // 机器状态只读：不提供输入与重置；删除是永久的（墓碑），先确认再带 confirmMachine。
      const deleteButton = ui.button('删除（写墓碑）', {
        size: 'sm',
        variant: 'danger',
        onClick: () =>
          act(deleteButton, async () => {
            const hint = machine.deleteHint ?? '删除会写墓碑，机器之后停在初始状态只读。';
            if (typeof confirm === 'function' && !confirm(`${row.module}/${row.name}：${hint}\n继续？`)) return;
            const result = await call('delete', [
              { module: row.module, name: row.name, ...writeOptions(), confirmMachine: true },
            ]);
            const warnings = result.machineWarnings ?? [];
            showOk(
              `已删除 ${result.deleted} 条${warnings.length === 0 ? '。' : `：${warnings.join('；')}`}`,
            );
            await load();
          }),
      });
      bar.append(deleteButton);
    }
    box.append(bar);
    if (row.entries.length > 0) {
      box.append(
        detailBlock(
          ui,
          `已存 ${row.entries.length} 条（当前范围可见）`,
          row.entries
            .map((entry) => `${entry.scopeLabel} = ${JSON.stringify(entry.value)}（${new Date(entry.at).toISOString()}）`)
            .join('\n'),
        ),
      );
    }
    return box;
  }

  async function load() {
    list.replaceChildren();
    try {
      const result = await call('list', [scopeArg()]);
      list.append(
        ui.h('div', null, `范围：${result.scopeLabel} · 保留期：${result.retentionDays ?? '未声明'}`),
      );
      if (result.states.length === 0) {
        list.append(ui.placeholder('当前包没有声明状态变量。'));
        return;
      }
      for (const row of result.states) list.append(stateRow(row));
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

/**
 * 数据集合面板（#60）：浏览声明、搜索、分页、单条查看、导出与清除。
 * 所有判断都在壳的面板 RPC 里；这里只经 ctx.invoke 调用，不自己判定可见性或写权。
 * 内容一律经 textContent 渲染，不拼 HTML。
 */
function mountCollections(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '数据集合',
    desc: '模块声明的数据表按作用域保存。这里只调用壳的 RPC：每行都过作用域判定，写操作由壳复核写权与模块停用判据，包级范围需要显式确认。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  let scopeText = '';
  let confirmPack = false;
  const scopeInput = ui.input({
    value: '',
    placeholder: '作用域（留空=包级；也可写 pack:p/group:g1/session:s/subject:u）',
    onInput: (value) => {
      scopeText = value;
    },
  });
  const confirmButton = ui.button('确认包级范围：否', {
    size: 'sm',
    onClick: () => {
      confirmPack = !confirmPack;
      confirmButton.textContent = `确认包级范围：${confirmPack ? '是' : '否'}`;
    },
  });
  const actions = ui.rowbar();
  actions.append(scopeInput, confirmButton, status);
  const list = ui.h('div');
  sheet.body.append(actions, list);

  const { showError, showOk, call, act } = panelKit(ctx, status);

  function scopeArg() {
    const text = scopeText.trim();
    return text === '' ? {} : { scope: text };
  }

  function writeOptions() {
    return { ...scopeArg(), confirmPack };
  }

  /** 每个集合的浏览状态：搜索词、游标栈（第一页是 undefined）。 */
  const browsing = new Map();

  function rowView(collection, row) {
    const box = ui.h('div');
    box.append(ui.h('strong', null, `${collection.module}/${collection.name} · ${row.id}`));
    box.append(
      ui.h(
        'div',
        null,
        `${row.scopeLabel} · ${new Date(row.at).toISOString()} · ${JSON.stringify(row.fields)}`,
      ),
    );
    const bar = ui.rowbar();
    const deleteButton = ui.button('删除（写墓碑）', {
      size: 'sm',
      variant: 'danger',
      onClick: () =>
        act(deleteButton, async () => {
          if (typeof confirm === 'function' && !confirm(`删除这一行会写墓碑，之后不可检索。\n继续？`)) return;
          const result = await call('remove', [
            { module: collection.module, collection: collection.name, id: row.id, ...writeOptions() },
          ]);
          showOk(result.removed ? '已删除并记墓碑。' : (result.reason ?? '没有删除。'));
          await loadCollection(collection);
        }),
    });
    bar.append(deleteButton);
    box.append(bar);
    return box;
  }

  async function loadCollection(collection) {
    const view = browsing.get(`${collection.module}/${collection.name}`);
    if (view === undefined) return;
    view.body.replaceChildren();
    try {
      const result = await call('list', [
        {
          module: collection.module,
          collection: collection.name,
          ...scopeArg(),
          ...(view.search === '' ? {} : { search: view.search }),
          ...(view.stack.length === 0 ? {} : { cursor: view.stack[view.stack.length - 1] }),
        },
      ]);
      view.body.append(
        ui.h('div', null, `范围：${result.scopeLabel} · 本页 ${result.rows.length} 条${result.hasMore ? '（还有下一页）' : ''}`),
      );
      if (result.rows.length === 0) {
        view.body.append(ui.placeholder('这一页没有可见的行。'));
      }
      for (const row of result.rows) view.body.append(rowView(collection, row));
      const pager = ui.rowbar();
      const prev = ui.button('上一页', {
        size: 'sm',
        onClick: () => {
          view.stack.pop();
          void loadCollection(collection);
        },
      });
      prev.disabled = view.stack.length === 0;
      const next = ui.button('下一页', {
        size: 'sm',
        onClick: () => {
          if (!result.hasMore || result.nextCursor === undefined) return;
          view.stack.push(result.nextCursor);
          void loadCollection(collection);
        },
      });
      next.disabled = !result.hasMore;
      pager.append(prev, next);
      view.body.append(pager);
    } catch (error) {
      showError(error);
    }
  }

  function collectionView(collection) {
    const box = ui.h('div');
    box.append(
      ui.h(
        'strong',
        null,
        `${collection.module}/${collection.name}${collection.label === undefined ? '' : `（${collection.label}）`}`,
      ),
    );
    box.append(
      ui.h(
        'div',
        null,
        `操作 ${collection.operations.join('/')} · 字段 ${collection.fields.map((field) => `${field.name}:${field.type}${field.required ? '!' : ''}`).join('、')} · 已存 ${collection.rows} 行 · 保留期 ${collection.retentionDays ?? '未声明'}`,
      ),
    );
    if (collection.description !== undefined) box.append(ui.h('div', null, collection.description));
    box.append(
      ui.h(
        'div',
        null,
        `上限 min(声明,壳)：行 ${collection.limits.maxRows} · 行字节 ${collection.limits.maxRowBytes} · 包总量 ${collection.limits.maxTotalBytes} · 索引 ${collection.limits.maxIndexEntries} · 页 ${collection.limits.maxPageSize} · 导出 ${collection.limits.maxExportBytes}`,
      ),
    );
    let search = '';
    const searchInput = ui.input({
      value: '',
      placeholder: '搜索这一页（字段值的子串）',
      onInput: (value) => {
        search = value;
      },
    });
    const browseButton = ui.button('浏览 / 搜索', {
      size: 'sm',
      onClick: () => {
        const key = `${collection.module}/${collection.name}`;
        const existing = browsing.get(key);
        if (existing === undefined) {
          const view = { search, stack: [], body: ui.h('div') };
          browsing.set(key, view);
          box.append(view.body);
        } else {
          existing.search = search;
          existing.stack = [];
        }
        void loadCollection(collection);
      },
    });
    const bar = ui.rowbar();
    bar.append(searchInput, browseButton);
    box.append(bar);
    const existing = browsing.get(`${collection.module}/${collection.name}`);
    if (existing !== undefined) box.append(existing.body);
    return box;
  }

  async function load() {
    list.replaceChildren();
    // 清除/清理之后旧行不能再留在页面上：浏览态一并作废，要看就重新浏览。
    browsing.clear();
    try {
      const catalog = await call('list', [{}]);
      if (catalog.collections.length === 0) {
        list.append(ui.placeholder('当前包没有声明集合。'));
        return;
      }
      const exportButton = ui.button('导出', {
        size: 'sm',
        onClick: () =>
          act(exportButton, async () => {
            const data = await call('export', [writeOptions()]);
            download(`humanlike-collections-${Date.now()}.json`, data);
            showOk(data.truncated ? (data.reason ?? '已导出（有截断）。') : '已导出当前范围的集合。');
          }),
      });
      const clearButton = ui.button('清除当前范围', {
        size: 'sm',
        variant: 'danger',
        onClick: () =>
          act(clearButton, async () => {
            if (
              typeof confirm === 'function' &&
              !confirm('清除会逐行写墓碑并删除，之后不可检索。\n继续？')
            ) {
              return;
            }
            const result = await call('clear', [{ all: true, ...writeOptions() }]);
            showOk(
              `已删除 ${result.deleted} 行${result.refused.length === 0 ? '。' : `；拒绝：${result.refused.join('；')}`}`,
            );
            await load();
          }),
      });
      const sweepButton = ui.button('清理过期', {
        size: 'sm',
        onClick: () =>
          act(sweepButton, async () => {
            const result = await call('sweep', [writeOptions()]);
            showOk(result.note ?? `已清理 ${result.removed} 行。`);
            await load();
          }),
      });
      const tools = ui.rowbar();
      tools.append(exportButton, clearButton, sweepButton);
      list.append(tools);
      for (const collection of catalog.collections) list.append(collectionView(collection));
    } catch (error) {
      showError(error);
    }
  }

  void load();
}

/**
 * 声明式界面的渲染（#55）。
 *
 * 输入是壳的 pack-ui `view` RPC 返回的渲染模型（已由共享包校验并截断）。
 * 规则：
 * - 只建元素与文本节点：所有包内容都经 ui.h(tag, null, text) 进 textContent，
 *   本文件任何地方都不用 innerHTML / outerHTML / insertAdjacentHTML；
 * - 组件类型按封闭词表分派；未知类型降级成一句占位说明，不抛错、不白屏；
 * - 包内容不控制属性、URL 或 CSS：标签名由这里的 switch 决定，不是包给的；
 * - 渲染节点数有防御性上限，超过就截断并说明；
 * - 真正的授权确认不在这里：confirmDialog 只是包内容，明确标注，按钮走声明动作 RPC。
 */

/** 防御性渲染上限：共享硬上限是 64，这里留一点余量；超过只截断。 */
const UI_MAX_RENDER_NODES = 128;

function uiRowText(row) {
  const cells = Array.isArray(row?.cells) ? row.cells : [];
  return cells.map((cell) => String(cell)).join(' · ');
}

/** 一个数据节点的行在搜索 / 过滤之后的结果。 */
function uiVisibleRows(node, filterState) {
  const rows = Array.isArray(node.rows) ? node.rows : [];
  const query = typeof filterState.query === 'string' ? filterState.query.trim().toLowerCase() : '';
  const value = typeof filterState.value === 'string' ? filterState.value : '';
  return rows.filter((row) => {
    const cells = (Array.isArray(row?.cells) ? row.cells : []).map((cell) => String(cell));
    if (query !== '' && !cells.some((cell) => cell.toLowerCase().includes(query))) return false;
    if (value === '') return true;
    const field = typeof filterState.field === 'string' ? filterState.field : undefined;
    if (field !== undefined && Array.isArray(node.columns)) {
      const index = node.columns.indexOf(field);
      if (index >= 0) return (cells[index] ?? '') === value;
    }
    return cells.includes(value);
  });
}

/** 数据节点：表格或行列表 + 本地分页（行数已在壳侧封顶）。 */
function uiDataBlock(ui, node, context, path) {
  const key = typeof node.id === 'string' ? node.id : path;
  const box = ui.h('div');
  const body = ui.h('div');
  const pager = ui.h('div');
  box.append(body, pager);

  /** 重画这一块：搜索 / 过滤 / 翻页都只重画目标，不重建整棵树（输入框不丢焦点）。 */
  const paint = () => {
    body.replaceChildren();
    pager.replaceChildren();
    const filterState = context.filter.get(key) ?? {};
    const rows = uiVisibleRows(node, filterState);
    const pageSize =
      Number.isInteger(node.page?.pageSize) && node.page.pageSize > 0 ? node.page.pageSize : 10;
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    const page = Math.min(Math.max(0, context.page.get(key) ?? 0), pages - 1);
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);

    if (node.type === 'table') {
      const columns = Array.isArray(node.columns) ? node.columns : [];
      const table = ui.h('table');
      const head = ui.h('thead');
      const headRow = ui.h('tr');
      for (const column of columns) headRow.append(ui.h('th', null, String(column)));
      head.append(headRow);
      table.append(head);
      const rowsBody = ui.h('tbody');
      for (const row of visible) {
        const tr = ui.h('tr');
        for (const cell of Array.isArray(row?.cells) ? row.cells : []) {
          tr.append(ui.h('td', null, String(cell)));
        }
        rowsBody.append(tr);
      }
      table.append(rowsBody);
      body.append(table);
    } else {
      if (visible.length === 0) body.append(ui.placeholder('没有可显示的行。'));
      for (const row of visible) body.append(ui.h('div', null, uiRowText(row)));
    }

    if (pages > 1) {
      const status = ui.placeholder(
        `第 ${page + 1} / ${pages} 页（筛选后 ${rows.length} 行，共 ${node.page?.total ?? rows.length} 行）`,
      );
      pager.append(
        ui.button('上一页', {
          size: 'sm',
          onClick: () => {
            context.page.set(key, Math.max(0, page - 1));
            paint();
          },
        }),
        status,
        ui.button('下一页', {
          size: 'sm',
          onClick: () => {
            context.page.set(key, Math.min(pages - 1, page + 1));
            paint();
          },
        }),
      );
    } else if (node.page?.capped === true) {
      pager.append(ui.placeholder(`只显示前 ${rows.length} 行（共 ${node.page.total} 行）：界面有行数上限。`));
    }
  };

  context.targets.set(key, paint);
  paint();
  return box;
}

/** 容器：按顺序渲染子节点。 */
function uiContainer(ui, node, context, path, title) {
  const box = ui.h('div');
  if (typeof title === 'string' && title !== '') box.append(ui.h('strong', null, title));
  if (typeof node.text === 'string' && node.text !== '') box.append(ui.h('div', null, node.text));
  const children = Array.isArray(node.children) ? node.children : [];
  children.forEach((child, index) => {
    box.append(renderUiNode(ui, child, context, `${path}.${index}`));
  });
  return box;
}

/** 单个节点。未知类型只降级，不抛错。 */
function renderUiNode(ui, node, context, path) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return ui.placeholder('界面节点缺失，已降级。');
  }
  if (context.nodes >= UI_MAX_RENDER_NODES) {
    return ui.placeholder('界面超过渲染上限，已截断。');
  }
  context.nodes += 1;
  const type = typeof node.type === 'string' ? node.type : 'unknown';
  switch (type) {
    case 'page':
      return uiContainer(ui, node, context, path, node.title);
    case 'grid':
    case 'card':
      return uiContainer(ui, node, context, path, node.title);
    case 'tabs': {
      const box = ui.h('div');
      const tabs = Array.isArray(node.tabs) ? node.tabs : [];
      tabs.forEach((tab, index) => {
        const section = ui.section(String(tab?.title ?? `标签 ${index + 1}`), '');
        const children = Array.isArray(tab?.children) ? tab.children : [];
        children.forEach((child, childIndex) => {
          section.append(renderUiNode(ui, child, context, `${path}.t${index}.${childIndex}`));
        });
        box.append(section);
      });
      return box;
    }
    case 'accordion': {
      const box = ui.h('div');
      const sections = Array.isArray(node.sections) ? node.sections : [];
      sections.forEach((section, index) => {
        const details = ui.h('details');
        details.append(ui.h('summary', null, String(section?.title ?? `段 ${index + 1}`)));
        const children = Array.isArray(section?.children) ? section.children : [];
        children.forEach((child, childIndex) => {
          details.append(renderUiNode(ui, child, context, `${path}.s${index}.${childIndex}`));
        });
        box.append(details);
      });
      return box;
    }
    case 'divider':
      return ui.h('hr');
    case 'text': {
      const box = ui.h('div', null, node.text ?? node.valueText ?? '');
      if (typeof node.note === 'string' && node.note !== '') box.append(ui.placeholder(node.note));
      return box;
    }
    case 'badge': {
      const tone = node.tone === 'warn' || node.tone === 'danger' ? 'off' : 'on';
      return ui.pill(String(node.valueText ?? node.text ?? ''), tone);
    }
    case 'progress': {
      const percent = Number.isFinite(node.percent) ? Math.max(0, Math.min(100, node.percent)) : 0;
      return ui.h('div', null, `${String(node.valueText ?? '')}（${percent}%）`);
    }
    case 'table':
    case 'timeline':
    case 'list':
      return uiDataBlock(ui, node, context, path);
    case 'button': {
      const options = { size: 'sm', onClick: () => context.onAction(node.action) };
      if (node.variant === 'primary') options.variant = 'primary';
      if (node.variant === 'danger') options.variant = 'danger';
      return ui.button(String(node.text ?? '执行'), options);
    }
    case 'search': {
      const key = node.target;
      const current = context.filter.get(key) ?? {};
      return ui.input({
        value: typeof current.query === 'string' ? current.query : '',
        placeholder: node.placeholder ?? '搜索',
        onInput: (value) => {
          context.filter.set(key, { ...(context.filter.get(key) ?? {}), query: value });
          context.targets.get(key)?.();
        },
      });
    }
    case 'filter': {
      const key = node.target;
      const current = context.filter.get(key) ?? {};
      const options = [{ value: '', label: '全部' }].concat(
        (Array.isArray(node.options) ? node.options : []).map((option) => ({
          value: String(option),
          label: String(option),
        })),
      );
      return ui.select({
        value: typeof current.value === 'string' ? current.value : '',
        options,
        onChange: (value) => {
          context.filter.set(key, {
            ...(context.filter.get(key) ?? {}),
            value,
            field: node.field,
          });
          context.targets.get(key)?.();
        },
      });
    }
    case 'form': {
      const section = ui.section(node.title ?? '表单', '包内容；提交后按声明的动作处理。');
      const values = {};
      const fields = Array.isArray(node.fields) ? node.fields : [];
      for (const field of fields) {
        const name = String(field?.name ?? '');
        if (field?.type === 'enum') {
          const options = (Array.isArray(field.options) ? field.options : []).map((option) => ({
            value: String(option),
            label: String(option),
          }));
          // 下拉显示的默认值就是提交值：不改选择也要带上这个字段。
          values[name] = options[0]?.value ?? '';
          const control = ui.select({
            value: options[0]?.value ?? '',
            options,
            onChange: (value) => {
              values[name] = value;
            },
          });
          section.append(ui.field(String(field.label ?? name), control));
        } else if (field?.type === 'boolean') {
          values[name] = false;
          const control = ui.select({
            value: 'false',
            options: [
              { value: 'false', label: '否' },
              { value: 'true', label: '是' },
            ],
            onChange: (value) => {
              values[name] = value === 'true';
            },
          });
          section.append(ui.field(String(field.label ?? name), control));
        } else {
          const control = ui.input({
            value: '',
            placeholder: String(field?.label ?? name),
            onInput: (value) => {
              values[name] = field?.type === 'number' ? Number(value) : value;
            },
          });
          section.append(ui.field(String(field.label ?? name), control));
        }
      }
      section.append(ui.button('提交', { size: 'sm', onClick: () => context.onAction(node.action, values) }));
      return section;
    }
    case 'confirmDialog': {
      const section = ui.section(
        node.title ?? '包内容确认',
        '包内容：这不是授权确认。真正的授权确认由壳的授权面板绘制，包不能代替或仿冒。',
      );
      if (typeof node.text === 'string') section.append(ui.h('div', null, node.text));
      if (typeof node.action === 'string') {
        section.append(
          ui.button(String(node.confirmLabel ?? '继续'), { size: 'sm', onClick: () => context.onAction(node.action) }),
        );
      }
      return section;
    }
    default:
      return ui.placeholder(`未知组件 ${JSON.stringify(type)}，已降级。`);
  }
}

/**
 * 把渲染模型画进一个容器。options 带持久状态（筛选与页码）与动作回调：
 * 搜索 / 过滤 / 翻页只重画目标数据块，不重建整棵树。
 */
function renderUiModel(ui, model, options) {
  const context = {
    nodes: 0,
    filter: options.filter,
    page: options.page,
    onAction: options.onAction,
    targets: new Map(),
  };
  const host = ui.h('div');
  if (model !== null && typeof model === 'object' && typeof model.title === 'string') {
    host.append(ui.h('strong', null, model.title));
  }
  host.append(renderUiNode(ui, model?.root, context, 'r'));
  const notes = Array.isArray(model?.notes) ? model.notes : [];
  for (const note of notes) host.append(ui.placeholder(String(note)));
  return host;
}

/**
 * 包界面面板：每个带 UI 的模块一条。沙箱帧（#51）与声明式界面（#55）是两条路径：
 * 有 ui / uiScript 就挂帧，有 uiView 就渲染声明式组件。
 * 包文件正文只经 invoke 回传（不读文件、不拼进父页面板 DOM）；帧内动作由这里
 * 补齐 pack id / 版本 / module id 再转发，壳在服务端用停用判据复核。
 * 授权确认永远不经过这条桥：桥只暴露 action，帧拿不到 ctx.invoke 或 ui；
 * 声明式 confirmDialog 只是包内容，真正的确认在壳的授权面板。
 */
function mountPackUi(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '包界面',
    desc: '包提供的 HTML/SVG/JS 只在 sandbox="allow-scripts" 的 iframe 里运行；声明式组件只渲染文本节点。动作按声明转发，停用或换包后旧按钮会被服务端拒绝。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const actions = ui.rowbar();
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => void load() });
  actions.append(refresh, status);
  const list = ui.h('div');
  sheet.body.append(actions, list);

  const { showError, showOk, call } = panelKit(ctx, status);
  /** key → { box, header, notice, frameBox, viewBox, entry, handle, mounting, viewMounted, filter, page } */
  const items = new Map();
  let disposed = false;
  let listId = 0;

  const frameKey = (entry) => `${entry.packId}@${entry.version}/${entry.moduleId}/${entry.packContentHash ?? 'static'}`;

  // 同一个包卸下再装，键可以一样。迟到的 RPC 只能更新发起请求的那一行。
  const isCurrent = (item) => !disposed && !ctx.signal?.aborted && items.get(frameKey(item.entry)) === item;

  function addItem(entry) {
    const box = ui.h('div');
    const header = ui.h('div');
    const notice = ui.h('div');
    const frameBox = ui.h('div');
    const viewBox = ui.h('div');
    box.append(header, notice, frameBox, viewBox);
    list.append(box);
    const item = {
      box,
      header,
      notice,
      frameBox,
      viewBox,
      entry,
      handle: null,
      mounting: false,
      viewMounting: false,
      filter: new Map(),
      page: new Map(),
    };
    items.set(frameKey(entry), item);
    return item;
  }

  function renderEntry(entry, item) {
    item.entry = entry;
    item.header.replaceChildren(
      ui.h('strong', null, entry.title),
      ui.pill(entry.enabled ? '启用' : '停用', entry.enabled ? 'on' : 'off'),
    );
    item.notice.replaceChildren();
    if (!entry.enabled) {
      // 帧故意保留：旧按钮还在页面上，正好验证服务端会拒绝它。
      item.notice.append(ui.placeholder(entry.disabledReason ?? '模块已停用'));
      return;
    }
    if (entry.scriptBlocked) {
      item.notice.append(ui.placeholder('隔离级别未确认或已阻断。仅显示静态内容，不运行包界面脚本。'));
    }
    if (entry.uiPath !== null || entry.scriptPath !== null) void mountEntry(item);
    if (entry.hasView === true) void mountView(item);
  }

  async function mountEntry(item) {
    if (item.handle !== null || item.mounting) return;
    const entry = item.entry;
    item.mounting = true;
    try {
      const loaded = await call('load', [
        { packId: entry.packId, version: entry.version, moduleId: entry.moduleId },
      ]);
      if (!isCurrent(item) || !item.entry.enabled) return;
      if (
        loaded.packId !== entry.packId ||
        loaded.version !== entry.version ||
        loaded.moduleId !== entry.moduleId ||
        loaded.packContentHash !== entry.packContentHash
      ) {
        throw new Error('包界面身份不匹配：拒绝挂载');
      }
      const allowedActions = (Array.isArray(loaded.actions) ? loaded.actions : []).map(
        (action) => action.name,
      );
      const handle = sandbox.createActionFrame(ui, {
        title: entry.title,
        html: loaded.html,
        svg: loaded.svg,
        scripts: loaded.script === undefined || loaded.script === null ? [] : [loaded.script],
        allowedActions,
        onAction: async (request) => {
          // 身份字段由父页补齐：帧自己不知道 pack/module，也不能伪造。
          try {
            return await call('action', [
              {
                packId: entry.packId,
                version: entry.version,
                moduleId: entry.moduleId,
                packContentHash: loaded.packContentHash,
                action: request.action,
                args: request.args,
              },
            ]);
          } catch (error) {
            item.notice.replaceChildren(ui.placeholder(String(error)));
            throw error;
          }
        },
      });
      item.handle = handle;
      item.frameBox.append(handle.frame);
    } catch (error) {
      item.notice.append(ui.placeholder(String(error)));
    } finally {
      item.mounting = false;
    }
  }

  /** 声明式界面：取模型 → 渲染。坏组件只降级，不白屏。 */
  async function mountView(item) {
    if (item.viewMounting) return;
    const entry = item.entry;
    item.viewMounting = true;
    try {
      const loaded = await call('view', [
        { packId: entry.packId, version: entry.version, moduleId: entry.moduleId },
      ]);
      if (!isCurrent(item) || !item.entry.enabled) return;
      if (
        loaded.packId !== entry.packId ||
        loaded.version !== entry.version ||
        loaded.moduleId !== entry.moduleId
      ) {
        throw new Error('包界面身份不匹配：拒绝挂载');
      }
      item.viewModel = loaded;
      drawView(item);
    } catch (error) {
      item.notice.append(ui.placeholder(String(error)));
    } finally {
      item.viewMounting = false;
    }
  }

  function drawView(item) {
    item.viewBox.replaceChildren();
    // 壳自己的边界说明：包内容不是授权入口，按钮只执行包内声明的动作。
    item.viewBox.append(
      ui.placeholder('包内容：界面由包声明，按钮只执行包内声明的动作；授权确认由壳的授权面板绘制。'),
    );
    try {
      item.viewBox.append(
        renderUiModel(ui, item.viewModel?.model, {
          filter: item.filter,
          page: item.page,
          onAction: (action, values) => void runViewAction(item, action, values),
        }),
      );
    } catch (error) {
      item.viewBox.append(ui.placeholder(`界面渲染失败，已降级：${String(error)}`));
    }
  }

  /**
   * 声明动作：身份字段由父页补齐。需要授权时只显示壳的结论，
   * 不在这里画确认框（包内容不能代替授权确认）。
   */
  async function runViewAction(item, action, values) {
    if (!isCurrent(item)) return;
    if (typeof action !== 'string' || action === '') {
      item.notice.replaceChildren(ui.placeholder('这个控件没有绑定动作。'));
      return;
    }
    const entry = item.entry;
    try {
      const result = await call('uiAction', [
        {
          packId: entry.packId,
          version: entry.version,
          moduleId: entry.moduleId,
          ruleId: action,
          ...(values === undefined ? {} : { values }),
        },
      ]);
      if (result?.status === 'needs-authorization') {
        item.notice.replaceChildren(
          ui.placeholder(
            `需要授权（${String(result.level ?? '')} 级）：请在授权面板确认。包界面不能代替授权确认。`,
          ),
        );
        return;
      }
      const text =
        typeof result?.text === 'string' && result.text !== ''
          ? result.text
          : typeof result?.reason === 'string' && result.reason !== ''
            ? result.reason
            : `动作 ${action} 已处理（${String(result?.status ?? '未知结果')}）。`;
      item.notice.replaceChildren(ui.placeholder(text));
      if (isCurrent(item)) await mountView(item);
    } catch (error) {
      item.notice.replaceChildren(ui.placeholder(String(error)));
    }
  }

  function render(state) {
    const entries = Array.isArray(state?.entries) ? state.entries : [];
    const seen = new Set();
    for (const entry of entries) {
      const key = frameKey(entry);
      seen.add(key);
      renderEntry(entry, items.get(key) ?? addItem(entry));
    }
    for (const [key, item] of [...items]) {
      if (seen.has(key)) continue;
      item.handle?.dispose();
      item.box.remove();
      items.delete(key);
    }
  }

  async function load() {
    if (disposed) return;
    const id = ++listId;
    try {
      const state = await call('list');
      if (disposed || ctx.signal?.aborted || id !== listId) return;
      render(state);
      const entries = Array.isArray(state?.entries) ? state.entries : [];
      const enabled = entries.filter((entry) => entry.enabled).length;
      const pack =
        state?.pack === null || state?.pack === undefined
          ? '没有挂载包'
          : `包 ${state.pack.id}@${state.pack.version}`;
      showOk(`${pack} · 可挂载界面 ${enabled} 个`);
    } catch (error) {
      if (!disposed && id === listId) showError(error);
    }
  }

  function clearFrames() {
    for (const item of items.values()) item.handle?.dispose();
    items.clear();
    list.replaceChildren();
  }

  ctx.onDeskRefresh?.(() => {
    // 保存隔离级别后先撤下旧帧。即使重读失败，也不让旧脚本继续运行。
    clearFrames();
    return load();
  });
  void load();
  return {
    dispose() {
      disposed = true;
      clearFrames();
    },
  };
}

/**
 * 包管理面板（#67）：列表、选主包、四源导入、卸载。
 *
 * 所有判定都在壳的 RPC 里：写权、包/模块停用、签名与信任、权限差异、一次性令牌。
 * 这里只建元素与文本节点，只经 ctx.invoke 调用；不做任何网络、文件或存储访问。
 */
function packPreview(box, discard) {
  // 预览可能在用户改完输入后才返回。每次编辑、取消、提交都作废上一代请求。
  let generation = 0;
  let value = null;
  let button;
  const sync = () => {
    if (button) button.disabled = !value || value.writable === false;
  };
  function reset(cancel = true) {
    const old = value;
    generation++;
    value = null;
    box.replaceChildren();
    sync();
    if (cancel && old) discard?.(old.token);
    return generation;
  }
  return {
    bind(el) { button = el; sync(); },
    reset,
    sync,
    current: () => value,
    async read(request) {
      const epoch = reset();
      let result;
      try {
        result = await request();
      } catch (error) {
        if (epoch === generation) throw error;
        return;
      }
      if (epoch !== generation) {
        if (result?.preview?.token) discard?.(result.preview.token);
        return;
      }
      if (result?.ok !== false) value = result.preview ?? result;
      sync();
      return result;
    },
  };
}

function mountPacks(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '包管理',
    desc: '列表、选包、导入、替换与卸载。导入与卸载都要先预览，再一次令牌确认；卸载只删包目录，不删包数据。',
  });
  root.append(sheet.el);

  const status = ui.msgline();
  const { showError, showOk, call, act } = panelKit(ctx, status);

  /* ── 包列表 ── */
  let offset = 0;
  let limit = 20;
  const listBox = ui.h('div');
  const selectionBox = ui.h('div');
  const limitInput = ui.input({
    value: String(limit),
    placeholder: '每页条数（1–100）',
    onInput: (value) => {
      // 非法输入退回 20：NaN 会让下一页把 offset 也变成 NaN，之后一直翻不动。
      const parsed = Number.parseInt(value, 10);
      const next = Number.isFinite(parsed) ? Math.min(100, Math.max(1, parsed)) : 20;
      if (next !== limit) offset = 0;
      limit = next;
    },
  });
  const prevButton = ui.button('上一页', {
    size: 'sm',
    onClick: () => {
      offset = Math.max(0, (Number.isFinite(offset) ? offset : 0) - limit);
      void loadList();
    },
  });
  const nextButton = ui.button('下一页', {
    size: 'sm',
    onClick: () => {
      offset = (Number.isFinite(offset) ? offset : 0) + limit;
      void loadList();
    },
  });
  const refreshButton = ui.button('刷新', { size: 'sm', onClick: () => void loadList() });
  const listBar = ui.rowbar();
  listBar.append(limitInput, prevButton, nextButton, refreshButton, status);

  const listSection = ui.section(
    '已安装包',
    '内置与用户包、当前选择、版本、来源、挂载状态与最近错误；每包一份状态摘要。',
  );
  listSection.append(listBar, selectionBox, listBox);

  /* ── 导入 / 替换 ── */
  const SOURCE_HINTS = {
    paste: '粘贴单文件 bundle 文本（JSON）。',
    local: '本地包目录或单文件 bundle 的路径。',
    url: '网址（只 http/https；先经 B 级授权，再核对私人原话，最后才出网）。',
    ffa: 'FFA 信封：JSON 对象或信封文本；只取文本并核对 sha256。',
  };
  let sourceKind = 'paste';
  const importPreviewBox = ui.h('div');
  const importStatus = ui.msgline();
  const importKit = panelKit(ctx, importStatus);
  const importing = packPreview(importPreviewBox, (token) => {
    // 即使宿主断线，浏览器也已经清除了令牌。未送达的取消由宿主超时清理。
    void call('importCancel', [{ token }]).catch(() => {});
  });
  const clearImport = () => {
    importing.reset();
    importKit.showOk('');
  };
  function clearImportConsents() {
    replaceCheck.setChecked(false);
    acceptKeyCheck.setChecked(false);
  }
  function changeSource() {
    clearImport();
    clearImportConsents();
  }
  const sourceHint = ui.h('div', null, SOURCE_HINTS[sourceKind]);
  const sourceSelect = ui.select({
    value: sourceKind,
    options: [
      { value: 'paste', label: '粘贴文本' },
      { value: 'local', label: '本地路径' },
      { value: 'url', label: '网址' },
      { value: 'ffa', label: 'FFA 信封' },
    ],
    onChange: (value) => {
      sourceKind = value;
      changeSource();
      sourceHint.textContent = SOURCE_HINTS[value] ?? '';
    },
  });
  const sourceInput = ui.textarea({
    rows: 5,
    value: '',
    placeholder: '粘贴 bundle 文本 / 本地路径 / 网址 / FFA 信封',
    onInput: changeSource,
  });
  const replaceCheck = ui.checkbox('同 id 时显式替换内置包（先预览）', { checked: false, onChange: clearImport });
  const acceptKeyCheck = ui.checkbox('接受首次见到的作者公钥（预览后固定）', { checked: false, onChange: clearImport });
  const previewImportButton = ui.button('预览导入', {
    size: 'sm',
    onClick: () =>
      importKit.act(previewImportButton, async () => {
        importKit.showOk('');
        const result = await importing.read(() => call('importPlan', [{
          source: sourceArg(), replaceBuiltin: replaceCheck.checked, acceptNewKey: acceptKeyCheck.checked,
        }]));
        if (!result) return;
        if (result.ok !== true) {
          importPreviewBox.append(ui.h('div', null, `未生成预览：${result.code}：${result.reason}`));
          if (result.replaceBuiltinRequired === true) {
            importPreviewBox.append(
              ui.h('div', null, '这是同 id 内置包：勾选「显式替换内置包」后重新预览。'),
            );
          }
          if (result.requestId !== undefined) {
            importPreviewBox.append(
              ui.h('div', null, `B 级授权请求 ${result.requestId}：到「授权」面板确认后再预览。`),
            );
          }
          return;
        }
        renderImportPreview(result.preview);
      }),
  });
  const applyImportButton = ui.button('确认安装', {
    size: 'sm',
    onClick: () =>
      importKit.act(applyImportButton, async () => {
        const preview = importing.current();
        if (!preview) throw new Error('先预览导入，再确认安装（令牌一次性）');
        importing.reset(false);
        clearImportConsents();
        const selection = preview.review?.isolation;
        const result = await call('importApply', [{
          token: preview.token, packId: preview.id,
          ...(selection == null ? {} : { isolation: selection.level }),
        }]);
        if (result.ok !== true) {
          importKit.showError(`安装失败：${result.reason ?? '原因未知'}`);
          return;
        }
        importKit.showOk(
          `已${result.action === 'install' ? '安装' : result.action === 'replace-builtin' ? '替换内置包并安装' : result.action} ` +
            `${result.id}@${result.version}；旧授权迁移 ${result.migratedGrants} 条、作废 ${result.revokedGrants} 条。` +
            (result.warnings?.length ? result.warnings.join('；') : ''),
        );
        await loadList();
      }).finally(importing.sync),
  });
  importing.bind(applyImportButton);
  const cancelImportButton = ui.button('取消预览', {
    size: 'sm',
    onClick: () => {
      changeSource();
      importKit.showOk('已取消这次预览。');
    },
  });
  const importRow = ui.rowbar();
  importRow.append(sourceSelect, sourceHint);
  const importActions = ui.rowbar();
  importActions.append(previewImportButton, cancelImportButton);
  const importSection = ui.section(
    '导入 / 替换',
    '四源：本地、网址、粘贴、FFA 信封。预览含包身份、版本、权限新增/移除/扩大/缩小、工具增删、代码文件、签名与信任、隔离级别；同 id 覆盖必须显式勾选。',
  );
  importSection.append(
    importRow,
    sourceInput,
    replaceCheck.el,
    acceptKeyCheck.el,
    importActions,
    importStatus,
    importPreviewBox,
    applyImportButton,
  );

  /* ── 卸载 ── */
  let uninstallId = '';
  const uninstallPreviewBox = ui.h('div');
  const uninstallStatus = ui.msgline();
  const uninstallKit = panelKit(ctx, uninstallStatus);
  const removing = packPreview(uninstallPreviewBox);
  const uninstallInput = ui.input({
    value: '',
    placeholder: '要卸载的用户包 id',
    onInput: (value) => {
      uninstallId = value;
      removing.reset();
      uninstallKit.showOk('');
    },
  });
  const uninstallPreviewButton = ui.button('预览卸载', {
    size: 'sm',
    onClick: () =>
      uninstallKit.act(uninstallPreviewButton, async () => {
        uninstallKit.showOk('');
        const result = await removing.read(() => call('uninstallPlan', [{ packId: uninstallId.trim() }]));
        if (!result) return;
        if (result.ok !== true) {
          uninstallPreviewBox.append(ui.h('div', null, `${result.code}：${result.reason}`));
          return;
        }
        for (const line of result.preview.lines) uninstallPreviewBox.append(ui.h('div', null, line));
        uninstallPreviewBox.append(
          ui.h(
            'div',
            null,
            result.preview.writable ? '写权：可写' : `写权：只读（${result.preview.blockedReason}）`,
          ),
        );
        if (result.preview.readError !== null) {
          uninstallPreviewBox.append(ui.h('div', null, result.preview.readError));
        }
      }),
  });
  const uninstallApplyButton = ui.button('确认卸载', {
    size: 'sm',
    variant: 'danger',
    onClick: () =>
      uninstallKit.act(uninstallApplyButton, async () => {
        const preview = removing.current();
        if (!preview || preview.packId !== uninstallId.trim()) throw new Error('先预览卸载，再确认（令牌一次性）');
        const ok = await ui.confirm({
          title: `卸载 ${preview.packId}${preview.version ? '@' + preview.version : ''}？`,
          body: preview.lines.join('\n'),
          danger: true,
        });
        if (!ok || removing.current() !== preview) return;
        removing.reset();
        const result = await call('uninstallApply', [{ token: preview.token, packId: preview.packId }]);
        if (result.ok !== true) {
          uninstallKit.showError(`卸载未完成：${result.reason ?? '原因未知'}`);
          await loadList();
          return;
        }
        uninstallKit.showOk(
          `已卸载 ${result.id}${result.deletedDirectory ? '（包目录已删）' : ''}；` +
            '包数据、授权、回执与替换台账保留。',
        );
        await loadList();
      }).finally(removing.sync),
  });
  removing.bind(uninstallApplyButton);
  const uninstallActions = ui.rowbar();
  uninstallActions.append(uninstallInput, uninstallPreviewButton, uninstallApplyButton);
  const uninstallSection = ui.section(
    '卸载',
    '只卸用户包；内置包不可卸。先取消当前选择并回收运行态，再删包目录；state/collections、授权、回执、替换台账一律不删。',
  );
  uninstallSection.append(uninstallActions, uninstallStatus, uninstallPreviewBox);

  sheet.body.append(listSection, importSection, uninstallSection);

  /* ── 渲染与调用 ── */

  function sourceArg() {
    const text = sourceInput.value ?? '';
    if (sourceKind === 'local') return { kind: 'local', path: text.trim() };
    if (sourceKind === 'url') return { kind: 'url', url: text.trim() };
    if (sourceKind === 'paste') return { kind: 'paste', text };
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      try {
        return { kind: 'ffa', envelope: JSON.parse(trimmed) };
      } catch {
        // 不是 JSON：当信封字符串交给壳。
      }
    }
    return { kind: 'ffa', envelope: text };
  }

  function renderImportPreview(preview) {
    importPreviewBox.append(ui.h('strong', null, preview.summary));
    importPreviewBox.append(
      ui.h(
        'div',
        null,
        `动作 ${preview.action} · ${preview.id}@${preview.version} · 来源 ${preview.source} · 令牌 ${preview.expiresAt} 过期`,
      ),
    );
    if (preview.current !== null) {
      importPreviewBox.append(
        ui.h(
          'div',
          null,
          `当前：${preview.current.id}@${preview.current.version}（${preview.current.origin}）`,
        ),
      );
    }
    if (preview.meta !== null) {
      importPreviewBox.append(ui.h('div', null, `元信息：${JSON.stringify(preview.meta)}`));
    }
    for (const line of preview.lines) importPreviewBox.append(ui.h('div', null, line));
    const diff = preview.permissionDiff;
    importPreviewBox.append(
      ui.h(
        'div',
        null,
        `权限：新增 ${diff.added.length} · 移除 ${diff.removed.length} · 扩大 ${diff.broadened.length} · 缩小 ${diff.narrowed.length} · 工具 +${diff.toolsAdded.length}/-${diff.toolsRemoved.length}`,
      ),
    );
    if (preview.review !== null) {
      importPreviewBox.append(
        ui.h(
          'div',
          null,
          `签名：${preview.review.signature} · 信任：${preview.review.trust}` +
            `${preview.review.publicKey === null ? '' : ` · 公钥 ${preview.review.publicKey}`}`,
        ),
      );
      importPreviewBox.append(
        ui.h(
          'div',
          null,
          `代码文件：${preview.review.codeFiles.length === 0 ? '无' : preview.review.codeFiles.join('、')}`,
        ),
      );
      importPreviewBox.append(detailBlock(ui, '安装预览全文', preview.review.previewText));
      // 选择只属于当前预览。取消、换包或重新预览后，旧控件随预览一起失效。
      const choice = preview.review.isolation;
      if (choice != null) {
        const notice = ui.h('div');
        const updateNotice = () => {
          notice.textContent = choice.options.find((option) => option.level === choice.level)?.notice ?? '';
        };
        const select = ui.select({
          value: choice.level,
          options: isolationOptions(choice.options),
          onChange: (value) => {
            if (importing.current() !== preview) return;
            choice.level = value;
            updateNotice();
          },
        });
        updateNotice();
        importPreviewBox.append(ui.field('本次安装的隔离级别', select), notice);
      }
    }
    importPreviewBox.append(detailBlock(ui, '授权迁移', preview.grantMigration.lines.join('\n')));
  }

  function slotText(entry) {
    return entry.selected ? '当前包' : '未选择';
  }

  function packRow(entry) {
    const box = ui.h('div', 'bd-packcard');
    const head = ui.h('div', 'bd-packcard-head');
    head.append(
      ui.h('span', 'bd-packcard-id', entry.id),
      ui.h('span', 'bd-packcard-ver', entry.version ?? '未安装'),
    );
    box.append(head);
    box.append(
      ui.h(
        'div',
        'bd-packcard-meta',
        `来源：${entry.effectiveOrigin === 'builtin' ? '内置' : entry.effectiveOrigin === 'user' ? '用户' : '未安装'}` +
          ` · 选择：${slotText(entry)}` +
          ` · 挂载：${entry.mount === null ? '未挂载' : entry.mount.status}` +
          `${entry.replaced ? ' · 已批准替换内置包' : ''}`,
      ),
    );
    if (entry.shadowed !== null) {
      box.append(ui.h('div', null, `被内置包遮挡：${entry.shadowed.reason}`));
    }
    if (entry.recentError !== null) box.append(ui.h('div', null, `最近错误：${entry.recentError}`));
    if (entry.summary !== null) {
      const tags = ui.h('div', 'bd-packcard-tags');
      for (const text of [
        `模块 ${entry.summary.modules}`,
        `工具 ${entry.summary.tools}`,
        `面板项 ${entry.summary.panelItems}`,
        `占用 ${entry.summary.storageBytes} 字节`,
        `保留期 ${entry.summary.retentionDays === null ? '未声明' : `${entry.summary.retentionDays} 天`}`,
      ]) {
        tags.append(ui.h('span', 'bd-tag', text));
      }
      box.append(tags);
      for (const blocked of entry.summary.blockedModules) {
        box.append(ui.h('div', null, `模块停用：${blocked.id}（${blocked.reason}）`));
      }
    }
    const bar = ui.rowbar();
    const primaryButton = ui.button('设为当前包', {
      size: 'sm',
      onClick: () =>
        act(primaryButton, async () => {
          try {
            const result = await call('selectPack', [{ packId: entry.id }]);
            // 选择已保存与已挂载是两件事：没挂上就不能报无条件成功（135-07）。
            showOk(result?.mounted === false
              ? `已把 ${entry.id} 设为当前包，但没能挂载：${result.mountReason ?? '原因未知'}`
              : `已把 ${entry.id} 设为当前包。`);
          } finally {
            await loadList();
          }
        }),
    });
    bar.append(primaryButton);
    box.append(bar);
    return box;
  }


  let listGeneration = 0;
  async function loadList() {
    const generation = ++listGeneration;
    try {
      const result = await call('list', [{ offset, limit }]);
      if (generation !== listGeneration) return;
      // 读成功才换内容：失败时保留上一页，不留一片空白。
      listBox.replaceChildren();
      selectionBox.replaceChildren();
      selectionBox.append(ui.h('div', null, result.hint || '当前包：' + result.activePack));
      if (result.blockedReason) selectionBox.append(ui.h('div', null, '只读：' + result.blockedReason));
      listBox.append(
        ui.h('div', null, `共 ${result.total} 个包，本页 ${result.packs.length} 个（offset ${result.offset}）`),
      );
      if (result.packs.length === 0) listBox.append(ui.placeholder('没有包。'));
      for (const entry of result.packs) listBox.append(packRow(entry));
    } catch (error) {
      if (generation === listGeneration) showError(error);
    }
  }

  // 装订台的页脚与只读标志来自快照：重建基线、切包之后包列表要跟着重读（135-05）。
  ctx.onDeskRefresh?.(loadList);
  void loadList();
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
 * 五个把手回答五个问题：现在要做什么、有什么在等我、做过什么、它是什么、其余设置。
 * 原 13 个面板的 mount 一个都没删：抽屉按去处把它们挂进自己的容器，
 * invoke 经壳的 call 转发回原面板 id，所有写权闸与授权闸仍在壳里执行。
 *
 * 八条台面规则：只有一张亮着的卡；每张卡一个主按钮，次要动作叫「先不」；
 * 白话先行（原面板名进 sheet 的 en 小注）；红色只给「等你」；做过的都留底；
 * 危险的事分两步；永远有「我现在不想管」；一次只问一件事。
 *
 * 文案与 58 词词典由壳的 copy 下发，浏览器不另抄一份。色值在 webui/desk.css。
 */


const DESK_HANDLE_OF = {
  'desk-now': 'now',
  'desk-waiting': 'waiting',
  'desk-records': 'records',
  'desk-content': 'content',
  'desk-settings': 'settings',
};

/**
 * 原分区 → 抽屉。设计稿「内容地图」逐条指派：同一个面板的不同分区去不同抽屉。
 * 键是原面板 ui.section 的标题，逐字照抄；没列到的分区跟该面板的缺省抽屉走。
 */
const DESK_SECTION_HOME = {
  [PANEL]: {
    安全: 'settings',
    待确认: 'waiting',
    已授权: 'records',
    模块开关: 'content',
    场景与面板: 'settings',
    旧档导入: 'waiting',
    '隔离级别（脚本包）': 'settings',
    '授予 A 级授权': 'waiting',
  },
  [PROACTIVE]: { 待发意图: 'waiting', 最近记录: 'records' },
  [MEMORY]: {
    后端状态: 'settings',
    搜索与过滤: 'records',
    审核队列: 'waiting',
    人物向量: 'records',
    关系边: 'records',
    维护: 'settings',
    设置镜像: 'settings',
  },
  [SOCIAL]: {
    状态: 'settings',
    人物: 'records',
    审核队列: 'waiting',
    '场景、隐私与预算': 'settings',
    维护与删除: 'waiting',
  },
  [EMOTION]: {
    状态: 'settings',
    按人感受: 'records',
    情绪记忆: 'records',
    '场景、保留期与预算': 'settings',
    维护与删除: 'waiting',
  },
  [CORPUS]: { 状态: 'settings', 来源: 'records', '场景、保留期与预算': 'settings', 维护: 'settings' },
  [HUMANIZER]: { 状态: 'settings', 场景与限制: 'settings', 档案: 'records' },
  [FFA_PAIRING]: {
    状态: 'settings',
    发起配对: 'settings',
    待授权: 'waiting',
    确认保存: 'waiting',
    解除配对: 'waiting',
  },
  [PACKS]: { 已安装包: 'content', '导入 / 替换': 'waiting', 卸载: 'waiting' },
};

/** 面板的缺省抽屉：没有分区的面板整块去这里，没列到的分区也去这里。 */
const DESK_HOME = {
  [PANEL]: 'waiting',
  [PROACTIVE]: 'settings',
  [RECEIPTS]: 'records',
  [MEMORY]: 'records',
  [SOCIAL]: 'records',
  [EMOTION]: 'records',
  [PACKS]: 'content',
  [PACK_UI]: 'content',
  [CORPUS]: 'settings',
  [HUMANIZER]: 'settings',
  [STATE]: 'settings',
  [COLLECTIONS]: 'settings',
  [FFA_PAIRING]: 'settings',
};

/** 白话名。原面板名进 sheet 的 en 小注，核对时对照着看。 */
const DESK_PLAIN = {
  [PANEL]: '它想做什么',
  [RECEIPTS]: '做过的事',
  [PROACTIVE]: '它想主动找你',
  [MEMORY]: '它记得什么',
  [SOCIAL]: '它怎么看人',
  [EMOTION]: '它记得的情绪',
  [CORPUS]: '它读过什么',
  [HUMANIZER]: '它怎么说话',
  [FFA_PAIRING]: '和外部服务连线',
  [PACK_UI]: '包自己画的界面',
  [STATE]: '它存的状态',
  [COLLECTIONS]: '它存的数据表',
  [PACKS]: '它是什么',
};

const DESK_MOUNT = {
  [PANEL]: mount,
  [RECEIPTS]: mountReceipts,
  [PROACTIVE]: mountProactive,
  [MEMORY]: mountMemory,
  [SOCIAL]: mountSocial,
  [EMOTION]: mountEmotion,
  [CORPUS]: mountCorpus,
  [HUMANIZER]: mountHumanizer,
  [FFA_PAIRING]: mountFfaPairing,
  [PACK_UI]: mountPackUi,
  [STATE]: mountState,
  [COLLECTIONS]: mountCollections,
  [PACKS]: mountPacks,
};

/** 一个面板可能用到哪些抽屉：列到的分区去处，加上缺省抽屉。 */
function deskTargetsOf(panel) {
  return [...new Set([...Object.values(DESK_SECTION_HOME[panel] ?? {}), DESK_HOME[panel]])];
}

/** 五个把手的图标。原件是描线图标，20px，跟着把手的文字色走。 */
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

/**
 * 给原面板一个子上下文：root 换成抽屉容器，invoke 经 call 转发到它自己的 id。
 * memo / interval / guardLeave 原样透传：生命周期归抽屉面板，卸载时一起收。
 */
function deskSubCtx(ctx, panel, root, forward) {
  const plain = DESK_PLAIN[panel] ?? panel;
  let outer = true;
  const ui = {
    ...ctx.ui,
    sheet: (opts) => {
      // 只有最外层用抽屉名；里面的分区标题、文件名要原样显示。
      if (!outer) return ctx.ui.sheet(opts);
      outer = false;
      return ctx.ui.sheet(opts.en ? opts : { ...opts, title: plain, en: opts.title });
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
    invoke: forward ?? ((method, args) => ctx.invoke('call', [panel, method, args ?? []])),
  };
}

/** 一行「触发 / 预览 / 结果」：左边是标签，右边是原样文字。 */
function deskRow(ui, key, value) {
  const row = ui.h('div', 'bd-row');
  row.append(ui.h('span', 'bd-row-key', key), ui.h('span', 'bd-row-val', value));
  return row;
}

/**
 * 一张纸卡。亮卡按原件摆全套：族名、编号、标题、白话、触发/预览/结果、词条、一个主按钮。
 * 压着的卡只摆族名、标题与白话，整张可点，点了就把它换到亮位——屏幕上永远只有一个章。
 */
function deskSlip(ctx, item, spec, tier, lit, onAct, onPick, submit, disabled) {
  const { ui } = ctx;
  const slip = ui.h('div', `bd-slip is-tier-${spec.tier} ${lit ? 'is-lit' : 'is-stacked'}`);
  const head = ui.h('div', 'bd-slip-head');
  // 卡片档位与授权级别彼此独立，授权卡只显示工具本身的级别。
  const family = item.panel === PANEL ? item.family : `${item.family} · ${spec.tier} 档`;
  head.append(
    ui.h('span', 'bd-family', family),
    ui.h('span', 'bd-slip-at', item.at ?? tier.title),
  );
  const titleLine = ui.h('div', 'bd-slip-head');
  titleLine.append(
    ui.h('span', 'bd-slip-title', item.title),
    ui.h('span', 'bd-slip-no', String(spec.no).padStart(2, '0')),
  );
  slip.append(head, titleLine);
  if (!lit) {
    slip.append(ui.h('div', 'bd-slip-plain', `白话：${item.plain}`));
    slip.setAttribute('role', 'button');
    slip.tabIndex = 0;
    const pick = () => onPick(item.key);
    slip.addEventListener('click', pick);
    slip.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        pick();
      }
    });
    return slip;
  }
  slip.append(
    ui.h('div', 'bd-origin', spec.origin),
    ui.h('div', 'bd-slip-plain', `白话：${item.plain}`),
  );
  const rows = ui.h('div', 'bd-rows');
  rows.append(
    deskRow(ui, '触发', item.detail === '' ? spec.trigger : item.detail),
    deskRow(ui, '预览', spec.preview),
    deskRow(ui, '结果', item.result ?? spec.result),
  );
  slip.append(rows);
  const tags = ui.h('div', 'bd-slip-tags');
  for (const tag of spec.tags) tags.append(ui.h('span', 'bd-tag', tag));
  slip.append(tags);
  const actions = ui.rowbar();
  actions.classList.add('bd-slip-actions');

  const primary = ui.button(spec.primary, { variant: 'primary' });
  primary.classList.add('bd-stamp', 'is-primary');
  primary.disabled = disabled;
  primary.addEventListener('click', () => void submit(item, spec, tier));
  const secondary = ui.button(spec.secondary);
  secondary.classList.add('bd-stamp');
  const canDeny = item.secondaryAction === 'deny' && item.denyMethod;
  const snooze = () => onAct(null, false, item.key);
  secondary.disabled = Boolean(canDeny && disabled);
  secondary.addEventListener('click', canDeny ? () => void submit(item, spec, tier, true) : snooze);
  actions.append(primary, secondary);
  // 拒绝会写入后端，先不只把这张卡压到队尾。两个动作不能共享同一个回调。
  if (canDeny) actions.append(ui.button('先不', { size: 'sm', onClick: snooze }));
  const hint = item.panel === PROACTIVE ? '留着时仍按原计划调度。' : '先不处理，仍可在「等你」里查看。';
  actions.append(ui.h('span', 'bd-slip-hint', hint));
  slip.append(actions);
  return slip;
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

/** 成本预览刻度带：一条横带按真实读数分段，读数由壳给，浏览器不自己算。 */
function deskBudgetTape(ui, cost) {
  const box = ui.h('div', 'bd-budget');
  box.append(ui.h('div', 'bd-budget-head', '成本预览 · 每次聊天大约用掉'));
  if (cost === null || cost === undefined) {
    box.append(ui.placeholder('还没有成本读数。装上一个包再看。'));
    return box;
  }
  const parts = [
    ['resident', '常驻', Number(cost.residentTokens) || 0],
    ['tool', '工具', Number(cost.toolTokens) || 0],
    ['turn', '当轮', Number(cost.channels?.turnEvent?.moduleTokens) || 0],
    ['receipt', '按需', Number(cost.channels?.toolReceipt?.moduleTokens) || 0],
  ];
  const total = Math.max(1, Number(cost.totalTokens) || 0);
  const tape = ui.h('div', 'bd-budget-tape');
  tape.setAttribute('role', 'img');
  tape.setAttribute('aria-label', parts.map(([, label, value]) => `${label} ${value}`).join('，'));
  for (const [kind, label, value] of parts) {
    const seg = ui.h('div', `bd-budget-seg is-${kind}`);
    seg.style.width = `${(value / total) * 100}%`;
    seg.title = `${label} ${value} tok`;
    tape.append(seg);
  }
  const ruler = ui.h('div', 'bd-budget-ruler');
  ruler.append(ui.h('span', null, '0'), ui.h('span', null, `${total} tok`));
  box.append(
    tape,
    ruler,
    ui.h('div', 'bd-budget-legend', parts.map(([, label, value]) => `${label} ${value}`).join(' · ')),
    ui.h('div', 'bd-budget-total', `合计约 ${cost.totalTokens} tokens · ${cost.note}`),
  );
  return box;
}

/**
 * 装订台本体。五个把手在同一个面板里切换：抽屉懒挂一次后留在 DOM 里，
 * 切回来时未保存的改动与折叠状态都还在原处（规则 07）。
 */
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
    desc: '在「等你」里处理申请，在「内容」里选包。点下方的卡片可以切换当前事项。',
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
  const body = ui.h('div', 'bd-drawers');
  const footer = ui.h('div', 'bd-footer');
  const footerLeft = ui.h('span', 'bd-footer-left');
  footer.append(footerLeft, ui.h('span', 'bd-footer-right', '台面状态来自本机'));
  const refresh = ui.button('刷新', { size: 'sm', onClick: () => void load() });
  refresh.classList.add('bd-stamp');
  desk.append(bar, moment, status, body, footer);

  let copy = null;
  let snapshot = null;
  let requestId = 0;
  let disposed = false;
  let readFailed = false;
  let deskCost = null;
  let active = initialHandle;
  let litKey = null;
  const built = new Map();
  const buttons = new Map();
  const snoozed = new Set();
  const submitting = new Set();
  const families = [MEMORY, SOCIAL, EMOTION, CORPUS, HUMANIZER];
  const reloadPanel = new Map();
  let reloadRegistry;
  const affectsPacks = new Set(['selectPack', 'importApply', 'uninstallApply']);
  const affectsQueue = new Set(['confirm', 'deny', 'approve', 'reject', 'cancel', 'revoke']);
  /** 原面板只挂一次：分区拆成组，按去处搬进抽屉，搬过的不再搬。 */
  const panelGroups = new Map();
  /** 内嵌面板交回的 dispose：包界面的帧监听挂在这里，卸载台面时要一起摘。 */
  const panelDisposers = new Map();

  const showOk = (text) => {
    status.textContent = text;
    status.classList.remove('bad');
    announce(status, false);
  };
  const showBad = (text) => {
    status.textContent = text;
    status.classList.add('bad');
    announce(status, true);
  };

  /** 挂一次原面板，把它的分区按「内容地图」切成组。 */
  function ensurePanel(panel) {
    const known = panelGroups.get(panel);
    if (known !== undefined) return known;
    const holder = ui.h('div');
    try {
      const owner = snapshot.facts.families?.[panel];
      const sub = deskSubCtx(ctx, panel, holder, async (method, args) => {
        const params = [panel, method, args ?? []];
        if (owner) params.push(owner);
        let result;
        try {
          result = await ctx.invoke('call', params);
        } catch (error) {
          if (panel === PACKS && method === 'selectPack') {
            // 宿主可能已保存选择。读取失败也要保留最初的切包错误；
            // 拒绝切包前壳已重查基线，刷新设置让差异与确认入口立刻可见（135-04）。
            await Promise.allSettled([load(), Promise.resolve().then(() => reloadRegistry?.())]);
            await Promise.resolve().then(() => reloadPanel.get(PANEL)?.());
          }
          throw error;
        }
        if (panel === PACKS && affectsPacks.has(method) && (result?.ok !== false || result?.partial)) {
          await load();
          await reloadRegistry?.();
        } else if (panel === PACKS && method === 'uninstallApply' && result?.ok === false) {
          // 卸载被拒时服务端可能已把启动基线标成异常（确认前复核失败、无 partial）：
          // 装订台与设置照常重读，让只读状态与「确认并重建基线」入口可见；卸载错误仍由包面板保留。
          await Promise.allSettled([load(), Promise.resolve().then(() => reloadRegistry?.())]);
          await Promise.resolve().then(() => reloadPanel.get(PANEL)?.());
        } else if (panel === PANEL && method === 'setIsolation') {
          await reloadPanel.get(PACK_UI)?.();
        } else if (method === 'acceptBaseline') {
          // 重建基线会连带恢复挂载与选择：装订台快照、包列表与设置都要跟着重读（135-05）。
          await load();
          await Promise.resolve(reloadPanel.get(PACKS)?.());
          await reloadRegistry?.();
        } else if (affectsQueue.has(method) || (panel === PACKS && result?.requestId)) {
          await load();
        }
        return result;
      });
      sub.onDeskRefresh = (callback) => reloadPanel.set(panel, callback);
      const handle = DESK_MOUNT[panel](sub);
      if (typeof handle?.dispose === 'function') panelDisposers.set(panel, () => handle.dispose());
    } catch (error) {
      holder.append(badLine(ui, String(error)));
    }
    const container = holder.querySelector('.sheetbody, .foldbody') ?? holder;
    const lead = ui.h('div', 'bd-panel-head');
    lead.append(
      ui.h('span', 'bd-panel-plain', DESK_PLAIN[panel] ?? panel),
      ui.h('span', 'bd-panel-raw', panel),
    );
    const groups = [];
    let current = { target: DESK_HOME[panel], nodes: [lead], placed: false };
    for (const node of [...container.children]) {
      if (node.classList.contains('sectionhead')) {
        groups.push(current);
        const title = node.querySelector('h4')?.textContent ?? '';
        current = {
          target: DESK_SECTION_HOME[panel]?.[title] ?? DESK_HOME[panel],
          nodes: [node],
          placed: false,
        };
      } else {
        current.nodes.push(node);
      }
    }
    groups.push(current);
    panelGroups.set(panel, groups);
    return groups;
  }

  /** 把属于这个抽屉的分区搬进来。没挂过的面板到用时才挂。 */
  function fillDrawer(handle, box) {
    for (const panel of Object.keys(DESK_HOME)) {
      if (families.includes(panel) && !snapshot.facts.families?.[panel]) continue;
      const known = panelGroups.get(panel);
      const wanted =
        known === undefined
          ? deskTargetsOf(panel).includes(handle)
          : known.some((group) => group.target === handle && !group.placed);
      if (!wanted) continue;
      const wrap = ui.h('div', 'bd-embedded');
      let used = false;
      for (const group of ensurePanel(panel)) {
        if (group.target !== handle || group.placed) continue;
        group.placed = true;
        wrap.append(...group.nodes);
        used = true;
      }
      if (used) {
        wrap.dataset.panel = panel;
        box.append(wrap);
      }
    }
  }

  /** 切抽屉：懒挂一次，之后只切显示。 */
  function show(handle) {
    if (disposed) return;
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
      note.append(
        ui.h('summary', 'bd-note-q', `${spec.question} 白话：${spec.plain}`),
      );
      if (snapshot?.drawerContent?.[handle] !== undefined) {
        note.append(ui.h('div', 'bd-note-map', snapshot.drawerContent[handle]));
      }
      box.append(note);
    }
    if (handle === 'now') {
      const stage = ui.h('div', 'bd-stage');
      stage.append(ui.h('div', 'bd-lit'), ui.h('div', 'bd-rail'));
      const wrap = ui.h('div', 'bd-stacked-wrap');
      wrap.append(ui.h('div', 'bd-stacked-note'), ui.h('div', 'bd-stacked'));
      const why = ui.h('details', 'bd-why');
      box.append(stage, wrap, why);
      box.dataset.role = 'now';
    }
    if (handle === 'waiting') {
      box.append(ui.h('div', 'bd-stack'));
      box.dataset.role = 'waiting';
    }
    fillDrawer(handle, box);
    if (handle === 'content') {
      const holder = ui.h('div', 'bd-embedded');
      box.append(holder);
      try {
        const registry = deskSubCtx(ctx, PACKS, holder);
        registry.onDeskRefresh = (callback) => { reloadRegistry = callback; };
        mountTemplateRegistry(registry);
      } catch (error) {
        holder.append(badLine(ui, String(error)));
      }
    }
    if (handle === 'settings' && copy !== null) {
      const costBox = ui.section('成本预览', '每次聊天大概用掉多少 token。读数由壳给。');
      costBox.append(deskBudgetTape(ui, null));
      box.append(costBox);
      box.dataset.cost = '1';
      // 首次挂上就去取读数：否则要等用户自己按刷新，明明有数却显示「还没有成本读数」。
      if (deskCost === null) void loadCost();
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

  /** 时刻自己的两个动作。都是去某个抽屉或重读，不在这里做任何写操作。 */
  function momentAction(id, which) {
    if (which === 'secondary') {
      if (id === 'waiting') {
        litKey = null;
        for (const item of snapshot?.waiting ?? []) snoozed.add(item.key);
        showOk('先都不管。它们留在「等你」里，回来时还在原处。');
        render();
        return;
      }
      if (id === 'error') {
        ui.drawer('出错原文', snapshot?.facts?.error ?? snapshot?.why ?? '没有原文');
        return;
      }
      if (id === 'done') {
        showOk('知道了。结果已经写进记录里。');
        return;
      }
      showOk('先不。回来时它还在原处。');
      return;
    }
    if (id === 'empty') return show('content');
    if (id === 'ok' || id === 'done') return show('records');
    if (id === 'locked') return show('settings');
    if (id === 'waiting') {
      const first = snapshot?.waiting[0];
      if (first) {
        snoozed.delete(first.key);
        litKey = first.key;
      }
      show('waiting');
      renderCards();
      return;
    }
    void load();
  }

  /** 没有事等你时，亮位摆当前时刻这张卡。 */
  function momentSlip(spec) {
    const slip = ui.h('div', 'bd-slip is-lit');
    const head = ui.h('div', 'bd-slip-head');
    head.append(ui.h('span', 'bd-family', '台面 · 当前时刻'), ui.h('span', 'bd-slip-at', `${spec.no} / 08`));
    const titleLine = ui.h('div', 'bd-slip-head');
    titleLine.append(ui.h('span', 'bd-slip-title', spec.title), ui.h('span', 'bd-slip-no', spec.no));
    const plain = spec.id === 'done' ? '结果已经写进记录，可以去看详情。'
      : spec.id === 'locked' ? snapshot.why : spec.plain;
    slip.append(head, titleLine, ui.h('div', 'bd-slip-plain', `白话：${plain}`));
    const actions = ui.rowbar();
    actions.classList.add('bd-slip-actions');
    const label = { done: '查看记录', locked: '查看设置', busy: '刷新状态', starting: '刷新状态' }[spec.id];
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

  /** 台面状态行：一盏灯、一句话。动作在亮卡上，这里只报状态。 */
  function renderMoment() {
    moment.replaceChildren();
    const why = built.get('now')?.querySelector('.bd-why');
    if (why != null) why.replaceChildren();
    const spec =
      snapshot === null
        ? copy?.moments.find((item) => item.id === 'starting')
        : copy?.moments.find((item) => item.id === snapshot.moment);
    if (spec === undefined) {
      moment.append(ui.placeholder(status.classList.contains('bad') ? '读取失败，可重试。' : '正在读台面…'), refresh);
      return;
    }
    const count = snapshot === null ? 0 : snapshot.waiting.length;
    const chip = ui.h('span', `bd-lamp-chip is-${spec.lamp}`);
    const lamp = ui.h('i', 'bd-lamp');
    lamp.setAttribute('role', 'img');
    lamp.setAttribute('aria-label', spec.title);
    chip.append(lamp, ui.h('span', null, spec.title));
    const line = spec.id === 'waiting' ? `有 ${count} 件事等你盖章。`
      : (spec.id === 'error' || spec.id === 'locked') ? snapshot.why : spec.line;
    const acts = ui.h('div', 'bd-moment-actions');
    acts.append(refresh);
    moment.append(chip, ui.h('span', 'bd-moment-line', line), acts);
    barNote.textContent = count > 0 ? `${count} 件等你` : '';
    if (snapshot !== null && why != null) {
      why.append(ui.h('summary', null, '为什么是这个状态'), ui.h('div', 'bd-why-text', snapshot.why));
    }
    const waitingButton = buttons.get('waiting');
    if (waitingButton !== undefined) {
      waitingButton.classList.toggle('has-waiting', count > 0);
      const badge = waitingButton.querySelector('.bd-badge');
      if (badge !== null) badge.textContent = count > 0 ? String(count) : '';
    }
  }

  /** 亮着的卡与压着的卡。压暗但看得见，不藏起来。 */
  function renderCards() {
    if (copy === null || snapshot === null) return;
    const tiers = new Map(copy.tiers.map((item) => [item.tier, item]));
    const cards = new Map(copy.cards.map((item) => [item.id, item]));
    const ordered = [
      ...snapshot.waiting.filter((item) => !snoozed.has(item.key)),
      ...snapshot.waiting.filter((item) => snoozed.has(item.key)),
    ];
    for (const key of snoozed) if (!ordered.some((item) => item.key === key)) snoozed.delete(key);
    const litItem = ordered.find((item) => item.key === litKey && !snoozed.has(item.key))
      ?? ordered.find((item) => !snoozed.has(item.key));
    litKey = litItem?.key ?? null;
    const onAct = (text, bad, snoozeKey) => {
      if (snoozeKey !== undefined) {
        snoozed.add(snoozeKey);
        showOk('先不。这张卡留在「等你」里，回来时还在原处。');
        render();
        return;
      }
      if (bad === true) showBad(text);
      else showOk(text);
    };
    const onPick = (key) => {
      litKey = key;
      snoozed.delete(key);
      render();
    };
    // 两个抽屉共用一次提交。确认框打开时发生刷新，旧卡不能授权给新挂载的模块。
    const submit = async (item, spec, tier, deny = false) => {
      if (submitting.has(item.key) || readFailed || !snapshot.facts.writable) return;
      const owner = snapshot.facts.families?.[item.panel];
      submitting.add(item.key);
      renderCards();
      try {
        if (!deny && (tier.reconfirm || item.card === 'grant-bc' || item.panel === PROACTIVE)) {
          const ok = await ui.confirm({
            title: item.title,
            body: [item.plain, item.detail, item.result ?? spec.result].filter(Boolean).join('\n'),
            danger: true,
          });
          if (!ok) return;
        }
        if (!snapshot.waiting.includes(item) || ctx.signal?.aborted || readFailed) return;
        const params = deny
          ? [item.panel, item.denyMethod, [...item.denyArgs]]
          : [item.panel, item.confirmMethod, [...item.confirmArgs]];
        if (owner) params.push(owner);
        const result = await ctx.invoke('call', params);
        if (result?.ok === false) throw new Error(result.text ?? result.reason ?? '操作未完成');
        onAct(result?.text ?? `${deny ? spec.secondary : spec.primary}：${item.title}`);
        await reloadPanel.get(item.panel)?.();
        await load();
      } catch (error) {
        onAct(String(error), true);
        await load();
      } finally {
        submitting.delete(item.key);
        renderCards();
      }
    };
    const make = (item, lit) => {
      const spec = cards.get(item.card);
      const tier = spec === undefined ? undefined : tiers.get(spec.tier);
      if (spec === undefined || tier === undefined) return badLine(ui, `未知决策卡：${item.card}`);
      return deskSlip(ctx, item, spec, tier, lit, onAct, onPick, submit,
        readFailed || !snapshot.facts.writable || submitting.has(item.key));
    };
    const nowBox = built.get('now');
    const litBox = nowBox?.querySelector('.bd-lit');
    const railBox = nowBox?.querySelector('.bd-rail');
    const stackedBox = nowBox?.querySelector('.bd-stacked');
    if (litBox != null && railBox != null && stackedBox != null) {
      litBox.replaceChildren();
      railBox.replaceChildren();
      stackedBox.replaceChildren();
      const rest = ordered.filter((item) => item !== litItem);
      // 没有选中待办时，右栏已经显示状态说明。
      nowBox.querySelector('.bd-why').hidden = litItem === undefined;
      const note = nowBox.querySelector('.bd-stacked-note');
      nowBox.querySelector('.bd-stacked-wrap').hidden = rest.length === 0;
      if (note != null) note.textContent = `还压着 ${rest.length} 张`;
      if (litItem === undefined) {
        const spec = copy.moments.find((item) => item.id === snapshot.moment);
        if (spec !== undefined) litBox.append(momentSlip(spec));
        railBox.append(deskRailCard(ui, '为什么是这个状态', [snapshot.why], false));
      } else {
        litBox.append(make(litItem, true));
        const spec = cards.get(litItem.card);
        const tier = tiers.get(spec?.tier);
        if (!tier) return;
        railBox.append(deskRailCard(ui, '盖章会发生什么', [litItem.result ?? spec.result, spec.preview], false));
        railBox.append(litItem.panel === PANEL
          ? deskRailCard(ui, '暂缓或拒绝', ['「先不」只把这张卡放回队尾。拒绝会结束本次申请。'], true)
          : deskRailCard(ui, `${spec.tier} 档是什么`, [tier.plain], true));
      }
      for (const item of rest) stackedBox.append(make(item, false));
      if (ordered.length > 0) {
        const open = ui.button(`把 ${ordered.length} 件都摊开看`);
        open.classList.add('bd-stamp');
        open.addEventListener('click', () => show('waiting'));
        const card = ui.h('div', 'bd-rail-card');
        card.append(
          ui.h('div', 'bd-rail-title', '不想现在看'),
          open,
          ui.h('div', 'bd-rail-foot', '摊开后还是一张一张来，不会一次问三件事。'),
        );
        railBox.append(card);
      }
    }
    const stackBox = built.get('waiting')?.querySelector('.bd-stack');
    if (stackBox != null) {
      stackBox.replaceChildren();
      if (ordered.length === 0) {
        stackBox.append(ui.placeholder('没有事等你。红夹子上是空的。'));
      } else {
        stackBox.append(ui.h('div', 'bd-clip', `等你盖章 · ${ordered.length} 件`));
        if (litItem) stackBox.append(make(litItem, true));
        for (const item of ordered) if (item !== litItem) stackBox.append(make(item, false));
      }
    }
  }

  function renderCost() {
    const box = built.get('settings');
    if (box == null) return;
    const holder = box.querySelector('.bd-budget');
    if (holder == null) return;
    const next = deskBudgetTape(ui, deskCost);
    holder.replaceWith(next);
  }

  /** 取一次成本读数并画上去；读不到就留着空占位，不假装有数。 */
  async function loadCost() {
    try {
      const panelState = await ctx.invoke('call', [PANEL, 'panel', []]);
      deskCost = panelState?.cost ?? null;
    } catch {
      deskCost = null;
    }
    renderCost();
  }

  function render() {
    renderMoment();
    renderCards();
    renderCost();
    footerLeft.textContent = snapshot === null ? '正在读包与启用期…' : snapshot.footer;
  }

  async function load() {
    if (disposed) return;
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
      const previous = snapshot;
      snapshot = next;
      if (previous) {
        // 只重挂归属改变的分区。普通切换和刷新保留草稿、折叠状态及包管理输入框。
        const changed = families.filter((panel) =>
          previous.facts.families?.[panel] !== next.facts.families?.[panel]);
        if (previous.facts.mountKey !== next.facts.mountKey || previous.footer !== next.footer || changed.length) {
          changed.push(PANEL, STATE, COLLECTIONS, PACK_UI);
        }
        for (const panel of changed) {
          panelDisposers.get(panel)?.();
          panelDisposers.delete(panel);
          panelGroups.delete(panel);
          reloadPanel.delete(panel);
          for (const box of built.values()) {
            for (const el of box.querySelectorAll('.bd-embedded')) if (el.dataset.panel === panel) el.remove();
          }
        }
        if (changed.length) for (const [handle, box] of built) fillDrawer(handle, box);
      }
      // 成本读数只在设置抽屉挂过之后才取，不给首屏加一次请求。
      if (built.has('settings')) await loadCost();
      if (id !== requestId || ctx.signal?.aborted) return;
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
      }
      show(active);
      render();
    } catch (error) {
      if (id !== requestId || ctx.signal?.aborted) return;
      readFailed = true;
      showBad(String(error));
      render();
    }
  }

  void load();
  // 宿主卸载台面时只 dispose 这个返回值：内嵌面板的帧监听要跟着摘，否则每挂一次漏一个。
  return {
    dispose() {
      disposed = true;
      requestId++;
      for (const dispose of panelDisposers.values()) dispose();
      panelDisposers.clear();
    },
  };
}

/**
 * 模板版柜：「内容」抽屉里的一张卡。ctx 是绑定到包管理面板的子上下文。
 *
 * 认版靠指纹：同一块版不问；新的一块版走 A 档（一章就够，可撤销）；
 * 同名不同版走 B 档（先把两块版摆出来，再确认）。内置起稿版不可覆盖。
 * 登记只读包内文件；撤销登记只删版柜条目，不删包文件。
 */
function mountTemplateRegistry(ctx) {
  const { ui, root } = ctx;
  const sheet = ui.sheet({
    title: '模板版柜',
    en: 'template registry',
    desc: '认版靠指纹，不靠名字。版号只给人看。内置起稿版不可覆盖。',
  });
  root.append(sheet.el);
  const status = ui.msgline();
  announce(status, false);
  const body = ui.h('div', 'bd-registry');
  const actions = ui.rowbar();
  const refresh = ui.button('重读一遍', { size: 'sm', onClick: () => void load() });
  refresh.classList.add('bd-stamp');
  actions.append(refresh, status);
  sheet.body.append(actions, body);

  const say = (text, bad) => {
    status.textContent = text;
    status.classList.toggle('bad', bad === true);
    announce(status, bad === true);
  };

  async function act(button, run) {
    const release = ui.disable(button);
    try {
      const result = await run();
      const text = (result?.lines ?? []).join(' ') || result?.reason;
      if (result?.ok === false) {
        say(text || '未保存。请重读后再操作。', true);
        return;
      }
      if (result) await load(text);
    } catch (error) {
      say(String(error), true);
    } finally {
      release.dispose();
    }
  }

  function filesDrawer(item) {
    ui.drawer(
      `版号 ${item.ref} 的文件`,
      [
        `指纹 ${item.fingerprint}`,
        `声明版本 ${item.version}`,
        `${item.files.length} 个文件（只读登记，不执行包内任何内容）：`,
        ...item.files,
      ].join('\n'),
    );
  }

  function versionRow(item, view) {
    const row = ui.h('div', 'bd-registry-row');
    const pinned = view.pins[item.ref] === item.fingerprint;
    const active = view.active.some((entry) => entry.ref === item.ref && entry.version?.fingerprint === item.fingerprint);
    const head = ui.h('div', 'bd-registry-head');
    head.append(
      ui.h('span', 'bd-registry-ref', item.ref),
      ui.pill(pinned ? '已钉住' : active ? '当前默认' : '已登记', active ? 'on' : 'plain'),
    );
    const meta = ui.h(
      'div',
      'bd-registry-meta',
      `指纹 ${item.fingerprint.slice(0, 8)} · ${item.files.length} 个文件 · 声明版本 ${item.version} · 登记于 ${item.registeredAt}`,
    );
    const acts = ui.rowbar();
    const pin = ui.button(pinned ? '解除钉版' : '钉住这一版', { size: 'sm' });
    pin.classList.add('bd-stamp');
    pin.disabled = !view.writable;
    pin.addEventListener('click', () =>
      void act(pin, () =>
        ctx.invoke('templatePin', [
          { ref: item.ref, previousPin: view.pins[item.ref] ?? null, ...(pinned ? {} : { fingerprint: item.fingerprint }) },
        ]),
      ),
    );
    const files = ui.button('看文件', { size: 'sm' });
    files.classList.add('bd-stamp');
    files.addEventListener('click', () => filesDrawer(item));
    const revoke = ui.button('撤销登记', { size: 'sm', variant: 'danger' });
    revoke.classList.add('bd-stamp', 'is-danger');
    revoke.disabled = !view.writable;
    revoke.addEventListener('click', () =>
      void act(revoke, async () => {
        if (!await ui.confirm({
          title: `撤销登记 ${item.ref}？`,
          body: `版本 ${item.version} · 指纹 ${item.fingerprint.slice(0, 12)}。只撤销登记，保留原包文件。`,
          danger: true,
        })) return;
        return ctx.invoke('templateRevoke', [{ ref: item.ref, fingerprint: item.fingerprint }]);
      }),
    );
    acts.append(pin, files, revoke);
    row.append(head, meta, acts);
    return row;
  }

  function candidateCard(item, view) {
    const card = ui.h('div', 'bd-slip');
    const head = ui.h('div', 'bd-slip-head');
    head.append(
      ui.h('span', 'bd-family', item.packId),
      ui.h(
        'span',
        'bd-tier',
        item.match === 'same' ? '已登记' : item.match === 'fresh' ? 'A 档 · 一章就够' : 'B 档 · 先看再盖',
      ),
    );
    card.append(head, ui.h('div', 'bd-slip-title', item.ref));
    for (const line of item.lines) card.append(ui.h('div', 'bd-slip-detail', line));
    if (item.match === 'same') {
      card.append(ui.pill('同一块版', 'on'));
      return card;
    }
    const acts = ui.rowbar();
    const primary = ui.button(item.match === 'fresh' ? '登记' : '用新的这块', { variant: 'primary' });
    primary.classList.add('bd-stamp', 'is-primary');
    primary.disabled = !view.writable;
    primary.addEventListener('click', () =>
      void act(primary, async () => {
        const args = { packId: item.packId, name: item.name, previewId: item.previewId };
        if (item.match === 'conflict') {
          const ok = await ui.confirm({ title: `换版 ${item.ref}`, body: item.lines.join('\n') });
          if (!ok) return { lines: ['先不。版柜没有改动。'] };
          args.resolve = 'replace';
        }
        return ctx.invoke('templateRegister', [args]);
      }),
    );
    acts.append(primary);
    if (item.match === 'conflict') {
      const keep = ui.button('留旧的');
      keep.classList.add('bd-stamp');
      keep.disabled = !view.writable;
      keep.addEventListener('click', () =>
        void act(keep, () =>
          ctx.invoke('templateRegister', [{ packId: item.packId, name: item.name, resolve: 'keep', previewId: item.previewId }]),
        ),
      );
      acts.append(keep);
    }
    const files = ui.button('看文件', { size: 'sm' });
    files.classList.add('bd-stamp');
    files.addEventListener('click', () => filesDrawer(item));
    acts.append(files);
    card.append(acts);
    return card;
  }

  function render(view) {
    body.replaceChildren();
    const builtin = ui.h('div', 'bd-note');
    builtin.append(
      ui.h('div', 'bd-note-plain', `内置起稿版：${(view.builtin ?? []).join(' / ')}。随工坊分发，不可覆盖。`),
    );
    body.append(builtin);
    if (view.error != null) body.append(badLine(ui, view.error));
    if (view.blockedReason != null && view.blockedReason !== view.error) body.append(badLine(ui, `现在只读：${view.blockedReason}`));
    for (const pack of view.packs ?? []) {
      if (pack.error != null) body.append(badLine(ui, pack.error));
    }
    const candidates = ui.section('包里的版', '登记只读包内文件，不执行包内任何内容。');
    if ((view.candidates ?? []).length === 0) {
      candidates.append(ui.placeholder('已安装的包都没有声明模板。包根清单写 templates 才会出现在这里。'));
    }
    for (const item of view.candidates ?? []) candidates.append(candidateCard(item, view));
    body.append(candidates);
    const registered = ui.section('版柜里的版', '同一个版号可以有多块版。钉住哪块，换版就不会静默换掉它。');
    if ((view.versions ?? []).length === 0) registered.append(ui.placeholder('版柜还是空的。'));
    for (const item of view.versions ?? []) registered.append(versionRow(item, view));
    body.append(registered);
  }

  let loadId = 0;
  async function load(message) {
    const id = ++loadId;
    try {
      const view = await ctx.invoke('templates', []);
      if (id !== loadId) return;
      render(view);
      say(message || '已重读。');
    } catch (error) {
      if (id === loadId) say(String(error), true);
    }
  }
  ctx.onDeskRefresh?.(load);
  void load();
}
export default {
  panels: {
    // 装订台：宿主只声明这一个。下面 13 个原 mount 保留，由抽屉的 call 转发进去。
    desk: { mount: (ctx) => mountDesk(ctx) },
    [PANEL]: { mount },
    [RECEIPTS]: { mount: mountReceipts },
    [PROACTIVE]: { mount: mountProactive },
    [MEMORY]: { mount: mountMemory },
    [SOCIAL]: { mount: mountSocial },
    [EMOTION]: { mount: mountEmotion },
    [CORPUS]: { mount: mountCorpus },
    [HUMANIZER]: { mount: mountHumanizer },
    [FFA_PAIRING]: { mount: mountFfaPairing },
    [PACK_UI]: { mount: mountPackUi },
    [STATE]: { mount: mountState },
    [COLLECTIONS]: { mount: mountCollections },
    [PACKS]: { mount: mountPacks },
  },
  sandbox,
};
