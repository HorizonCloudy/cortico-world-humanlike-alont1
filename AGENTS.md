# AGENTS.md

本仓的 agent 协作约定。

## Agent skills

### Issue tracker

Issues live in GitHub Issues on the fork `HorizonCloudy/cortico-world-humanlike-alont1`. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles, default label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.

## 部署与子代理预检

- 报部署版本前运行 `node scripts/deployment-facts.mjs <部署根目录>`；版本取 `resources/app/package.json`，不要按目录名或上游指针猜。
- 要证明部署字节与上游一致，加 `--upstream <owner/repo> <sha>`。只有 `differ` 表示字节不同，`missing` 是构建裁剪。
- 派子代理前运行 `node scripts/agent-preflight.mjs`，把输出贴进 brief。
- brief 里写明：干完切回 `main`。
- 公开文本闸的 error 依据与已知限制见 `docs/agents/public-text-gate.md`。