## Agent skills

### Issue tracker

Issue 使用仓库内的本地 Markdown 文件管理，存放在 `.scratch/<feature>/`。参见 `docs/agents/issue-tracker.md`。

### Triage labels

使用默认的五类 Triage 标签。参见 `docs/agents/triage-labels.md`。

### Domain docs

本仓库采用单上下文领域文档布局，领域词汇位于根目录 `CONTEXT.md`，架构决策位于 `docs/adr/`。参见 `docs/agents/domain.md`。

### 与 chatluna-sandbox 的关系

本插件的界面与领域实现从 `koishi-plugin-chatluna-sandbox` 抽离而来，两个仓库各自独立演进。从那边搬运代码时必须同时完成三件事，否则两个插件装在同一个 Koishi 控制台里会互相影响：

- CSS 类名一律改成 `chatluna-studio-` 前缀（参见 `docs/adr/0021-use-one-css-namespace.md`，有守卫测试）。
- Console 端点名一律改成 `chatluna-studio/` 前缀。
- 去掉记录域、AI 测试空间、场景、参与者这些沙盒概念：本插件只有一个记录库，会话来自真实 OneBot（参见 `docs/adr/0001-keep-all-model-requests-in-one-library.md`）。
