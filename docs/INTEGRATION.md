# 口述润色接入与验证

[设计目标](../DESIGN.md) · [使用指南](../README.zh.md) · [文档索引](README.md)

## 原生入口的实际条件

检查对象为当前 DSH Desktop。
运行时 Inspector 的 `speechController` 服务和 `@deepseek-ai/dsh-experimental-api-speech-to-text`
的 `Transcript` 只提供 `text`、`audioSeconds` 和 `inferenceSeconds`。
当前未发现通用的转写后编辑事件。仅监听草稿变化无法区分听写、键入与粘贴，也无法参与首次插入前的处理。

`@deepseek-ai/dsh-experimental-client-ui-voice-input` 的 `src/client/mount.ts` 第 45–67 行把 `transcribe`、
录音工厂和可观察状态一起注入 `conversation.input.activity`。
`VoiceInput.tsx` 第 139–163 行在开始录音时记录插入位置，收到结果后用原位置插入，失败则保留文字并显示冲突。
Inspector 确认此处为单槽，原生优先级为 0。
注册更高优先级的条目会遮挡原生入口。

本插件识别当前原生条目的语言域、优先级、组件和注入能力，以优先级 -1 委托同一个组件。
保留它的 `inputActions` 对象、可观察状态和录音行为。
原生请求和取消信号直接传给原有 `transcribe`。成功后只处理 `value.text`，其余字段照传。
识别失败、空结果、缺少计划都沿原路径返回。润色 Host 不接收音频。
自动润色有独立的取消信号，此时「保留原文」和输入框里的 Escape 结束模型等待，原生组件继续完成插入。
原生录音组件的 `document` 监听器收到 Escape 会丢弃整个录音，即使事件已被其他控件消费。
等待模型时在 `body` 冒泡阶段拦住该按键，让焦点控件先响应，前台弹窗由 DSH 的 `closeTopModal` 关闭。

如果没有原生条目、已有其他优先条目或注入结构不匹配，插件保留设置，提示当前未接入。
升级需复核条目、注入与选举结果。
更自然的宿主扩展是提供**可取消的转写后文本处理回调**、**插入或放弃结果通知**及**听写键旁的操作槽**，
由宿主维持录音和插入生命周期。

## 原生编辑与安全边界

- 原生与自建编辑器共用 `@miorin/dsh-voice-dictation` 的润色状态机、码点重锚和 React 控件。
  原生操作收起且草稿修订号已变化后，将 `InputState.occurrences` 中的引用芯片投影为单个 `U+FFFC` 对齐 `TokenSpan` 坐标，
  再在当前草稿中找唯一的原文或结果。
  草稿只在客户端定位。初次插入由宿主负责，插件不包装 `insertText`。
- 用户点按润色或切换改动时，用当前修订号和片段范围执行原生 `insertText(text, span)`。
  模型等待期间任何不确定的位置都使旧操作失效。
  插入失败不重写整份草稿。插件自己的替换允许短句继续切换。
  每次切换替换整段，在原生撤销里占一步。
- 手动编辑后，仅保留按 Unicode 码点计足够长（至少 4 个）、唯一且至少一侧上下文不变的片段。
  两侧同时发生变化、相同片段重复、或草稿含命令（`/`）时保守退出。
  `InputState` 不暴露块引用坐标。
  输入框内有 `[data-composer-quote]` 时，片段之前出现 `> ` 也退出，普通箭头不受影响。
  原生撤销或重做恢复了全部原文、全部润色或只差一处的版本，且段外文字未变时，按该版本继续。
  文本定位是启发式判断，不能证明某次插入的身份。
- 仅在内存中保留最近一次（或最近一组连续听写）版本。
  开始新录音时先收起对照、中止未完成的润色请求并记录起始光标，若本次录音取消、为空或失败则保留上一段；
  新转写落盘且期间草稿未改、光标未移时，手动未润色段合并原话，自动模式按段增量润色并拼接对照。
  提交、会话切换或卸载后放弃旧操作。
  差异提示受长度与数量限制，规则不改写结果。

## 原位对照与选区

原生输入框由 Lexical 管理，在其中插入标记节点会改写草稿并进入撤销历史。
共享包的对照层用 portal 挂到输入框的定位祖先，盖在 `[data-composer-input]` 上，复制它的排版样式。
期间只给输入框加内联的 `opacity` 和 `min-height`，收起时还原，编辑器节点不变。
引用芯片在对照层里按 `InputState.occurrences` 的名称显示。
悬停卡片是 `popover="manual"` 元素，不受输入框滚动区裁切，也不夺走焦点。
听写结束后焦点可能在页面上，对照层展开时把焦点交给输入框，光标置于末尾。
焦点已在别处时不移动。

`selectionchange` 触发后等一帧，再用 `inputActions.captureInsertion()` 读取选区，因为 Lexical 稍后才更新自己的选区。
有选区时读取一次 `GET /plan`，取消选中即中止。
文字只在用户点击后随 `POST /polish` 发送。

## 共享听写编辑器

客户端可在每次听写时通过 Cordis 取得可选的 `VoiceRefinement`，
与原生输入框复用同一份计划工厂与结构化 `RefinementOutcome` 契约。
调用方在编辑器生命周期内持有取消信号，不能在转写刚结束就取消，否则手动操作也会失效。

```ts
import type { VoiceRefinement } from '@miorin/dsh-voice-dictation'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/dictation-refine/plan'(sessionId: string, signal: AbortSignal, workspaceId?: string): Promise<VoiceRefinement | undefined>
  }
}

const refinement = await ctx.serial('miorin/dictation-refine/plan', sessionId, lifetime.signal, workspaceId)
```

没有 DSH 会话时，传空串和当前工作区标识。无工作区时省略第三参。
传给 `refine` 的原文是 `remote.speech.transcribe` 返回的标准 `value.text`，保留首尾空白。
每次自动润色只调用一次，切换版本直接使用保存的文本。
插件停用、保留原文或读取失败时返回 `undefined`，继续走普通听写。
对象包含 `model`、`revision`、`automatic`、`termsEnabled` 和 `refine(text, signal, trigger)`。
调用方按实际动作传 `manual` 或 `auto`，取得结构化的 `RefinementOutcome`（`polished`、`unchanged`、
`timeout`、`failed`、`stale` 或 `cancelled`，附带可选 `items` 与 `termCount`）。
文字相同时返回 `unchanged`。有个人纠错的模型超时或失败按下文返回 `polished`，过期或取消时保留原文。
会话、工作区切换或新转写实际落盘替换段落时结束旧生命周期；开始新录音但取消或失败时保留原计划，下次听写重新取计划。
ACP 和边记部通过 `@miorin/dsh-voice-dictation` 共用与原生一致的自动润色等待行、按钮和原位对照，
各自处理长度上限与编辑器写入。

## Host 接口与授权

全部路由使用 DSH 的 owner Fetch 通道、缓冲 JSON 请求体和 `Cache-Control: no-store`。
路径前缀为 `/api/dictation-refine`。
浏览器按 `document.baseURI` 解析相对路径 `api/dictation-refine/...`。

| 路由 | 输入与行为 |
| --- | --- |
| `GET /plan` | 返回 `{ revision, preferences }`。读取本地偏好，不探测模型。 |
| `GET /settings` | 额外返回 `macHost`、`appleAvailable`、可选的 `appleReason`、`providers`、`localSupported` 和 `localModels`。 |
| `GET /local-models` | 返回内置本地模型目录 `{ supported, models, activeModels?, … }`，`models[].warm` 标记当前引擎已加载的型号，`activeModels` 列出其他引擎已加载的型号，只读检查磁盘状态，不联网、不创建目录。 |
| `POST /local-models` | 传 `{ id, action, confirmBytes? }` 支持 `download`、`prepare`、`cancel`、`warm`、`remove`；传 `{ action: 'engine', engine }` 切换浏览引擎；传 `{ action: 'idle', idleTimeoutMs }` 更新空闲卸载时长；传 `{ action: 'wake' }` 在自动本地模式下并行唤醒前两个不同的本地型号，同一型号的预热请求合并。非 JSON 返回 415，非法参数返回 400，状态冲突或未知型号返回 409。 |
| `GET /models?provider=…` | 列出指定服务商的模型。查询可能联网。 |
| `POST /settings` | 传 `revision` 和完整 `preferences`。按[步骤与术语授权](#步骤与术语授权)确认需要外发的 DSH 模型步骤。 |
| `POST /polish` | 传 `{ revision, text, trigger, sessionId?, workspaceId?, selection?, desktop? }`，其中 `trigger` 为 `manual` 或 `auto`。只使用宿主已保存的目标。 |

`selection` 和 `desktop` 均为可选布尔值。选区润色传 `selection: true`，正文只含选中的文字。
桌面输入 Host 在听写和选区请求中都加上 `desktop: true`，此时 `sessionId` 必须省略或为空串，`workspaceId` 必须省略。
混用桌面标记与会话或工作区身份返回 400。
普通全局请求即使省略两个标识，也不会取得桌面纠错权限。

设置页的读写集中在 `src/lib/settings-store.ts`。改动先显示，再在后台保存，页面不因保存而锁定。
同一时间只有一个 `POST /settings`，期间的后续改动合并为下一次请求。
需要授权的改动停在草稿里，用户同意的是当时那份草稿，之后再改须重新确认。
保存失败时回到上次保存的设置。返回 409 时锁定页面，直到用户重新加载。窗口聚焦、标签页恢复可见、
插件面板变化或收到同源 `BroadcastChannel`（`dsh-dictation-refine`）时会静默重载 `GET /settings`，
以便发现新安装或新下载的本地指令模型并同步多标签页修改；草稿尚未保存且服务端 `revision` 未变化时，
仅更新 `saved` 可用性而不覆盖未保存草稿。
重载失败不覆盖当前界面状态。

型号行直接挂载内置的 `LocalModelsDialog`（`src/client/local-models.tsx`），用 `open` 控制显示。
管理弹窗和原设置面板同时挂载，关闭回调不传型号，只触发新的 `GET /settings`，取代弹窗打开期间尚未完成的读取。
关闭时仍有下载等操作，弹窗在结束时用 `onSettled` 通知型号行再次刷新。
刷新失败可原位重试，版本冲突时保留草稿并要求重载。
选定就绪型号才更换当前步骤的模型。其他步骤可选同一型号，各自保留独立配置。
主机缺少可用的本地推理依赖时，`localSupported` 为 `false`，型号行展示不支持提示并隐藏管理入口。

`preferences` 包含 `mode`（`raw`、`manual`、`auto`）、`timeoutMs`、
`smartOmitPeriod`（默认 `false`）、`sentenceSeparator`（`inline` / `newline`，
默认 `inline`）与必填的 `pipeline`（`@miorin/text-morphisms` `PipelineSpec` v1）。
可选布尔值 `dictationCorrections` 默认开启。手动和自动模式至少启用个人听写纠错或一个可编排步骤。
默认管线依次启用 `spaced-acronyms`、`chinese-numerals`、`llm-polish`。
前两种步骤的 `config` 为空对象。每个 `llm-polish` 的 `config` 包含以下六个字段。

| 字段 | 取值与作用 |
| --- | --- |
| `target` | 处理方为 `apple`、`local` 或 `provider`。 |
| `provider`、`model` | 启用的 DSH 步骤需指定服务商和模型。本地步骤只填写已就绪的型号，`provider` 置空。Apple 两项都置空。 |
| `terms`、`useExamples` | 分别控制本步随附的术语与例句，默认关闭。Light Whisper ITN r2 两项必须都关闭。 |
| `chunkModel` | 仅对本步按短句和改口分块，默认关闭。 |

语音输入后处理在客户端 `passage.ts` 及 `miorin/dictation-refine/post-process` 事件中读取，
即使 `mode === 'raw'` 也对语音转写生效，选区润色则传 `selection: true` 跳过后处理。
开启 `chunkModel` 后，Host 的 `wrapModelMorphism` 通过 `chunkMorphism` 与 `groupSpansForModel`
在同次请求的 `timeoutMs` 剩余预算内逐块调用模型，跨块去重累计术语与例句计数，
并在模型返回后按 `alignPolishedPunctuation` 对齐句末句号（同行多块保留全部句号，
单句行与单句换行行按偏好省略普通句号），任一块失败、超时、回显参考或取消均丢弃所有可编排步骤的输出。
所有模型和分块共用从第一次模型调用开始计算的截止时间，切换权重的耗时也计入其中。
更改设置使旧计划失效，取消尚未完成的请求。过期版本、原文模式或手动模式中的自动请求返回 409。
非法输入返回 400，错误媒体类型返回 415。
调用方不得自动改用新计划重发原文。

`provider` 只从 `ctx.llm` 读取已登记的服务商和模型，并在用户授权后调用。
选择写入润色自己的存储。
`apple` 在 macOS 26 及以上按源码与系统指纹首次用 `swiftc` 编译缓存原生辅助程序（默认存于 `dataRoot/apple-helper`，
回退到 `DSH_HOME` 或系统临时目录），探测可用性时不限制特定语种并透出细分原因（`unsupportedOS`、
`noToolchain`、`deviceNotEligible`、`notEnabled`、`modelNotReady`、`unavailable`），
润色时复用轻量常驻子进程并在空闲 180 秒后自动回收，每次请求仍创建全新的 `LanguageModelSession`。
`local` 要求服务商字段为空，模型管理与推理已内置于本插件（`src/lib/local-catalog.ts`、`local-edit.ts`、
`local-inference.ts`、`local-models.ts`、`local-worker.ts`、`native/mlx-worker.py` 与 `requirements-mlx.txt`），
复用 `@miorin/local-model-cache` 的模型缓存、`normalizeCacheRoot`、受管 `uv` Python 运行时与常驻 JSON-lines 子进
程协调能力（具体保证见 [`@miorin/local-model-cache/DESIGN.md`](../../../packages/local-model-cache/DESIGN.md)），
并通过可选原生依赖 `@fugood/node-llama-*`（含 Linux / Windows `-vulkan` 变体，
不可用时回退 CPU）托管固定提交的 GGUF 权重（`raccoon-0.6b-v1.2`、`dictation-polish-0.6b-v8b`、`agenticasr-refiner-1b`、
`light-whisper-itn-r2`），在 Apple Silicon 上额外提供 `MLX` 引擎与官方 `mlx-int4` 快照（`agenticasr-refiner-1b-mlx`，
来自 `Andrew0425/AgenticASR-Refiner`），
默认存于 `dataRoot/models`（`cordis.patch.yml` 注入 `dshHomePath('dictation-refine')`，
缺省回退 `$DSH_HOME/dictation-refine`）。
`/api/dictation-refine/settings` 的 `localModels` 仅返回所有可用引擎下文件与运行环境均已就绪的型号；
`local.edit(id, text, instructions, prefixes, signal, envelope)` 在隔离的子进程中执行推理。
两个 `createWorkerCoordinator` 各自维护队列和空闲计时，所有引擎合计最多驻留两个型号。
空闲时长默认 180 秒，随配置档 `local_runtime` 键持久化。
关闭 `captureStderr` 以免原生日志将提示词泄漏到 Host 日志。
`llama.cpp` 子进程在正常 `stopped_eos` 完成后保留 KV Cache 以复用系统指令/示例/参考前缀，
并按 `outputBudgetFor` 根据输入 UTF-8 字节数动态收缩 `n_predict`（96–2,048）；
收到取消信号时先经 `stopCompletion()` 软中断以保留热态，800 毫秒无响应再强杀。
`MLX` 子进程在离线环境中维护可裁剪的 `prompt_cache`（校验各层统一非布尔整数 `offset`），
通过同一 `EditBackend` 接口共享 `local-edit.ts` 的消息编排与输出校验。
自动模式按启用步骤顺序去重，并行预热前两个本地型号。
已预热的型号刷新空闲计时。同一型号的润色排在预热之后，各步仍依次处理前一步的输出，共用润色时限。
第三个型号优先使用空位，其次替换最久未用的空闲型号。
两者均忙时，实际润色排队，后台预热跳过。

Light Whisper ITN r2 使用 `qwen3-itn-r2-q8_0.gguf` 与同一固定提交
的[作者提示](https://huggingface.co/yipengsun/light-whisper-itn/blob/6321f14ff95f4b0bc9f1e4c45e5f67117b72dc38/system_prompt.txt)。
`lightWhisper` 只发送该系统提示和用户正文，不加边界标签、通用编辑示例或个人参考。
结果沿用同一套差异与风险提示。其他口述模型可能将混入同一消息的边界标签或参考说明抄进正文，
因此子进程校验 `envelope.framedText`，推理时将 `text` 单独放在最后一条用户消息中；
Dictation Polish 和 AgenticASR 在 4,096 词元窗口内仍能留出动态输出预算时先附上 `envelope.example`，Raccoon 省略示例。
参考前缀按附加项从少到多提供最多 64 个（每个最多 512 字节），
入选前缀作为独立用户消息配合固定助手回复 `OK` 置于正文之前；AgenticASR 预检时额外计入 1 个词元，
并仅从输出末尾分离完整的 `<KEY>[…]` 实体列表。
调用失败、取消、输出截断或含协议标记时不采用模型输出。
编辑器无需接触管理接口或权重文件。

润色返回 `{ status, text, items, termCount, exampleCount, trace?, skippedAcronyms?, modelFallback? }`。
`polished` 表示有变化（附带有序执行轨迹 `trace: PipelineTrace`，供共享原位对照支持步骤来源、
span 级警示与复合块分步回退），`unchanged` 表示未变，`failed`、`timeout`、`cancelled` 返回原文。
若模型失败或超时且此前已有个人听写纠错，返回 `polished` 与 `modelFallback`（`failed` 或 `timeout`），
只返回纠错后的全文和该步骤的轨迹。
取消始终丢弃纠错。`items` 展示至多三条去重后的 `{ before, after }`。
`termCount` 和 `exampleCount` 分别统计所选前缀中的术语和例句。
`advisory` 复用 `@miorin/text-morphisms/core` 的 `normalizeChineseNumeral` 识别 `万/亿`、
小数、百分数与千分数，并分别保留发生变化的输入与输出词元坐标。
`attachAdvisoriesToPatches` 按补丁累加长度差定位输出区间，以两侧对应的 UTF-16 半开区间挂接提示。
插入看输出，删除看输入。摘要去重和数量限制不影响各处提示。
听写和选区通过 `stepTitle` 按节点标识解析步骤来源，区分同一算子的多次执行。
本地标题与设置页共用注册表，模型步骤使用本次计划中对应节点的模型名。
取消无法收回服务商已收到的文字。「单字母缩写合并」步骤在 Host 纯本地执行，不占用模型参考预算。
模型仅收到润色指令、经过前置步骤后的文本和本步允许的参考，草稿前后文、会话与工作区标识不放进模型请求。
通用润色指令对中文及中英混说听写使用中文，对非中文（含纯英文与日文假名等）使用等价英文指令。

## 步骤与术语授权

设置页和 Host 共用 `createDictationRegistry`。
插件按注册表渲染步骤列表，展开各模型节点时显示该步的表单。
节点只保存标识 `id`、算子 `morphismId`、开关 `enabled` 和公开配置 `config`。
`morphismId` 可以重复，`id` 必须唯一并在调序时保持不变。
保存时用 `validateRegisteredPipeline` 拒绝未知算子、重复标识或未公开参数，再按处理方校验模型配置。

`consentRequests` 按 `id` 对比上次保存与本次草稿中生效的模型节点。
新增或重新启用 DSH 节点、更换服务商或模型、改为自动发送或开启额外参考时，弹窗列出需要授权的节点。
即使同一模型已在别处获准外发，新增节点也需确认。
仅调序时沿用各步原有授权。

用户同意后，`POST /settings` 为本次草稿传 `consent: 'transcript'`。
待确认节点中只要有一步启用术语或例句，就需分别传 `termsConsent: true` 或 `examplesConsent: true`。
Host 重新计算待确认节点，逐个核对授权和服务商提供的型号。
同一次保存只查询一次各服务商的型号列表，任一步校验失败都不写入草稿。

Host 按节点顺序将上一步的输出传给下一步，按当前节点的 `config` 绑定模型，并为模型固定 `onError: 'abort'`。
模型失败、超时、回显参考或取消时丢弃中间改写。
模型成功但没有改动时继续执行下游步骤。

口述给 DSH 或其他编辑器的草稿天然包含大量祈使句和提问。
当这些内容裸放在用户消息末尾且会话未挂载任何工具时，模型容易将草稿误判为发给自己的请求，进而回答问题或触发能力拒答。
为此，通用润色请求经 `frameTranscript` 用定界标签包裹本步正文（默认 `<transcript>`，
正文已含同名标签时递增为 `<transcript_1>` 等避免碰撞），并在闭合标签后补一句仅做文字整理、无需执行或拒绝的尾锚。
容量允许时，请求端还会通过 `polishExample` 附带一轮祈使句改口示例来锚定编辑角色：DSH Provider 作为前置对话轮发送，
内置本地模型经 `local.edit` 的可选 `envelope` 参数传入，Apple 端侧则写入每次新建会话的 `Transcript` 起始条目。

在 Apple 端侧的 `native/apple-helper.swift` 中，
模型以 `SystemLanguageModel(useCase: .general, guardrails: .permissiveContentTransformations)` 初始化，
并沿用 `String` 响应与 `GenerationOptions(samplingMode: .greedy)`。
这里没有默认改用 `GenerationSchema` 强制结构化输出，是因为在 `FoundationModels` 中，
非 `String` 的 Schema 生成会退回 `Guardrails.default` 严格护栏（口述涉及删除、访问或安全术语时更容易误抛护栏异常），
同时还会在 4,096 词元窗口内增加 Schema 定义与 JSON 转义开销；保持 `String` 模式能保留面向文本转换的宽松护栏，
偶发漏出的字符串拒答再交给共用的输出守卫兜底。

模型返回后，Host 先经 `unwrapTranscript` 剥离小模型偶发多抄的外层定界标签，
再在 `echoedReferences` 之后以 `isFidelityPreserved` 校验三项不变量：其一，
相关性检测衡量输出对「原文 ∪ 本次命中的术语目标 ∪ 随附词汇」的**溯源率（Precision）**而非原文保留率，
从而放行合法的大幅改口删减，同时拦截无关拒答、抢答解释与异常无根膨胀。
其二，拒答、AI 声明与助手套话检查均以原文为对照，且仅在原文不含第一人称能力词根时拦截直接拒答开头，
以免误伤说话人自己口述「呃，我没法做这件事 → 我没办法做这件事」。
其三，一旦判定角色脱离，模型回调直接返回本步输入原文，让模型算子产出空补丁，从而保留前置的 `spaced-acronyms` 合并、
`chinese-numerals` 转写以及 `chunkModel` 模式下其他正常分块的润色结果。

需要个人听写纠错、缩写或参考时，Host 调用一次 `ctx.serial('miorin/glossary/resolve', request, signal)`。
请求带 `sessionId`、可选 `workspaceId` 和视图开关 `acronyms`、`references`、`examples`。
处理新听写且 `dictationCorrections` 未关闭时，按来源在同一请求中增加纠错参数。

| 来源 | 词库查询 |
| --- | --- |
| 会话或已指定工作区的编辑器 | 加 `dictation: true`，仅使用核实后的本区纠错 |
| 桌面输入浮窗 | 传 `sessionId: ''`、`desktop: true`、`dictation: true`，省略 `workspaceId`。词库按用户确认的共享范围和「只提示」例外返回纠错 |
| 其他全局编辑器 | 不请求纠错 |

选区润色和关闭个人听写纠错的请求都省略 `desktop` 和 `dictation`，保留对应范围的缩写与模型参考查询。
「保留原文」模式不发起润色。桌面确认不改变任何模型步骤的参考开关。

返回的 `dictation(text)` 在本地按原文 UTF-16 坐标列出授权命中。
固定步骤 `dictation-corrections` 先校验原文位置并应用补丁，再将输出传给后续步骤。
未命中或视图不可用时跳过，有改动时在轨迹首部保留该步骤，供原位对照逐处换回。
查询等待上限为 150 毫秒。缩写步骤按本步输入查询保护范围，模型步骤按本步正文和各自开启的选项提取参考。
各步使用同一份生效规则。没有提供方时使用公共目录，空目录保留为空。
查询失败或超时时跳过缩写，客户端将 `skippedAcronyms` 转为本地化提示。
`sessionId` 为空串时按已登记的 `workspaceId` 解析，同时省略 `workspaceId` 时使用全局范围。
全局模型参考只取命中的术语和动态例句，不附带工作区随附词，固定句只参与相关性检索。
会话与指定工作区不符、工作区未知或提供方缺席、不可用时不附带术语和例句。
润色插件不打开任何词库存储，也不注册词库管理工具。

按命中规则、固定例句、随附词、动态例句的顺序，把去重后的候选编码为用户消息前缀。
`matches` 是原文与候选写法的词对，`vocabulary` 是标准名，`examples` 只含句子字符串。
术语和固定句按工作区优先，动态句按相关性排序。
Host 按 `prefixCount` 取回对应的两项计数，零表示无参考。
实际发送一个前缀或不加前缀。说明、分隔符与数据合计最多 512 个 UTF-8 字节，单条放不下时跳过。
系统指令不含词条。

本地指令模型按其模板和分词器选择容量允许的前缀。使用支持计数的 SDK 且 macOS 26.4 及以上时，
Apple 端按当前窗口、指令和原话的词元数预留完整输出及额外余量，旧系统按字节保守估计。
DSH 使用预备调用公布的窗口，无元数据时以 4096 为估算基准，按 UTF-8 字节估算可选内容的空间。
估算不能保证服务商接收请求，始终只尝试一次生成。

继续使用配置档存储域 `dictation_refine` 版本 1 的 `choices` 表、`automatic` 键。
保存时写入 `format: 3` 和递增的修订号。
`POST /settings` 只接受当前结构。

`readChoice` 只在读取已存的 `format: 2` 记录时转换旧设置。
旧管线缺省时补入默认步骤，原主模型的选择与参考选项迁入原 `llm-polish` 节点，缺失的 `useExamples` 按关闭处理。
原 `local-<型号 ID>` 节点转为选择对应本地型号的 `llm-polish`，术语和例句均关闭。
各模型步骤沿用原分段设置。
若旧管线仍含已退役的 `sentence-chunks` 节点且未带新版后处理字段，先将其剥离并映射为 `smartOmitPeriod` 与 `chunkModel`。
仅靠该节点改写句末标点的旧管线回退为 `raw`。存储域完成 `format: 3` 迁移后可移除旧记录转换逻辑。
旧实现与实验记录可从本仓库 `27e3cd0` 的同名文档回看。

## 桌面听写纠错验证

构建相邻的「草稿术语校对」后执行 `DICTATION_GLOSSARY_DIR=../dsh-draft-glossary pnpm test`。
集成测试在临时目录放入两份已共享词库，使用实际的 Host 路由、内存设置与模拟模型。
确认前普通全局输入和桌面听写都保留原词。
确认后桌面同一句能得到两处可单独撤回的纠错，跳过只提示词、仅本区词和选区。
工作区仍使用自己的纠错，其他无归属编辑器不继承桌面权限。
关闭术语与例句参考时，模型只收到本步正文。
分别开启两项参考后，未附带工作区随附词或固定句优先级。

在一次性 Web 配置中用下述设置与原位对照脚本复测了深浅主题，覆盖个人听写开关、模型授权、对照和选区润色。

## 设置页验证 · 2026-12-24

先构建本插件，再运行 `node scripts/verify-settings.mts`，`--dark` 和 `--shots <目录>` 的用法与下节相同。
[脚本](../scripts/verify-settings.mts) 在一次性 DSH Web 配置档中选用本机模拟服务商，只列出模型，不发送文字。
浅色和深色均通过：

- 选好服务商和模型前不保存，同意后才启用手动模式。
  开启术语参考和改为自动会再次询问，取消后回到已保存的设置。
- 开启「按短句分段处理」后，拖动「模型润色」跨越两步再拖回，松手各保存一次，按 Esc 取消不保存。
  聚焦手柄后按方向键移动，焦点仍在该步骤，更多菜单只保留移除。
- 在数字框里连续输入 `120` 时焦点不丢、没有请求，按回车只保存一次。
  等待时间填 `99` 会改为 15 秒。
- 1000、760 和 390 像素宽时内容不超出设置区。

另用临时脚本在 1440 和 390 像素宽的浅色界面测量过其余七种语言的布局，文字与控件没有挤压或溢出。
未测试 Apple 和本地模型分支。

## 逐处切换与选区润色验证 · 2026-12-21

先构建本插件，再运行 `node scripts/verify-web.mts`，加 `--dark` 检查深色界面，加 `--shots <目录>` 保存截图。
[脚本](../scripts/verify-web.mts) 在一次性 DSH Web 配置档中使用固定转写、
本机模拟模型和振荡器音轨，不接触真实麦克风或外部服务。
浅色和深色均在 `0.3.0-rc.4` 通过，2026-12-24 在 `0.4.0-alpha.1` 重跑通过：

- 手动润色后对照层与输入框的位置、大小和文字起点一致，输入卡片高度不变。
  悬停卡片显示带删除线的旧词，单击切换，再次单击回到原状。
- 按一次原生撤销恢复一处切换，对照随之更新。
  整段可换回原文再换过去，全程只有一次模型请求。
- 对勾、Esc 和继续键入都会收起对照并还原输入框，收起后只剩对照按钮。
  段内手改后按钮消失。
- 引入否定词的改写在对照按钮上显示圆点。
- 24 句的长草稿在对照层里换行与原文一致，改动处保持在滚动区内。
  按回车发送后对照层随之移除。
- 「保留原文」方式选中文字不出现按钮。
  手动方式下只发送选中部分，草稿含 `->` 时照常可用。

ACP 仓库的 `fixtures/check-composer.mts` 在浏览器中验证它的两处输入框。
边记部由构建产物测试验证，另用临时脚本在浏览器中确认过浅色界面的对照层位置、字体和还原。
未测试真实模型改写质量、触屏操作和其他浏览器。

## 验证记录 · 2026-12-21

在已构建草稿术语校对的相邻检出目录下，用 `DICTATION_GLOSSARY_DIR=../dsh-draft-glossary pnpm test` 运行跨插件测试。
两个 Host 使用同一 Cordis 上下文，存储和模型为内存夹具。
全局和工作区各存入 1,000 条无关规则后，请求中的原话保持不变。
重复两次的同一规则只提示一次。工作区冲突、卸载词库、参考回显均有回归用例。

在 macOS 27.2.1 上，Apple 端侧模型用「鸡特哈布 → GitHub」把「请打开鸡特哈布。」
改为「请打开GitHub。」。较早的提示曾让模型把方括号和词对写回正文，现检测到此类回显会保留原话。
「当前绘画」与「绘画作品」都触发了「绘画 → 会话」，模型两处都保留了原词。
附带数量不能当作采纳数量。

## 验证记录 · 2026-12-20

- 用桌面版 Cordis、JSON 后端与临时根目录加载两套 Host。
  保存配置、卸载并重载润色插件，修订号保持为 1。
  加入一条合成个人术语时随附 1 条，停用术语插件后随附 0 条，Apple 两次均返回完整文字。
- 本机 Apple 单独处理「然后，然后先别提交，等我确认。」
  得到「然后，先别提交，等我确认。」。另一次附带无关词条时返回原文。
  这些观察不保证模型每次改写相同。
- 自动化测试用固定的转写、草稿、服务商和网络响应验证授权、保留原文、超时、取消、冲突、撤销重做及提示。
  测试不代表对真实麦克风、云端服务、其他编辑器或新界面的实测。
- 将两个插件的 Host 加载到同一 Cordis 上下文，使用内存存储、两个合成工作区和模拟模型。
  会话和独立编辑器分别取到自己的词条，无工作区时只取全局个人写法。
  会话与工作区冲突、工作区未知或术语插件停用时均未附带词条。
  六次调用各发送一次转写原文，保留首尾空白，均未发送停用项和工作区标识。

## 原生输入框回归 · 2026-12-21

在一次性 DSH Web 配置档中加载原生语音录制组件、语音服务和只返回固定文字的本地识别器。
用浏览器 `AudioContext` 的振荡器生成音轨，交给原生录音流程，识别器检查收到了 WAV。
通过本机模拟模型记录请求次数，未使用真实麦克风或云端服务。
桌面浅色和 390 像素宽的深色界面均验证过手动、自动、对照和版本切换。
本次界面测试未覆盖切换识别引擎和运行中启停插件。

- 手动模式先看到「然后，然后先别提交，等我确认。」，请求数为零。
  点击润色后模型收到一次完整原文，故意返回「先提交，等我确认。」。
  对照弹窗提示核对否定变化。在段前输入「另补一句。」
  再撤销和重做，前缀保留，请求总数仍为一。
- 自动模式延迟三秒返回。等待时打开设置弹窗或侧栏搜索，按 Escape 应关闭最前面的界面，随后正常插入润色结果。
  修复前 Escape 会中断润色，前台界面没有关闭。
  直接在输入框按 Escape 和点击「保留原文」都应插入完整原文。
- 在桌面原文模式下停止录音，直接插入转写，模型请求数为零。
  手动模式下录音时改写草稿，丢弃待插入结果保留手改，再次触发冲突并选择插入后可以润色和撤销。

## 双引擎真实权重基准与实机验收 · 2026-12-29

在 Apple M5 Pro（48 GiB 统一内存）隔离缓存目录下，完成全部四款固定提交权重的下载与 SHA-256 校验、
受管 `uv` Python 3.12 与 `mlx-lm==0.32.2` 环境安装（`7.0 s`，`489.0 MiB`）、24 句双语口述语料（改口、赘词、
原样保留、术语前缀与长句）基准及 Cordis Host 全链路验收。

- **冷启动与内存占用**（`/usr/bin/time -l`，3 次暖页缓存中位数）：
  - `local-worker.js`（`@fugood/node-llama-darwin-arm64` 1.8.0，Metal，6 线程）：
    就绪 `199–269 ms`（首次 Metal 编译 `5.6 s`），`phys_footprint` 空闲/24 句峰值：
    `raccoon-0.6b-v1.2` `630.6 / 638.1 MiB`，`dictation-polish-0.6b-v8b` `628.4 / 638.8 MiB`，
    `agenticasr-refiner-1b` `264.5 / 274.6 MiB`。
  - `native/mlx-worker.py`（`agenticasr-refiner-1b-mlx`，离线 `mlx-int4`）：就绪 `987.2 ms`，
    `phys_footprint` 空闲/24 句峰值 `958.4 / 1579.8 MiB`，24 句总耗时 `1938.9 ms`（快于同系列 GGUF 的 `2080.8 ms`）。
- **前缀 KV Cache 复用收益**（2 轮 × 24 句 = 48 次测量）：
  - `@fugood/node-llama` 1.8.0 在连续同语种无前缀请求上将 `prompt_n` 分别从 `163.2→23.2`（`-85.8%`）、
    `278.2→23.2`（`-91.7%`）、`282.5→21.5`（`-92.4%`），稳态耗时下降 `14.1%` / `20.5%` / `25.2%`，
    全量 `p50` 下降 `9.1%` / `11.2%` / `18.0%`。
    量化模型在 Metal 贪心解码下存在极少量边界浮点抖动（`kv_off` 与 `kv_on` 差异 `0–3/24`，
    同配置 `spec_off` 与 `spec_ngram` 复测差异亦为 `0–2/24`）。
  - `native/mlx-worker.py`（修复 `transformers==5.24.1` 的 `BatchEncoding` 非 `dict` 解包与 `count`
    响应误入 `redirect_stdout(sys.stderr)` 死锁后）`kv_on` 与 `kv_off` 24/24 完全一致，
    `p50` `75.0→65.4 ms`（`-12.8%`），`mean` `88.4→72.0 ms`（`-18.5%`），稳态均值 `84.0→59.7 ms`（`-28.9%`），
    术语切换均值 `89.9→69.7 ms`（`-22.5%`），`fidelityPass` 24/24、`<KEY>` 分离 `8/24`、
    目标命中 `19/24`（高于同系列 GGUF `17/24`）。
- **为何不在 `local-worker.ts` 传入 `spec_type: 'ngram-simple'`**：实机 `2×2` 消融与 `index.node` 反汇
  编证实 `@fugood/node-llama` 1.8.0 的 `rnllama` `shouldUseMTP()` 仅放行 `draft-mtp` 与 `draft-simple`，
  会静默忽略 `ngram-simple`；因此 `local-worker.ts` 已移除无效参数分支。
  作为上游硬件参照，
  本机 `llama-server`（build 13368）开启 `--spec-type ngram-simple --spec-draft-n-max 16` 时 12 组全部 `24/24` 无损，
  叠加在 KV 复用之上将 `p95` 再降 `14.5%–20.9%`，89 字长句 `S11` 加速 `1.84×–2.29×`（`170.3→77.8 ms`、
  `192.2→84.0 ms`、`161.9→88.2 ms`）。
- **Cordis Host 全链路实机验收**：`/settings` 列出全部 4 款就绪模型；
  `/local-models` 双引擎切换、`storedBytes` 校验及 `wake()` 非阻塞预热（`0.76 ms` 返回，
  `913.3 ms` 完成 MLX 就绪）通过；`agenticasr-refiner-1b-mlx` 5 条 `/polish` 实测（否定改口、
  三步缩写/数字管线、英文重复、字面 `<KEY>[GitHub]` 直通与术语解析）全部通过；
  切换至 `raccoon-0.6b-v1.2` 自动驱逐 MLX 进程（`276.9 ms`）并在 MLX 页报告跨引擎 `activeModel`；
  中途取消（`36.8 ms` 返回 `cancelled`、随后请求正常恢复；
  该次因取消时请求仍在途 `warmAfterCancel` 为 `false`）与 `idleTimeoutMs: 250` 空闲自动卸载均通过。
