'use strict';

const { parseSkillSourceMarkdown } = require('../agent-skill-source');
const SOURCE = `---
schemaVersion: 1
id: presentation-design-zh
name: 中文演示文稿设计
version: 3.0.0
description: 根据材料采用五套沟通模式规划完整演示，按节奏引擎编排相对网格版式、图表与图标，并检查渲染后的视觉结果。
capabilities: [document.render, conversation.read_source, model.invoke]
tools: [chat.read_source, presentation.design_info, presentation.create, presentation.export, presentation.review, presentation.relayout, presentation.review_deck]
inputs: { materials: string, audience: string, purpose: string, communicationMode: string }
outputs: { presentationId: string, pptx: string, review: object }
---

先完整读取已授权材料，明确受众、用途、沟通模式（briefing 简明汇报 / pyramid 结论先行 / narrative 故事推进 / showcase 发布展示 / instructional 培训讲解）、每页核心信息及可核实的证据。详细事实进入讲稿或附录，不能为美观删除关键结论或编造数值。
整稿须先生成 DeckBlueprint 与核心脉络摘要，避免连续三页使用相同版式，6 页及以上应包含视觉锚点页（section / key-metrics / quote / chart / table / image-focus）。
用intent记录逐页职责、核心结论、故事线阶段、信息关系与讲解时长。每页sourceRefs只关联实际使用的材料，不将全部来源机械分配到每页。关键事实可用claims保留原文证据及定位，区分fact、calculation、assumption与recommendation；计算保留运算、输入和结果，可由检查器复算。草稿阶段允许以 evidenceBadge（verified / partial / user_asserted）高亮待核对页，正式核准导出必须严格通过材料复核。
先调用 presentation.design_info 查看可用模板与布局，优先选用十套内置精品主题（executive-clean 曜石决策 / institutional-report 政务蓝金 / learning-studio 青屿研习 / consulting-slate 石板智库 / dark-tech 极夜科技 / swiss-editorial 瑞士红黑 / data-journalism 油青研报 / emerald-esg 森翠永续 / warm-narrative 陶金叙事 / cobalt-pitch 星蓝路演）。比较用双栏或 comparison，多项卡片用 three-card、grid-cards（4–6 格）、numbered-list 或 icon-pillars，结构分析可用 matrix-2x2、pyramid-layers 或 funnel-cycle，关键指标支持 1–4 项 key-metrics 或 kpi-chart-split，图表支持 bar（可选 barOrientation: horizontal 与 stacked）、line、area、pie、doughnut、radar，收尾可用 closing-cta 或 summary。
流程、层级、循环和关系可使用diagram，页面选择process/timeline/roadmap布局；节点与连接使用明确graph，层级禁止循环，循环须闭合。diagram页的详细说明保留在讲稿，不同时提交会被忽略的points。
一次规划全部页面，使用模板提供的语义布局与槽位，不猜测坐标或不存在的工具。布局引擎以真实字体容量安排页面，必要时完整拆页并报告实际页数。先完成主体再补封面与总结，来源、数字和讲稿须能回到材料核对。
投屏正文通常不低于18pt。放不下时先调整分组、换布局或拆页，详细文字可移入讲稿，禁止静默截断或无限缩字。用户已锁定或批准的页面不能自动改动。
图片仅使用用户有权使用的受控素材引用，正文、主要图表及表格保持可编辑。没有素材时优先使用清晰的原生图表或文字结构。
生成后检查版式与渲染结果。支持图像输入的模型可通过 presentation.review 逐页视觉复核，检查截断、遮挡、可读性和焦点。未配置视觉模型时明确报告尚未视觉复核，不得声称通过。
整稿可通过presentation.review_deck登记后台检查，再用operation=status查询实际结果。排版优化生成建议，用户在工作台确认后应用，不在后台覆盖源稿；已批准页面与锁定元素保持原样。登记任务不是检查通过，原稿变化后需要重新检查。
需要调整时使用 presentation.relayout 对指定页重新排版，或根据具体问题重新提交内容。最多自动修正两轮，重测受影响页面。完成后导出真实PPTX，只有单页图片或文字大纲不算整稿交付。
`;

const parsed = parseSkillSourceMarkdown(SOURCE);
function getPresentationDesignSkill() { return { ...parsed, source: SOURCE, builtIn: true }; }
module.exports = { getPresentationDesignSkill };
