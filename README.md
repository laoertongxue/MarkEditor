# 墨 / Mo

[![CI](https://github.com/laoertongxue/MarkEditor/actions/workflows/ci.yml/badge.svg)](https://github.com/laoertongxue/MarkEditor/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/laoertongxue/MarkEditor)](https://github.com/laoertongxue/MarkEditor/releases/latest)

> **墨（Mo）** — Typora 级所见即所得 Markdown 编辑器。你看到排好的文章，磁盘上仍是原来的 Markdown。

![墨 主界面](docs/screenshot.png)

## 介绍

墨是面向长文的桌面 Markdown 编辑器。正文直接排成阅读样式；光标走进加粗、斜体、行内代码、删除线或链接时才展开源码标记，离开就收起。不需要在「源码模式」和「预览」之间来回切，也不把标记永远铺在字面上。

保存按字节写回，不重排空格、不改换行。磁盘上的文件就是正在编辑的那一份，`git diff` 里只有真正改过的字，同一篇文档可以交给版本管理和 agent 一起改。

文档再长，屏幕上也只挂视口附近的块。约 2.6 MB、一万三千块的文稿，DOM 仍停在一百个节点左右，打开和滚动不跟全文长度一起涨。

中文输入按桌面编辑器来做。组字时有预编辑层；确认后，以及普通按键在补丁回来之前，字先画在短时的待落盘层上，避免闪空。可见光标是 2px 细条，优先贴在前一个字的右缘，不叠在汉字上；某一帧量不到位置时留在上一帧，不忽然消失。连续改同一段时，已挂上的块就地更新，相同 HTML 不再拆掉重画，表格和引用不会每敲一键整窗闪一次。专注模式只亮当前块，重挂时直接标亮，不再先暗后亮。

窗口里的名字随语言变化：中文环境是 **墨**，其他语言是 **Mo**。安装包、Dock 和应用菜单用这个显示名。配置目录、钥匙串和 bundle id 仍是 MarkEditor，已有设置不用迁移。

技术栈是 Tauri 2、Rust（comrak）和系统 WebView，Windows、macOS、Linux 共用同一套文档模型。

*Mo is a Typora-style WYSIWYG Markdown editor. The file on disk stays the Markdown you are editing and is written back byte-for-byte. Block-level virtualization keeps the DOM small, so multi-megabyte documents stay responsive. Chinese IME composition, a thin caret, and in-place block updates are part of the editing path.*

## 下载

从 [GitHub Releases](https://github.com/laoertongxue/MarkEditor/releases/latest) 下载对应平台的安装包：

| 平台 | 产物 |
|---|---|
| Windows x64 | `.msi`（通用）/ `.exe`（自定义安装器，可选桌面快捷方式、.md 关联、右键菜单） |
| macOS Apple Silicon | `.dmg`（Intel 版暂未构建） |
| Linux amd64 | `.deb` / `.AppImage` |

> **Windows 自定义安装器**（.exe）会在安装向导里提供四个选项：
> 创建桌面快捷方式、关联 .md、加入右键菜单、注册为 .md 默认程序候选。
> 安装只写入当前用户目录与 HKCU，不需要管理员权限；Windows 10/11 的默认程序仍需在系统设置里最终确认。
>
> ![Windows 安装选项](docs/installer-options.png)
>
> 安装包目前**未签名**。Windows 会出现 SmartScreen「未知发布者」提示；
> macOS 首次打开需右键 → 打开（或 `xattr -dr com.apple.quarantine <app>`）。
>
> 直接导出 PDF 依赖 WebView2，目前仅 Windows 支持；其他平台请先用「打印 / 另存为 PDF」。

## 特性

**编辑**

- 所见即所得：渲染层排版；光标进入加粗 / 链接等行内样式时展开 Markdown 标记，离开自动收起
- 1px 代理 textarea 承接输入法；可见光标是 2px 细条。组字有预编辑；确认和普通按键都先把字画出来，文档补丁落地后再收起
- 连续编辑同一窗口时保留已挂载的块，相同 HTML 跳过重绘；专注模式重挂直接标亮当前块
- **源码为准**：保存时**原样写回字节**，不重排格式——`git diff` 干净，可与 agent 协作
- `/` 斜杠命令插入段落；`[[` 双链选择器；列表 Enter 续项 / 空项退出
- 段落命令：`Ctrl+0..6` = 正文 / 标题 1–6，外加引用、列表、任务、代码块、公式块、警告框、分割线、表格
- 查找替换：`Ctrl+F` / `Ctrl+H`；**专注** `F8`、**打字机** `F9`、**禅**、只读、视图缩放、全屏
- **保存所有**；**复制为纯文本 / HTML**；多标签、自动保存、大纲、命名主题与代码主题
- **应用设置整页**：通用 / 外观 / 编辑器 / 图像 / 文件 / 导出；阅读排版在顶栏 Aa（可停靠）
- **本地版本历史**、**文件回收站**、**S3 图床与笔记同步**（含冲突副本与删除传播）
- 思维导图、演示模式、反向链接面板；笔记库标签筛选

**界面**

- 显示名：中文 **墨**、英文 **Mo**（macOS Dock / 安装包走本地化显示名；仓库与 bundle id 仍为 MarkEditor）
- 左侧可调宽侧栏：文件 / 大纲 / 搜索 / 反向链接；顶栏多标签 + 源码 / 分栏 / 更多
- 状态栏：文档状态 | 耗时指标 | 专注 / 打字机 / 禅
- **原生菜单栏**：文件 / 编辑 / 段落 / 格式 / 视图 / 主题 / 帮助（macOS 另有应用菜单与窗口菜单）；与更多菜单、命令面板共用命令分发
- `Ctrl/Cmd+K` 命令面板；键盘焦点统一 `:focus-visible`

**渲染**

- 语法高亮（Rust 侧 syntect，按块懒做，颜色交给 CSS，明暗主题可切）
- 数学公式（KaTeX）、Mermaid 图（懒加载）、GFM 表格、任务列表、脚注、引用式链接
- callout / 警告框（`> [!NOTE]` 五种类型）

**文件与导出**

- 拖放 `.md`、双击关联、设为默认打开程序；macOS Finder「打开方式」通过 Apple Event 接入
- 导出：自包含 HTML / 整篇 PNG / **直接落盘 PDF**（Windows，无打印框）
- 图片粘贴 / 拖入自动存到文档旁的 `.assets/`；可选 **S3 预签名 URL** 上传（密钥不落本地）
- S3 文件同步需要直接填 Access Key / Secret Key：Windows / macOS 存入系统钥匙串；Linux 回退到本机设置文件（0600）
- 版本历史里的“删除”仍是永久删除；回收站目前只覆盖文件，不覆盖历史版本
- 目录同步支持双向删除传播：本地删除会删除对应远端对象，远端删除会把本地文件移入回收站；只对上次同步记录过的路径生效
- 远端列表使用 ListObjectsV2 分页（单次同步上限 100,000 个对象）；本地删除传播失败时不会把文件重新下载回来

## 性能

块级虚拟化：只把视口附近的块放进 DOM，DOM 规模与文档长度解耦。

| 指标 | 全量 DOM | 块级虚拟化 |
|---|---|---|
| 2.6 MB / 12,916 块文档的 DOM 元素 | 52,604 | **约 108** |
| 首次布局 | 523 ms | **1–2 ms** |
| 总打开耗时 | 719 ms | **63–81 ms** |
| 滚动帧间隔 | — | 中位 **16.7 ms**（60 Hz vsync） |
| 高度估算误差 | — | **约 3%**（目标 < 5%） |

> 数字为本机 Tauri 真实 WebView2、release 构建实测；不同机器会有差异。

## 快速开始

### 环境要求

| | 要求 |
|---|---|
| Rust | stable（`rustup`） |
| Node.js | **20+**（Vite 8 / TypeScript 7；CI 锁 22） |
| Windows | WebView2（Win11 自带；Win10 装 [Evergreen bootstrapper](https://developer.microsoft.com/microsoft-edge/webview2/)） |
| macOS | Xcode Command Line Tools |
| Linux | `libwebkit2gtk-4.1-dev build-essential libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev` |

### 构建与运行

```bash
npm ci                 # 安装前端依赖
npm run tauri dev      # 开发模式（Vite + Rust 热重载）

npm run tauri build    # 生成当前平台安装包
#   Windows: src-tauri/target/release/bundle/msi/*.msi
#   macOS:   src-tauri/target/release/bundle/dmg/*.dmg
#   Linux:   src-tauri/target/release/bundle/{deb,appimage}/
```

### 测试

```bash
cargo test --manifest-path src-tauri/Cargo.toml --lib   # Rust 单元测试
npm run build                                           # 前端类型检查 + 构建
npm test                                                # 虚拟滚动对账测试
```

应用还带真窗口自检：启动后打开 `?selftest=1`（编辑 / IME / caret / 导出等 18 项断言）
与 `?verify=1`（滚动、滚动中输入、定位）。

### Windows 构建提示

如果编译卡在「应用程序控制策略已阻止此文件 (os error 4551)」，通常是 **Smart App Control**
拦截了未签名的 rustc 产物：

1. 管理员 PowerShell 给构建目录加排除项：`Add-MpExclusion -Path 'src-tauri\target'`
2. 或在「Windows 安全中心 → 应用和浏览器控制 → 智能应用控制」中关闭

## 目录结构

```
src-tauri/          Rust：Tauri 命令、文档模型、块索引、渲染、导出、设置
  src/doc/          核心：切块、sourcepos、编辑、撤销栈、渲染、搜索、高亮
web/src/            前端：虚拟滚动器、代理 textarea、caret 映射、面板、段落命令
web/test/           前端单元测试
docs/               截图
scripts/            本地打包辅助脚本
.github/workflows/  CI（三平台测试 / 打包）+ Release 发布
```

## 项目状态

**当前 main（v0.2.4 之上，尚未单独发版）**：细条光标，量不到位置时留在上一帧并短暂停闪；
输入法确认和普通按键共用短 pending，填上补丁回来前的空档；同窗块数不变时保留 DOM，
相同 HTML 跳过重绘；专注模式去掉透明度过渡，重挂当下标亮，避免每键暗闪。

**v0.2.4**：所见即所得 Enter 与段尾占位符；保存前刮除孤立 ZWSP 并重写撤销栈；光标定位与
IME 合成态更稳；WebKit 代理透明度门控；保存路径先 flush 编辑尾。

**v0.2.3**：品牌统一为墨 / Mo；中文输入与行内所见即所得（标记进出展开）；斜杠命令 / 双链 /
列表 Enter；主题与代码主题；思维导图 / 演示 / 反向链接；macOS Dock 本地化显示名。

另已验收：虚拟化、源码为准、语法高亮、KaTeX / Mermaid、图床与 S3 同步、大纲、查找替换、
自动保存、段落命令、多标签、版本历史与回收站、直接 PDF（Windows）。

当前已知限制：

- 安装包由 GitHub Actions 构建；macOS 开发态本机可跑，正式 `.dmg` 仍以 Release 产物为准
- 剪切 / 粘贴依赖系统合成的 `Ctrl/Cmd+X` / `V`，焦点不在编辑区时可能无反应
- 直接落盘 PDF 仅 Windows（WebView2）
- PNG 导出对超长文档可能触及浏览器画布上限
- S3 需要自建或自备兼容端点；产物默认未签名

## License

MIT，见 [LICENSE](LICENSE)。
