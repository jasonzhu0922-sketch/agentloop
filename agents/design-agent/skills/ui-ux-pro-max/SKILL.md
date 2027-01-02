---
name: ui-ux-pro-max
description: 为移动端和 Web 设计高保真 UI 效果图与视觉稿，制作或修订可直接打开的离线 HTML 原型。内置状态、导航、弹窗、列表组件及交互用例构建。
---

# 从使用场景到画面

明确用户在哪个设备、当前要做的决定、下一步会看到什么。参考稿中已确定的栅格、色彩角色、字阶、组件形态和阴影语义沿用到每个状态。缺少规范时可按产品类型查 references/colors.csv 的前景与背景组合，品牌与实际对比度优先。

## 效果图

以实际视口为画板，先按真实内容排信息主次，再放装饰。用长标题、真实量级的数字和完整中文按钮验证空间。产品界面保持正视清晰，除非需要样机展示，避免设备壳、透视、介绍文字挤占画面。

探索整体风格时，静态效果图简报要写清视口比例、页面状态、组件层级和视觉焦点。需要逐字准确、可编辑或可点击时，把生图范围收窄到所需的插画、照片或背景。按素材容器的比例与遮挡区构图，文字、数值和控件独立制作。可编辑矢量稿用分组 SVG 保留文本和组件，位图按所需倍率导出。

## 原型

交付可直接打开的自包含 HTML，样式变量表达语义色、间距、圆角和字号。内嵌 SVG 或本地图片字节，跨状态复用同一素材。导航、输入和反馈用真实元素实现，避免整屏截图覆盖热区。让关键路径可到达、可返回并保留选择，展示请求涉及的异常与恢复。模拟支付、登录、提交等只改本地演示状态。
按平台检查安全区、触控范围、焦点顺序、键盘操作及长文本。常规文字对比度至少 4.5:1，大字至少 3:1。移动端细节可查 references/app-interface.csv。

### 多状态 HTML 原型的制作顺序

1. 根据用户要求写 `check.json`，用稳定且唯一的控件和数值节点串起主路径。逐步推演选择、返回、提交及结果。选项、价格、标识和素材各有一个来源，用同一状态计算各页显示值，验收期望按规则独立算出。
2. 在同一目录写 `body.html` 页面片段、`style.css` 和 `app.js` 普通脚本。组件、数据字段和事件分行写，便于精确修改。每个页面只定义一次。变化内容用 textContent 或节点更新。没有现成位图时用内联 SVG 或 CSS 绘制，按主题设计配色与层级。需要真实图片时先取得素材、核实文件，再按源目录相对路径引用。把素材和业务数据分开，便于单独换图。
3. 四个文件与所需素材齐全后就构建并跑主路径，先看实际结果再修订。调用本 Skill 的 build，例如 `{"source":"src","output":"demo.html"}`。它内嵌资源并生成同名 .check.json。直接用该动作和回执路径，不另写组装脚本。未准入时通过方法选择申请。
4. 每次构建后看 HTML 登记回执。登记时离线浏览器运行用例，若未自动登记则登记一次 HTML。先跑通核心交互，再按需完善样式和分支。保留已有断言，每次改源后构建到新路径并重验，通过完整需求后才交付。

### 内置交互组件

构建器在 app.js 前提供 `PrototypeUI(初态, 渲染函数, 动作表)`。新建多状态页面优先用它管理页面、事件和弹窗。首个 data-screen 是初页，当前页自动添加 active 类，其余页 hidden。渲染函数在初始化和更新时调用。普通导航和弹窗用下面的 HTML 属性，无需写监听器。只有改变业务状态的按钮才用 data-action，每个按钮选一种行为。

```html
<main class="safe-area">
  <section data-screen="choose"><button data-action="add" id="plus">＋</button><span id="qty"></span><button data-go="review" id="next">下一步</button></section>
  <section data-screen="review"><strong id="total"></strong><button data-back>返回</button><button data-open="ask">提交</button></section>
  <dialog id="ask"><button data-close>取消</button><button data-action="submit">确认</button></dialog>
  <section data-screen="done"><h1 id="result">已提交</h1></section>
</main>
```

```js
const app = PrototypeUI({qty:1}, (s, screen, ui) => {
  document.getElementById('qty').textContent = s.qty;
  document.getElementById('total').textContent = '¥' + s.qty * 18;
}, {
  add: (s, ui) => ui.adjust('qty', 1, 1, 9),
  submit: (s, ui) => { ui.dialog('ask', false); ui.go('done'); }
});
```

渲染函数和动作收到同一个状态 s。动作签名为 `(s, ui, button)`，动态列表的按钮也能直接用 data-action，额外标识从 button.dataset 读取。初始化会立即渲染，回调内用传入的 s 和 ui。初始化完成后，外部事件用返回实例 app.state 读取状态、app.update 更新。`PrototypeUI` 只是创建实例的函数，没有静态状态。

- `ui.update({key:value})` 合并状态并重绘。`ui.adjust(key, 增量, 下限, 上限)` 只用于已初始化的数字。
- `ui.list(容器节点, 数组, (item, index) => 节点)` 替换列表内容。容器用实际 DOM 节点，回调返回节点。
- `ui.go(页面名)` 跳转，`ui.back()` 返回，`ui.dialog(弹窗id, true或false)` 打开或关闭 dialog。

### 离线交互验证

```json
{"width":390,"height":844,"steps":[{"expect":"#qty","text":"1"},{"click":"#plus","expect":"#qty","text":"2"},{"click":"#next","expect":"#total","text":"¥36"},{"click":"[data-open]","expect":"#ask"},{"click":"[data-close]"},{"click":"[data-back]","expect":"#qty","text":"2"},{"click":"#next"},{"click":"[data-open]"},{"click":"[data-action=submit]","expect":"#result","text":"已提交"}]}
```

最多 32 次操作（click 或 fill）和 32 次断言（expect）。操作和断言可以同写一项，也可连续操作后单独写断言，最后必须有断言。用唯一 CSS 选择器，expect 必须可见，text 精确匹配该元素的完整可见文字，例如核对标题应选标题本身。填写示例 `{"fill":"#name","value":"小林","expect":"#greeting","text":"小林"}`。操作后断言新出现的元素或变化后的值，仅检查按钮仍在不能证明交互有效。无需自行寻找浏览器。

### 修订与失败处理

按首个失败步骤定位。脚本异常先看源稿行列及上下文，语法错误同时检查前一行。匹配数量异常时检查用例与当前页面，金额错误时核对状态和计算。

只改引发问题的源稿。例如确认按钮绑定了错误页面，已核实目标页名为 review，可用 `computer_patch_file` 一次修正唯一片段：

`{"path":"src/body.html","oldText":"data-go=\"preview\"","newText":"data-go=\"review\""}`

同一属性重复时，把相邻的控件标识一并放进原文与替换内容。把同一处问题的相关改动放在一起，保留已正确的字段和断言。核对成功回执后再构建，重跑出错步骤和后续交互。历史失败稿只复用有效部分，单文件小修另存副本并附同名 .check.json。浏览器不可用或未通过时说明具体缺口。
