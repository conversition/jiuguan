import { spawnSync } from 'node:child_process';
import { COPYFILE_EXCL } from 'node:constants';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssetIdentityRegistry } from '../../packages/core/src/asset-identity.ts';
import { buildDefaultSnapshotInventory } from './snapshot-inventory.ts';
import {
  SnapshotCoordinatorError,
  verifySnapshotDirectory,
  type SnapshotComponentPlan,
} from './snapshot-coordinator.ts';
import {
  SNAPSHOT_MANIFEST_FILE,
  canonicalSnapshotRelativePath,
  type JiuguanSnapshotManifest,
  type SnapshotComponentManifest,
} from './snapshot-manifest.ts';
import {
  mergeActiveProviderCredentials,
  providerRedactedDigest,
} from './snapshot-provider-config.ts';
import { verifySnapshotSqliteFile } from './snapshot-sqlite.ts';
import { ServerProcessLock } from './process-lock.ts';
import {
  SNAPSHOT_RESTORE_PENDING_FILE,
  snapshotPreRestorePath,
  snapshotRestoreWorkspacePath,
} from './snapshot-restore-layout.ts';

const OWNER_FILE = 'owner.json';
const INTENT_FILE = 'intent.json';
const STAGE_DIR = 'stage';
const PRE_DIR = 'pre-restore';
const FAILED_DIR = 'failed-restored';
const SNAPSHOT_ID_RE = /^[a-f0-9]{24}$/;
const VOICE_JOURNAL = '.snapshot-voice-restore.json';

type VoicePhase='building'|'built'|'old-moved'|'active';
type VoiceRestoreJournal={version:1;restoreId:string;snapshotId:string;hadVoice:boolean;phase:VoicePhase|'committed'|'rolling-back'|'rolled-back';rollbackFrom?:VoicePhase};
function voiceRestorePaths(root:string,id:string){
  if(!SNAPSHOT_ID_RE.test(id))throw new SnapshotRestoreError('restore-invalid','voice restore ID 非法');
  return {active:join(root,'voice'),stage:join(root,`.snapshot-voice-stage-${id}`),old:join(root,`.snapshot-voice-pre-${id}`),journal:join(root,VOICE_JOURNAL)};
}
function readVoiceJournal(root:string):VoiceRestoreJournal|null{
  const path=join(root,VOICE_JOURNAL);if(!existsSync(path))return null;
  const st=lstatSync(path);if(!st.isFile()||st.isSymbolicLink())throw new SnapshotRestoreError('restore-invalid','voice restore journal 非法');
  let v:unknown;try{v=JSON.parse(readFileSync(path,'utf8'));}catch{throw new SnapshotRestoreError('restore-invalid','voice restore journal 非法');}
  const rollback=!!v&&typeof v==='object'&&['rolling-back','rolled-back'].includes(String((v as Record<string,unknown>).phase));
  if(!exactObject(v,['version','restoreId','snapshotId','hadVoice','phase',...(rollback?['rollbackFrom']:[])])||v.version!==1||typeof v.restoreId!=='string'||!SNAPSHOT_ID_RE.test(v.restoreId)||typeof v.snapshotId!=='string'||!SNAPSHOT_ID_RE.test(v.snapshotId)||typeof v.hadVoice!=='boolean'||!['building','built','old-moved','active','committed','rolling-back','rolled-back'].includes(String(v.phase))||rollback&&!['building','built','old-moved','active'].includes(String(v.rollbackFrom)))throw new SnapshotRestoreError('restore-invalid','voice restore journal 字段非法');
  return v as unknown as VoiceRestoreJournal;
}
function voiceRootCheck(root:string,lock:ServerProcessLock|undefined){
  if(!lock||resolve(lock.dataDir)!==resolve(root))throw new SnapshotRestoreError('restore-invalid','voice restore 锁不匹配');
  lock.assertOwned();const st=lstatSync(root);if(!st.isDirectory()||st.isSymbolicLink())throw new SnapshotRestoreError('restore-invalid','voice restore 根非法');
}
function distinctRoots(data:string,voice:string){
  if(data===voice)return;
  const nested=(a:string,b:string)=>{const r=relative(a,b);return !r||r!=='..'&&!r.startsWith(`..${sep}`)&&!isAbsolute(r);};
  if(nested(data,voice)||nested(voice,data))throw new SnapshotRestoreError('restore-invalid','voice restore 根不能与主数据根嵌套');
}
/** Restore targets are derived solely from the configured, locked root and a
 * validated restore id; the journal never supplies a filesystem path. */
function prepareExternalVoice(root:string,lock:ServerProcessLock,stageDir:string,manifest:JiuguanSnapshotManifest,restoreId:string,crash:(stage:SnapshotRestoreCrashStage)=>void,assertMain:()=>void):boolean{
  const components=manifest.components.filter(c=>c.sourceRelativePath.startsWith('voice/'));if(!components.length)return false;
  assertMain();voiceRootCheck(root,lock);const p=voiceRestorePaths(root,restoreId);
  if(existsSync(p.journal)||existsSync(p.stage)||existsSync(p.old))throw new SnapshotRestoreError('restore-conflict','voice restore 目标已存在');
  let hadVoice=false;if(existsSync(p.active)){const st=lstatSync(p.active);if(!st.isDirectory()||st.isSymbolicLink())throw new SnapshotRestoreError('restore-invalid','voice 目录非法');hadVoice=true;}
  let journal:VoiceRestoreJournal={version:1,restoreId,snapshotId:manifest.snapshotId,hadVoice,phase:'building'};
  writeDurable(p.journal,JSON.stringify(journal)+'\n',true);crash('after-voice-journal');mkdirSync(p.stage,{mode:0o700});
  for(const c of components){assertMain();voiceRootCheck(root,lock);const source=contained(stageDir,c.sourceRelativePath),target=contained(p.stage,c.sourceRelativePath);
    mkdirSync(dirname(target),{recursive:true,mode:0o700});copyFileSync(source,target,COPYFILE_EXCL);assertComponentFile(target,c);
    const fd=openSync(target,'r+');try{fsyncSync(fd);}finally{closeSync(fd);}syncDirectory(dirname(target));
    if(c.captureMode==='sqlite-online')verifySnapshotSqliteFile({id:c.id,role:c.role,captureMode:c.captureMode,sourceRelativePath:c.sourceRelativePath,schemaVersion:c.schemaVersion},target);
  }
  assertMain();voiceRootCheck(root,lock);journal={...journal,phase:'built'};replaceDurable(p.journal,JSON.stringify(journal)+'\n');
  if(hadVoice)renameSync(p.active,p.old);syncDirectory(root);
  crash('after-voice-old-rename');
  journal={...journal,phase:'old-moved'};replaceDurable(p.journal,JSON.stringify(journal)+'\n');
  crash('after-voice-old-moved');
  assertMain();voiceRootCheck(root,lock);
  renameSync(join(p.stage,'voice'),p.active);syncDirectory(root);
  crash('after-voice-new-rename');
  journal={...journal,phase:'active'};replaceDurable(p.journal,JSON.stringify(journal)+'\n');crash('after-voice-active');return true;
}
function finishExternalVoice(root:string,lock:ServerProcessLock,restoreId:string,committed:boolean,snapshotId:string,inject?:(point:string)=>void){
  voiceRootCheck(root,lock);let j=readVoiceJournal(root);if(!j){if(committed)throw new SnapshotRestoreError('restore-recovery-required','voice restore 提交日志缺失');return;}
  if(j.restoreId!==restoreId||j.snapshotId!==snapshotId)throw new SnapshotRestoreError('restore-invalid','voice restore ID 不匹配');
  const p=voiceRestorePaths(root,restoreId),active=existsSync(p.active),old=existsSync(p.old),stage=existsSync(p.stage);
  for(const dir of [p.active,p.old,p.stage])if(existsSync(dir)){const st=lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink())throw new SnapshotRestoreError('restore-invalid','voice restore 路径非法');}
  if(j.phase==='building'&&old||j.hadVoice&&!old&&['old-moved','active','committed'].includes(j.phase)||!j.hadVoice&&old||!j.hadVoice&&['active','committed'].includes(j.phase)&&!active)throw new SnapshotRestoreError('restore-recovery-required','voice restore 文件状态不一致');
  if(committed){if(!['active','committed'].includes(j.phase)||!active||(j.hadVoice&&!old))throw new SnapshotRestoreError('restore-recovery-required','voice restore 提交状态不一致');}
  else {
    if(j.phase==='committed')throw new SnapshotRestoreError('restore-recovery-required','voice restore 已提交不能回滚');
    if(j.phase!=='rolling-back'&&j.phase!=='rolled-back'){
      j={...j,rollbackFrom:j.phase,phase:'rolling-back'};replaceDurable(p.journal,JSON.stringify(j)+'\n');
      inject?.('after-rollback-journal');
    }
    if(j.phase==='rolling-back'){
      if(j.rollbackFrom==='building'&&old)throw new SnapshotRestoreError('restore-recovery-required','voice restore 回滚前状态不一致');
      if(old){if(active){const failed=join(p.stage,'voice');if(!stage)mkdirSync(p.stage,{mode:0o700});if(existsSync(failed))throw new SnapshotRestoreError('restore-recovery-required','voice restore 暂存冲突');renameSync(p.active,failed);inject?.('after-rollback-active-moved');}renameSync(p.old,p.active);syncDirectory(root);inject?.('after-rollback-original-restored');}
      else if(!j.hadVoice&&active){if(!['old-moved','active'].includes(j.rollbackFrom??''))throw new SnapshotRestoreError('restore-recovery-required','voice restore 出现未知声音库');const failed=join(p.stage,'voice');if(!stage)mkdirSync(p.stage,{mode:0o700});if(existsSync(failed))throw new SnapshotRestoreError('restore-recovery-required','voice restore 暂存冲突');renameSync(p.active,failed);syncDirectory(root);}
      else if(j.hadVoice&&!active)throw new SnapshotRestoreError('restore-recovery-required','voice restore 原库缺失');
      else if(j.hadVoice&&['old-moved','active'].includes(j.rollbackFrom??'')&&!existsSync(join(p.stage,'voice')))throw new SnapshotRestoreError('restore-recovery-required','voice restore 回滚证据缺失');
      j={...j,phase:'rolled-back'};replaceDurable(p.journal,JSON.stringify(j)+'\n');inject?.('after-rollback-complete');
    }else if(existsSync(p.old)||j.hadVoice!==existsSync(p.active))throw new SnapshotRestoreError('restore-recovery-required','voice restore 回滚状态不一致');
  }
  if(existsSync(p.stage))rmSync(p.stage,{recursive:true,force:true});
  if(committed)replaceDurable(p.journal,JSON.stringify({...j,phase:'committed'})+'\n');else rmSync(p.journal);
  syncDirectory(root);
}
function clearCommittedVoiceJournal(root:string,lock:ServerProcessLock,restoreId:string,snapshotId:string){
  voiceRootCheck(root,lock);const j=readVoiceJournal(root);if(!j)return;
  if(j.phase!=='committed'||j.restoreId!==restoreId||j.snapshotId!==snapshotId)throw new SnapshotRestoreError('restore-recovery-required','voice restore 提交日志不一致');
  rmSync(join(root,VOICE_JOURNAL));syncDirectory(root);
}

export type SnapshotRestorePhase =
  | 'staging'
  | 'staged'
  | 'prepared'
  | 'switching'
  | 'active-moved'
  | 'stage-activated'
  | 'preserving-pre'
  | 'pre-preserved';

export type SnapshotRestoreCrashStage =
  | 'after-stage'
  | 'after-dry-run'
  | 'after-voice-journal'
  | 'after-voice-old-rename'
  | 'after-voice-old-moved'
  | 'after-voice-new-rename'
  | 'after-voice-active'
  | 'after-active-moved'
  | 'after-stage-activated'
  | 'after-pre-preserved'
  | 'after-voice-committed'
  | 'after-workspace-cleanup';

interface RestoreOwner {
  readonly version: 1;
  readonly pid: number;
  readonly restoreId: string;
  readonly createdAt: string;
}

interface RestoreIntent {
  readonly version: 1;
  readonly restoreId: string;
  readonly snapshotId: string;
  readonly phase: SnapshotRestorePhase;
  readonly createdAt: string;
  readonly preRestoreName: string;
  readonly voiceDataDir?: string;
}

export interface SnapshotRestorePendingMarker {
  readonly version: 1;
  readonly restoreId: string;
  readonly snapshotId: string;
  readonly restoredAt: string;
  readonly preRestoreName: string;
  readonly authRotationRequired: true;
  readonly voiceDataDir?: string;
}

export class SnapshotRestoreError extends Error {
  readonly name = 'SnapshotRestoreError';
  constructor(
    readonly code: 'restore-conflict' | 'restore-invalid' | 'restore-dry-run' | 'restore-recovery-required',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class SnapshotRestoreCrashSimulationError extends Error {
  readonly name = 'SnapshotRestoreCrashSimulationError';
}

export interface SnapshotRestoreDryRunAdapter {
  validate(input: { dataDir: string; snapshotId: string }): void;
}

export interface SnapshotRestoreResult {
  readonly restoreId: string;
  readonly snapshotId: string;
  readonly dataDir: string;
  readonly preRestoreDir: string;
  readonly marker: SnapshotRestorePendingMarker;
}

function canonicalIso(value: string): string {
  if (Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new SnapshotRestoreError('restore-invalid', 'restore 时间必须是 canonical ISO');
  }
  return value;
}

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).sort().join(',') === [...keys].sort().join(','));
}

function parseOwner(raw: string): RestoreOwner {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new SnapshotRestoreError('restore-invalid', 'restore owner 非法'); }
  if (!exactObject(value, ['version', 'pid', 'restoreId', 'createdAt'])
    || value.version !== 1 || !Number.isInteger(value.pid) || Number(value.pid) < 1
    || typeof value.restoreId !== 'string' || !SNAPSHOT_ID_RE.test(value.restoreId)
    || typeof value.createdAt !== 'string') {
    throw new SnapshotRestoreError('restore-invalid', 'restore owner 字段非法');
  }
  return { version: 1, pid: Number(value.pid), restoreId: value.restoreId, createdAt: canonicalIso(value.createdAt) };
}

function parseIntent(raw: string): RestoreIntent {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new SnapshotRestoreError('restore-invalid', 'restore intent 非法'); }
  if (!exactObject(value, ['version', 'restoreId', 'snapshotId', 'phase', 'createdAt', 'preRestoreName',...(value&&typeof value==='object'&&Object.hasOwn(value,'voiceDataDir')?['voiceDataDir']:[])])
    || value.version !== 1
    || typeof value.restoreId !== 'string' || !SNAPSHOT_ID_RE.test(value.restoreId)
    || typeof value.snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(value.snapshotId)
    || typeof value.phase !== 'string'
    || !(['staging', 'staged', 'prepared', 'switching', 'active-moved', 'stage-activated', 'preserving-pre', 'pre-preserved'] as string[]).includes(value.phase)
    || typeof value.createdAt !== 'string' || typeof value.preRestoreName !== 'string'
    || value.preRestoreName !== '.pre-restore-' + value.restoreId
    || !(value.voiceDataDir===undefined||typeof value.voiceDataDir==='string'&&isAbsolute(value.voiceDataDir)&&resolve(value.voiceDataDir)===value.voiceDataDir)) {
    throw new SnapshotRestoreError('restore-invalid', 'restore intent 字段非法');
  }
  return {
    version: 1,
    restoreId: value.restoreId,
    snapshotId: value.snapshotId,
    phase: value.phase as SnapshotRestorePhase,
    createdAt: canonicalIso(value.createdAt),
    preRestoreName: value.preRestoreName,
    ...(value.voiceDataDir===undefined?{}:{voiceDataDir:value.voiceDataDir as string}),
  };
}

export function parseSnapshotRestorePendingMarker(raw: string): SnapshotRestorePendingMarker {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new SnapshotRestoreError('restore-invalid', 'restore marker 非法'); }
  if (!exactObject(value, ['version', 'restoreId', 'snapshotId', 'restoredAt', 'preRestoreName', 'authRotationRequired',...(value&&typeof value==='object'&&Object.hasOwn(value,'voiceDataDir')?['voiceDataDir']:[])])
    || value.version !== 1 || value.authRotationRequired !== true
    || typeof value.restoreId !== 'string' || !SNAPSHOT_ID_RE.test(value.restoreId)
    || typeof value.snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(value.snapshotId)
    || typeof value.restoredAt !== 'string' || typeof value.preRestoreName !== 'string'
    || value.preRestoreName !== '.pre-restore-' + value.restoreId
    || !(value.voiceDataDir===undefined||typeof value.voiceDataDir==='string'&&isAbsolute(value.voiceDataDir)&&resolve(value.voiceDataDir)===value.voiceDataDir)) {
    throw new SnapshotRestoreError('restore-invalid', 'restore marker 字段非法');
  }
  return Object.freeze({
    version: 1,
    restoreId: value.restoreId,
    snapshotId: value.snapshotId,
    restoredAt: canonicalIso(value.restoredAt),
    preRestoreName: value.preRestoreName,
    authRotationRequired: true,
    ...(value.voiceDataDir===undefined?{}:{voiceDataDir:value.voiceDataDir as string}),
  });
}

export function readSnapshotRestorePendingMarker(dataDir: string): SnapshotRestorePendingMarker | null {
  const path = join(resolve(dataDir), SNAPSHOT_RESTORE_PENDING_FILE);
  if (!existsSync(path)) return null;
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new SnapshotRestoreError('restore-invalid', 'restore marker 必须是普通文件');
  }
  return parseSnapshotRestorePendingMarker(readFileSync(path, 'utf8'));
}

function writeDurable(path: string, content: string, exclusive: boolean): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, exclusive ? 'wx' : 'w', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  syncDirectory(dirname(path));
}

function syncDirectory(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows/部分文件系统不支持目录句柄 fsync；文件本身已 fsync，rename 仍由同卷语义保护。
    if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EISDIR') throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function replaceDurable(path: string, content: string): void {
  const temp = path + '.tmp-' + randomBytes(8).toString('hex');
  try {
    writeDurable(temp, content, true);
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

function contained(root: string, relativePath: string): string {
  const canonical = canonicalSnapshotRelativePath(relativePath, 'sourceRelativePath');
  const target = resolve(root, ...canonical.split('/'));
  const rel = relative(resolve(root), target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep)) {
    throw new SnapshotRestoreError('restore-invalid', 'restore 目标路径越界');
  }
  return target;
}

function hashFile(path: string): { sizeBytes: number; sha256: string } {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let sizeBytes = 0;
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      sizeBytes += bytes;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    closeSync(fd);
  }
  return { sizeBytes, sha256: hash.digest('hex') };
}

function assertComponentFile(path: string, component: SnapshotComponentManifest): void {
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw new SnapshotRestoreError('restore-invalid', 'restore component 必须是独立普通文件');
  }
  let actual: { sizeBytes: number; sha256: string };
  try {
    actual = component.captureMode === 'redacted-json'
      ? providerRedactedDigest(readFileSync(path, 'utf8'))
      : hashFile(path);
  } catch (cause) {
    throw new SnapshotRestoreError('restore-invalid', 'restore Provider 配置去密钥校验失败', { cause });
  }
  if (actual.sizeBytes !== component.sizeBytes || actual.sha256 !== component.sha256) {
    throw new SnapshotRestoreError('restore-invalid', 'restore component hash/长度不匹配');
  }
}

function samePlans(actual: readonly SnapshotComponentPlan[], manifest: JiuguanSnapshotManifest): boolean {
  const normalize = (row: SnapshotComponentPlan | SnapshotComponentManifest): string => JSON.stringify({
    id: row.id,
    role: row.role,
    sourceRelativePath: row.sourceRelativePath,
    captureMode: row.captureMode,
    schemaVersion: row.schemaVersion ?? null,
  });
  const expected = manifest.components.filter((row) => row.role !== 'auth-db').map(normalize).sort();
  return actual.filter((row) => row.role !== 'auth-db').map(normalize).sort().join('\n') === expected.join('\n');
}

function samePlugins(
  actual: readonly { id: string; version: string; enabled: boolean; componentIds: readonly string[] }[],
  manifest: JiuguanSnapshotManifest,
): boolean {
  const normalize = (row: { id: string; version: string; enabled: boolean; componentIds: readonly string[] }): string =>
    JSON.stringify({ id: row.id, version: row.version, enabled: row.enabled, componentIds: [...row.componentIds].sort() });
  return actual.map(normalize).sort().join('\n') === manifest.plugins.map(normalize).sort().join('\n');
}

export function validateRestoredDataDir(dataDir: string, snapshotId: string): JiuguanSnapshotManifest {
  const root = resolve(dataDir);
  const rootStats = lstatSync(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new SnapshotRestoreError('restore-invalid', 'restore staging 必须是普通目录');
  }
  if (!SNAPSHOT_ID_RE.test(snapshotId)) throw new SnapshotRestoreError('restore-invalid', 'snapshotId 非法');
  const snapshotDir = join(root, '.snapshots-v1', 'snapshot-' + snapshotId);
  const manifest = verifySnapshotDirectory(snapshotDir);
  for (const component of manifest.components) {
    const target = contained(root, component.sourceRelativePath);
    assertComponentFile(target, component);
    if (component.captureMode === 'sqlite-online') {
      verifySnapshotSqliteFile({
        id: component.id,
        role: component.role,
        sourceRelativePath: component.sourceRelativePath,
        captureMode: component.captureMode,
        schemaVersion: component.schemaVersion,
      }, target);
    }
  }
  const inventory = buildDefaultSnapshotInventory(root);
  if (!samePlans(inventory.components, manifest) || !samePlugins(inventory.plugins, manifest)) {
    throw new SnapshotRestoreError('restore-invalid', 'restore staging inventory/plugin 引用与 manifest 不一致');
  }
  const identityPath = join(root, 'asset-identities.v1.json');
  if (existsSync(identityPath)) {
    const identities = new AssetIdentityRegistry(identityPath);
    for (const identity of identities.list()) {
      const directory = identity.kind === 'card' ? 'cards' : identity.kind === 'preset' ? 'presets' : 'worldbooks';
      const target = contained(root, directory + '/' + identity.storageKey);
      const stats = lstatSync(target);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new SnapshotRestoreError('restore-invalid', 'asset identity 引用了缺失或非法文件');
      }
    }
  }
  return manifest;
}

function copyPublishedSnapshot(source: string, destination: string, manifest: JiuguanSnapshotManifest): void {
  mkdirSync(join(destination, 'components'), { recursive: true, mode: 0o700 });
  for (const component of manifest.components) {
    const sourcePath = contained(source, component.storedRelativePath);
    const target = contained(destination, component.storedRelativePath);
    copyFileSync(sourcePath, target, COPYFILE_EXCL);
  }
  copyFileSync(join(source, SNAPSHOT_MANIFEST_FILE), join(destination, SNAPSHOT_MANIFEST_FILE), COPYFILE_EXCL);
  verifySnapshotDirectory(destination);
}

function stageSnapshot(
  dataDir: string,
  stageDir: string,
  snapshotDir: string,
  manifest: JiuguanSnapshotManifest,
  marker: SnapshotRestorePendingMarker,
): void {
  mkdirSync(stageDir, { mode: 0o700 });
  for (const component of manifest.components) {
    const source = contained(snapshotDir, component.storedRelativePath);
    const target = contained(stageDir, component.sourceRelativePath);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(source, target, COPYFILE_EXCL);
    assertComponentFile(target, component);
    if (component.captureMode === 'redacted-json') {
      let merged: string;
      try {
        const active = contained(dataDir, component.sourceRelativePath);
        merged = mergeActiveProviderCredentials(
          readFileSync(target, 'utf8'),
          existsSync(active) ? readFileSync(active, 'utf8') : '{}',
        );
      } catch (cause) {
        throw new SnapshotRestoreError(
          'restore-invalid',
          '无法在恢复 Provider 业务配置时保留当前凭据',
          { cause },
        );
      }
      writeDurable(target, merged, false);
      assertComponentFile(target, component);
    }
  }
  const stagedSnapshot = join(stageDir, '.snapshots-v1', 'snapshot-' + manifest.snapshotId);
  copyPublishedSnapshot(snapshotDir, stagedSnapshot, manifest);
  writeDurable(
    join(stageDir, SNAPSHOT_RESTORE_PENDING_FILE),
    JSON.stringify(marker, null, 2) + '\n',
    true,
  );
  validateRestoredDataDir(stageDir, manifest.snapshotId);
  if (resolve(dataDir) === resolve(stageDir)) throw new SnapshotRestoreError('restore-invalid', 'restore staging 与 active 重合');
}

function defaultIsProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

function assertMarker(path: string, intent: RestoreIntent): SnapshotRestorePendingMarker {
  const marker = readSnapshotRestorePendingMarker(path);
  if (!marker || marker.restoreId !== intent.restoreId || marker.snapshotId !== intent.snapshotId || marker.voiceDataDir!==intent.voiceDataDir) {
    throw new SnapshotRestoreError('restore-invalid', 'restored active marker 与 intent 不一致');
  }
  return marker;
}

function rollbackActivated(workspace: string, dataDir: string, preDir: string, intent: RestoreIntent): void {
  assertMarker(dataDir, intent);
  const failed = join(workspace, FAILED_DIR);
  if (existsSync(failed)) throw new SnapshotRestoreError('restore-recovery-required', 'failed restore 隔离目录已存在');
  renameSync(dataDir, failed);
  syncDirectory(dirname(dataDir));
  syncDirectory(workspace);
  renameSync(preDir, dataDir);
  syncDirectory(dirname(dataDir));
  syncDirectory(workspace);
  rmSync(failed, { recursive: true, force: true });
}

export function recoverSnapshotRestoreBeforeServerLock(options: {
  dataDir: string;
  voiceDataDir?: string;
  voiceLock?: ServerProcessLock;
  injectVoiceRecoveryCrashAt?: string;
  isProcessAlive?: (pid: number) => boolean;
}): 'none' | 'rolled-back' | 'committed' {
  const dataDir = resolve(options.dataDir);
  const voiceRoot=resolve(options.voiceDataDir??dataDir),external=voiceRoot!==dataDir;
  distinctRoots(dataDir,voiceRoot);
  if(external)voiceRootCheck(voiceRoot,options.voiceLock);
  const workspace = snapshotRestoreWorkspacePath(dataDir);
  if (!existsSync(workspace)) {const marker=readSnapshotRestorePendingMarker(dataDir);if(marker?.voiceDataDir&&(!external||marker.voiceDataDir!==voiceRoot))throw new SnapshotRestoreError('restore-recovery-required','voice restore 配置根与待恢复记录不一致');if(external){const j=readVoiceJournal(voiceRoot);if(j){if(j.phase!=='committed'||!marker||marker.restoreId!==j.restoreId||marker.snapshotId!==j.snapshotId)throw new SnapshotRestoreError('restore-recovery-required','voice restore journal 缺少主恢复记录');clearCommittedVoiceJournal(voiceRoot,options.voiceLock!,j.restoreId,j.snapshotId);return 'committed';}}return 'none';}
  const workspaceStats = lstatSync(workspace);
  if (!workspaceStats.isDirectory() || workspaceStats.isSymbolicLink()) {
    throw new SnapshotRestoreError('restore-invalid', 'restore workspace 类型非法');
  }
  const owner = parseOwner(readFileSync(join(workspace, OWNER_FILE), 'utf8'));
  if ((options.isProcessAlive ?? defaultIsProcessAlive)(owner.pid)) {
    throw new SnapshotRestoreError('restore-conflict', '另一进程正在执行快照恢复');
  }
  const intent = parseIntent(readFileSync(join(workspace, INTENT_FILE), 'utf8'));
  if (owner.restoreId !== intent.restoreId) throw new SnapshotRestoreError('restore-invalid', 'restore owner/intent 不匹配');
  if(intent.voiceDataDir!==undefined&&(!external||intent.voiceDataDir!==voiceRoot))throw new SnapshotRestoreError('restore-recovery-required','voice restore 配置根与原恢复记录不一致');
  const finishVoice=(committed:boolean)=>{if(external&&intent.voiceDataDir)finishExternalVoice(voiceRoot,options.voiceLock!,intent.restoreId,committed,intent.snapshotId,point=>{if(point===options.injectVoiceRecoveryCrashAt)throw new SnapshotRestoreCrashSimulationError('模拟 voice 恢复再次崩溃');});};
  const preDir = join(workspace, PRE_DIR);
  const permanentPre = snapshotPreRestorePath(dataDir, intent.restoreId);
  const activeExists = existsSync(dataDir);
  const preExists = existsSync(preDir);
  const permanentExists = existsSync(permanentPre);

  if (intent.phase === 'staging' || intent.phase === 'staged' || intent.phase === 'prepared') {
    if (!activeExists || preExists || permanentExists) throw new SnapshotRestoreError('restore-recovery-required', 'pre-switch 恢复状态不一致');
    finishVoice(false);rmSync(workspace, { recursive: true, force: true });
    return 'rolled-back';
  }
  if (intent.phase === 'switching' && activeExists && !preExists) {
    finishVoice(false);rmSync(workspace, { recursive: true, force: true });
    return 'rolled-back';
  }
  if ((intent.phase === 'switching' || intent.phase === 'active-moved') && !activeExists && preExists) {
    finishVoice(false);
    renameSync(preDir, dataDir);
    syncDirectory(dirname(dataDir));
    syncDirectory(workspace);
    rmSync(workspace, { recursive: true, force: true });
    return 'rolled-back';
  }
  if (permanentExists && activeExists
    && (intent.phase === 'stage-activated' || intent.phase === 'preserving-pre' || intent.phase === 'pre-preserved')) {
    assertMarker(dataDir, intent);
    finishVoice(true);rmSync(workspace, { recursive: true, force: true });if(external&&intent.voiceDataDir)clearCommittedVoiceJournal(voiceRoot,options.voiceLock!,intent.restoreId,intent.snapshotId);
    return 'committed';
  }
  if (activeExists && preExists
    && (intent.phase === 'active-moved' || intent.phase === 'stage-activated' || intent.phase === 'preserving-pre')) {
    assertMarker(dataDir,intent);finishVoice(false);
    rollbackActivated(workspace, dataDir, preDir, intent);
    rmSync(workspace, { recursive: true, force: true });
    return 'rolled-back';
  }
  throw new SnapshotRestoreError('restore-recovery-required', 'restore 崩溃状态无法唯一收敛');
}

export class NodeSnapshotRestoreDryRunAdapter implements SnapshotRestoreDryRunAdapter {
  constructor(private readonly timeoutMs = 30_000) {}

  validate(input: { dataDir: string; snapshotId: string }): void {
    const ownPath = fileURLToPath(import.meta.url);
    const extension = extname(ownPath);
    const script = join(dirname(ownPath), 'snapshot-restore-dry-run' + extension);
    const args = [
      ...(extension === '.ts' ? ['--experimental-strip-types', '--experimental-transform-types'] : []),
      script,
      '--data-dir',
      resolve(input.dataDir),
      '--snapshot-id',
      input.snapshotId,
    ];
    const result = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      timeout: this.timeoutMs,
      windowsHide: true,
      env: { ...process.env, JG_SNAPSHOT_DRY_RUN: '1' },
    });
    if (result.error || result.status !== 0 || result.stdout.trim() !== 'snapshot-restore-dry-run:ok') {
      throw new SnapshotRestoreError('restore-dry-run', '隔离 dry-run boot 失败', {
        cause: result.error ?? new Error((result.stderr || result.stdout).slice(-500)),
      });
    }
  }
}

export class SnapshotRestoreCoordinator {
  readonly #dataDir: string;
  readonly #voiceDataDir: string;
  readonly #voiceLock: ServerProcessLock;
  readonly #serverLock: ServerProcessLock;
  readonly #dryRun: SnapshotRestoreDryRunAdapter;
  readonly #now: () => string;
  readonly #restoreIdFactory: () => string;

  constructor(options: {
    dataDir: string;
    serverLock: ServerProcessLock;
    voiceDataDir?: string;
    voiceLock?: ServerProcessLock;
    dryRun?: SnapshotRestoreDryRunAdapter;
    now?: () => string;
    restoreIdFactory?: () => string;
  }) {
    this.#dataDir = resolve(options.dataDir);
    this.#voiceDataDir=resolve(options.voiceDataDir??options.dataDir);
    distinctRoots(this.#dataDir,this.#voiceDataDir);
    this.#voiceLock=options.voiceLock??options.serverLock;
    if(resolve(this.#voiceLock.dataDir)!==this.#voiceDataDir)throw new SnapshotRestoreError('restore-invalid','restore voice 锁不匹配');
    if (resolve(options.serverLock.dataDir) !== this.#dataDir) {
      throw new SnapshotRestoreError('restore-invalid', 'restore dataDir 与 process lock 不一致');
    }
    this.#serverLock = options.serverLock;
    this.#dryRun = options.dryRun ?? new NodeSnapshotRestoreDryRunAdapter();
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#restoreIdFactory = options.restoreIdFactory ?? (() => randomBytes(12).toString('hex'));
  }

  restore(options: { snapshotId: string; injectCrashAt?: SnapshotRestoreCrashStage }): SnapshotRestoreResult {
    this.#serverLock.assertOwned();
    this.#voiceLock.assertOwned();
    if (!SNAPSHOT_ID_RE.test(options.snapshotId)) throw new SnapshotRestoreError('restore-invalid', 'snapshotId 非法');
    const restoreId = this.#restoreIdFactory();
    if (!SNAPSHOT_ID_RE.test(restoreId)) throw new SnapshotRestoreError('restore-invalid', 'restoreIdFactory 非法');
    const createdAt = canonicalIso(this.#now());
    const workspace = snapshotRestoreWorkspacePath(this.#dataDir);
    const stageDir = join(workspace, STAGE_DIR);
    const preDir = join(workspace, PRE_DIR);
    const permanentPre = snapshotPreRestorePath(this.#dataDir, restoreId);
    if (existsSync(workspace) || existsSync(permanentPre)) {
      throw new SnapshotRestoreError('restore-conflict', 'restore workspace 或 pre-restore 已存在');
    }
    const snapshotDir = join(this.#dataDir, '.snapshots-v1', 'snapshot-' + options.snapshotId);
    const manifest = verifySnapshotDirectory(snapshotDir);
    if (manifest.snapshotId !== options.snapshotId) throw new SnapshotRestoreError('restore-invalid', 'snapshotId 不匹配');
    const preRestoreName = '.pre-restore-' + restoreId;
    const marker: SnapshotRestorePendingMarker = Object.freeze({
      version: 1,
      restoreId,
      snapshotId: options.snapshotId,
      restoredAt: createdAt,
      preRestoreName,
      authRotationRequired: true,
      ...(this.#voiceDataDir!==this.#dataDir&&manifest.components.some(c=>c.sourceRelativePath.startsWith('voice/'))?{voiceDataDir:this.#voiceDataDir}:{}),
    });
    let intent: RestoreIntent = {
      version: 1,
      restoreId,
      snapshotId: options.snapshotId,
      phase: 'staging',
      createdAt,
      preRestoreName,
      ...(this.#voiceDataDir!==this.#dataDir&&manifest.components.some(c=>c.sourceRelativePath.startsWith('voice/'))?{voiceDataDir:this.#voiceDataDir}:{}),
    };
    let switched = false;
    const crash = (stage: SnapshotRestoreCrashStage): void => {
      if (options.injectCrashAt === stage) throw new SnapshotRestoreCrashSimulationError('模拟 restore 崩溃：' + stage);
    };
    const persist = (): void => replaceDurable(join(workspace, INTENT_FILE), JSON.stringify(intent, null, 2) + '\n');
    try {
      mkdirSync(workspace, { mode: 0o700 });
      writeDurable(join(workspace, OWNER_FILE), JSON.stringify({
        version: 1, pid: process.pid, restoreId, createdAt,
      }, null, 2) + '\n', true);
      persist();
      stageSnapshot(this.#dataDir, stageDir, snapshotDir, manifest, marker);
      intent = { ...intent, phase: 'staged' };
      persist();
      crash('after-stage');

      this.#dryRun.validate({ dataDir: stageDir, snapshotId: options.snapshotId });
      validateRestoredDataDir(stageDir, options.snapshotId);
      intent = { ...intent, phase: 'prepared' };
      persist();
      crash('after-dry-run');

      if(this.#voiceDataDir!==this.#dataDir)prepareExternalVoice(this.#voiceDataDir,this.#voiceLock,stageDir,manifest,restoreId,crash,()=>this.#serverLock.assertOwned());

      this.#serverLock.assertOwned();
      intent = { ...intent, phase: 'switching' };
      persist();
      renameSync(this.#dataDir, preDir);
      syncDirectory(dirname(this.#dataDir));
      syncDirectory(workspace);
      switched = true;
      intent = { ...intent, phase: 'active-moved' };
      persist();
      crash('after-active-moved');

      renameSync(stageDir, this.#dataDir);
      syncDirectory(dirname(this.#dataDir));
      syncDirectory(workspace);
      intent = { ...intent, phase: 'stage-activated' };
      persist();
      assertMarker(this.#dataDir, intent);
      validateRestoredDataDir(this.#dataDir, options.snapshotId);
      crash('after-stage-activated');

      intent = { ...intent, phase: 'preserving-pre' };
      persist();
      this.#serverLock.releaseMoved(preDir);
      renameSync(preDir, permanentPre);
      syncDirectory(dirname(this.#dataDir));
      syncDirectory(workspace);
      intent = { ...intent, phase: 'pre-preserved' };
      persist();
      crash('after-pre-preserved');

      if(this.#voiceDataDir!==this.#dataDir&&intent.voiceDataDir)finishExternalVoice(this.#voiceDataDir,this.#voiceLock,restoreId,true,options.snapshotId);
      crash('after-voice-committed');
      rmSync(workspace, { recursive: true, force: true });
      crash('after-workspace-cleanup');
      if(this.#voiceDataDir!==this.#dataDir&&intent.voiceDataDir)clearCommittedVoiceJournal(this.#voiceDataDir,this.#voiceLock,restoreId,options.snapshotId);
      return { restoreId, snapshotId: options.snapshotId, dataDir: this.#dataDir, preRestoreDir: permanentPre, marker };
    } catch (error) {
      if (error instanceof SnapshotRestoreCrashSimulationError) throw error;
      if (!switched && existsSync(workspace)) {if(this.#voiceDataDir!==this.#dataDir)finishExternalVoice(this.#voiceDataDir,this.#voiceLock,restoreId,false,options.snapshotId);rmSync(workspace, { recursive: true, force: true });}
      if (switched) {
        throw new SnapshotRestoreError('restore-recovery-required', 'restore 切换中断，保留 workspace 等待启动恢复', { cause: error });
      }
      throw error;
    }
  }
}
