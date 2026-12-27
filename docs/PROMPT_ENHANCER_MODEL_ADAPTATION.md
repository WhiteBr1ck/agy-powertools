# Prompt Enhancer model adaptation

Model adaptation is optional and disabled by default. When enabled, the renderer reads the model selected for the active composer and appends only the matching built-in behavior rules. Unknown models receive the existing prompt-enhancer instructions unchanged.

The examples below are illustrative outputs under those rules; they are not recorded responses from a model call.

## DeepSeek V4.1 Flash

Before:

```text
背景：登录页偶尔会跳回首页。帮我修一下，少改点代码，别动无关文件。
```

After:

```text
背景：登录页偶尔会跳回首页。请确认根因，只修改与这个问题直接相关的代码，不改无关文件。
```

The stable background stays first, while the task is reduced to one bounded outcome.

## Kimi K3.2 Flash

Before:

```text
分析一下缓存实现的问题，不要提代码风格，直接给结论，别写开场白
```

After:

```text
分析缓存实现中的问题，不提代码风格。按编号逐项输出：位置、触发条件、后果。只输出结论，不要开场白。
```

The output shape and exclusions are explicit without dropping the original negative constraint.

## Gemini 4 Neon

Before:

```text
背景材料：[原接口说明]
请基于上面的资料帮我写一个迁移方案。
```

After:

```text
背景材料：
[原接口说明]

基于以上材料，制定迁移方案；保持原有范围，不省略关键步骤。
```

Static source material stays first and the concrete task is placed last with an explicit bridge.
