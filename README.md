# novel-local

> Write.as 风格的本地轻小说书库与网页阅读服务器 —— 支持同步 [Novelia](https://n.novelia.cc) 收藏小说（Web 网文与文库本，仅获取 GPT 与 Sakura 译文）、本地导入 EPUB / TXT、跨设备可迁移 JSONL 存储，以及基于 `foliate-js` 的多语对照阅读器。

## 特性亮点

- **Write.as 冷调极简美学**：默认冷调素白（`cool-white`）与 6 套亮暗主题（`素白` / `冷灰` / `暖纸` / `青雾` / `冷炭` / `纯黑`），全站 `0px` 锐角、无边框阴影干扰，无封面书籍自动生成文库本排版封面。
- **Novelia 三层精准 Delta 同步（Web + 文库）**：
  - 仅拉取 **日文原文 + GPT + Sakura** 译文（自动过滤有道/百度）。
  - 支持手动触发（全库 / 标签 / 单书：`增量同步` / `检查重译` / `全量强制重下`）与可配置的 **24 小时定时自动同步**。
  - **首次入库单次初始化**：收藏标签（`localFolders`）与远端阅读进度仅在首次入库时同步一次，之后全本地维护，永不覆写用户本地整理结果。
  - **持续追更**：全量及定时同步覆盖「远端收藏 ∪ 本地已入库的所有 Novelia 书籍」，即使远端取消收藏仍持续获取新章节、新分卷与新译文（单书可随时关闭自动追更）。
- **文库 Plan-A 语义合并**：
  - 将 GPT 与 Sakura 译文无损合并为单个语义标记 EPUB（`.nl-pair` + `.nl-line` + 内嵌 `META-INF/novelia-merge.json`），保留插图、`<ruby>` 振假名与锚点，支持单侧增量重合并与实时语言切换。
  - 文库 `.txt` 分卷自动合并为规范 JSONL 文件，统一接入阅读引擎。
- **本地 EPUB / TXT 导入**：支持全局拖拽上传、两步预览与提交、CJK 编码自动检测（UTF-8 / UTF-16 / GB18030 / Shift-JIS / EUC-JP 等）与无损重新解码/重新分章、ZIP 炸弹与 DRM 校验。
- **可移植 SSOT + 可随时重建的 SQLite 缓存**：
  - 书籍正文与元数据本体全部以清晰文件夹与 **UTF-8 JSONL** 存于 `data_root`（如 `/data/NovelStore`）；删除 `.cache/` 或迁移书库目录到新机器可 100% 确定性重建索引。
  - `.env` 凭据与运行期 refresh-token 严格隔离在应用本体目录，绝不写入书库目录。
- **全功能局域网 / 移动端网页阅读器**：
  - 基于 `foliate-js`，支持分页与上下滚动、单栏与自动双栏、字号/行高/段距/首行缩进/版心宽度调节、内置与自定义字体上传（`fonts/`）。
  - 实时切换 `仅中文` / `中+日对照` / `双译对比` / `仅日文` 与自定义译文图层顺序、副译透明度/字号/来源徽章/振假名显示，切换时通过语义段落锚点保持阅读位置不跳动。
  - 非遮挡式设置面板（桌面右侧 360px 避让正文与顶底栏，移动端 `46dvh` 底部抽屉）、全书/跨卷 CJK 全文搜索（自动剥离 `<ruby>` 匹配）与高亮跳转。

## 环境要求

- [Deno 2](https://deno.com/)（推荐 `>= 2.9`）
- Linux systemd（可选，用于安装后台常驻服务）

## 快速开始

```bash
git clone https://github.com/LaneSun/novel-local.git
cd novel-local

# 1. 配置应用设置（默认读取应用本体目录下的 config.toml）
cp config.example.toml config.toml
# 编辑 config.toml，设置 [storage].data_root（例如 "/data/NovelStore"）与端口等

# 2. 配置 Novelia 账号凭据（如仅使用本地导入可跳过）
cp .env.example .env
# 编辑 .env 填入 NOVEL_USER_ID 与 NOVEL_USER_PASS

# 3. 构建前端生产包并启动单进程服务器
deno task build
deno task start
```

启动后在浏览器访问 `http://localhost:8787`（局域网设备访问 `http://<主机IP>:8787`）。

## 配置说明（`config.toml`）

应用默认从本体目录读取 **`config.toml`**（也可通过命令行 `--config <path>` 或环境变量 `NOVEL_CONFIG=<path>` 指定其他路径）。在网页「设置」与阅读器中修改同步计划、界面默认值与阅读偏好时，会自动原子写回 `config.toml` 并完整保留 `[server]`、`[storage]`、`[auth]` 段。

配置优先级（从高到低）：

1. 环境变量覆盖：`NOVEL_HOST`、`NOVEL_PORT`、`NOVEL_DATA_ROOT`、`NOVEL_CACHE_DIR`、`NOVEL_RUNTIME_DIR`、`NOVEL_WEB_DIST_DIR`、`NOVEL_ENV_FILE`
2. `config.toml`（相对路径均基于 `config.toml` 所在目录解析）
3. 内置默认值（监听 `0.0.0.0:8787`，数据目录 `./NovelStore`）

完整字段示例见 [config.example.toml](config.example.toml)。

## 存储结构与跨设备迁移

书库本体（`storage.data_root`）目录布局如下：

```text
<data_root>/
├── store.json                 # 书库标识与格式版本
├── web/<provider>/<novelId>/  # Web 小说 meta.json + chapters/pack-NNNN.jsonl
├── wenku/<wenkuId>/           # 文库 meta.json + volumes/<volKey>.{epub|jsonl,meta.json}
├── local/<ulid>/              # 本地导入 meta.json + original.{epub|txt} + chapters.jsonl
├── fonts/                     # 用户自定义阅读字体 (.woff2 / .woff / .ttf / .otf)
├── state/                     # 本地标签 folders.json、阅读进度 progress/*.json、同步历史
└── .cache/                    # 纯派生缓存（library.db / search.db / thumbs/），可随时删除重建
```

迁移到其他设备时，只需同步 `<data_root>`（可排除 `.cache/` 与 `.tmp/`），在新机器配置好 `config.toml` 与 `.env` 后启动即可自动重建全部元数据与搜索索引。

## 安装为 systemd 后台服务

项目提供支持**用户级（`--user`）**与**系统级（`--system`）**的统一安装脚本 `scripts/install-service.sh`：

```bash
# 用户级服务（无需 sudo，安装至 ~/.config/systemd/user/novel-local.service）
./scripts/install-service.sh --user install
./scripts/install-service.sh --user status
./scripts/install-service.sh --user logs
./scripts/install-service.sh --user restart
./scripts/install-service.sh --user uninstall

# 或使用 deno task 快捷命令
deno task service:install:user
deno task service:status:user
deno task service:uninstall:user

# 系统级服务（安装至 /etc/systemd/system/novel-local.service，内置 systemd 沙箱权限限制）
sudo ./scripts/install-service.sh --system install --run-user <用户名>
sudo ./scripts/install-service.sh --system status
sudo ./scripts/install-service.sh --system uninstall
```

常用参数：`--config <path>`、`--data-root <path>`、`--host <addr>`、`--port <port>`、`--deno <path>`、`--rebuild`、`--dry-run`（查看完整帮助：`./scripts/install-service.sh --help`）。

> **提示**：若希望用户级服务在退出 SSH/桌面会话后继续运行，可执行 `sudo loginctl enable-linger "$USER"`。

## 阅读器快捷键

| 按键 | 功能 |
| --- | --- |
| `←` / `→` / `H` / `L` / `Space` / `Shift+Space` | 翻页 |
| `[` / `]` | 上一章 / 下一章 |
| `1` / `2` / `3` / `4` | 切换译文预设（仅中文 / 中+日 / 双译 / 仅日文） |
| `T` | 打开/关闭目录抽屉 |
| `F` 或 `/` | 打开书内搜索 |
| `S` | 打开/关闭阅读设置抽屉 |
| `Esc` | 关闭抽屉 / 清除搜索高亮 / 隐藏顶底栏 |

## 开发与测试

```bash
deno task dev       # 并行启动 Deno 后端 (--watch, :8787) 与 Vite 热重载前端 (:5173)
deno task check     # 运行后端 deno check 与前端 TypeScript 类型检查
deno task test      # 运行全部单元测试与集成测试
deno task build     # 构建前端生产静态包至 dist/web/
```

## 开源协议与致谢

- 本项目主体代码采用 **BSD Zero Clause License (0BSD)** 开源，详见 [LICENSE](LICENSE)。
- 内置的电子书渲染引擎 [`foliate-js`](https://github.com/johnfactotum/foliate-js)（位于 `web/vendor/foliate-js/`）遵循其原有的 MIT 许可协议，详见 [web/vendor/foliate-js/LICENSE](web/vendor/foliate-js/LICENSE)。
