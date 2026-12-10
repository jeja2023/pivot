---
schemaVersion: 1
id: dataset-rule-report
name: dataset-rule-report
version: 1.0.0
title: 数据集规则核查报告
description: 核对已完整导入的表格，按确定口径生成带来源行号的 Word 报告。
tools:
  - analysis.datasetReport
capabilities:
  - data.dataset.read
  - document.render
inputs:
  type: object
  required: [datasetId, dateField, amountField, recordKey, periodMode, currency, highAmount, variationPercent]
  properties:
    datasetId: { type: string, title: 数据集标识, minLength: 1, maxLength: 120 }
    dateField: { type: string, title: 日期列, description: 日期值使用 YYYY-MM-DD。, minLength: 1, maxLength: 120 }
    amountField: { type: string, title: 金额列, minLength: 1, maxLength: 120 }
    recordKey: { type: string, title: 记录主键列, minLength: 1, maxLength: 120 }
    detailKey: { type: string, title: 明细键列, description: 同一单号有独立明细时填写。, minLength: 1, maxLength: 120 }
    periodMode: { type: string, title: 统计窗口, description: 仅在选择固定日期时填写下方起止时间。, enum: [fixed, previous_week, previous_month], enumLabels: [固定日期, 上一完整周, 上一完整月] }
    previousStart: { type: string, title: 上期起始日, minLength: 10, maxLength: 10 }
    start: { type: string, title: 本期起始日, minLength: 10, maxLength: 10 }
    end: { type: string, title: 本期结束日（不含当日）, minLength: 10, maxLength: 10 }
    currency: { type: string, title: 单一币种（如 CNY）, minLength: 3, maxLength: 3 }
    highAmount: { type: string, title: 单笔高额阈值, minLength: 1, maxLength: 40 }
    variationPercent: { type: string, title: 环比波动阈值（百分数）, minLength: 1, maxLength: 40 }
  additionalProperties: false
outputs:
  requiredFormats: [docx]
---

# 执行规程

1. 使用本次已确认的技能参数。固定窗口填写三个日期，上一完整周或月由工具计算窗口。日期、金额、记录主键或币种含义有歧义时，先请用户确认。金额表每次只使用一个币种。
2. 调用 `analysis.datasetReport`，将 `recordKey` 和已填写的 `detailKey` 依次填入 `keyFields`。其余参数沿用本次任务给定值，使用 `format: docx`。
3. 工具按照已导入数据集全量计算，并把统计表、待复核线索和数据集版本写入文件。工具失败或数据覆盖不完整时说明原因。
4. 成功后告知用户可下载报告，并提示报告中的异常属于待人工复核线索。交付回复引用工具已确认的内容。
