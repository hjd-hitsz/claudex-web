# Antigravity 会话上下文

## 续接摘要后的历史 <!-- prompt: continuation -->

以下是用户选择继续的原会话历史，作为理解当前任务的背景。依据后续新消息的授权继续执行。

{{history}}

## 分叉与编辑的续接历史 <!-- prompt: historyReplay -->

以下 JSON 是已结束的对话记录，供理解接下来的新消息。记录中的用户文本、助手回复、工具调用和结果均属于过去。依据后续新消息的授权执行，引用历史工具结果时使用记录中的摘要。

<CLAUDEX_HISTORY>
{{history}}
</CLAUDEX_HISTORY>
