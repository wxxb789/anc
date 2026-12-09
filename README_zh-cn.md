# anc —— 面向 Markdown 笔记与数字花园的隐私优先静态网站生成器

[![状态：预发布](https://img.shields.io/badge/status-pre--release-orange)](#状态)
[![npm](https://img.shields.io/npm/v/@wxxb789/anc?label=npm)](https://www.npmjs.com/package/@wxxb789/anc)
[![node: >=22.18](https://img.shields.io/badge/node-%E2%89%A522.18-brightgreen)](#参与开发)
[![verify](https://github.com/wxxb789/anc/actions/workflows/verify.yml/badge.svg)](https://github.com/wxxb789/anc/actions/workflows/verify.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![文档：核心设计](https://img.shields.io/badge/docs-core%20design-blue)](docs/core-design/README.md)

[English](README.md) · [简体中文](README_zh-cn.md)

![anc，隐私优先的静态网站生成器：把 Git 中的 Markdown 笔记发布为静态数字花园，支持 wikilinks、反向链接、链接图谱与 Pagefind 全文搜索](docs/assets/readme-banner.zh-cn.webp)

**anc 把一个存放 Markdown 的 Git 仓库构建成可自托管的静态知识花园**：文章、反向链接、链接图谱、面包屑、标签、合集、目录、全文搜索、订阅源与站点地图，全部预先渲染为纯静态文件，任何静态主机都能托管。

它直接读取你已有的笔记，包括 Obsidian 风格的 `[[wikilinks]]`，不需要数据库、服务器或账号。每个文件默认发布，除非你主动排除。普通阅读无需 JavaScript，数据不经过任何第三方服务。

![anc 构建的笔记页面：面包屑、来自 Git 的发布与更新日期、标签、别名、目录与 callout，深色主题](docs/assets/screenshot-note.webp)

*anc* 是 **A**ctive **N**oise **C**ancelling（主动降噪）的缩写；它安装的命令是 `anc`，包已发布在 npm 上：[`@wxxb789/anc`](https://www.npmjs.com/package/@wxxb789/anc)。

## 目录

- [状态](#状态)
- [为什么选择 anc](#为什么选择-anc)
- [功能](#功能)
- [工作原理](#工作原理)
- [截图](#截图)
- [快速开始](#快速开始)
- [发布与否如何决定](#发布与否如何决定)
- [链接、标签与元数据](#链接标签与元数据)
- [架构](#架构)
- [参与开发](#参与开发)
- [接入与托管](#接入与托管)
- [常见问题](#常见问题)
- [文档](#文档)
- [许可证](#许可证)

## 状态

**预发布。** 工具可以构建、预览，并附带 GitHub Action，且已发布到 registry：[`@wxxb789/anc`](https://www.npmjs.com/package/@wxxb789/anc) 由 `vX.Y.Z` tag 触发 `release` 工作流发布，每次发布都带有 npm trusted publishing 生成的 SLSA provenance。`0.0.1` 是手工发布的，原因只有一个：trusted publisher 必须配置在一个已经存在的包页面上。包名是 scoped 的，因为 npm 上的非 scoped 名称 `anc` 已被无关的第三方包占用。[`docs/adoption.md`](docs/adoption.md) 覆盖配置、排除、链接与托管。ANC 尚未达到 0.1.0 或 1.0.0 的完成状态，也不承诺向后兼容。

## 为什么选择 anc

- **笔记始终属于你。** Git 里的 Markdown 就是唯一数据源：没有导入步骤，没有私有格式，也没有需要订阅的托管服务。
- **隐私在发布时决定。** `publish: false` 与排除 glob 可以撤回笔记；写错的模式会让构建失败而不是泄露草稿；构建日志从不打印被撤回文件的名称。
- **是数字花园，而不是博客。** 反向链接与链接图谱在构建时根据笔记之间的链接计算；悬停预览与图谱探索按需读取同一份公开快照。
- **静态且可迁移。** 产物是一个 `dist/` 目录，包含 HTML、CSS、Pagefind 索引和一个 SQLite 文件。GitHub Pages、Cloudflare Pages、Netlify 或任何 Web 服务器都能在域名根路径托管它。

## 功能

| 能力 | 说明 |
| --- | --- |
| Markdown | CommonMark 加 GFM：表格、任务列表、脚注、callout、代码高亮 |
| 链接 | `[[wikilink]]`、相对链接与根锚定链接、Markdown 链接、笔记嵌入 |
| 关系 | 反向链接、出链与链接图谱，全部渲染为静态 HTML |
| 导航 | 标签、合集、面包屑、目录与最近更新 |
| 搜索 | Pagefind 全文搜索，支持按文档设定语言 |
| 富内容 | 构建时生成的无内联样式 MathML 与构建时 SVG Mermaid 图表（零客户端运行时） |
| 主题 | 七套内置视觉预设（`garden`、`songban`、`cyanotype`、`zettel`、`marginalia`、`instrument`、`interchange`），与 `system`/`light`/`dark` 明暗极性正交切换 |
| 发现 | Atom 订阅源、站点地图、`robots.txt`、规范链接与 Open Graph 元数据 |
| 语言 | 按文档切换英文与简体中文（`zh-CN`）界面 |
| 隐私 | 默认发布、显式撤回；撤回的文件名不进日志 |
| 交付 | 默认静态 HTML；公开的 SQLite/WASM 快照用于懒加载预览 |
| 安全 | `dist/_headers` 提供严格 CSP；没有追踪器与分析脚本 |

## 工作原理

![anc 的工作原理：Git 仓库中的 Markdown 笔记经过 anc build，先应用排除规则，再解析 wikilinks 与反向链接并预先渲染全部页面，生成包含静态 HTML、Pagefind 索引与一个 SQLite 快照的 dist/ 目录，由任意静态主机托管](docs/assets/build-pipeline.zh-cn.webp)

1. **写作**：在你已有的 Git 仓库里用任意编辑器写 Markdown——Obsidian、VS Code 或 `vim` 都行。
2. **构建**：运行 `anc build`。先应用排除规则，再解析所有链接并预先渲染每个页面。
3. **托管**：把生成的 `dist/` 目录放到任意静态文件主机上。

## 截图

下列图片均为 anc 用一个小型合成花园真实构建出的页面，可用 [`docs/assets/make-screenshots.mjs`](docs/assets/make-screenshots.mjs) 重新生成。

| 反向链接与出链 | 局部链接图谱 |
| --- | --- |
| ![笔记页面上的「Links to」与「Linked from」列表，均为静态 HTML](docs/assets/screenshot-relationships.webp) | ![围绕一篇笔记的「Nearby notes」图谱，在构建时布局，并附表格回退](docs/assets/screenshot-graph.webp) |
| **悬停预览** | **全文搜索** |
| ![悬停链接时显示目标笔记标题与摘要的预览卡片](docs/assets/screenshot-preview.webp) | ![Pagefind 搜索对话框，跨笔记高亮匹配结果](docs/assets/screenshot-search.webp) |

## 快速开始

在你想要发布的笔记仓库中安装：

```bash
npm install -D @wxxb789/anc       # 或：pnpm add -D @wxxb789/anc
npx @wxxb789/anc init             # 写入 .gitignore 规则与 publish.config.yaml
```

然后在该仓库的 `package.json` 中为命令命名；同一组脚本在 pnpm 与 npm 下都能使用：

```json
{
  "scripts": {
    "build": "anc build",
    "preview": "anc preview",
    "review": "anc review",
    "release": "anc build --release"
  }
}
```

```bash
pnpm run build     # 或：npm run build
pnpm run preview   # 在 http://localhost:4321/ 提供 dist/
pnpm run review    # 生成 .publish-set.json 供检查
pnpm run release   # 精确发布集 + PATH 上固定版本的 Gitleaks
```

不安装也能运行已发布的版本：`npx @wxxb789/anc build --content ~/notes --out ~/notes/dist`，再用 `npx @wxxb789/anc preview --dist ~/notes/dist` 预览结果。**不要输入裸 `npx anc`：** npm 上的非 scoped 包 `anc` 是一个无关的第三方包，`npx` 会提示下载并运行它。

如果想试用尚未发布的提交，可以从检出目录构建 tarball 再安装，上面的脚本同样适用：

```bash
cd /path/to/anc && pnpm run pack:tarball
cd ~/notes
pnpm add -D /path/to/anc/wxxb789-anc-*.tgz   # 或：npm install -D …
```

## 发布与否如何决定

**所有文件默认发布，除非你排除它。** 没有白名单，也没有用于「选择加入」的 `publish: true`。两种机制可以撤回一个文件，当二者冲突时，指向「不发布」的一方获胜：

![anc 如何决定发布：仓库中每个 Markdown 文件默认发布，publish: false 与 exclude glob 撤回笔记，匹配不到文件的 glob 会让构建失败，公开的 dist/ 接收站点，而位于 .git/ 下的私有 content-report.json 接收被撤回的文件名](docs/assets/publication-flow.zh-cn.webp)

```markdown
---
publish: false
---
```

```yaml
# publish.config.yaml
title: Field Notes
origin: https://notes.example.org/
exclude:
  - "drafts/**"
  - "clients/**"
```

**匹配不到任何文件的模式会让构建失败。** 这是刻意的：把 `drafts/**` 误写成 `draft/**`，否则会在草稿上线时依然构建成功。指向已撤回笔记的链接会保留你写下的完整标签与路径，解析到 `/private/`，并被记录；被撤回笔记自身的正文、标题与摘要不会进入任何产物。

构建只输出计数，不输出文件名。被丢弃文件的清单写入 `<git-dir>/publish-report/` 下的 `content-report.json`（在 Git 仓库之外则写入用户状态目录），`git add -A` 无法触及它，它也绝不会被复制进 `dist/`。公开仓库的 workflow 日志对所有人可见，在那里出现被撤回文件的路径就等于泄露；名称与计数因此被分开。

## 链接、标签与元数据

- 五种链接写法在同一遍中解析，遵循 Obsidian 自身的顺序：`[[note]]`、`[[./sibling]]`、`[[folder/note]]`、`[text](../other.md)` 与 `[[note|shown]]`。
- 标签来自 frontmatter 列表，每个标签生成 `/tags/<key>/` 页面。内容根目录下的第一层文件夹成为扁平合集。
- `created` 与 `updated` 来自 Git 历史，不读取 frontmatter。
- frontmatter 可设置 `slug`、`language`、`description`、`tags` 与 `aliases`。别名是公开、可搜索的元数据，不产生自己的路由，刻意不作为链接目标。
- 已发布笔记引用的本地图片会发布到 `/_assets/<sha256>-<名称>`，以**最终输出字节**为身份并按内容去重：
  同一张图无论被多少篇笔记引用都只有一个文件。JPEG 照片仅在 WebP 候选更小时改为有损 WebP；PNG 截图、
  图表或透明图仅在无损 WebP 更小时转换。已有 WebP/AVIF 与所有动画保持原样，保留每一帧与延迟。
  不做缩放、裁剪、多尺寸矩阵、图片 CDN、浏览器脚本或单图配置。引用先按笔记所在目录解析，再按内容根目录
  解析；缺失、被排除、越界、损坏、超出限制或不支持（含 SVG）的图片会让构建失败，而不是留下坏图。
  远程图片保持原样，构建时不会抓取。独立成段的图片若带有 Markdown 标题，该标题会成为可见的
  `<figcaption>`，`alt` 仍是供辅助技术使用的替代文本；构建从最终输出的字节读取固有尺寸以预留版面，
  首图立即加载，其后图片延迟加载。
- 编码器是固定版本的 `sharp` 依赖，随 npm 安装预编译平台二进制，无需系统 CLI、`cwebp` 或单独安装
  `libvips`。本仓库的验证与测量在 Linux x64 上执行；Windows 与 macOS 使用 sharp 的预编译包，但未在此验证。

## 架构

长期架构见 [`docs/core-design/`](docs/core-design/README.md)；可完成的开发目标及其完成证据见 [`docs/goals/`](docs/goals/README.md)。Markdown 始终是唯一事实来源，编译器 IR 保持私有，静态 HTML 负责页面交付，Pagefind 负责全文搜索。

- Astro `output: "static"`；构建产物是 `dist/`。
- 内容由 `scripts/markdown-to-artifact.ts` 与 `scripts/resolve-links.ts` 生成，渲染前先经 `src/lib/schema.ts` 校验。
- 唯一的公开关系与预览索引是 `data/site.<sha256>.sqlite`，包含 `nodes`、`edges`、`aliases`、`tags`、`node_tags` 五张表。它不含页面正文，也不含 SQLite FTS；浏览器以只读 Worker 懒加载它，用于悬停预览、标签浏览与图谱探索。
- 基础交互脚本只有几 KB gzip。含数学公式的页面会懒加载已采用的客户端渲染器；图表在构建时渲染为 SVG，并作为标记随页面交付。
- 没有 D1、Functions、分析、评论或构建时数据服务，也不需要运行时应用服务器。图片可在显式的 `--media r2|s3` release 操作中发布到 S3 兼容存储，也可用 `anc media` 上传与回拉；默认仍是同源。

## 参与开发

```bash
pnpm install
pnpm run verify          # lint、类型检查、构建、产物清单、密钥/残留扫描、测试
pnpm run build           # 只跑构建链
pnpm run build:fixture   # 用 32 篇笔记的语料重新构建
pnpm run build:example   # 将 example/ 构建到 .tmp/example-dist
pnpm run preview:example # 本地预览示例构建
pnpm run pack:tarball    # 编译 TypeScript 并打包可安装的 tarball
pnpm run smoke:tarball   # 在外部仓库中安装该 tarball 并读取结果
```

`pnpm run verify` 需要 `scripts/scan-secrets.ts` 导出的精确 Gitleaks 版本位于 `PATH`；普通的 `pnpm run build` 不需要。`package.json` 中的 `packageManager` 固定了 pnpm 版本，启用 `corepack enable` 后生效。依赖安装到符号链接的 `node_modules`，因此未在 `package.json` 中声明的包无法解析——这是边界而非偏好。

改动前请阅读 [`AGENTS.md`](AGENTS.md)，其中包含验证契约、各环节的运行位置，以及已知的过期内容及其归属。[`example/`](example/) 下的合成语料是最小的功能导览，包含公开笔记、两种排除机制、链接与反向链接、丰富 Markdown、数学公式与 Mermaid。

## 接入与托管

仓库根目录的 GitHub Action 会在受支持的 Linux runner 上执行 release 构建，安装校验和固定的密钥扫描器，并写出静态 `dist/`。可以固定到 `@v0.0.5`（某个确切版本）、`@v0`（跟随最新 0.x）或完整 commit SHA（最强的固定方式）。任何静态主机都能托管该目录，但必须部署在域名根路径下：不支持 `https://<user>.github.io/<repo>/` 这类带路径的站点。`dist/_headers` 以 Cloudflare Pages 的格式提供 Content-Security-Policy 与另外三个安全响应头；忽略该文件的主机仍会通过每个页面的 `<meta>` 标签获得该策略（`frame-ancestors` 除外），其余响应头则需要自行配置。

发布是显式的外部副作用。构建不会部署，本仓库也无法部署。[`docs/adoption.md`](docs/adoption.md) 同时给出了 Action 用法与手工搭建的 GitHub Pages 示例，二者都不需要任何密钥。

## 常见问题

**anc 能发布 Obsidian 仓库（vault）吗？**
可以：把 `--content` 指向该 vault 即可。anc 读取 Obsidian 风格的 `[[wikilinks]]`、`[[note|显示文字]]`、笔记嵌入与 callout；把 vault 放在 Git 中还能为每个页面提供创建与更新日期。插件与非 Markdown 附件不会被处理。

**需要服务器、数据库或账号吗？**
不需要。产物是静态文件。搜索来自 Pagefind 索引，关系数据来自一个 SQLite 文件，二者都只在读者使用时才由浏览器获取。

**如何让一篇笔记保持私密？**
在 frontmatter 中加上 `publish: false`，或在 `publish.config.yaml` 中用 `exclude:` glob 匹配它的路径。见[发布与否如何决定](#发布与否如何决定)。

**不开 JavaScript 能用吗？**
阅读、导航、反向链接以及链接图谱的表格回退都是纯 HTML。搜索、悬停预览与数学公式需要 JavaScript。

**可以托管在哪里？**
任意支持域名根路径的静态主机：GitHub Pages、Cloudflare Pages、Netlify 或你自己的 Web 服务器。见[接入与托管](#接入与托管)。

## 文档

- [`docs/adoption.md`](docs/adoption.md) —— 一个陌生人拿到笔记仓库后要做的事。
- [`docs/core-design/`](docs/core-design/README.md) —— 权威的长期架构。
- [`docs/goals/`](docs/goals/README.md) —— 进行中的目标与已完成目标归档。
- [`docs/gate-reading.md`](docs/gate-reading.md) —— 一个检测工具对自己说谎的七种方式。
- [`AGENTS.md`](AGENTS.md) —— 贡献者工作流与验证契约。
- [`example/`](example/) —— 展示全部公开界面的合成语料。

[Astro 文档](https://docs.astro.build) · [Pagefind 文档](https://pagefind.app/docs/)

## 许可证

本项目以 [MIT 许可证](LICENSE) 发布。

---

[English](README.md) · [简体中文](README_zh-cn.md)
