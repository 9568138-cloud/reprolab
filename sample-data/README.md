# 授权样本数据

数据许可与项目源码 MIT 分开。冻结的派生文件字节指纹及可核查的原始下载源见 [input-manifest.json](input-manifest.json)。重建工具为 `python -B tools/build-licensed-data.py`，先对三个下载原件的固定版本 SHA-256 验证，再生成派生文件。

| 文件 | 来源与署名 | 固定处理 | 数据许可 |
| --- | --- | --- | --- |
| iris.csv | R. A. Fisher (1936), Iris, UCI Machine Learning Repository，DOI 10.24432/C56C76 | 采用已经批准的 UCI 更正版内容，项目表头和物种名称已整理；本阶段保留原始 3,728 字节 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| bitre-domestic-2001-2012.csv | Australian Bureau of Infrastructure and Transport Research Economics，Domestic Airlines — Industry Totals | 澳洲全国国内客运旅次，2001-01 至 2012-12，144 个连续月，不拼接路线；仅保留月份与旅次 | [CC BY 3.0 Australia](https://creativecommons.org/licenses/by/3.0/au/) |
| beijing-aotizhongxin-daily-2014.csv | S. Chen, Beijing Multi-Site Air Quality, UCI，DOI 10.24432/C5RK5G；原观测来自北京市环境监测中心和中国气象局相关公开资料 | 奥体中心，2014-05-01 至 2014-09-30，至少 18 个有效小时才取该列日均；O₃ µg/m³、温度 °C、风速 m/s，无太阳辐射列 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| ccpp-at-v-272.csv | P. Tüfekci 与 H. Kaya, Combined Cycle Power Plant, UCI，DOI 10.24432/C5002N | `Folds5x2_pp.xlsx` 的 Sheet1，按原顺序保留前 272 条的 AT（气温，°C）和 V（排气真空度，cm Hg） | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| ../tests/fixtures/synthetic-missing-153.csv | ReproLab 项目生成 | 确定性无量纲索引，153 行；按行号填 37 个 O₃ 空位、7 个太阳辐射空位，温度完整；纯合成，与北京真实数据无关 | 项目 MIT |

官方入口：[Iris](https://archive.ics.uci.edu/dataset/53/iris) · [BITRE](https://researchdata.edu.au/domestic-airlines-top-routes-totals/3785869) · [北京空气质量](https://doi.org/10.24432/C5RK5G) · [CCPP](https://doi.org/10.24432/C5002N)

国家统计局数据不在此目录。[官方取数与重建指南](../docs/官方数据取数与重建.md)
