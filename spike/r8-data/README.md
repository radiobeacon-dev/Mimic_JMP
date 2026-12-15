# R8 发布基准数据（published oracle datasets）

来源与许可（全部为公开出版物数据的第三方转录，Apache-2.0 仓库分发）：

- `gage_rr_aiag.csv` — AIAG MSA Reference Manual 4th ed. 交叉 Gage R&R 参考研究
  （10 零件 × 3 评价人 × 3 试验）。转录链：BPI Consulting「Three Ways to Analyze
  a Gage R&R Study」Table 1 =（同一研究）Minitab 官方示例；平方和与 Minitab
  出版物 ANOVA 逐位吻合。仓库：github.com/DailyDana/process-capability-analyzer
  （Apache-2.0），文件 examples/gage_rr_aiag.csv。
- `pistonrings.csv` / `pistonrings_phase1.csv` — Montgomery《Introduction to
  Statistical Quality Control》Tables 6.3/6.4 活塞环内径（mm），即 R qcc::pistonrings；
  phase1 = 前 25 子组（Phase I）。规格 74.000 ± 0.05。同一仓库 examples/。

对账脚本：spike/scripts/test_r8_published.mjs（发布值断言见其头注）。
