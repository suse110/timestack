/** 刚结束的「无任务离座」信号（供补时浮条预填）。App 的离座轮询写入，actions 消费。 */
export const presence: { lastAway: { endedAt: number; awayMs: number } | null } = { lastAway: null };
