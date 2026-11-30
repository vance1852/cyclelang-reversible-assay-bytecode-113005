# 材料诊断回放的可逆指令编译与锚点恢复

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

read fixed 以试样与修订定位，独立新读不得回填。emit 为可观察事件。方案可使用保存的完整锚点，也可用不可变源和局部丢失见证；回退步数与空间随目标声明。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

## 可逆指令编译与逆向检查

- `lang.mjs` 诊断表达式语言：`read fixed` 外部已登记读数、`xor`/`add`/`clip` 赋值、条件赋值、局部暂存复制、`emit`、`checkpoint` 锚点；步位置（pc）由标签或运算名派生。
- `analyze.mjs` 静态分析：区间值域推导、活性分析，按值域与别名判定每步可逆性——xor/add 可逆；clip 值域落在区间内则可证无操作，否则优先重用有证不可变的暂存别名或原读数，再不行需要丢失量见证；条件赋值在值域可证恒真/恒假时免分支见证；覆盖写仅在旧值有下游使用时需要恢复。
- `compile.mjs` 回放编译器：在端能力（cells 保留单元、reverseSteps 逆向操作上限）内分配见证单元，离签名末端越近越优先；产物 plan.json 声明每步逆运算、单元槽位与可精确保证的区间（coverage.guaranteedFromPc）。
- `forward.mjs` 本地正向执行：填充见证单元，记录已用观测（readLog）与事件，并可与已签日志逐条核对。
- `reverse.mjs` 逆向检查：从已签末帧向回走，恢复不出的位置明确标注 unknown 与仍可保证的值域，不以补零代替；原读数点经有证不可变读数重新锚定。报告列出本次采用的哪条原读数（usedReads）、哪份暂存（usedCells）、哪一处不可证明（unprovable）以及异常丢失位置（anomalies）。
- `replay.mjs` 维修站前走：载入实际签帧、保留片与新读值，从 initial、中间锚点或签帧锚点向前重放；已用观测一律取自 readLog 不重新触发，独立新读经 newReadings 显式提供且不回填。

## 命令行

```
node cli.mjs compile --records fixtures [--program 程序] (--target T | --cells N --reverse-steps M) [--out 目录]
node cli.mjs run --plan plan.json --records fixtures --run r1 [--out 目录]
node cli.mjs reverse --plan plan.json --fragment fragment-r1.json --records fixtures --run r1 --before clip [--reverse-steps N] [--out 目录]
node cli.mjs replay --plan plan.json --fragment fragment-r1.json --records fixtures --run r1 --from initial [--new B=10[:修订]] [--out 目录]
```

产物：plan.json（编译方案）、fragment-\<run\>.json（保留片与读数记录）、reverse-\<run\>-before-\<pc\>.json（逆查报告）、replay-\<run\>-from-\<pc\>.json（前走报告）。换用另一份脚本（--program）或端能力（--cells/--reverse-steps）即可继续生成对应产物，方案以程序原文的 SHA-256 区分。
