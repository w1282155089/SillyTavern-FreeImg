# FreeImg 生图（酒馆独立扩展）

位置：`public/scripts/extensions/third-party/freeimg/`（luker 内置扩展机制，刷新页面即加载）。

## 用法

1. 刷新酒馆页面 → 扩展设置里找到「FreeImg 生图」→ 填 Gitee AI 令牌
   （ai.gitee.com/serverless-api → 任意模型 → 在线体验 → API → 添加令牌）。
2. 点输入框上方魔法棒菜单里的 FreeImg 生图：
   - 输入框有文字 → 按文字出图；
   - 输入框没文字 → 先选画什么内容（你自己 / 你的脸 / 我 / 整个故事 /
     最后的信息 / 原始最后一条消息 / 背景），再让当前聊天模型提炼成
     画面提示词出图（原始最后一条消息是原文直出，不走模型提炼）。
   - 魔法棒菜单里还有个「转提示词」按钮：只把内容转成提示词、不出图，
     转完弹出提示词，带复制按钮（输入框有文字转那段文字，没文字先选
     内容再转；原始最后一条消息也按那条消息的文字转）。设置面板里也有同款按钮。
3. 图会作为角色消息发进对话（与内置生图扩展同款做法）。

## 实现

- `index.js`：按钮、设置、出图全流程。底层直接调
  `https://ai.gitee.com/v1/images/generations`（z-image-turbo，每天约 100 张免费），
  与 FreeImg 网站同一接口。令牌只存酒馆 `extension_settings`，只发给 Gitee AI。
- 提炼画面用 `generateQuietPrompt`（走当前聊天模型）；图片经
  `saveBase64AsFile` 存进酒馆文件，再以 `extra.media` 消息发出。
- 不用斜杠命令（用户要求）；也不改内置生图扩展，luker 更新不丢。

## 待用户做的事

- 在扩展设置里填 Gitee 令牌后点一次按钮实测出图。
- 若浏览器报 CORS 之类导致直连失败，再改服务端代理方案。
