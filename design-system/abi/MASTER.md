# ABI 设计系统 · MASTER

> 生成来源：`ui-ux-pro-max` → `--design-system "data governance analytics console dashboard" --density 7`
> 风格：**Data-Dense Dashboard**（企业 BI / 数据仓库控制台）
> 本文件是全局唯一事实来源；页面级微调放到 `pages/<page>.md`。

## 1. 设计原则

| # | 原则 | 落地 |
|---|------|------|
| 1 | 数据优先 | 表格行高 44px、KPI 数字用等宽字体、右对齐数值列 |
| 2 | 可解释 | 每个 AI 结果都展示“用了哪些指标/表/权限”，不做黑盒 |
| 3 | 治理可见 | 认证标记、敏感级别、质量分数在列表里直接可见 |
| 4 | 权限前置 | 无权限的动作直接隐藏或禁用，并说明原因 |
| 5 | 一次点击 | 常用操作（重扫、问数、运行规则）在列表行内完成 |

## 2. 颜色 Token

```
--color-primary        #1E40AF   主色：导航选中、主按钮
--color-primary-hover  #1E3A8A
--color-on-primary     #FFFFFF
--color-secondary      #3B82F6   次级：链接、图表主线
--color-accent         #D97706   强调：AI 问数、认证徽标（文字需用 #B45309 保证对比度）
--color-background     #F8FAFC   页面底色
--color-card           #FFFFFF   卡片
--color-muted          #F1F5F9   表头、禁用底
--color-muted-fg       #475569   次要文字（对白底 7.2:1）
--color-foreground     #0F172A   正文（15.9:1）
--color-border         #E2E8F0   分割线
--color-destructive    #DC2626   危险操作
--color-ring           #1E40AF   焦点环
状态色：success #059669 / warning #D97706 / danger #DC2626 / info #2563EB
```

> 对比度校验：正文 15.9:1，次要文字 7.2:1，白字 + 主色 8.6:1，均 ≥ WCAG AA 4.5:1。

## 3. 字体

- 正文 / UI：`Fira Sans` → 回退 `PingFang SC / Microsoft YaHei`
- 数字 / SQL / 代码：`Fira Code`
- 字号：12 / 13（表格次要）/ 14（正文）/ 16（卡片标题）/ 20–24（页面标题）/ 28（KPI）

## 4. 间距与栅格

- 密度档位 7：`4 / 8 / 12 / 16 / 24 / 32 / 48`
- 侧边导航宽 232px，内容区最大宽度不设限（数据表需要横向空间），左右 padding 24px
- 卡片圆角 12px，阴影 `card`；浮层/抽屉圆角 16px，阴影 `pop`

## 5. 组件规范

| 组件 | 规范 |
|------|------|
| 按钮 | 高 36px（主）/ 32px（行内）；主按钮实心主色；次要按钮白底描边；危险按钮红字描边 |
| 输入框 | 高 36px，聚焦 2px ring（主色 40% 透明度）+ 1px 主色边框 |
| 表格 | 表头 12px 大写灰字、粘性；行 hover `#F1F5F9`；数值右对齐等宽 |
| 徽标 | 高 20px、圆角 6px、12px 字；认证=琥珀、敏感=红、正常=绿 |
| 空状态 | 图标 + 一句话说明 + 主行动按钮 |
| 加载 | 骨架屏（不用全屏 spinner）；AI 生成时显示“正在检索治理上下文 → 生成 SQL → 校验 → 执行”步骤条 |
| 图表 | 趋势 line、对比 bar、占比 pie（≤8 类）、单值 kpi、明细 table；必须提供“数据表”切换 |

## 6. 交互与可达性

- 所有可点击元素有 `cursor-pointer` 与 150–200ms hover 过渡
- 焦点可见：`:focus-visible` 2px 主色环，键盘可达；抽屉/弹窗 Esc 关闭并锁定焦点
- 图标一律用 `lucide-react` SVG，不用 emoji
- 表格横向溢出的用 `overflow-x-auto` 包裹，不撑破页面
- 尊重 `prefers-reduced-motion`
- 断点：375 / 768 / 1024 / 1440，侧边栏 < 1024px 收起为顶部抽屉

## 7. 反模式

- ❌ 大段营销式留白挤占数据区
- ❌ 只有 AI 结论、看不到 SQL 与口径
- ❌ 用颜色单一编码状态（同时给文字/图标）
- ❌ 无权限时静默失败（必须给出原因与申请路径）
