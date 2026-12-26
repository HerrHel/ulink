/**
 * tools.ts — ULink Agent 工业级标准 Function Calling / Tool Calling 规范体系
 *
 * 遵循 OpenAI Tool Calling 标准格式（type: 'function', function: { name, description, parameters }）
 * 支持的大模型自主调用（顺序与 ULINK_AGENT_TOOLS 数组一致，共 16 个）：
 * audit_vault 全库体检 / inbox_zero 收件箱清零 / enrich_bookmarks 批量补齐备注标签 / create_workspace 主题工作台 / merge_duplicates 查重合并 /
 * heal_deadlinks 死链自愈 / export_data 导出备份（HITL）/ plan_task_dag 多步规划 / preview_draft_diff 演练草稿 /
 * read_webpage 读网页 / batch_tag_bookmarks 批量打标 / manage_categories / manage_tags / manage_bookmarks /
 * manage_workspaces / manage_settings（主题 / 布局 / 导航 / 清空回收站）。
 *
 * 2026-11-29 token 瘦身（docs/AI_TOKEN_AUDIT.md）：工具定义每次请求（含每轮 Agent 续轮）都整份发送，
 * 原 18 个工具 9115 字符（MiMo 实测 3733 tokens），占一次对话输入的一半以上。本次：
 *  - 去掉与 manage_settings 重复的 toggle_theme / change_view（同一套实现）；
 *  - 去掉已下线的 deep_read_video（调用恒为未执行，只会误导模型）；
 *  - manage_settings 去掉 export_data 动作：该分支只回一句「请在卡片中确认下载」，既不出卡片也不导出，
 *    导出统一走 export_data 工具（真导出 + 二次确认）；
 *  - 去掉全部 reason 参数（执行层从不读取，只会让模型多生成一段说明、拖慢出字）；
 *  - 描述压缩到「做什么 + 何时调用 + 安全约束」。
 * 旧会话里的已删工具调用仍由 useAiChatAgent 的分发分支兼容执行。
 * 数量以 ULINK_AGENT_TOOLS 数组为准，增删工具须同步本注释。
 */

export interface AgentToolParamProperty {
  type: string
  description?: string
  enum?: string[]
  items?: {
    type: string
    description?: string
    properties?: Record<string, AgentToolParamProperty>
    required?: string[]
    items?: { type: string }
  }
}

export interface AgentToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, AgentToolParamProperty>
      required?: string[]
    }
  }
}

export const ULINK_AGENT_TOOLS: AgentToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'audit_vault',
      description: '全库健康体检：健康分、重复、未分类、标签覆盖、死链统计，并出体检卡片。仅在用户要体检时调用；体检后不要再自行调用写工具。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inbox_zero',
      description: '整理未分类书签：按域名与分类相似度聚类、同站子页挂到主页面下，生成一键归类卡片（用户确认后才执行，可撤销）。用户要整理未分类 / 收件箱时调用。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'enrich_bookmarks',
      description: '全库批量补备注 / 标签，出预览卡片待确认。',
      parameters: {
        type: 'object',
        properties: {
          field: { type: 'string', enum: ['notes', 'tags'] },
          rewrite: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_workspace',
      description: '按主题规划工作台（笔记组）并出装配卡片，用户点卡片确认后才创建。',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            description: '工作台主题，如「UI 设计工作台」',
          },
          targetCategory: {
            type: 'string',
            description: '归属分类名（尽量选现有分类）',
          },
        },
        required: ['topic'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'merge_duplicates',
      description: '查重并合并重复书签（相同或等价 URL）。默认只扫描出清单卡片；用户明确要求合并时传 confirm:true（仍需用户在卡片上确认，多余副本进回收站可撤销）。不要用 manage_bookmarks 逐个删重复项。',
      parameters: {
        type: 'object',
        properties: {
          confirm: {
            type: 'boolean',
            description: '用户明确要求合并时为 true；只查重不传',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'heal_deadlinks',
      description: '为已失效书签生成平替候选卡片，替换前需用户确认。仅在用户要求修复死链时调用。',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '失效书签的标题 / URL / ID；全库填 "all"',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'export_data',
      description: '导出全量书签、笔记与分类备份（执行前请求用户二次确认）。仅在用户明确要求备份或导出时调用。',
      parameters: {
        type: 'object',
        properties: {
          format: {
            type: 'string',
            description: '导出格式',
            enum: ['json', 'html'],
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'plan_task_dag',
      description: '复杂多步治理需求：生成带依赖关系的执行规划卡片（如扫描 → 草稿 → 批量归档 → 验证）。',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '规划名称',
          },
          description: {
            type: 'string',
            description: '目标简述',
          },
          steps: {
            type: 'array',
            description: '步骤列表',
            items: {
              type: 'object',
              properties: {
                id: {
                  type: 'string',
                  description: '步骤 ID',
                },
                title: {
                  type: 'string',
                  description: '步骤标题',
                },
                desc: {
                  type: 'string',
                  description: '说明',
                },
                actionName: {
                  type: 'string',
                  description: '对应工具名，如 audit_vault / inbox_zero',
                },
                actionArgs: {
                  type: 'object',
                  description: '工具参数',
                },
                dependsOn: {
                  type: 'array',
                  items: {
                    type: 'string',
                  },
                  description: '前置步骤 ID',
                },
              },
            },
          },
        },
        required: ['title', 'steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'preview_draft_diff',
      description: '批量重组 / 合并前生成可勾选的演练草稿，供用户审查后确认。',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '草稿类型',
            enum: ['inbox', 'dedup'],
          },
        },
        required: ['target'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_webpage',
      description: '抓取公开网址的正文与标题描述。用户给了网址要总结或分析时调用；禁止内网地址。',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '完整网址（http:// 或 https://）',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'batch_tag_bookmarks',
      description: '给指定书签批量写入标签属性。用户确认打标方案或明确要求打标签时调用。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: '待打标书签',
            items: {
              type: 'object',
              properties: {
                bookmarkId: {
                  type: 'string',
                  description: '书签 ID（若已知）',
                },
                url: {
                  type: 'string',
                  description: '书签 URL',
                },
                title: {
                  type: 'string',
                  description: '书签标题',
                },
                tags: {
                  type: 'array',
                  items: {
                    type: 'string',
                  },
                  description: '标签名列表',
                },
              },
              required: ['tags'],
            },
          },
        },
        required: ['items'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_categories',
      description: '分类管理：新建、重命名、删除（进回收站，需用户确认）、恢复、改颜色 / 图标。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: '动作',
            enum: ['create', 'rename', 'delete', 'restore', 'update_color', 'update_icon'],
          },
          name: {
            type: 'string',
            description: '目标分类名',
          },
          newName: {
            type: 'string',
            description: '重命名后的名称',
          },
          categoryId: {
            type: 'string',
            description: '分类 ID（若已知）',
          },
          color: {
            type: 'string',
            description: '十六进制颜色',
          },
          icon: {
            type: 'string',
            description: '图标名',
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_tags',
      description: '标签属性管理：新建、重命名、删除（需用户确认）、恢复。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: '动作',
            enum: ['create', 'rename', 'delete', 'restore'],
          },
          name: {
            type: 'string',
            description: '标签名',
          },
          newName: {
            type: 'string',
            description: '新标签名',
          },
          tagId: {
            type: 'string',
            description: '标签 ID（若已知）',
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_bookmarks',
      description: '书签管理：添加、更新资料、移动分类（需确认）、父子嵌套 / 解除、置顶切换、删除进回收站（需确认）、恢复。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'update', 'move', 'delete', 'restore', 'set_parent', 'remove_parent', 'toggle_pin'],
          },
          target: {
            type: 'string',
            description: '目标书签的名称/网址/ID',
          },
          url: {
            type: 'string',
            description: '完整网址',
          },
          title: {
            type: 'string',
          },
          notes: {
            type: 'string',
            description: '备注',
          },
          icon: {
            type: 'string',
            description: '图标 URL',
          },
          targetCategory: {
            type: 'string',
            description: '目标分类名（用现有分类原名）',
          },
          targetParent: {
            type: 'string',
            description: '父书签的名称/网址/ID',
          },
          tags: {
            type: 'array',
            items: {
              type: 'string',
            },
            description: '标签名列表',
          },
          allowDuplicate: {
            type: 'boolean',
            description: '已有同一网页仍再存一份，用户明确要求才传',
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_workspaces',
      description: '工作台（笔记组）管理：新建、重命名、编辑笔记、增删成员书签、删除（需确认）、恢复。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: '动作',
            enum: ['create', 'rename', 'delete', 'restore', 'add_bookmarks', 'remove_bookmarks', 'update_notes'],
          },
          name: {
            type: 'string',
            description: '工作台名称',
          },
          newName: {
            type: 'string',
            description: '新名称',
          },
          workspaceId: {
            type: 'string',
            description: '工作台 ID（若已知）',
          },
          notes: {
            type: 'string',
            description: '笔记正文（纯文本或 Markdown）',
          },
          targetCategory: {
            type: 'string',
            description: '所属分类名',
          },
          bookmarkQueries: {
            type: 'array',
            items: {
              type: 'string',
            },
            description: '要加入或移出的书签名称 / 网址 / ID',
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_settings',
      description: '界面偏好与导航：切换主题、切换布局、跳转到分类 / 工作台 / 回收站 / 设置、清空回收站（不可撤销，需确认）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: '动作',
            enum: ['toggle_theme', 'change_view', 'navigate', 'empty_trash'],
          },
          themeMode: {
            type: 'string',
            description: '主题',
            enum: ['dark', 'light', 'auto'],
          },
          viewLayout: {
            type: 'string',
            description: '布局',
            enum: ['grid', 'list', 'compact'],
          },
          navigateTarget: {
            type: 'string',
            description: '导航目标',
            enum: ['category', 'workspace', 'trash', 'settings'],
          },
          targetName: {
            type: 'string',
            description: '目标分类名或工作台名',
          },
        },
        required: ['action'],
      },
    },
  },
]
