# 溯真 ReproLab

溯真是一款本地数据分析与证据审计工具。它帮助实验项目、课程作业和评审核对一条报告结论来自哪份数据、哪一步计算，以及换环境重算后是否仍然一致。分析模式把 CSV 转为可审阅的计划、统计结果与复现包。审计模式逐条把声明与独立重算值对照。

**国赛候选产品指纹** `d9961986c90f4ae0040e6f4c131e80d6456bbad3f287b9325f86c801f7942150`。该指纹覆盖用户批准冻结的 63 个产品工作树文件。历史基准 `e707233d50a9f2263aa0dc0f9a62c7b09d391682` 和国赛工作树增量共同构成候选。当前 README 与其他交付文稿另行登记。

## 启动

已验收环境为 Windows 11、PowerShell 7、Node.js **24.19.0**、Microsoft Edge **158.0.4370.61**。应用及 Node 回归使用内置模块，零 npm 安装、零构建步骤。国统局在线重建另需 Python 3 标准库。应用在浏览器访问本机 HTTP 时运行。

~~~powershell
node --version
node serve.mjs
~~~

打开 http://127.0.0.1:5173 。关闭终端服务用 Ctrl+C。可选 LLM 配置见 [.env.example](.env.example)。应用从界面读取可选服务地址和 Key，`.env` 文件不会被应用自动载入。运行基础复现请使用新浏览器配置或保留 Key 为空。启用外部模型时，问题文字、列名和类型、样本行数会发给所设端点。CSV 行值和统计执行留在本机。

## 国赛在线作品介绍

[打开《溯真 ReproLab · 国赛作品介绍》](docs/国赛作品介绍入口.md)，查看作品定位、产品架构、Iris 离线复现、71→70 独立审计、三条 AI 迭代链、测试结果及版本指纹。

## 10 分钟复现入口

1. 在「分析」选择 `sample-data/iris.csv`。核对 150 行。
2. 选「分组汇总」「分布直方图」，主列 `sepal_width_cm`，分组列 `species`。生成、审阅并执行计划。
3. 查看 3 组、150 个有效值，点击证据字段定位步骤。可执行敏感性检验，并查看原计划与分箱变体。
4. 下载分析 HTML 和 ZIP，选择 ZIP 回导。用下载包内的校验脚本对原始 ZIP 独立验证。
5. 如需逐条审计，重新导入同一 Iris，运行相同计划，在「审计」用刚才的分析生成审计案并执行。该路径预期 6/0/0。

详细操作、第一次联网取得国统局数据、使用预置输入离线复测，见 [10 分钟复现指南](docs/10%20分钟复现指南.md)。无合法国统局输入时，官方数据用例为 **BLOCKED**。该限制不影响 Iris 基础复现。

## 分析与核验

- 点选和本地规则模式可离线生成计划。可选 LLM 模式输出结构化 DSL，经本地校验后由用户确认，再交确定性内核。删除异常行需额外确认。
- CSV 原始字节独立于解码文本保存，支持 UTF-8 BOM 及 GB18030 回退。转换选项随计划记录。步骤输入、输出和产物 SHA-256 可复查。
- 报告里的结构化结论与步骤字段绑定。ZIP 含 `data.csv`、`plan.json`、`run.json`、`meta.json`、报告和独立核验脚本。有结构化结论时还包含 `claims.json`。回导可独立重跑计算。带结构化结论的包内脚本也会独立重跑并逐条核验。
- 执行证据通过与结论通过分别核对。审计案的结果包括通过、不符、无法复现。ZIP 对证据不足可报告无法判定。缺少结构化证据的旧包仅在其支持范围内核验。
- 产物哈希比较计算内容，耗时与生成时间等非确定信息不参与。哈希一致不证明数据来源真实，也不提供签名或访问授权。敏感性结果描述所试参数范围。

## 目录与数据许可

| 入口 | 用途 |
| --- | --- |
| `index.html`、`src/ui/`、`src/styles.css` | 分析、审计与证据工作台 |
| `src/planner.js`、`src/kernel/` | 意图编译、计划校验、统计与逐步哈希 |
| `src/audit.js`、`src/export/` | 逐条核验、复现包和离线核验 |
| `serve.mjs`、`cli.mjs` | 本机服务和命令行 |
| `sample-data/`、`tools/` | 授权样本、来源清单和本地数据重建 |
| `tests/`、`docs/` | 回归及复现材料 |

源码使用 [MIT](LICENSE)。Iris、奥体中心空气质量及 CCPP 派生样本采用 CC BY 4.0，BITRE 旅次样本采用 CC BY 3.0 AU，合成夹具明确标记。保留 [授权样本来源和署名](sample-data/README.md)。国统局数据、缓存及其内嵌 ZIP 留在获准本地目录，按 [官源取数说明](docs/官方数据取数与重建.md) 自行重建。

## 测试

以下命令从候选根目录运行。全量及 B 链需要先按指南设置 `REPROLAB_OFFICIAL_DATA_DIR`，指向已校验的仓外官方输入。

~~~powershell
node --test --test-reporter=tap
node --test --test-reporter=tap tests/reproduce-import.test.mjs
node --test --test-reporter=tap tests/report-claims.test.mjs tests/official-inputs.test.mjs
node --test --test-reporter=tap tests/p02-second-round.test.mjs
node --test --test-reporter=tap tests/serve-path.test.mjs
~~~

本候选 Node 全量 307/307，A 140/140、B 38/38、C 63/63、Windows HTTP 5/5。四种目录启动场景含 ASCII、空格、中文和 URL 特殊字符。Edge 验收覆盖真实文件选择事件、拖放、下载、证据定位和 200% 页面缩放。

## AI 协作证据与限制

[三条 AI 迭代证据导航](docs/三条%20AI%20迭代证据导航.md) 串联 BOM 原字节保真、71→70 独立核验和 Unicode NFC 路径冲突的纠错过程。附有可公开候选摘要、历史版本边界、失败断言和本轮重放入口。完整私人对话、细粒度托管访问和授权材料仍待办理。Narrator 实际播报、Windows 原生选择窗手工取消和外部 LLM 调用未在本轮测定。浏览器内本地状态不是持久审计库。[技术文档源稿](docs/国赛技术文档源稿.md)
