// ============================================================================
// Markdown → PDF 构建脚本（纯 Chromium 原生 @page 方案，无 paged.js）
// ============================================================================
// 整体管线（全部逻辑都在这一个文件里）：扫描项目根目录下的全部 .md，
// 逐个走同一条管线，共用一个无头 Chromium：
//
//   项目根/*.md ──marked 解析──▶ HTML ──写入──▶ .build/<名称>.html
//                                  │
//                  Playwright 打开该 HTML（无头 Chromium）
//                                  │
//                  ① page.evaluate：进页面画 mermaid 图、生成目录
//                  ② page.pdf()：Chromium 打印引擎一次性分页输出
//                                  ▼
//                            <名称>.pdf
//
// 关键设计：**没有 DOM 分页阶段**（这是与 paged.js 方案的本质区别）。
// 分页、页眉页脚、页码全部由 Chromium 打印引擎在 page.pdf() 调用时按
// @page 规则一次完成——几何在 assets/style.css，页眉页脚内容由各文档
// 的 front matter 注入。
//
// 用法：npm run build（首次先执行 npx playwright install chromium）
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright'; // Playwright：驱动无头浏览器
import { marked } from 'marked';       // marked：Markdown → HTML

// ---------------- 路径与常量 ----------------
const ROOT = import.meta.dirname;             // 本文件所在目录（即项目根，ESM 下替代 __dirname）
const BUILD_DIR = path.join(ROOT, '.build');  // 中间产物目录（调试用）

// ---------------- 转义工具 ----------------
// 把 HTML 特殊字符转义成实体，防止浏览器把源码文本当成标签解析。
// 手工拼 HTML 时（封面、mermaid div）源码里的 < > & 必须先过这一步。
const escapeHtml = (s) => s
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

// CSS 字符串转义：front matter 的值要进 @page 的 content: "..."，
// 只需处理 \ 和 "（HTML 实体在 CSS 字符串里没有意义）。
const cssStr = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// ---------------- marked 定制：拦截 mermaid 代码块 ----------------
// marked 渲染 ``` 代码块时会调用 renderer.code（新版 marked 传 token 对象，
// 含 .text 源码与 .lang 语言标记）。这里只改写 mermaid 块：
//
//   ```mermaid
//   flowchart LR ...
//   ```
//
// mermaid 库不认识 <pre><code>，它要求图源码放在 class="mermaid" 的元素里，
// 所以替换成 <div class="mermaid">…</div>，稍后由浏览器里的 mermaid.run() 画成 SVG。
// 返回 false 表示"这块我不处理"，marked 会回落到自己的默认渲染（普通代码块）。
// ⚠ 没有这段时构建不会报错——图会以源码文本形式漏进 PDF（页面变短、
// 验证必须确认产物里没有 mermaid 语法关键字）。
marked.use({
  renderer: {
    code({ text, lang }) {
      if (lang !== 'mermaid') return false;
      return `<div class="mermaid">${escapeHtml(text)}</div>\n`;
    },
  },
});

// ---------------- front matter：文档元信息 ----------------
// 源文件开头的 --- ... --- 块（YAML front matter），约定先于正文存在。
// marked 不认识它——不剥掉的话 --- 会渲染成 <hr>，键值行会漏进正文。
// 只解析扁平 key: value（本项目用到的都是平铺字符串，零依赖就够），
// 需要列表或嵌套时再引 js-yaml。值去掉可选的首尾引号；日期等一律按
// 字符串处理，不做类型转换。
function parseFrontMatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/); // 必须是文件的第一块
  if (!m) return { meta: {}, body: raw };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const v = kv[2].trim().replace(/^['"]|['"]$/g, '');
    // YAML 语义：true/false 是布尔字面量，必须转成真布尔——
    // 字符串 "false" 是 truthy，`toc: false` 会被误判成开启
    meta[kv[1]] = v === 'true' ? true : v === 'false' ? false : v;
  }
  return { meta, body: raw.slice(m[0].length) }; // body 是剥掉元信息后的纯正文
}

// ---------------- 封面 ----------------
// 整块由 front matter 生成——"文档叫什么、谁写的、哪天的"属于元信息，
// 不写进正文。行序即视觉序（封面是纵向 flex）：眉题在上、大标题居中、
// 副题与元信息在下。可选字段缺失时对应行整行不输出。
function renderCover(meta) {
  const metaBits = [
    meta.version,
    meta.author && `作者：${meta.author}`,
    meta.date && `文档日期：${meta.date}`,
  ].filter(Boolean);
  const lines = [
    meta.kicker && `<div class="cover-kicker">${escapeHtml(meta.kicker)}</div>`,
    `<div class="cover-title">${escapeHtml(meta.title)}</div>`,
    meta.subtitle && `<div class="cover-subtitle">${escapeHtml(meta.subtitle)}</div>`,
    metaBits.length && `<div class="cover-meta">${escapeHtml(metaBits.join(' · '))}</div>`,
  ].filter(Boolean);
  return `<div class="cover">\n  ${lines.join('\n  ')}\n</div>\n`;
}

// ---------------- 目录页 ----------------
// 占位固定排在封面之后、正文之前；条目由 renderInBrowser() 在浏览器里
// 扫描 h1–h3 动态填进 <nav>。目录无页码——Chromium 不支持
// target-counter，只有可点击跳转。
function renderToc() {
  return `<div class="toc-title">目录</div>
<nav id="toc" class="toc"></nav>
`;
}

// ---------------- 页眉页脚 ----------------
// 页眉页脚是 3×3 网格的上下两排，共六个槽位（四角与左右侧边盒在 A4
// 窄边距下无处安放，不接）：header-left / header-center / header-right
// 和 footer-left / footer-center / footer-right。其中只有两个有语义默认值
// ——header-left 默认 = title，footer-center 默认"第 X 页 / 共 Y 页"——
// 其余纯装饰，不写整条规则不输出。内容注入 <style> 而不是写死在
// style.css：页眉页脚文本的唯一来源是 front matter。
//
// 所有槽位的文本都支持 {page} / {pages} 占位符，展开成 CSS 的
// counter(page) / counter(pages)——替换后恰好拼出
//   content: "第 " counter(page) " 页 / 共 " counter(pages) " 页";
// 这样的合法拼接串（相邻占位符产生的空串 "" 也是合法片段）。
// footer-center 置空字符串则默认页脚整个不输出。
//
// 注意末尾的 @page :first：Chromium 里 :first 对 margin boxes 的级联有坑
// ——清除规则必须与基础规则同一张样式表、且排在其后，否则封面页会渗出
// 页眉页脚（实测）。
function renderMarginCss(meta) {
  const box = (content) => `{
    content: ${content};
    font-family: var(--page-font);
    font-size: 9px;
    color: var(--muted);
  }`;
  // 先做 CSS 字符串转义、再展开占位符——顺序不能反：
  // 展开引入的引号不能再被转义
  const str = (text) => `"${cssStr(text)
    .replace(/\{page\}/g, '" counter(page) "')
    .replace(/\{pages\}/g, '" counter(pages) "')}"`;

  // 槽位表：margin box ← front matter 键（?? 后是语义默认值）
  const slots = [
    ['@top-left', meta['header-left'] ?? meta.title],
    ['@top-center', meta['header-center']],
    ['@top-right', meta['header-right']],
    ['@bottom-left', meta['footer-left']],
    ['@bottom-center', meta['footer-center'] ?? '第 {page} 页 / 共 {pages} 页'],
    ['@bottom-right', meta['footer-right']],
  ];

  const rules = slots
    .filter(([, text]) => text) // 值为空（含 ""）的槽位整个规则不输出
    .map(([m, text]) => `  ${m} ${box(str(text))}`);

  // 封面页全量清除：未用到的槽位写 content: none 无副作用
  const suppress = slots.map(([m]) => `  ${m} { content: none; }`);

  return `@page {
${rules.join('\n')}
}
@page :first {
${suppress.join('\n')}
}`;
}

// ---------------- 浏览器内编排：画图 + 生成目录 ----------------
// 注意：这个函数不是在 Node 里执行的！page.evaluate(fn) 会把 fn 的
// **源码序列化**发给浏览器运行，因此：
//   - 函数体内不能引用任何 Node 侧变量，只能用浏览器全局对象
//     （document、window.mermaid 等）；
//   - 声明成 async：Playwright 会等 Promise 结束才返回；
//   - 函数内一旦抛错，Promise 会原样 reject 回 Node 侧并被调用方
//     捕获——所以不需要"完成标志 + 轮询"那套等待协议。
async function renderInBrowser() {
  // ① 画 mermaid 图。配置（startOnLoad:false / securityLevel:'loose'）在
  //    HTML 里紧跟 mermaid 的内联脚本中——必须早于 DOMContentLoaded 执行
  //    才能拦住它自带的自动渲染；到这里时图源码仍是原始文本。
  //    注意 mermaid.run() 对语法错误**不抛异常**——它只往原位置塞一张错误
  //    占位图，构建会静默"成功"。所以先逐个 mermaid.parse() 校验源码：
  //    语法有错在这里抛异常 → 传回 Node 侧，让该文档构建失败，坏图不进产物。
  if (document.querySelector('.mermaid')) {
    for (const el of document.querySelectorAll('.mermaid')) {
      await mermaid.parse(el.textContent);
    }
    await mermaid.run({ querySelector: '.mermaid' });
  }

  // ② 生成目录：扫描正文 h1–h3，把标题塞进 build.js 注入的 <nav id="toc">
  //    占位里。
  const toc = document.getElementById('toc');
  if (!toc) return; // toc: false 时没有目录占位，跳过

  // 封面与"目录"标题都是 build.js 生成的 div（特意不用 h1，避免进书签/目录），
  // closest() 过滤是双保险，确保目录不收录封面与自身。
  const heads = [...document.querySelectorAll('h1, h2, h3')]
    .filter((h) => !h.closest('.cover') && !h.closest('.toc'));

  const ul = document.createElement('ul');
  heads.forEach((h, i) => {
    // marked 渲染标题时默认不加 id，这里手动补上（sec-0、sec-1…），
    // 下面的 <a href="#id"> 才有跳转目标。
    if (!h.id) h.id = 'sec-' + i;
    const a = document.createElement('a');
    a.href = '#' + h.id;
    a.textContent = h.textContent; // 只取文字，丢弃标题里的内联标签
    const li = document.createElement('li');
    // lvl-1/2/3 对应 style.css 里 .toc li.lvl-* 的字号与缩进
    li.className = 'lvl-' + h.tagName.toLowerCase().slice(1); // 1 / 2 / 3
    li.appendChild(a);
    ul.appendChild(li);
  });
  toc.appendChild(ul);
}

// ---------------- 单文件构建管线 ----------------
// 输入一个 .md 路径，产出同名 .pdf（front matter 的 output 可覆盖）。
// browser 由主流程传入：多个文档共用一个浏览器实例，各自独立 newPage。
async function buildDoc(browser, mdPath) {
  const stem = path.basename(mdPath, '.md'); // 派生 .build/<stem>.html 与默认输出 <stem>.pdf

  // ① 读源文件、剥出 front matter，再 Markdown → HTML。
  //    正文里允许内嵌原生 HTML，marked 会原样透传。
  const raw = fs.readFileSync(mdPath, 'utf8');
  const { meta, body } = parseFrontMatter(raw);
  meta.title ??= stem; // 没写 title 就退回源文件名，绝不出现 undefined
  const output = meta.output ? path.resolve(ROOT, meta.output) : path.join(ROOT, `${stem}.pdf`);
  const tocHtml = meta.toc === false ? '' : renderToc(); // toc: false → 整体去掉目录页
  const content = marked.parse(body);

  // ② 拼出完整 HTML：封面、目录占位与页眉页脚全部来自 front matter。
  //    <link>/<script> 的 ../ 前缀：它们相对 .build/<stem>.html 的位置解析
  //    （file:// 按页面 URL 解析相对路径），根目录的 assets/ 与
  //    node_modules/ 都在上一级。样式用 <link> 即可——file:// 下正常加载。
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(meta.title)}</title>
  <link rel="stylesheet" href="../assets/style.css">
  <style>
${renderMarginCss(meta)}
  </style>
</head>
<body>
${renderCover(meta)}
${tocHtml}
${content}
<!-- 本地依赖（node_modules），可离线构建 -->
<script src="../node_modules/mermaid/dist/mermaid.min.js"></script>
<script>
  // mermaid 默认 startOnLoad:true，会在 DOMContentLoaded 自动画图——那时
  // 时机不受我们控制。这个同步内联脚本紧跟 mermaid 之后执行，必然早于
  // DOMContentLoaded，在这里关掉自动渲染；画图与语法校验改由 Node 侧
  // page.evaluate(renderInBrowser) 手动驱动，图源码到那时仍是原始文本。
  mermaid.initialize({ startOnLoad: false, securityLevel: 'loose' });
</script>
</body>
</html>
`;
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const htmlPath = path.join(BUILD_DIR, `${stem}.html`);
  fs.writeFileSync(htmlPath, html); // 中间产物保留，排查问题时直接看最终 HTML

  // ③ 打开页面 → 浏览器内画图/生成目录 → 打印。每个文档独立 page，用完即关。
  const page = await browser.newPage();
  try {
    // 浏览器侧的报错默认不会出现在 Node 控制台，手动转发便于排查
    page.on('pageerror', (e) => console.error(`[${stem}] 页面错误:`, e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') console.error(`[${stem}] console.error:`, m.text());
    });

    // goto 默认等到 load 事件——此时同步 <script> 已执行完，mermaid 全局
    // 必然存在，紧接着的 evaluate 可以直接用。
    await page.goto('file://' + htmlPath);
    await page.evaluate(renderInBrowser);

    // 打印成 PDF。分页、页眉页脚、页码全部由 @page 规则决定
    // （几何在 style.css，内容在上方注入的 <style>）。
    await page.pdf({
      path: output,
      preferCSSPageSize: true, // 用 @page 的 size/margin，避免与函数参数两处配置打架
      printBackground: true,   // 背景色/背景图（代码块灰底、封面色条都靠它）
      outline: true,           // PDF 书签导航树（按 h1~h6 层级自动建树）
      tagged: true,            // 带结构标签（Tagged PDF）的无障碍文档
    });
    console.log(`[${stem}] ✓ 已生成:`, output);
  } finally {
    await page.close();
  }
}

// ---------------- 主流程 ----------------
// 扫描项目根下的全部 .md（只看根目录、不递归——node_modules 等子目录天然
// 排除），共用一个浏览器逐个构建；单个文件失败不中断其余，最后有失败则
// 非零退出（CI 可据此判定）。
(async () => {
  const docs = fs.readdirSync(ROOT)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(ROOT, f));
  if (!docs.length) {
    console.error('项目根目录下没有 .md 文件');
    process.exit(1);
  }
  console.log('待构建：' + docs.map((d) => path.basename(d)).join('、'));

  // --no-sandbox：WSL / root / 容器环境下 Chromium 的沙箱不可用，
  // 必须关掉否则启动失败。
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const failed = [];
  try {
    for (const doc of docs) {
      try {
        await buildDoc(browser, doc);
      } catch (err) {
        failed.push(doc);
        console.error(`[${path.basename(doc, '.md')}] 构建失败:`, err.message);
      }
    }
  } finally {
    await browser.close(); // 无论成功失败都关掉浏览器进程
  }
  if (failed.length) process.exit(1);
})().catch((err) => {
  // 主流程自身的报错（启动浏览器、读目录等）落到这里
  console.error('运行出错:', err);
  process.exit(1);
});
