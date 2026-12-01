/**
 * AI 模块配置（第二、三期实现具体功能）。
 * 面向 OpenAI 兼容接口，DeepSeek / Qwen / GLM 的私有化部署都适用。
 */

export interface AiConfig {
  /** 形如 http://10.x.x.x:8000/v1 */
  baseUrl: string;
  /** 部署侧的模型名，如 deepseek-v3、qwen2.5-72b-instruct、glm-4 */
  model: string;
  apiKey?: string;
  /** 记录过程要即时响应，单独指定一个小模型；不填则与 model 相同 */
  fastModel?: string;
  /** 是否允许把备注原文发给模型；关闭时只发统计数据 */
  allowNotes: boolean;
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  baseUrl: "",
  model: "",
  apiKey: "",
  fastModel: "",
  allowNotes: false,
};

export const AI_FEATURES = [
  { id: "ask", phase: 2, name: "自然语言问时间" },
  { id: "report_draft", phase: 2, name: "周报/月报自动成稿" },
  { id: "note_expand", phase: 2, name: "备注扩写" },
  { id: "pattern", phase: 2, name: "模式发现" },
  { id: "window_classify", phase: 3, name: "窗口标题识别" },
  { id: "away_archive", phase: 3, name: "空闲归来归档" },
  { id: "smart_bucket", phase: 3, name: "导入智能分桶" },
  { id: "slot_bootstrap", phase: 3, name: "一句话建方块" },
] as const;
