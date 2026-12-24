/** Public provider-client transport and types used by cross-workspace test harnesses. */
export { supportsVisionInput, AbortTurnError, normalizeOpenAIBaseUrl, OpenAICompatibleClient, OpenAICompatibleError, ProviderContentFilteredError,
  readOfficialDeepSeekModelEvidence, officialDeepSeekRequestDigest } from '../src/client.ts';
export type {
  ChatCompletionClient,
  ChatProviderCall,
  ChatRequest,
  ChatResponse,
  ChatUsage,
  ChatToolArgumentDelta,
} from '../src/client.ts';
