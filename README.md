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
   - 设置里勾选「替换酒馆内置生图」后，魔法棒里的内置生图按钮和 /sd
     命令都改走这个扩展（取消勾选恢复原样）。
   - 风格预设（可选，与 FreeImg 网站同一套 12 个：公众号封面、知识卡片、
     小红书封面、金句卡片、图文卡片、海报封面、手绘涂鸦、复古胶片、
     赛博朋克、水彩插画、3D 卡通、中国风国潮）：选了自动切到推荐尺寸，
     出图时在提示词后附加风格描述。
   - 魔法棒菜单里还有个「转提示词」按钮：只把内容转成提示词、不出图，
     转完弹出提示词，旁边有复制和生成图片两个按钮，点生成图片就直接
     用这个提示词出图（输入框有文字转那段文字，没文字先选内容再转；
     原始最后一条消息也按那条消息的文字转）。
3. 图会作为角色消息发进对话（与内置生图扩展同款做法）。

## 实现

- `index.js`：按钮、设置、出图全流程。底层直接调
  `https://ai.gitee.com/v1/images/generations`（z-image-turbo，每天约 100 张免费），
  与 FreeImg 网站同一接口。令牌只存酒馆 `extension_settings`，只发给 Gitee AI。
- 提炼画面分两遍（参考 GitHub 上 Quick Image Gen、Leaf prose-to-prompt、
  Conso Illustrator 的做法）：第一遍把对话蒸馏成一个静止画面瞬间，
  第二遍按固定槽位（人数、镜头、人物、场景、环境、画质收尾）格式化成
  提示词；转换调用走 `generateRaw` + 专用系统提示，不带角色扮演预设
  （`generateRaw` 不可用时退回 `generateQuietPrompt`）。图片经
  `saveBase64AsFile` 存进酒馆文件，再以 `extra.media` 消息发出。
- 替换内置生图（设置里勾选）：藏起内置的魔法棒生图按钮与消息上的生图
  按钮；用 `SlashCommandParser.addCommandObjectUnsafe` 覆盖 `imagine`
  命令（别名 sd/img/image），`/sd 文字` 按文字出图、`/sd 模式词` 按对应
  内容出图，`quiet`/`width`/`height`/`negative`/`steps` 参数仍可用；
  智能体的 `GenerateImage` 工具也一并接管（原定义先存下，取消勾选时
  恢复）。刷新页面后若仍勾选，会等内置命令出现再接管。
- 接管出图注册表（设置里勾选，需 Luker 2.9.0+）：用动态导入取平台出图
  注册表（`image-generation/registry.js`，2.8.0 没有，失败时该勾选禁用、
  其余功能照常用），把 FreeImg 后端注册进去；尺寸/步数/负向提示词/风格
  预设按本扩展设置，能力声明不支持参考图和 LoRA；取消勾选把原内置后端
  注册回去。**注意：工作台画室出图不走注册表**（优先用内置插画服务），
  仍用内置后端，这个勾选改不了画室实际出图；画室走 Gitee 用下面的
  「画室走 Gitee」勾选。
- 画室走 Gitee（设置里勾选）：把内置生图设置改成 Source=OpenAI、连接=
  自动找的 Gitee 连接（端点含 ai.gitee.com 的聊天补全连接，找不到时按
  名字 freeimg 找）、模型=z-image-turbo，并在模型下拉里补一个
  z-image-turbo 选项（内置扩展重载列表时会清掉它，本扩展用
  MutationObserver 盯着补回去），让生成前不被重置；取消勾选恢复原来的
  Source/连接/模型。生图设置本身不依赖生图面板是否打开（生成读的是设置
  值，面板只是显示），勾选后立即生效，面板显示由定时器在渲染后补齐。
  参考图和负向提示词在这条路不生效（Gitee 没有
  /images/edits，OpenAI 源也不发 negative 字段）。
- 不用斜杠命令（用户要求）；也不改内置生图扩展，luker 更新不丢。

## 待用户做的事

- 在扩展设置里填 Gitee 令牌后点一次按钮实测出图。
- 若浏览器报 CORS 之类导致直连失败，再改服务端代理方案。
