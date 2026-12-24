/** P5.2-A4：secured 模式唯一 route-access manifest。未命中即默认拒绝。 */
import type { DeviceScopeValue } from '../../packages/server-auth/src/index.ts';

export type RouteBodyMode = 'none' | 'json' | 'multipart' | 'binary' | 'dsh';
export type RouteRateGroup = 'public' | 'read' | 'chat' | 'creation' | 'assets' | 'settings' | 'admin' | 'voice-upload' | 'session-pack' | 'video-draft' | 'extension';

export interface RouteAccessPolicy {
  method: string;
  template: string;
  access: 'public' | 'protected';
  scope?: DeviceScopeValue;
  body: RouteBodyMode;
  csrf: 'none' | 'unsafe' | 'always';
  rateGroup: RouteRateGroup;
  stream?: boolean;
  prefix?: boolean;
}

export type RouteCredentialState =
  | { kind: 'anonymous' }
  | { kind: 'invalid' }
  | { kind: 'authenticated'; scopes: readonly DeviceScopeValue[] };

export type RouteAccessDecision =
  | { allowed: true }
  | { allowed: false; status: 401 | 403 | 404; code: 'route-denied' | 'auth-required' | 'auth-invalid' | 'scope-required' | 'admin-required' };

const publicRoute = (method: string, template: string, body: RouteBodyMode = 'none'): RouteAccessPolicy => ({
  method, template, access: 'public', body, csrf: 'none', rateGroup: 'public',
});
const protectedRoute = (
  method: string,
  template: string,
  scope: DeviceScopeValue | undefined,
  rateGroup: RouteRateGroup,
  options: Partial<Pick<RouteAccessPolicy, 'body' | 'csrf' | 'stream' | 'prefix'>> = {},
): RouteAccessPolicy => ({
  method,
  template,
  access: 'protected',
  ...(scope ? { scope } : {}),
  body: options.body ?? (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? 'json' : 'none'),
  csrf: options.csrf ?? 'unsafe',
  rateGroup,
  ...(options.stream ? { stream: true } : {}),
  ...(options.prefix ? { prefix: true } : {}),
});

export const ROUTE_ACCESS_MANIFEST: readonly RouteAccessPolicy[] = Object.freeze([
  publicRoute('GET', '/health'),
  publicRoute('GET', '/api/capabilities'),
  publicRoute('POST', '/api/auth/pair', 'json'),
  publicRoute('GET', '/api/assets/content/:assetId'),
  publicRoute('HEAD', '/api/assets/content/:assetId'),
  publicRoute('GET', '/api/assets/download/:assetId/:format'),
  publicRoute('HEAD', '/api/assets/download/:assetId/:format'),

  protectedRoute('GET', '/api/auth/session', undefined, 'read'),
  protectedRoute('POST', '/api/auth/logout', undefined, 'read'),
  protectedRoute('POST', '/api/auth/pairing-codes', 'admin', 'admin'),
  protectedRoute('GET', '/api/auth/devices', 'admin', 'admin'),
  protectedRoute('POST', '/api/auth/devices/:deviceId/revoke', 'admin', 'admin'),
  protectedRoute('POST', '/api/auth/revoke-all', 'admin', 'admin'),

  protectedRoute('*', '/ext/', 'admin', 'extension', { body: 'dsh', prefix: true }),
  protectedRoute('GET', '/api/assets/local', 'read', 'read'),
  // P8-02：唯一 multipart 核心路由；其余 unsafe /api 继续由中央策略强制 JSON。
  protectedRoute('POST', '/api/assets/import', 'assets.write', 'assets', { body: 'multipart' }),
  protectedRoute('GET', '/api/card/:file', 'read', 'read'),
  protectedRoute('POST', '/api/card/save', 'assets.write', 'assets'),
  protectedRoute('GET', '/api/session/:sessionId/character-modules', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/character-modules', 'admin', 'admin'),
  protectedRoute('PATCH', '/api/session/:sessionId/character-modules/:moduleId', 'admin', 'admin'),
  protectedRoute('POST', '/api/session/:sessionId/character-modules/:moduleId/revise', 'admin', 'admin'),
  protectedRoute('GET', '/api/session/:sessionId/character-modules/:moduleId/export', 'read', 'read'),
  protectedRoute('GET', '/api/cards', 'read', 'read'),
  protectedRoute('GET', '/api/sessions', 'read', 'read'),
  protectedRoute('POST', '/api/session-pack', 'admin', 'session-pack'),
  protectedRoute('POST', '/api/session-pack/upload', 'admin', 'session-pack',{body:'binary'}),
  protectedRoute('GET', '/api/session-pack/:id', 'admin', 'read'),
  protectedRoute('GET', '/api/session-pack/:id/download', 'admin', 'read'),
  protectedRoute('POST', '/api/log', 'admin', 'admin'),
  protectedRoute('GET', '/api/plugins', 'admin', 'admin'),
  protectedRoute('POST', '/api/plugins/install', 'admin', 'admin'),
  protectedRoute('POST', '/api/plugins/:id/:action', 'admin', 'admin'),
  protectedRoute('POST', '/api/snapshots', 'admin', 'admin'),

  protectedRoute('POST', '/api/session/new', 'chat', 'chat', { stream: true }),
  protectedRoute('POST', '/api/session/resume', 'chat', 'chat'),
  protectedRoute('POST', '/api/turn-jobs', 'chat', 'chat'),
  protectedRoute('GET', '/api/turn-jobs/:runId', 'chat', 'chat'),
  protectedRoute('GET', '/api/turn-jobs/:runId/candidate', 'chat', 'chat'),
  protectedRoute('GET', '/api/turn-jobs/:runId/policy-recovery', 'chat', 'chat'),
  protectedRoute('POST', '/api/turn-jobs/:runId/cancel', 'chat', 'chat'),
  protectedRoute('GET', '/api/maintenance', 'admin', 'admin'),
  protectedRoute('POST', '/api/maintenance/control', 'admin', 'admin'),
  protectedRoute('GET', '/api/maintenance-jobs/:runId', 'read', 'read'),
  protectedRoute('POST', '/api/maintenance-jobs/:runId/cancel', 'admin', 'admin'),
  protectedRoute('GET', '/api/session/:sessionId/maintenance', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/maintenance/settings', 'admin', 'admin'),
  protectedRoute('POST', '/api/session/:sessionId/maintenance-jobs', 'admin', 'admin'),
  protectedRoute('GET', '/api/session/:sessionId/character-learning/settings', 'read', 'read'),
  protectedRoute('PATCH', '/api/session/:sessionId/character-learning/settings', 'admin', 'admin'),
  protectedRoute('GET', '/api/session/:sessionId/character-learning/jobs', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/character-learning/jobs', 'admin', 'admin'),
  protectedRoute('GET', '/api/session/:sessionId/character-learning/jobs/:jobId/candidates/:candidateId', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/character-learning/jobs/:jobId/candidates/:candidateId/revisions', 'admin', 'admin'),
  protectedRoute('POST', '/api/session/:sessionId/character-learning/jobs/:jobId/candidates/:candidateId/adopt-reviewed', 'admin', 'admin'),
  protectedRoute('POST', '/api/session/:sessionId/character-learning/jobs/:jobId/candidates/:candidateId/publish', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/packs', 'read', 'read'),
  protectedRoute('GET', '/api/voice/library/profiles', 'read', 'read'),
  protectedRoute('GET', '/api/voice/library/profiles/:voiceId/storage', 'read', 'read'),
  protectedRoute('GET', '/api/voice/library/profiles/:voiceId/language-mode', 'read', 'read'),
  protectedRoute('PUT', '/api/voice/library/profiles/:voiceId/language-mode', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/storage-overview', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/library/profiles', 'admin', 'admin'),
  protectedRoute('DELETE', '/api/voice/library/profiles/:voiceId', 'admin', 'admin', { body: 'none' }),
  protectedRoute('PUT', '/api/voice/library/profiles/:voiceId', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/library/profiles/:voiceId/samples', 'read', 'read'),
  protectedRoute('PUT', '/api/voice/library/profiles/:voiceId/samples/:sampleId', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/library/profiles/:voiceId/samples/:sampleId/review-audio', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/library/profiles/:voiceId/samples/:sampleId/audio', 'read', 'read'),
  protectedRoute('POST', '/api/voice/imports/files', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/imports/plans', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/imports/plans', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/plans/:jobId/files', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/plans/:jobId/progress', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/files', 'admin', 'read'),
  protectedRoute('PUT', '/api/voice/imports/:jobId/files/:fileId/chunks/:index', 'admin', 'voice-upload', {body:'binary'}),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/chunks', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/imports/:jobId/files/:fileId/complete', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/imports/:jobId/files/:fileId/analyze', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/analysis', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/analysis/candidates', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/prepared', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/prepared/:index/audio', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/imports/:jobId/files/:fileId/prepared/:index/retry', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/speaker', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/imports/:jobId/files/:fileId/speaker', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/speaker/batches', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/candidates/:index/audio', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/imports/:jobId/files/:fileId/candidates/:index/transcript', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/imports/:jobId/files/:fileId/candidates/:index/transcript', 'admin', 'admin'),
  protectedRoute('DELETE', '/api/voice/imports/:jobId/files/:fileId/candidates/:index/transcript', 'admin', 'admin', {body:'none'}),
  protectedRoute('POST', '/api/voice/imports/:jobId/files/:fileId/candidates/:index/publish', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/imports/:jobId/role-mappings', 'admin', 'read'),
  protectedRoute('PUT', '/api/voice/imports/:jobId/role-mappings', 'admin', 'admin'),
  protectedRoute('DELETE', '/api/voice/imports/:jobId/role-mappings', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/imports/:jobId/role-mappings/exact', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/imports/:jobId/role-mappings/exact', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/imports/:jobId/role-mappings/resolve', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/library/profiles/:voiceId/asmr-candidates', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/library/profiles/:voiceId/samples/:sampleId/retouch', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/asmr-distill/pick-folder', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/asmr-distill/jobs', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/asmr-distill/jobs', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/asmr-distill/jobs/:jobId', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/asmr-distill/jobs/:jobId/cancel', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/cosyvoice/speakers', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/tts-config', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/tts-config', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/tts-config/test', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/rvc/scan-register', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/rvc/describe', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/rvc/label', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/preferences', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/preferences', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/jobs/:jobId/segments/:segmentIndex/audio', 'read', 'read'),
  protectedRoute('POST', '/api/voice/jobs/:jobId/segments/:segmentIndex/promote-zh', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/runtime', 'read', 'read'),
  protectedRoute('POST', '/api/voice/runtime', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/auto', 'read', 'read'),
  protectedRoute('PUT', '/api/voice/auto', 'chat', 'creation'),
  protectedRoute('GET', '/api/voice/rvc/candidates', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/rvc/storage', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/training/storage', 'admin', 'read'),
  protectedRoute('GET', '/api/voice/rvc/models', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/rvc/models', 'admin', 'admin'),
  protectedRoute('PUT', '/api/voice/packs/:packId/rvc', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/packs/:packId/delivery', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/bindings', 'read', 'read'),
  protectedRoute('PUT', '/api/voice/bindings', 'chat', 'creation'),
  protectedRoute('POST', '/api/voice/packs', 'admin', 'admin'),
  protectedRoute('GET', '/api/voice/jobs', 'read', 'read'),
  protectedRoute('GET', '/api/voice/source', 'read', 'read'),
  protectedRoute('GET', '/api/voice/folders', 'admin', 'read'),
  protectedRoute('POST', '/api/voice/folders', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/folders/reference', 'admin', 'admin'),
  protectedRoute('POST', '/api/voice/jobs', 'chat', 'creation'),
  protectedRoute('GET', '/api/voice/jobs/:jobId', 'read', 'read'),
  protectedRoute('GET', '/api/voice/jobs/:jobId/timeline', 'read', 'read'),
  protectedRoute('GET', '/api/voice/jobs/:jobId/segment-cache', 'read', 'read'),
  protectedRoute('POST', '/api/voice/jobs/:jobId/segment-cache', 'chat', 'creation'),
  protectedRoute('PUT', '/api/voice/jobs/:jobId/segments/:segmentIndex/feedback', 'chat', 'creation'),
  protectedRoute('POST', '/api/voice/jobs/:jobId/retry', 'chat', 'creation'),
  protectedRoute('POST', '/api/voice/jobs/:jobId/cancel', 'chat', 'creation'),
  protectedRoute('POST', '/api/voice/jobs/:jobId/alternate', 'chat', 'creation'),
  protectedRoute('GET', '/api/voice/assets/:assetId', 'read', 'read'),
  // P7-05：失效通知 SSE。GET 无 CSRF；stream=true 使吊销终止边界自动生效。
  protectedRoute('GET', '/api/events', 'read', 'read', { stream: true }),
  protectedRoute('POST', '/api/turn', 'chat', 'chat', { stream: true }),
  protectedRoute('POST', '/api/session/:sessionId/quiet', 'chat', 'chat'),
  protectedRoute('POST', '/api/session/:sessionId/regenerate', 'chat', 'chat', { stream: true }),
  protectedRoute('GET', '/api/session/:sessionId/worldbook/digest-status', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/body-rule', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/body-rule', 'chat', 'chat'),
  protectedRoute('GET', '/api/session/:sessionId/worldbook/mode', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/worldbook/mode', 'chat', 'chat'),
  protectedRoute('POST', '/api/session/:sessionId/worldbook/dispute', 'chat', 'chat'),
  protectedRoute('POST', '/api/session/:sessionId/worldbook/unpin', 'chat', 'chat'),
  protectedRoute('POST', '/api/session/:sessionId/turn/abort', 'chat', 'chat'),
  protectedRoute('POST', '/api/session/:sessionId/message/delete', 'chat', 'chat'),
  // 旧 Bearer/APK 仍可读 GET；Cookie Web 改走 POST，让浏览器 Origin + CSRF 与生成/缓存副作用语义一致。
  protectedRoute('GET', '/api/session/:sessionId/story-index', 'chat', 'chat', { csrf: 'always' }),
  protectedRoute('POST', '/api/session/:sessionId/story-index', 'chat', 'chat'),
  protectedRoute('POST', '/api/session/:sessionId/delete', 'settings.write', 'settings'),
  protectedRoute('GET', '/api/session/:sessionId/backstage', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/backstage', 'chat', 'chat'),
  protectedRoute('PATCH', '/api/session/:sessionId/backstage/:threadId', 'chat', 'chat'),
  protectedRoute('GET', '/api/session/:sessionId/history', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/agent-control', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/turn-agent-evidence', 'read', 'read'),
  protectedRoute('POST', '/api/agent-control', 'admin', 'admin'),
  // Adult attestation, participant-age and consent are server-side security controls,
  // not ordinary session preferences. Both read and mutation require an admin device;
  // local-only mode remains protected by the loopback-only listener/authority policy.
  protectedRoute('GET', '/api/session/:sessionId/nsfw-scene-safety', 'admin', 'admin'),
  protectedRoute('POST', '/api/session/:sessionId/nsfw-scene-safety', 'admin', 'admin'),
  protectedRoute('GET', '/api/session/:sessionId/config', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/snapshot', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/tool-result-body', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/memory-search', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/memory-state', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/memory-arc', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/memory-meta', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/characters', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/characters/visual-sync', 'chat', 'chat'),
  protectedRoute('PUT', '/api/session/:sessionId/characters/:characterId/visual', 'chat', 'chat'),
  protectedRoute('POST', '/api/session/:sessionId/lorebook-scan', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/variables', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/turn-state', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/shared-scripts', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/state', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/turn-trace', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/state', 'settings.write', 'settings'),
  protectedRoute('GET', '/api/session/:sessionId/state-scopes', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/mvu-state', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/mvu-update', 'chat', 'chat'),
  protectedRoute('GET', '/api/session/:sessionId/worldbook-entries', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/worldbook-update', 'settings.write', 'settings'),
  protectedRoute('POST', '/api/session/:sessionId/variables-replace', 'settings.write', 'settings'),
  protectedRoute('GET', '/api/session/:sessionId/lorebook-entries', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/director', 'chat', 'creation', { stream: true }),
  protectedRoute('GET', '/api/media', 'admin', 'read'),
  protectedRoute('GET', '/api/media/:assetId', 'admin', 'read'),
  protectedRoute('POST', '/api/media', 'admin', 'admin'),
  protectedRoute('POST', '/api/media/upload', 'admin', 'voice-upload',{body:'binary'}),
  protectedRoute('POST', '/api/video/draft', 'admin', 'video-draft'),
  protectedRoute('POST', '/api/video/score/state', 'admin', 'read'),
  protectedRoute('POST', '/api/video/score/inherit', 'admin', 'video-draft'),
  protectedRoute('POST', '/api/video/score/audio', 'admin', 'read'),
  protectedRoute('POST', '/api/video/score/edit', 'admin', 'video-draft'),
  protectedRoute('POST', '/api/video/score/preview', 'admin', 'creation'),
  protectedRoute('POST', '/api/video/score/publish', 'admin', 'creation'),
  protectedRoute('POST', '/api/video/score/advise', 'admin', 'creation'),
  protectedRoute('POST', '/api/video/state', 'admin', 'read'),
  protectedRoute('POST', '/api/video', 'admin', 'creation'),
  protectedRoute('GET', '/api/screenplay/examples/umbrella', 'read', 'read'),
  protectedRoute('GET', '/api/art/danbooru/character-traits', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/art/modules/refine-character', 'chat', 'creation'),
  protectedRoute('GET', '/api/art/danbooru/search', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/art/:id/vision-feedback', 'chat', 'creation'),
  protectedRoute('GET', '/api/session/:sessionId/art/scene-memos', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/art/scene-memos', 'chat', 'creation'),
  protectedRoute('PATCH', '/api/session/:sessionId/art/scene-memos/:memoId', 'chat', 'creation'),
  protectedRoute('DELETE', '/api/session/:sessionId/art/scene-memos/:memoId', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/art/scene-memos/:memoId/promote-lorebook', 'settings.write', 'settings'),
  protectedRoute('GET', '/api/session/:sessionId/art/scene-lock', 'read', 'read'),
  protectedRoute('PUT', '/api/session/:sessionId/art/scene-lock', 'chat', 'settings'),
  protectedRoute('GET', '/api/session/:sessionId/art/modules', 'read', 'read'),
  protectedRoute('PUT', '/api/session/:sessionId/art/modules', 'chat', 'settings'),
  protectedRoute('POST', '/api/session/:sessionId/art/modules/apply', 'chat', 'creation'),
  protectedRoute('GET', '/api/screenplay/art/styles', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/screenplay/art/styles', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/art/:messageId/revise', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/art/revise', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/art/:messageId/render', 'chat', 'creation'),
  protectedRoute('GET', '/api/screenplay/art/service', 'read', 'read'),
  protectedRoute('POST', '/api/screenplay/art/service', 'admin', 'admin'),
  protectedRoute('GET', '/api/session/:sessionId/art', 'read', 'read'),
  protectedRoute('PUT', '/api/session/:sessionId/art', 'chat', 'settings'),
  protectedRoute('DELETE', '/api/session/:sessionId/art/:id', 'chat', 'creation'),
  protectedRoute('GET', '/api/session/:sessionId/art/:id/image', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/art/outline', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/art/atmosphere', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/art/plan', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/art/cancel', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/art/render', 'chat', 'creation'),
  protectedRoute('GET', '/api/session/:sessionId/screenplay/:messageId/art/bindings', 'read', 'read'),
  protectedRoute('PUT', '/api/session/:sessionId/screenplay/:messageId/art/bindings', 'chat', 'video-draft'),
  protectedRoute('GET', '/api/session/:sessionId/screenplay/:messageId', 'read', 'read'),
  protectedRoute('PUT', '/api/session/:sessionId/screenplay/:messageId', 'chat', 'creation'),
  protectedRoute('GET', '/api/session/:sessionId/screenplay/:messageId/shots', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/shots/compile', 'chat', 'video-draft'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/shots/rewrite', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/shots/adopt', 'chat', 'video-draft'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/shots/sync', 'chat', 'video-draft'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/groups', 'chat', 'creation'),
  protectedRoute('PATCH', '/api/session/:sessionId/screenplay/:messageId/groups/:groupId', 'chat', 'video-draft'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/proposal', 'chat', 'creation'),
  protectedRoute('GET', '/api/session/:sessionId/screenplay/:messageId/materials', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/materials', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/screenplay/:messageId/materials/handoff', 'chat', 'video-draft'),
  protectedRoute('POST', '/api/session/:sessionId/creative', 'chat', 'creation'),
  protectedRoute('GET', '/api/session/:sessionId/creative', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/creative/:creativeId', 'read', 'read'),
  protectedRoute('GET', '/api/session/:sessionId/creative/:creativeId/board/:boardId', 'read', 'read'),
  protectedRoute('POST', '/api/session/:sessionId/creative/:creativeId', 'chat', 'creation', { stream: true }),
  protectedRoute('POST', '/api/session/:sessionId/creative/:creativeId/background', 'chat', 'creation'),
  protectedRoute('POST', '/api/session/:sessionId/director/video-prompt', 'chat', 'creation', { stream: true }),

  protectedRoute('GET', '/api/providers', 'admin', 'admin'),
  protectedRoute('POST', '/api/providers/select', 'admin', 'admin'),
  protectedRoute('GET', '/api/agent-provider', 'admin', 'admin'),
  protectedRoute('POST', '/api/agent-provider', 'admin', 'admin'),
  protectedRoute('GET', '/api/providers/:id/models', 'admin', 'admin'),
  protectedRoute('POST', '/api/providers/:id/health', 'admin', 'admin'),
  protectedRoute('GET', '/api/provider', 'admin', 'admin'),
  protectedRoute('GET', '/api/provider/generation', 'admin', 'admin'),
  protectedRoute('POST', '/api/provider/generation', 'admin', 'admin'),
  protectedRoute('POST', '/api/provider/test', 'admin', 'admin'),
  protectedRoute('POST', '/api/provider/key', 'admin', 'admin'),
  protectedRoute('POST', '/api/provider/save', 'admin', 'admin'),
  protectedRoute('GET', '/api/provider/history', 'admin', 'admin'),
  protectedRoute('POST', '/api/provider/history/delete', 'admin', 'admin'),

  protectedRoute('GET', '/api/assets/status', 'read', 'read'),
  protectedRoute('POST', '/api/assets/scan', 'assets.write', 'assets'),
  protectedRoute('POST', '/api/assets/preload', 'assets.write', 'assets', { stream: true }),
  protectedRoute('POST', '/api/assets/capabilities', 'read', 'assets'),
  protectedRoute('POST', '/api/assets/download-capabilities', 'read', 'assets'),
  protectedRoute('GET', '/api/assets/img', 'read', 'assets'),
  protectedRoute('POST', '/api/assets/cache/clear', 'assets.write', 'assets'),
  protectedRoute('POST', '/api/assets/page', 'assets.write', 'assets'),
  protectedRoute('POST', '/api/assets/override', 'assets.write', 'assets'),

  protectedRoute('POST', '/api/regex/test', 'read', 'read'),
  protectedRoute('GET', '/api/regex-rules', 'read', 'read'),
  protectedRoute('POST', '/api/regex-rules/save', 'settings.write', 'settings'),
  protectedRoute('POST', '/api/regex-rules/delete', 'settings.write', 'settings'),
  protectedRoute('POST', '/api/regex-rules/import-card', 'settings.write', 'settings'),
  protectedRoute('POST', '/api/card/import', 'assets.write', 'assets'),
  protectedRoute('POST', '/api/card/import-worldbook', 'assets.write', 'assets'),
  protectedRoute('POST', '/api/card/delete', 'assets.write', 'assets'),
  protectedRoute('GET', '/api/card/:file/raw', 'read', 'read'),
  protectedRoute('GET', '/api/card/:file/png', 'read', 'read'),
  protectedRoute('POST', '/api/preset/import', 'assets.write', 'assets'),
  protectedRoute('GET', '/api/preset/:file/raw', 'read', 'read'),
  protectedRoute('POST', '/api/worldbook/import', 'assets.write', 'assets'),
  protectedRoute('GET', '/api/worldbook/:file/raw', 'read', 'read'),
  protectedRoute('GET', '/api/presets', 'read', 'read'),
  protectedRoute('GET', '/api/preset/:file', 'read', 'read'),
  protectedRoute('POST', '/api/preset/save', 'assets.write', 'assets'),
  protectedRoute('POST', '/api/preset/delete', 'assets.write', 'assets'),
  protectedRoute('GET', '/api/worldbooks', 'read', 'read'),
  protectedRoute('GET', '/api/worldbook/:file', 'read', 'read'),
  protectedRoute('POST', '/api/worldbook/save', 'assets.write', 'assets'),
  protectedRoute('POST', '/api/worldbook/delete', 'assets.write', 'assets'),

  protectedRoute('GET', '/api/skills', 'read', 'read'),
  protectedRoute('GET', '/api/skills/shadow-metrics', 'read', 'read'),
  protectedRoute('POST', '/api/skills/match', 'read', 'read'),
  protectedRoute('POST', '/api/skills/add', 'settings.write', 'settings'),
  protectedRoute('POST', '/api/skills/import-style', 'settings.write', 'settings'),
  // Phase F：每轮实际命中与拒绝理由（只读投影，数据源为 agent_admission_decision）。
  protectedRoute('GET', '/api/agent/admission-decisions', 'admin', 'admin'),
  protectedRoute('POST', '/api/skills/:name/:action', 'settings.write', 'settings'),
  protectedRoute('GET', '/api/storyboard/workflows', 'read', 'read'),
  protectedRoute('POST', '/api/novel/extract', 'chat', 'creation'),
  protectedRoute('POST', '/api/storyboard/jobs', 'chat', 'creation'),
  protectedRoute('GET', '/api/storyboard/jobs', 'read', 'read'),
  protectedRoute('GET', '/api/storyboard/jobs/:jobId', 'read', 'read'),
  protectedRoute('POST', '/api/storyboard/jobs/:jobId/cancel', 'chat', 'creation'),
  protectedRoute('POST', '/api/storyboard/run', 'chat', 'creation', { stream: true }),
  protectedRoute('POST', '/api/storyboard/video-prompt', 'chat', 'creation', { stream: true }),
  protectedRoute('GET', '/api/quality/report', 'admin', 'admin'),
  protectedRoute('GET', '/api/quality/overrides', 'admin', 'admin'),
  protectedRoute('POST', '/api/quality/overrides', 'admin', 'admin'),
  protectedRoute('GET', '/api/health', 'admin', 'admin'),
]);

function matchesTemplate(template: string, pathname: string): boolean {
  const expected = template.split('/');
  const actual = pathname.split('/');
  if (expected.length !== actual.length) return false;
  return expected.every((segment, index) => {
    if (!segment.startsWith(':')) return segment === actual[index];
    const value = actual[index] ?? '';
    if (template === '/api/card/:file') {
      try {
        const file=decodeURIComponent(value);
        return /^[a-f0-9]{24}$/.test(file) || /^[^./\\][^/\\]*\.(json|png)$/i.test(file);
      } catch { return false; }
    }
    if (template === '/api/assets/content/:assetId') return /^[a-f0-9]{24}$/.test(value);
    if (template === '/api/assets/download/:assetId/:format') {
      return segment === ':assetId' ? /^[a-f0-9]{24}$/.test(value) : /^(json|png)$/.test(value);
    }
    return value.length > 0;
  });
}

export function matchRouteAccess(method: string, pathname: string): RouteAccessPolicy | null {
  const normalizedMethod = method.toUpperCase();
  for (const policy of ROUTE_ACCESS_MANIFEST) {
    if (policy.method !== '*' && policy.method !== normalizedMethod) continue;
    if (policy.prefix ? pathname.startsWith(policy.template) : matchesTemplate(policy.template, pathname)) {
      return policy;
    }
  }
  return null;
}

/**
 * Returns the session identity for any authenticated path-addressed session
 * route. The deletion endpoint itself owns the fence transition and is
 * intentionally excluded. Once privacy is committed, reads and writes are
 * equally unreachable. Body-addressed routes are guarded at their typed
 * service boundary because their session identity is not in the path.
 */
export function sessionScopedRouteTarget(
  policy: RouteAccessPolicy | null,
  pathname: string,
): string | null {
  if (!policy) return null;
  if (policy.template === '/api/session/:sessionId/delete') return null;
  if (!policy.template.startsWith('/api/session/:sessionId/')) return null;
  const templateSegments = policy.template.split('/');
  const pathSegments = pathname.split('/');
  const index = templateSegments.indexOf(':sessionId');
  if (index < 0 || pathSegments.length !== templateSegments.length) return null;
  const sessionId = pathSegments[index] ?? '';
  return sessionId.length > 0 ? sessionId : null;
}

/** 纯授权判定供中央 server 管线与逐模板矩阵测试共用；认证密码学校验仍由 AuthRuntime 负责。 */
export function decideRouteAccess(
  policy: RouteAccessPolicy | null,
  credential: RouteCredentialState,
): RouteAccessDecision {
  if (!policy) return { allowed: false, status: 404, code: 'route-denied' };
  if (policy.access === 'public') return { allowed: true };
  if (credential.kind === 'anonymous') {
    return { allowed: false, status: 401, code: 'auth-required' };
  }
  if (credential.kind === 'invalid') {
    return { allowed: false, status: 401, code: 'auth-invalid' };
  }
  if (policy.scope && !credential.scopes.includes(policy.scope)) {
    return {
      allowed: false,
      status: 403,
      code: policy.scope === 'admin' ? 'admin-required' : 'scope-required',
    };
  }
  return { allowed: true };
}

export function assertRouteManifestValid(): void {
  const identities = new Set<string>();
  for (const policy of ROUTE_ACCESS_MANIFEST) {
    const identity = `${policy.method} ${policy.template}`;
    if (identities.has(identity)) throw new Error(`duplicate route policy: ${identity}`);
    identities.add(identity);
    if (policy.access === 'protected' && policy.rateGroup === 'public') {
      throw new Error(`protected route has public rate group: ${identity}`);
    }
    if (policy.stream && policy.access !== 'protected') {
      throw new Error(`public stream is forbidden: ${identity}`);
    }
  }
}

assertRouteManifestValid();
