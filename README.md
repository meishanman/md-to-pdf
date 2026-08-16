---
title: Markdown 转 PDF
subtitle: 封面 · 目录 · 页眉页脚 · 书签导航 · Mermaid 流程图
kicker: md-to-pdf 示例
author: cjj
date: 2026-08-16
version: v1.3
header-left: Markdown 转 PDF
header-center: center
header-right: Markdown → PDF
footer-left: left
footer-center: 第 {page} 页 / 共 {pages} 页
footer-right: right
# toc: false        # 可选：注释掉 = 默认生成目录页；取消注释则去掉目录页
---

# 修订历史

| 版本 | 日期 | 作者 | 变更说明 |
| --- | --- | --- | --- |
| v1.3 | 2026-08-16 | cjj | README 自举：自述文档即示例源文件 |
| v1.2 | 2026-08-14 | cjj | 增加 Mermaid 状态机示例 |
| v1.1 | 2026-08-07 | cjj | 补充渲染流程时序图 |
| v1.0 | 2026-07-31 | cjj | 初版发布 |

# 简介

本文档就是本项目的示例：`npm run build` 转换项目根目录下的**所有** `.md`
文件，各自生成同名 PDF。以本文档为例：读取开头的 front matter 与正文，经
[marked](https://marked.js.org/) 转成 HTML，再由 headless Chromium 按
`@page` 规则打印成 PDF。渲染管线里**没有任何分页 polyfill**——分页、页眉
页脚、页码全部由 Chromium 打印引擎在 `page.pdf()` 时一次完成。封面、目录、
页眉页脚、左侧书签导航树与 Mermaid 图表在下文逐一演示。

## 工作原理

管线只有三步：marked 把 Markdown 转成 HTML；Playwright 驱动 headless
Chromium 打开它，在页面内画 Mermaid 图、生成目录；最后 `page.pdf()` 一次性
输出（需 Chromium 131+：margin boxes 与页计数器自此可用）。因此凡是浏览器
能渲染的（CSS、JS、Mermaid），它都能呈现。

## 工具链架构

下面的流程图由 Mermaid 渲染：

```mermaid
flowchart LR
  MD[README.md 源文件] --> Marked[marked 解析]
  Marked --> HTML[HTML]
  HTML --> Chrome[headless Chromium]
  Chrome --> PDF[README.pdf]
```

# 功能演示

## 渲染流程

从提交源文件到拿到 PDF，整个过程如下：

```mermaid
sequenceDiagram
  participant U as 用户
  participant T as build.js
  participant C as Chromium
  U->>T: 提交 README.md
  T->>C: 注入 HTML + CSS + 脚本并打印
  C-->>T: 返回 PDF 字节流
  T-->>U: 写出 README.pdf
```

## 状态机

文档转换的状态流转：

```mermaid
stateDiagram-v2
  [*] --> 解析
  解析 --> 渲染: marked
  渲染 --> 打印: Chromium
  打印 --> [*]
```

# 代码与普通文本

除了图表，正文与代码块照常工作。下面是 `npm run build` 背后的核心管线摘要：

```js
import { chromium } from 'playwright';
import { marked } from 'marked';

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.goto('file://' + htmlPath);   // marked 渲染结果
await page.evaluate(renderInBrowser);    // 画 Mermaid 图、生成目录
await page.pdf({ preferCSSPageSize: true, printBackground: true, outline: true });
```

本页页脚显示"第 X 页 / 共 Y 页"，页眉三槽位显示标题与自定义文本；翻回目录页时，
每一项都可以点击跳转到对应章节。

# 结束语

至此，封面、目录、页眉页脚、左侧书签、Mermaid 图表均已演示完毕。定制自己的
文档改三处即可：本文件开头的 front matter（标题、作者、页眉页脚、目录开关）、
[assets/style.css](assets/style.css)（页面几何与样式）、[build.js](build.js)
（管线本身）。
