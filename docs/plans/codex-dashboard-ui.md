# EasySub 网页仪表盘 UI 修正

> 制定日期：2026-12-14。执行者：Codex。审核者：Claude（在线上 v2.1.2 仪表盘，桌面约 1094px 宽和 375px 手机宽度下实测）。

**一次做完，中途不要停下来等确认。** 做完至少提交一个 commit，提交前下面的验证命令必须全部通过。

## 通用约束

- 工作目录：worktree `D:/Claude/easysub-dashboard`（分支 `fix/dashboard-ui`，已由 Claude 创建）。不要修改 `D:\Claude\easysub\easysub`。
- 前端依赖已通过 junction 链接到 `frontend/node_modules`。**不要执行 npm install / npm ci。**
- 不 push，不打 tag，不发 Release，不改版本号、CHANGELOG、README、DOCKERHUB.md（发布由 Claude 处理）。
- 只改 `frontend/src/views/Dashboard.vue` 和 `frontend/src/i18n/index.js`；确有必要才动别的文件，并在报告里说明原因。
- `Dashboard.vue` 也被 Android 客户端使用（代码里的 `androidPreview` 分支和 `frontend/src/android-preview/mobile.css`）。Android 的现有行为不能变坏；新增的 i18n 键中、英、俄三种语言都要补齐。
- 沿用现有的 CSS 变量（`--text-soft`、`--border`、`--late`、`--soon`、`--ok` 等），不要写死新的颜色值。状态色（绿/黄/红）只能用来表示到期状态。

## 要修的问题

### 1. 年度支出数字被截断（严重）

现象：统计卡「年度支出」显示 `CNY 8462....`。`.fig-v` 设置了 `white-space:nowrap; overflow:hidden; text-overflow:ellipsis`，`scrollWidth 157 > clientWidth 151`。关键金额绝不能被截断。

要求：
- 去掉 `.fig-v` 的省略号截断。把币种代码（`CNY`）拆成单独的 `<span>`，字号更小、颜色用 `--text-soft`，数字部分保持现在的大字号；空间不够时字号用 `clamp()` 缩小，或者允许币种和数字分两行，但数字本身不能被裁掉。
- 只改仪表盘这四个统计卡的显示，不要改全局共用的 `money()` 格式函数。

### 2. 分类占比的图例文字被截断

现象：`.lg-n` 被截断成 `VPS / 服...`、`AI 服务 / ...`、`电信运营商...`（例如 `电信运营商 / Carrier (SIM 保号)` 需要 191px，只给了 78px）。

要求：
- 图例名称最多显示两行（`-webkit-line-clamp: 2`），超出两行才截断；同时加上 `title` 属性显示完整名称。
- 百分比保持右对齐、不换行，使用等宽数字（现有 `num` 类）。
- 检查 `donut-wrap` 的布局，让图例获得剩余的全部宽度。

### 3. 圆环中心只有一个数字「5」，没有说明

要求：在数字下面加一行小字说明，例如中文「个分类」、英文「categories」、俄文「категорий」（新增 i18n 键，如 `dashboard.categoryCount`）。`role="img"` 的 `aria-label` 也要包含这个数量。

### 4. 分类总览：长分类把页面拉得很长，两列高度严重不平衡

现象：「域名」等分类有二十多条（`DigitalPlat Domains` ×6、`stackryze domain` ×5……），这一列非常长，旁边一列大片空白，页面拉得很长。

要求：
- 每个分类默认最多显示 6 条（已按到期日排序，保留最紧急的）。超过时在卡片底部显示一个按钮「展开全部（共 N 项）」，展开后变成「收起」。用 `<button type="button">`，加 `aria-expanded`，触控区域至少 44px 高。
- 每个分类的展开状态各自独立，不需要持久化。

### 5. 天数单位中英混用

现象：分类总览里显示 `35d`、`211d`，而同一页的「即将到期」显示「剩 6 天」，过期显示「过期 14 天」。

要求：把 `dueShort()` 里写死的 `` `${d}d` `` 改成 i18n 键（例如 `dashboard.daysShort`：中文 `{n} 天`、英文 `{n}d`、俄文 `{n} дн.`）。

### 6. 同名订阅无法区分，点击后也不会打开对应的订阅

现象：分类总览里每一行都链接到 `/subscriptions`，点哪一条都只是进入列表页。同名的多条记录（`DigitalPlat Domains` ×6）在这里完全分不出来。

要求：
- 每一行改成链接到 `/subscriptions?edit=<id>`。`Subscriptions.vue:1099-1100` 已经支持这个查询参数，会直接打开该订阅的编辑框。请先确认这个流程能用。
- 每一行加 `title`，显示到期日和金额（金额用现有的 `amtText(s)`），例如 `2027-03-12 · CNY 12.00`，方便区分同名项。
- 「即将到期」列表的行目前不能点击。如果改动不大，也同样链接到 `?edit=<id>`；否则不要动，在报告里说明。

### 7. 「即将到期」进度条的含义不清楚

现象：giffgaff 还剩 6 天，进度条是满的黄色；Claude 还剩 31 天，进度条几乎是空的。用户无法理解进度条代表什么（实际表示本周期已经过去的比例）。

要求：给进度条加上 `role="progressbar"`、`aria-valuenow`（0–100）和 `aria-label`，以及 `title`，例如中文「本周期已过 85%」（新增 i18n 键）。先看 `lifeAttrs()` 已经输出了哪些属性，在它的基础上补充，不要重复。不改变视觉样式。

## 验证（全部必须通过）

在 `frontend` 目录下运行：

```
npm run i18n:check
npm run test:android-preview
npm run build
npx vite build --config vite.android.config.js
```

如果你能启动 `npx vite`（开发服务器）并在浏览器里查看，就检查一下；不能的话，在报告里如实写“未在浏览器中检查”，不要声称已经看过。

## 报告

完成后输出简短报告：每个问题改了什么（文件和行号）、验证命令的结果、哪些地方没做或有偏差及原因、commit hash。
