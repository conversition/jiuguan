/** @author Codex @date 2026-10-16 @version 1.0
 * Source-level facade for testing real host prompt assembly without copying its slot contract.
 */
export {
  type AssembleInput,
  assembleTurn,
  DEFAULT_SYSTEM_CORE,
  estimateTokens,
  promptInputBudgetFromContextProfile,
  resolveSafePromptInputBudget,
} from '../src/assembly.ts';
