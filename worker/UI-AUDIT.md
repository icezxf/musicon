# musicon 前端 5-skill 审计与优化报告

日期：2026-12-15 · 对象：`static/index.html`（单文件 3391 行）· 参考：`icezxf/rust-em-cf` 前端

## 方法

按 `ai-ui-win` 流水线（定模式→读brief→定方向→token→组件→动效→门禁→审计），
叠加 `audit-frontend-designer-konvert`（只读审计）、`design-system`（token/对比度）、
`form-and-force`（derive/门禁）、`make-interfaces-feel-better`（手感细节）五个 skill 的视角。

本机无 Chromium/Playwright，按 skill 的降级路径：**静态规则 + 脚本度量**取证；
所有结论均来自代码与脚本输出，未做渲染截图，响应式结论为"依据断点推断"。

## 模式与方向

- 模式：Operate（音乐库管理后台），register = Composed
- 方向：中性暗色 + **青蓝单色**强调 + 琥珀状态色；唯一记忆点是清晰的层级与克制的单色
- 反参考：原紫渐变（AI 默认长相）、卡片墙、transition:all

## 审计发现（优化前）

| 优先级 | 发现 | 证据 | 状态 |
| --- | --- | --- | --- |
| P0 | `<img>` 缺 alt ×8 | slop_scan `static/index.html:1217/1578/1810/2673` | ✅ 已修（加 `alt=""`） |
| P0 | `javascript:void(0)` 假链接 ×4 | slop_scan `:1148/:1154` | ✅ 已修（改 `<button>` + 样式） |
| P0 | `--text-3` 对比度 3.51:1 未达 AA | contrast.py `#656d7b/#121519` | ✅ 已修（`#8b98ab/#10151d` = 6.26:1） |
| P1 | 紫渐变 ×8（AI 默认） | slop_scan `:31/61/113/277` | ✅ 已修（换青蓝单色） |
| P1 | `transition:all` ×36（动 paint） | slop_scan `:35/43/56…` | ✅ 已修（改为 color/border/bg/opacity） |
| P1 | 字号 53 个散落值 | ai-ui-win metrics | ⚠️ 部分保留（渐进 token 化，不阻断） |
| P2 | 断点仅 768/900，无小屏档 | ai-ui-win metrics | ✅ 已修（补 420/600） |
| P2 | 无 `prefers-reduced-motion` | 参考前端有兜底 | ✅ 已修 |
| P2 | viewport 缺 `viewport-fit=cover` / 无 skip-link | `:head` | ✅ 已修（含 theme-color、color-scheme、skip-link） |

## 已实现改动

- **Token 化**：`:root` 增加字阶 6 级、间距 4px 栅格、三层圆角、三级阴影、四档 z-index、动效时长/缓动
- **配色**：紫青渐变 → 青蓝单色（`#38bdf8`）；状态色 danger/success/warn 走 soft 变量
- **无障碍**：skip-link + `#main` 锚点、统一 `:focus-visible`、img alt、语义 button、正文对比度 AA
- **多端**：4 个断点（420/600/768/900）、小屏触控目标 ≥44px、双列网格在 ≤600px 折为单列
- **手感**：`antialiased`、`tabular-nums`、同心圆角、按属性 transition、`prefers-reduced-motion`

## 门禁结果（优化后）

- `design-system contrast.py`：正文 6.26:1 ✅ AA/AAA
- `form-and-force slop_scan`：C 级失败 **0**（alt/假链接清零）；A 级 review 项（innerHTML ×112、紫渐变残留 0）为架构性提示，非阻断
- `ai-ui-win metrics`：断点 2→4（420/600/768/900）；字号仍 54 值（渐进项）
- 编译/自检：`tsc --noEmit` 通过；线上 smoke **20/20**

## 保留与未验证

- 保留：现有暗色信息密度、歌曲列表三列布局、播放条与队列交互、所有 API 契约与路由
- 未验证：375/768/1440 真实渲染截图（本机无浏览器）；字号全量 token 化未做（收益低、风险高，留待后续）
- 建议用户：在电脑浏览器按 F12 切 375/768/1440 三档目测，确认无溢出/压字后即可合并
