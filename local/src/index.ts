/**
 * 本地运行时公开入口。
 *
 * 分层（设计文档 §3）：本地是"厚"的一层——执行、文件访问、记忆、权限落地。
 * 服务端只搬消息，git 管项目文件。
 */

export * from './paths.js';
export * from './fsx.js';
export * from './workspace.js';
export * from './config.js';
export * from './dict.js';
export * from './dict-codes.js';
export * from './message.js';
export * from './conversation.js';
export * from './identity.js';
export * from './serve.js';
export * from './patch.js';
export * from './taskboard.js';
export * from './turn.js';
export * from './wake.js';
export * from './assemble.js';
export * from './runtime.js';
export * from './model.js';
export * from './decide.js';
export * from './worker.js';
export * from './worker-factory.js';
export * from './agent-state.js';
export * from './compaction.js';
export * from './tools.js';
export * from './tools-fs.js';
export * from './tool-loop.js';
export * from './agent-workspace.js';
export * from './auth.js';
export * from './agent-activity.js';
export * from './agent-taskboard.js';
export * from './tools-taskboard.js';
export * from './model-stream.js';
export * from './broadcast.js';
export * from './process.js';
export * from './peer-bus.js';
export * from './memory-ledger.js';
export * from './memory-extract.js';
export * from './memory-consolidate.js';
export * from './memory-decay.js';
export * from './memory-sleep.js';
export * from './memory-extract-run.js';
export * from './tool-failure-self.js';
export * from './silence-stats.js';
export * from './overlap-self.js';
export * from './interrupt-self.js';
