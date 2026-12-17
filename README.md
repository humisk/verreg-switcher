# Vertex 区域快捷切换 & 429 自动重试（SillyTavern 扩展）

专为 **SillyTavern（酒馆）** Google Vertex AI 渠道打造的轻量前端扩展，支持一键切换区域、429 自动重试与主区域优先回切，以及与 `ST-Vertex-PayGo` 插件的 Flex/Standard 层级自动联动。

## ✨ 主要功能

### 1. 多入口一键切区
- 默认提供 `global`、`eu`、`us` 三个常用区域，可在扩展设置中自由增删改。
- **API 连接面板**：直接显示在 Vertex 区域输入框（`#vertexai_region`）正下方，点击即填入并自动保存。
- **魔法棒扩展菜单（🪄）**：官方标准扩展入口，不占用聊天输入框空间；可点击具体区域直达，也可点击整行循环切换。
- **迷你悬浮胶囊（可选）**：默认关闭，可在扩展设置中开启；支持手机触屏与鼠标拖动并记住位置，点击切换下一个区域。

### 2. 429 自动重试 & 主区域优先回切（可开关）
- 自动检测 Vertex AI 返回的 `429` / `RESOURCE_EXHAUSTED` / `Too Many Requests` 错误。
- 支持自定义**重试等待秒数**与**单区重试次数**，重试仍失败时自动切换区域继续尝试。
- **主区域优先回切**：开启后（默认以列表第一个区域如 `global` 为主区域），当备用区域（如 `eu`）遇到 429 时，会优先回切 `global` 试探，仍失败再切换到下一个未尝试的备用区域（如 `us`），轮完所有区域自动停止，防止死循环。
- 手动点击停止生成、发送新消息、切换聊天或手动切区时，立即取消自动重试。
- 关闭总开关即可作为纯手动快捷切区工具使用。

### 3. ST-Vertex-PayGo 服务层级自动联动（可选）
- 自动检测是否安装了 `ST-Vertex-PayGo` 插件（无需修改对方源码，零冲突）。
- 在 `global` 区域且使用配置好的模型（默认：`gemini-3.1-pro-preview`、`gemini-3.8-flash`，可自定义）时，自动将 PayGo 切换为 **Flex**。
- 切换到 `eu` / `us` 区域或其他模型时，自动切回 **Standard**，避免区域或模型不兼容报错。
- 在 `global` 下手动选择 **Priority** 时保持不变，不会覆盖。

---

## 📦 安装方式

### 在 SillyTavern 中直接安装（推荐，PC / 安卓通用）
1. 打开 SillyTavern → 点击顶部 **扩展（Extensions）** → **安装扩展（Install extension）**。
2. 粘贴本仓库地址并确认安装：
   ```text
   https://github.com/humisk/verreg-switcher
   ```
3. 安装完成后刷新页面即可使用。后续更新直接在扩展列表点击 **更新** 即可。

### 手动安装
将本仓库下载并放入 SillyTavern 的扩展目录，然后刷新网页：
- `data/default-user/extensions/verreg-switcher/`（或 `public/scripts/extensions/third-party/verreg-switcher/`）
