/* Workflow node preset registry shared by the toolbar and node library. */
/* global defaultLlmInput, defaultWorkflowModelId */
(function () {
if (window.Pivot.moduleApi('agent.dagNodePresets').groups) return;

const handoffOutputSchema = {
    type: 'object',
    required: ['fromAgent', 'toAgent', 'summary', 'status'],
    properties: {
        fromAgent: { type: 'string' },
        toAgent: { type: 'string' },
        summary: { type: 'string' },
        findings: { type: 'array', items: { type: 'string' } },
        evidence: { type: 'array', items: { type: 'string' } },
        risks: { type: 'array', items: { type: 'string' } },
        openQuestions: { type: 'array', items: { type: 'string' } },
        confidence: { type: 'number' },
        status: { type: 'string' }
    }
};

const ragSearchOutputSchema = {
    type: 'object',
    required: ['query', 'matches'],
    properties: {
        query: { type: 'string' },
        matches: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    docName: { type: 'string' },
                    score: { type: 'number' },
                    hit: {}, content: { type: 'string' }
                }
            }
        },
        metrics: {}
    }
};

const NODE_PRESET_GROUPS = [
    {
        group: '起始与交付',
        items: [
            {
                base: 'output', title: '工作流输出', svgIcon: 'log-out', theme: 'output',
                desc: '明确指定工作流最终交付结果', toolName: 'workflow.output',
                getInput: ({ selectedNode }) => ({
                    name: 'result',
                    value: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : '{{goal}}',
                    format: 'markdown',
                    presentation: 'default'
                }),
                outputSchema: {
                    type: 'object',
                    required: ['name', 'value'],
                    properties: {
                        name: { type: 'string' },
                        value: {},
                        format: { type: 'string' },
                        presentation: { type: 'string' },
                        table: {
                            type: 'object',
                            properties: {
                                title: { type: 'string' },
                                columns: { type: 'array', items: { type: 'string' } },
                                rows: { type: 'array', items: { type: 'object' } },
                                rowCount: { type: 'integer' },
                                truncated: { type: 'boolean' }
                            }
                        },
                        file: {
                            type: 'object',
                            properties: {
                                id: { type: 'string' },
                                fileId: { type: 'string' },
                                name: { type: 'string' },
                                mimeType: { type: 'string' },
                                size: { type: 'number' },
                                url: { type: 'string' },
                                downloadUrl: { type: 'string' },
                                path: { type: 'string' },
                                storageKey: { type: 'string' }
                            }
                        },
                        text: { type: 'string' }
                    }
                }
            },
            {
                base: 'input', title: '声明运行参数', svgIcon: 'log-in', theme: 'input', advanced: true,
                desc: '仅在需要类型、默认值或必填校验时声明；它不是流程起点，也不是每个工作流必配。', toolName: 'workflow.input',
                input: { name: '', label: '', type: 'text', required: false, defaultValue: '', description: '' },
                standalone: true, openWizard: true,
                outputSchema: { type: 'object', required: ['name', 'value'], properties: { name: { type: 'string' }, value: {}, text: { type: 'string' } } }
            },
            {
                base: 'embed_code', title: '网站嵌入代码', svgIcon: 'code', theme: 'code', advanced: true,
                desc: '生成可复制到其它网站页面的 HTML iframe 代码', toolName: 'workflow.embed_code',
                input: { url: '', title: '嵌入页面', width: 960, height: 480, responsive: true },
                outputSchema: { type: 'object', required: ['type', 'url', 'code'], properties: { type: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' }, width: { type: 'integer' }, height: { type: 'integer' }, responsive: { type: 'boolean' }, language: { type: 'string' }, code: { type: 'string' }, notice: { type: 'string' }, text: { type: 'string' } } }
            }
        ]
    },
    {
        group: 'AI 与智能体',
        items: [
            {
                base: 'llm', title: '大模型', svgIcon: 'bot', theme: 'llm',
                desc: '调用大模型分析、生成或改写内容', toolName: 'agent.llm',
                getInput: ({ selectedNode }) => typeof defaultLlmInput === 'function'
                    ? defaultLlmInput(selectedNode || null)
                    : { model: '', prompt: '{{goal}}', responseFormat: 'markdown', temperature: 0.2, maxTokens: 1200 },
                outputSchema: { type: 'string' }
            },
            {
                base: 'extract', title: '参数抽取', svgIcon: 'braces', theme: 'llm',
                desc: '用模型从文本或上游结果抽取字段；请在数据契约中补齐业务字段', toolName: 'agent.llm',
                getInput: ({ selectedNode }) => ({
                    model: typeof defaultWorkflowModelId === 'function' ? defaultWorkflowModelId() : '',
                    prompt: selectedNode ? `请从以下内容抽取业务字段：\n{{nodes.${selectedNode.id}.output}}` : '请从以下内容抽取业务字段：\n{{goal}}',
                    systemPrompt: '只输出满足输出契约的合法 JSON。不能确定的字段使用 null，并在 missingFields 中列出字段名。',
                    responseFormat: 'json', temperature: 0, maxTokens: 1200
                }),
                outputSchema: {
                    type: 'object', required: ['fields', 'missingFields'], properties: {
                        fields: { type: 'object', description: '按业务契约定义的提取字段。' },
                        missingFields: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }
                    }
                }
            },
            {
                base: 'classify', title: '内容分类', svgIcon: 'tag', theme: 'llm',
                desc: '用结构化分类结果连接条件或路由节点', toolName: 'agent.llm',
                getInput: ({ selectedNode }) => ({
                    model: typeof defaultWorkflowModelId === 'function' ? defaultWorkflowModelId() : '',
                    prompt: selectedNode ? `请分类以下内容：\n{{nodes.${selectedNode.id}.output}}` : '请分类以下内容：\n{{goal}}',
                    systemPrompt: '只输出满足输出契约的合法 JSON。category 必须是简短、稳定的业务分类；reason 说明判断依据。',
                    responseFormat: 'json', temperature: 0, maxTokens: 800
                }),
                outputSchema: {
                    type: 'object', required: ['category', 'confidence'], properties: {
                        category: { type: 'string' }, confidence: { type: 'number' }, reason: { type: 'string' }
                    }
                }
            },
            {
                base: 'content_review', title: '富文本内容校对', svgIcon: 'file-check', theme: 'llm',
                desc: '清洗数据库富文本，按模型上下文逐条校对并生成报告', toolName: 'agent.content_review',
                getInput: ({ selectedNode }) => ({
                    records: selectedNode ? `{{nodes.${selectedNode.id}.output.structuredContent}}` : [],
                    model: typeof defaultWorkflowModelId === 'function' ? defaultWorkflowModelId() : '',
                    idField: 'id', titleField: 'title', contentField: 'content', instructions: '',
                    maxRecords: 50, chunkTokens: 3000, overlapTokens: 80, maxTokens: 1800, concurrency: 2,
                    maxSummaryChars: 30000, reportTitle: '新闻内容校对报告'
                }),
                outputSchema: {
                    type: 'object', required: ['type', 'status', 'reviewComplete', 'stats', 'records', 'text'],
                    properties: {
                        type: { type: 'string' },
                        status: { type: 'string', enum: ['completed', 'incomplete'] },
                        reviewComplete: { type: 'boolean' },
                        stats: {
                            type: 'object',
                            properties: {
                                sourceRowCount: { type: 'integer' }, processedRecords: { type: 'integer' }, skippedRecords: { type: 'integer' },
                                completedRecords: { type: 'integer' }, passedRecords: { type: 'integer' }, issueRecords: { type: 'integer' },
                                incompleteRecords: { type: 'integer' }, titleIssues: { type: 'integer' }, contentIssues: { type: 'integer' },
                                originalChars: { type: 'integer' }, cleanChars: { type: 'integer' }, modelCallCount: { type: 'integer' },
                                chunkTokens: { type: 'integer' }, overlapTokens: { type: 'integer' }, upstreamPartial: { type: 'boolean' },
                                oversizedRowCount: { type: 'integer' }, inputTruncated: { type: 'boolean' }
                            }
                        },
                        records: {
                            type: 'array',
                            items: {
                                type: 'object',
                                properties: {
                                    recordId: {}, title: { type: 'string' }, status: { type: 'string', enum: ['passed', 'issues_found', 'incomplete'] },
                                    reviewComplete: { type: 'boolean' }, titleIssueCount: { type: 'integer' }, contentIssueCount: { type: 'integer' },
                                    chunkCount: { type: 'integer' }, originalChars: { type: 'integer' }, cleanChars: { type: 'integer' },
                                    removedChars: { type: 'integer' }, error: { type: 'string' }, contextAdjusted: { type: 'boolean' },
                                    issues: {
                                        type: 'array', items: {
                                            type: 'object', properties: {
                                                field: { type: 'string' }, category: { type: 'string' }, original: { type: 'string' },
                                                suggestion: { type: 'string' }, context: { type: 'string' }, reason: { type: 'string' },
                                                confidence: { type: 'string' }, chunkIndex: { type: 'integer' }
                                            }
                                        }
                                    }
                                }
                            }
                        },
                        artifact: { type: ['object', 'null'], properties: { id: {}, title: { type: 'string' }, type: { type: 'string' } } },
                        warnings: { type: 'array', items: { type: 'string' } },
                        text: { type: 'string' },
                        markdown: { type: 'string' }
                    }
                }
            },
            {
                base: 'delegate', title: '委派智能体', svgIcon: 'users', theme: 'delegate', advanced: true,
                desc: '调用独立专家并返回结果与结构化交接', toolName: 'agent.delegate',
                getInput: ({ selectedNode }) => ({
                    agentName: '领域专家', role: 'analyst', model: typeof defaultWorkflowModelId === 'function' ? defaultWorkflowModelId() : '',
                    task: '{{goal}}',
                    context: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : '{{goal}}',
                    responseFormat: 'markdown', temperature: 0.2, maxTokens: 1200
                }),
                outputSchema: { type: 'object', required: ['content', 'agent', 'handoff'], properties: { content: { type: 'string' }, agent: { type: 'object' }, handoff: { type: 'object' } } }
            },
            {
                base: 'handoff', title: '智能体交接', svgIcon: 'shuffle', theme: 'handoff', advanced: true,
                desc: '统一已有结果的交接格式，不调用模型', toolName: 'agent.handoff',
                getInput: ({ selectedNode }) => ({
                    fromAgent: selectedNode?.title || '上游智能体', toAgent: '主管智能体',
                    summary: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : '',
                    findings: [], evidence: [], risks: [], openQuestions: [], confidence: 0.7
                }),
                outputSchema: handoffOutputSchema
            }
        ]
    },
    {
        group: '知识与检索',
        items: [
            {
                base: 'search', title: '知识检索', svgIcon: 'search', theme: 'rag',
                desc: '从知识库按语义检索相关片段', toolName: 'rag.search',
                input: { query: '{{goal}}', topK: 5, candidateLimit: 80 },
                outputSchema: ragSearchOutputSchema
            },
            {
                base: 'knowledge_graph', title: '知识关系查询', svgIcon: 'search', theme: 'rag', advanced: true,
                desc: '查询知识库中的实体关系、归属和影响路径', toolName: 'knowledge.graph.query',
                input: { query: '{{goal}}', entityLimit: 6, relationLimit: 12 }
            },
            {
                base: 'knowledge_list', title: '知识库文档列表', svgIcon: 'book-open', theme: 'rag', advanced: true,
                desc: '读取当前用户可见的知识库文档及索引状态', toolName: 'knowledge.list',
                input: { limit: 20 }
            },
            {
                base: 'session_search', title: '历史会话检索', svgIcon: 'search', theme: 'rag', advanced: true,
                desc: '按关键词查找当前用户的历史会话内容', toolName: 'sessions.search',
                input: { query: '{{goal}}', limit: 8 }
            },
            {
                base: 'recent_sessions', title: '最近会话', svgIcon: 'message', theme: 'session', advanced: true,
                desc: '列出当前用户最近更新的会话', toolName: 'sessions.recent',
                input: { limit: 8 }
            },
            {
                base: 'model_list', title: '可用模型列表', svgIcon: 'bot', theme: 'llm', advanced: true,
                desc: '列出当前账号可以使用的模型', toolName: 'models.list',
                input: {}
            }
        ]
    },
    {
        group: '数据与文档',
        items: [
            {
                base: 'data', title: '数据查询', svgIcon: 'database', theme: 'db',
                desc: '选择数据库连接、数据表、字段和筛选条件', patterns: ['db.run_readonly_query'],
                unavailableReason: '请先在工具库配置可用数据库连接', input: {}
            },
            {
                base: 'report_file', title: '读取报表文件', svgIcon: 'file-text', theme: 'file',
                desc: '读取电子表格或 CSV 的工作表、字段和样本行', toolName: 'reports.read_file_summary',
                unavailableReason: '当前没有可用的报表文件读取工具', input: { path: '', sheet: '', sampleRows: 20 }
            },
            {
                base: 'report_query', title: '查询报表数据', svgIcon: 'table', theme: 'file',
                desc: '从电子表格或 CSV 中选择字段、筛选并返回数据行', toolName: 'reports.query_table',
                unavailableReason: '当前没有可用的报表数据查询工具', input: { path: '', columns: [], filters: {}, limit: 100 }
            },
            {
                base: 'compare_reports', title: '对比报表文件', svgIcon: 'file-text', theme: 'file', advanced: true,
                desc: '对比两份报表的工作表、字段和样本数据', toolName: 'reports.compare_files',
                input: { leftPath: '', rightPath: '', sheet: '', sampleRows: 20 }
            },
            {
                base: 'filter_rows', title: '筛选数据行', svgIcon: 'table', theme: 'db',
                desc: '按字段和值筛选上游表格数据', toolName: 'data.filter_rows',
                getInput: ({ selectedNode }) => ({ rows: selectedNode ? `{{nodes.${selectedNode.id}.output.rows}}` : [], filters: {}, matchMode: 'exact', limit: 200 })
            },
            {
                base: 'aggregate', title: '数据汇总', svgIcon: 'chart', theme: 'db',
                desc: '对全部数据计算总数、求和、平均值、最小值或最大值', toolName: 'data.aggregate',
                getInput: ({ selectedNode }) => ({ rows: selectedNode ? '{{nodes.' + selectedNode.id + '.output.rows}}' : [], metrics: [{ field: '', aggregation: 'count', alias: '总数' }], valueField: '', aggregation: 'count', limit: 1000 })
            },
            {
                base: 'group_summary', title: '表格分组汇总', svgIcon: 'chart', theme: 'db',
                desc: '对上游表格行按字段分组后计算一个或多个统计指标', toolName: 'data.group_summary',
                getInput: ({ selectedNode }) => ({ rows: selectedNode ? '{{nodes.' + selectedNode.id + '.output.rows}}' : [], groupBy: [], metrics: [{ field: '', aggregation: 'count', alias: '数量' }], valueField: '', aggregation: 'count', limit: 1000, outputLimit: 100 })
            },
            {
                base: 'profile_rows', title: '分析表格字段', svgIcon: 'table', theme: 'db',
                desc: '查看字段类型、填写率和样本值，帮助决定后续处理方式', toolName: 'data.profile_rows',
                getInput: ({ selectedNode }) => ({ rows: selectedNode ? `{{nodes.${selectedNode.id}.output.rows}}` : [], limit: 500 })
            },
            {
                base: 'normalize_fields', title: '规范表格字段', svgIcon: 'table', theme: 'db',
                desc: '批量重命名字段并清理文本首尾空格', toolName: 'data.normalize_fields',
                getInput: ({ selectedNode }) => ({ rows: selectedNode ? `{{nodes.${selectedNode.id}.output.rows}}` : [], renameMap: {}, trimStrings: true, limit: 1000 })
            },
            {
                base: 'document_outline', title: '提取文档大纲', svgIcon: 'file-text', theme: 'file', advanced: true,
                desc: '从长文本中提取标题和层级结构', toolName: 'doc.extract_outline',
                input: { text: '{{goal}}', maxHeadings: 30 }
            },
            {
                base: 'document_values', title: '提取文档信息', svgIcon: 'file-text', theme: 'file', advanced: true,
                desc: '从文档中提取名称、编号等键值信息', toolName: 'doc.extract_key_values',
                input: { text: '{{goal}}', maxItems: 50 }
            },
            {
                base: 'chunk_text', title: '拆分长文本', svgIcon: 'file-text', theme: 'file', advanced: true,
                desc: '按段落拆分长文本，便于后续逐段处理', toolName: 'doc.chunk_text',
                getInput: ({ selectedNode }) => ({ text: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : '{{goal}}', maxChars: 3000 })
            }
        ]
    },
    {
        group: '流程与控制',
        items: [
            {
                base: 'condition', title: '条件路由', svgIcon: 'git-branch', theme: 'condition',
                desc: '计算路由值，供下游条件分支直接引用', toolName: 'workflow.condition',
                getInput: ({ selectedNode }) => ({ value: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : '{{goal}}', operator: 'not_empty', compareTo: '' }),
                outputSchema: { type: 'object', required: ['matched', 'value'], properties: { matched: { type: 'boolean' }, value: {}, route: { type: 'string' } } }
            },
            {
                base: 'approval', title: '人工审批', svgIcon: 'user-check', theme: 'approval',
                desc: '暂停工作流，等待用户批准后继续', toolName: 'workflow.approval',
                getInput: ({ selectedNode }) => ({ title: '请审批本节点', summary: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : '{{goal}}', instructions: '' }),
                outputSchema: { type: 'object', required: ['approved'], properties: { approved: { type: 'boolean' }, summary: { type: 'string' }, text: { type: 'string' } } }
            },
            {
                base: 'merge', title: '变量聚合', iconText: '+', theme: 'merge',
                desc: '把多个上游输出映射为统一对象', toolName: 'agent.merge',
                getInput: ({ selectedNode }) => ({ fields: selectedNode ? { [selectedNode.id]: `{{nodes.${selectedNode.id}.output}}` } : {} }),
                outputSchema: { type: 'object', properties: { merged: { type: 'object' }, keys: { type: 'array' }, count: { type: 'integer' } } }
            },
            {
                base: 'template', title: '文本模板', svgIcon: 'file-text', theme: 'format',
                desc: '使用变量拼接确定性文本，不调用模型', toolName: 'workflow.template',
                getInput: ({ selectedNode }) => ({ template: selectedNode ? `{{nodes.${selectedNode.id}.output.text}}` : '{{goal}}', trim: true, missingVariable: 'keep' }),
                outputSchema: { type: 'object', required: ['text', 'charCount', 'missingVariables'], properties: { text: { type: 'string' }, charCount: { type: 'integer' }, missingVariables: { type: 'array', items: { type: 'string' } } } }
            },
            {
                base: 'notify', title: '受控通知', svgIcon: 'message', theme: 'http',
                desc: '通过已配置的企业微信、飞书或钉钉渠道发送通知', toolName: 'workflow.notify',
                input: { bindingId: '', subject: '', body: '{{goal}}', format: 'text' },
                outputSchema: { type: 'object', required: ['queued', 'deliveryId', 'bindingId', 'status', 'platform', 'idempotencyKey'], properties: { queued: { type: 'boolean' }, deliveryId: { type: 'integer' }, bindingId: { type: 'string' }, status: { type: 'string' }, platform: { type: 'string' }, idempotencyKey: { type: 'string' } } }
            },
            {
                base: 'im_markdown', title: '发送 Markdown 通知', svgIcon: 'message', theme: 'http',
                desc: '使用已配置且允许的 IM 目标发送 Markdown 通知', patterns: ['im.send_markdown'],
                input: { target: '', targetType: 'group', title: '', markdown: '{{goal}}' }
            },
            {
                base: 'im_message', title: '发送群组消息', svgIcon: 'message', theme: 'http',
                desc: '向已配置且允许的 IM 群组发送文本消息', patterns: ['im.send_group_message'],
                input: { target: '', title: '', message: '{{goal}}' }
            },
            {
                base: 'im_user_message', title: '发送用户消息', svgIcon: 'message', theme: 'http',
                desc: '向已配置且允许的 IM 用户发送文本消息', patterns: ['im.send_user_message'],
                input: { target: '', title: '', message: '{{goal}}' }
            },
            {
                base: 'subworkflow', title: '子工作流', svgIcon: 'workflow', theme: 'subflow',
                desc: '调用另一个已发布工作流并接收其输出', toolName: 'workflow.subworkflow',
                input: { workflowId: '', version: 'published', goal: '{{goal}}', inputs: {} },
                outputSchema: { type: 'object', required: ['workflowId', 'output'], properties: { workflowId: { type: 'integer' }, version: { type: 'integer' }, output: {}, outputs: { type: 'object' }, text: { type: 'string' } } }
            },
            {
                base: 'iteration', title: '逐项调用子工作流', svgIcon: 'repeat', theme: 'loop',
                desc: '对数组中的每一项运行已发布子工作流，保留顺序和失败项', toolName: 'workflow.iteration',
                getInput: ({ selectedNode }) => ({
                    items: selectedNode ? `{{nodes.${selectedNode.id}.output.items}}` : [],
                    workflowId: '', version: 'published', goal: '{{goal}}',
                    inputs: { item: '{{item}}', itemIndex: '{{itemIndex}}' },
                    concurrency: 1, onItemError: 'stop', maxItems: 1000
                }),
                outputSchema: { type: 'object', required: ['items', 'count', 'inputCount', 'errors', 'stoppedOnError'], properties: { items: { type: 'array' }, count: { type: 'integer' }, inputCount: { type: 'integer' }, processedCount: { type: 'integer' }, errors: { type: 'array' }, stoppedOnError: { type: 'boolean' }, workflowId: { type: 'integer' }, version: { type: 'integer' } } }
            },
            {
                base: 'foreach', title: '循环 / 批处理', svgIcon: 'repeat', theme: 'loop',
                advanced: true, requiresSandbox: true,
                desc: '需独立受控 Worker 沙箱，服务端不会直接执行循环代码', toolName: 'workflow.foreach',
                getInput: ({ selectedNode }) => ({ items: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : [], code: 'return item;', concurrency: 4, stopOnError: true, retryLimit: 0, itemTimeoutMs: 1000 }),
                outputSchema: { type: 'object', required: ['items', 'count', 'inputCount', 'errors', 'audit'], properties: { items: { type: 'array' }, count: { type: 'integer' }, inputCount: { type: 'integer' }, errors: { type: 'array' }, stoppedOnError: { type: 'boolean' }, audit: { type: 'object' } } }
            },
            {
                base: 'delay', title: '延时', svgIcon: 'clock', theme: 'delay',
                desc: '等待指定时长后继续执行下游节点', toolName: 'workflow.delay',
                input: { durationMs: 60000, reason: '' },
                outputSchema: { type: 'object', required: ['durationMs'], properties: { durationMs: { type: 'integer' }, completedAt: { type: 'string' } } }
            },
            {
                base: 'code', title: '代码执行', svgIcon: 'code', theme: 'code',
                advanced: true, requiresSandbox: true,
                desc: '需独立受控 Worker 沙箱，服务端不会直接执行 JS', toolName: 'agent.code',
                getInput: ({ selectedNode }) => ({
                    code: '// vars 保存下方配置的变量\nreturn vars.input;',
                    vars: { input: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : '{{goal}}' }
                }),
                outputSchema: { type: 'object', properties: { output: {}, text: { type: 'string' }, type: { type: 'string' } } }
            },
            {
                base: 'http', title: '网络请求', svgIcon: 'globe', theme: 'http',
                advanced: true,
                desc: '调用外部服务接口，支持安全凭据引用和节点测试', toolName: 'agent.http',
                input: { url: '', method: 'GET', headers: {}, credentialSecret: '', credentialHeader: 'Authorization', credentialPrefix: 'Bearer ', body: null, timeoutMs: 10000 },
                outputSchema: { type: 'object', properties: { statusCode: { type: 'integer' }, ok: { type: 'boolean' }, data: {}, text: { type: 'string' } } }
            },
            {
                base: 'browser', title: '浏览器自动化', svgIcon: 'globe', theme: 'http', advanced: true,
                desc: '在允许的网站上执行受控查看或点击操作', toolName: 'agent.browser',
                input: { url: '', action: 'inspect', target: {}, screenshot: false }
            }
        ]
    },
    {
        group: '呈现与多媒体',
        items: [
            {
                base: 'chart', title: '图表生成', svgIcon: 'chart', theme: 'viz',
                desc: '基于上游数据生成可渲染图表', toolName: 'viz.build_chart',
                getInput: ({ selectedNode }) => ({ rows: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : [], chartType: 'bar', title: '', xAxis: '', yAxis: '', aggregation: 'sum', limit: 100 })
            },
            {
                base: 'table', title: '表格输出', svgIcon: 'table', theme: 'viz',
                desc: '把数据行整理成清晰易读的表格', toolName: 'viz.build_table',
                getInput: ({ selectedNode }) => ({ rows: selectedNode ? `{{nodes.${selectedNode.id}.output}}` : [], columns: [], title: '', limit: 50 })
            },
            {
                base: 'report', title: '报告编排', svgIcon: 'file-text', theme: 'report',
                desc: '聚合章节、摘要和结论生成结构化报告', toolName: 'report.compose',
                getInput: ({ selectedNode }) => ({ title: '工作流报告', summary: '', sections: selectedNode ? { result: `{{nodes.${selectedNode.id}.output}}` } : {}, includeToc: true }),
                outputSchema: { type: 'object', required: ['markdown', 'text'], properties: { markdown: { type: 'string' }, text: { type: 'string' }, sectionCount: { type: 'integer' } } }
            },
            {
                base: 'dataset_report', title: '数据集规则核查报告', svgIcon: 'file-text', theme: 'report',
                desc: '按已确认字段、币种和日期窗口全量计算并导出报告', toolName: 'analysis.datasetReport',
                input: { datasetId: '', dateField: '', amountField: '', keyFields: [], previousStart: '', start: '', end: '', currency: '', highAmount: '', variationPercent: '', format: 'docx' }
            },
            {
                base: 'model_report', title: '正式模型结果报告', svgIcon: 'file-text', theme: 'report',
                desc: '依据已完成的正式模型运行，将精确指标和来源写入报告', toolName: 'analysis.modelReport',
                getInput: ({ selectedNode }) => ({ analysisRunId: selectedNode ? `{{nodes.${selectedNode.id}.output.id}}` : '', format: 'docx' })
            },
            {
                base: 'finance_report', title: '资金交易分析报告', svgIcon: 'file-text', theme: 'report',
                desc: '从已完成的资金分析生成带核查线索的报告', toolName: 'analysis.financeReport',
                getInput: ({ selectedNode }) => ({ analysisId: selectedNode ? `{{nodes.${selectedNode.id}.output.analysisId}}` : '', format: 'docx' })
            },
            {
                base: 'artifact_render', title: '文档渲染', svgIcon: 'file-text', theme: 'report', advanced: true,
                desc: '将受控 Document IR 渲染为 DOCX、PDF、XLSX、HTML 或 Markdown', toolName: 'artifact.render',
                input: { artifactId: '', format: 'pdf', ir: {} }
            },
            {
                base: 'artifact_renditions', title: '渲染结果列表', svgIcon: 'file-text', theme: 'report', advanced: true,
                desc: '查看产物已经生成的文档渲染结果', toolName: 'artifact.list_renditions',
                input: { artifactId: '' }
            },
            {
                base: 'embed_page', title: '嵌入页面', svgIcon: 'globe', theme: 'http',
                desc: '在工作流结果中嵌入同源或受信 HTTP/HTTPS 页面', toolName: 'workflow.embed_page',
                input: { url: '', title: '嵌入页面', height: 480 },
                outputSchema: { type: 'object', required: ['type', 'url', 'title', 'height'], properties: { type: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' }, height: { type: 'integer' }, text: { type: 'string' } } }
            },
            {
                base: 'embed_image', title: '嵌入图片', svgIcon: 'file-text', theme: 'file',
                desc: '在工作流结果中展示图片', toolName: 'workflow.embed_image',
                input: { url: '', alt: '工作流图片', maxWidth: 960, maxHeight: 640 },
                outputSchema: { type: 'object', required: ['type', 'url', 'alt'], properties: { type: { type: 'string' }, url: { type: 'string' }, alt: { type: 'string' }, maxWidth: { type: 'integer' }, maxHeight: { type: 'integer' }, text: { type: 'string' } } }
            },
            {
                base: 'embed_video', title: '嵌入视频', svgIcon: 'globe', theme: 'http',
                desc: '在工作流结果中展示带控件的视频', toolName: 'workflow.embed_video',
                input: { url: '', title: '工作流视频', height: 420 },
                outputSchema: { type: 'object', required: ['type', 'url', 'title'], properties: { type: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' }, height: { type: 'integer' }, text: { type: 'string' } } }
            },
            {
                base: 'embed_audio', title: '嵌入音频', svgIcon: 'message', theme: 'http',
                desc: '在工作流结果中展示带控件的音频', toolName: 'workflow.embed_audio',
                input: { url: '', title: '工作流音频' },
                outputSchema: { type: 'object', required: ['type', 'url', 'title'], properties: { type: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } } }
            },
            {
                base: 'link_card', title: '链接卡片', svgIcon: 'globe', theme: 'http',
                desc: '生成带标题和说明的安全链接卡片', toolName: 'workflow.link_card',
                input: { url: '', title: '打开链接', description: '' },
                outputSchema: { type: 'object', required: ['type', 'url', 'title'], properties: { type: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, text: { type: 'string' } } }
            }
        ]
    }
];

function toolValue(tool) {
    return String(tool?.fullName || tool?.name || '').trim();
}

function toolShortValue(tool) {
    return toolValue(tool).replace(/^mcp\.\d+\./, '');
}

function resolvePresetTool(preset, tools = []) {
    const list = Array.isArray(tools) ? tools : [];
    if (preset?.toolName) {
        return list.find(tool => toolValue(tool) === preset.toolName || toolShortValue(tool) === preset.toolName) || null;
    }
    const patterns = Array.isArray(preset?.patterns) ? preset.patterns.map(item => String(item).toLowerCase()) : [];
    if (!patterns.length) return null;
    return list.find(tool => {
        const value = toolValue(tool).toLowerCase();
        const title = String(tool?.title || '').toLowerCase();
        return patterns.some(pattern => value.includes(pattern) || title.includes(pattern));
    }) || null;
}

function presetAvailability(preset, tools = []) {
    const tool = resolvePresetTool(preset, tools);
    if (tool && preset?.requiresSandbox && tool.sandboxAvailable !== true) {
        return {
            available: false,
            tool,
            reason: '当前服务端未启用受控 Worker，暂不能运行此动态代码节点'
        };
    }
    return {
        available: Boolean(tool),
        tool,
        reason: tool ? '' : (preset?.unavailableReason || `当前没有可用的“${preset?.title || '节点'}”工具`)
    };
}

function buildPreset(preset, context = {}) {
    const input = typeof preset?.getInput === 'function' ? preset.getInput(context) : (preset?.input || {});
    return {
        base: preset.base,
        title: preset.title,
        toolName: preset.toolName || '',
        patterns: preset.patterns || [],
        standalone: preset.standalone === true,
        openWizard: preset.openWizard === true,
        input: input && typeof input === 'object' && !Array.isArray(input) ? structuredCloneSafe(input) : {},
        inputSchema: structuredCloneSafe(preset.inputSchema || {}),
        outputSchema: structuredCloneSafe(preset.outputSchema || {})
    };
}

function structuredCloneSafe(value) {
    try {
        return JSON.parse(JSON.stringify(value || {}));
    } catch (e) {
        return {};
    }
}

function allPresets() {
    return NODE_PRESET_GROUPS.flatMap(group => group.items);
}

window.Pivot.exposeModule('agent.dagNodePresets', {
    groups: NODE_PRESET_GROUPS,
    all: allPresets,
    build: buildPreset,
    resolveTool: resolvePresetTool,
    availability: presetAvailability
});
})();
