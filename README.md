# Vertex 区域快捷切换 & 429 自动重试（SillyTavern 扩展）

专为 SillyTavern（酒馆）Google Vertex AI 渠道打造的轻量前端扩展。

## 功能

1. **快捷切换 Vertex 区域**
   - 默认提供 `global`、`eu`、`us` 三个区域按钮，可在扩展设置中自由增删改。
   - **API 连接面板**：直接显示在 `#vertexai_region` 输入框正下方，点击即填入并保存。
   - **魔法棒扩展菜单（🪄）**：官方标准扩展入口，不占用聊天输入框空间，零冲突；可点具体区域，也可点整行循环切换。
   - **迷你悬浮胶囊（可选）**：默认关闭，在扩展设置里可打开；支持手机触屏拖动，点击切换下一个区域。

2. **429 自动重试 & 自动切区（可开关）**
   - 自动检测 Vertex AI 返回的 `429` / `RESOURCE_EXHAUSTED` / `Too Many Requests` 错误。
   - 可配置等待秒数与单区重试次数；重试仍失败时自动切换到下一个区域继续重试。
   - 轮完所有配置区域一圈后自动停止，避免死循环；手动点击停止生成或切换聊天会立即取消重试。
   - 关闭总开关即可作为纯手动快捷切区工具使用。

## 安卓端安装方式

### 方式一：通过 GitHub 仓库一键导入（推荐）
1. 在 GitHub 上新建一个公开仓库（例如 `st-vertex-region-switcher`），将本目录中的所有文件推送上去。
2. 在安卓酒馆中打开 **扩展（Extensions）→ 安装扩展（Install extension）**。
3. 粘贴你的 GitHub 仓库链接并确认安装，刷新页面即可。
4. 后续代码更新时，只需在酒馆扩展列表里点击「更新」即可。

### 方式二：纯本地导入
将本目录整体复制到酒馆的扩展目录：
- `data/default-user/extensions/vertex-region-switcher/`（或 `public/scripts/extensions/third-party/vertex-region-switcher/`）

然后重启或刷新酒馆网页即可。
