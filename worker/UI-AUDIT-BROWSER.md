# 浏览器实测布局审计（375 / 768 / 1440）

本机装了 playwright-core + 缓存的 chromium headless shell，真实渲染并登录抓取了 DOM 尺寸（非推断）。

## 实测发现与修复

| 问题 | 浏览器证据 | 修复 | 结果 |
|---|---|---|---|
| 侧栏占据 260px 且只剩歌单 | sidebar 0×0(display:none) 但仍保留 DOM | 上轮已 display:none + 单列 | ✅ |
| 菜单按钮 + 标题占位 | `#btn-menu` 0×0、`#view-title` 0×0，topbar 高 89px | 删 btn-menu 元素与绑定；移动端标题 display:none；topbar 收紧 | topbar 89→**80px** |
| 筛选下拉溢出屏幕 | `page-size` x=281+w114=395 > 375，overflowEls 含 topbar-actions/select | topbar 改 wrap + grid 三等分 `minmax(0,1fr)` + `!important` 覆盖 | 三个 select 各 117px 铺满 359px，**零溢出** |
| "已选0首/共50首"无用占位 | sel-info 常驻 82px | 未选中时 display:none | ✅ |
| toolbar 两行拥挤 | sel-info + 分页 + 4 按钮分两行 67px | 单行 nowrap、按钮/分页缩小、pg-info 隐藏 | 67→**58px** |
| 底部导航不全（历史） | 各 tab 74×45 正常显示 | 上轮 100dvh + min-height 修复 | ✅ 5 个 tab 完整 |

## 最终实测尺寸（375×812，登录后 50 首）

- topbar 80px、toolbar 58px、首行歌曲 y=138 高 48px
- 底部导航 y=756 高 56px（5 tab 各 74px 宽，图标+文字完整）
- body scrollWidth=375 = 视口宽（**无横向溢出**）
- overflowEls 仅剩 queue-panel（播放队列抽屉，滑入式设计，正常）
- 播放器和导航位置一致（播放器隐藏态 transform 下沉属于正常）

## 大屏 1440×900

- topbar 73px、toolbar 59px、行高 60px、底部导航 56px 全宽
- 信息密度合理，无溢出

## 验证

- smoke 22/22 · JS 语法 OK · CSS 括号平衡 · 无横向滚动
- 截图存于 /tmp/visual-audit/{mobile,tablet,desktop}.png（当前会话环境）

## 第二轮：全端自适应修复（六档真实视口实测）

| 视口 | 行高 | 顶栏 | 工具栏 | 横向溢出 |
|---|---|---|---|---|
| 390×844 竖 | 51px | 80 | 58 | 无 |
| 844×390 横 | 45px | 40 | 36 | 无 |
| 768×1024 竖 | 54px | 80 | 50 | 无 |
| 1024×768 横 | 60px | 73 | 59 | 无 |
| 1366×768 笔记本 | 60px | 73 | 59 | 无 |
| 1920×1080 桌面 | 60px | 73 | 59 | 无 |

### 修复的问题（全部来自浏览器实测）
1. **横屏错位**：844px 落在 900 断点（4 列）但 `.col-play` 的 `grid-area:play` 不在 areas 里 → 自动落隐式行，行高被撑到 104px、play 占错列
   → 全部断点统一 `grid-template-areas`（9 列基础 / 5 列 900 / 5 列 768），行列一一对应
2. **横屏行高异常**：`.artist-link` 的 44px 触控最小高只在 768 断点重置，900 断点没重置 → 歌手行 44px 撑高整行
   → 900 断点补 `.artist-link,.album-link{min-height:0}`
3. **桌面被套成手机布局**：基础行是 9 列（chk/num/cover/play/title/artist/album/dur/prov），列宽全部 `clamp()/minmax()/fr` 弹性；900 断点 5 列；768 断点 5 列紧凑两行（chk cover title+artist dur play）
4. **矮屏横屏压缩**：`@media (max-height:520px) and (orientation:landscape)` 顶栏 40px、工具栏 36px、行高 45px，把高度留给内容
5. **手机封面回归**：900 断点隐藏 `.col-cover`，768 断点补回 `display:flex`（手机行显示封面）
6. **桌面音源列收窄**：`minmax(0,0.45fr)`，1920 下 164px（原 241px）

## 第三轮：工具栏竖排 + 设置页修复（浏览器实测）

- 歌曲页「全选/反选/清空」被分页槽挤到 25px 宽，汉字折成两行（按钮高 41px、工具栏 58px）
  → 工具栏 `white-space:nowrap`、按钮 `flex:0 0 auto`、`#pager-slot` 不再 `width:100%`
- 顶栏搜索与筛选合并为一行（390 下 topbar 80→45px，工具栏 58→45px），首行歌曲 y 138→90
- 设置页「常规/任务中心/用户管理」子标签移到公共位置 `#admin-tabs`：
  切到任务/用户视图时标签条不再消失（之前 `#view-settings` 被隐藏导致无法切回）
- 设置页宽屏居中（`settings-page` max-width 960 居中），去掉已删除的「在线搜索」残留文案
  与 Worker 不读的「缓存与其他」配置区
- provider 名称重复（"移动云盘 移动云盘 1616"）修复，qrPoll 也会去掉重复前缀
- 实测：320/360/390/768/844x390/1024/1440 均无横向溢出；smoke 22/22

## 第四轮：宽屏/横屏导航变左栏 + 设置页全宽自适应

- 导航 DOM 从 main 移出为 .app 子元素：
  - 竖屏：main 在上、导航在下（flex column）
  - 宽屏 ≥900px 或横屏 ≥640px：导航变左侧竖栏（clamp(64px,5.5vw,88px)），main 占右侧 grid
  - 实测：844x390 导航 64x390 竖排、1440 时 79x900、1920 时 88x1080，无横向溢出
- 设置页去掉写死的 max-width:960，宽度跟随主区（1440 下 1305px、1920 下 1776px）
- 用户管理页去掉 max-width:900，复用 settings-page 全宽
- 存储源字段网格 1fr 1fr → auto-fit minmax(min(240px,100%),1fr) 自适应
- search-box/topbar-title 的固定 max-width 改 clamp 自适应
- 六档视口复测零溢出，smoke 22/22

## 第五轮：数据一致性与安全审计（持续）

数据一致性（已修、已推 4f21728）：
- 扫描 source_id 传播 + 回填、prune/gc、删除级联、历史/任务裁剪（详见 commit）

本轮安全/契约审计（已部署，待提交）：
- 前端 17 个 API 用真实登录态逐个验证，全部 200/正确错误码
- 普通用户越权测试：users/settings/tasks/scan 全 403，songs/sources 200（正确）
- 前端 innerHTML XSS 抽查：toast/卡片/任务均 esc；QR svg 来自库生成，无注入
- 修复：扫描 path/source/source_id 作为 Actions inputs 前校验长度与换行/控制字符
- 修复：移除 bootstrap 的 admin/admin 默认密码（仅库空且无 WEB_PASS 时明确报错）

## 第六轮：移动端各视图顶部区域

浏览器逐视图量（390x844）：非歌曲视图（艺术家/专辑/歌单/设置）顶栏原本留着无用的
音源/格式/分页筛选（挤在左侧 240px、右边空白），标题反而 display:none —— 空占一行。
- setViewTitle 现在给非歌曲视图加 body.simple-top、隐藏 topbar-actions 和搜索框、显示标题
- 顶栏 43px→40px，内容区从 86px 开始（标题 + 各视图自带搜索计数条），不再重叠/空白
- 修 CSS !important 冲突：.topbar-actions 的 display:grid !important 会覆盖 inline style=none

## 第七轮：字号/图标随屏幕自适应

107 处写死 px 字号是「手机正好、平板/电脑显小」的根因。
- 全部 font-size 转 rem（÷14），根字号响应：手机14px / ≥900 15px / ≥1400 16px / ≥1900 17px
- 关键图标/封面改 em：封面 30→38→42px、导航图标、按钮图标随之放大
- 修 rem 自引用 bug（html font-size:1rem 会回退默认16px）→ 根元素固定 px
- 实测标题字号：390屏13px / 768屏13.5 / 1024屏15 / 1440屏16 / 1920屏17
- smoke 22/22

## 第八轮：搜索框与工具栏宽度分配

浏览器量坐标发现：390 屏搜索框仅 129px（筛选占 240px），320 屏仅 96px（placeholder 被挤）；
工具栏全选/反选/清空靠右堆（x=233起），sel-info 隐藏后左边 220px 全空。
- 搜索改 flex:1 1 auto；筛选 3 下拉改 clamp(42px,11vw,64px)：390 屏搜索 234px、320 屏 167px
- 工具栏 flex:1 1 auto + justify-content:space-between + 按钮 flex:1：按钮均分铺满整行
- 实测筛选文字 scrollW=clientW=41 未截断；无重叠、无横向溢出；smoke 22/22

## 第九轮：学习 rust-em-cf 的语义字号 token + 连续 clamp

参考 icezxf/rust-em-cf 的 public/style.css：
- 语义字号 token（--fs-2xs/xs/sm/md/lg/xl/2xl）+ 间距 token（--sp-1..6）
- 手机端锁死值；@media(min-width:601px) 用 clamp 连续插值放大，而非阶梯跳变
- 关键坑：CSS clamp 表达式 `1vw+9px` 缺空格会导致整个值无效并回退 → 必须 `1vw + 9px`
- 修正标题/艺术家层级：title 用 --fs-md、artist 用 --fs-xs，不再同号
- 实测：390屏 12.5/11 → 768屏 16.7/13.4 → 1024+ 19/16；smoke 22/22
