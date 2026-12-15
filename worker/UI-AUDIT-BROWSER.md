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
