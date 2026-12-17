import {validDraftName,compileProtection} from './safety.js'
const DEFAULTS = {
  deletion: 'recycle',
  dryRunByDefault: true,
  tombstoneRetentionDays: 30,
  session: {
    enabled: true,
    // 模型工具默认只允许预演会话清理；真正执行须用户在面板确认或显式打开此开关。
    allowModelPurge: false,
    // @deprecated 0.10.0 起不生效：主路径恒要求 dryRun:false + confirm:true + planId；
    // 字段仅保留以兼容既有配置，不恢复 false 语义（方案 B）。
    requireExplicitConfirm: true,
    cascadeSubagents: true,
    maxCascadeDepth: 8,
    purgeProjectionCache: true,
    purgeWorkspaceAccounting: true,
    sweepTempOutputs: true,
    tempSweepMaxFiles: 2000,
    tempSweepMaxBytes: 268435456,
  },
  cache: {
    enabled: true,
    requestImagesExpireDays: 7,
    orphanProjCacheExpireDays: 7,
    tempDirsExpireDays: 3,
    tempDirsMaxFiles: 2000,
    tempDirsMaxBytes: 268435456,
    tempDirPrefixes: [
      'dsh-subprocess-',
      'dsh-workspace-changes-',
      'dsh-acl-skill-',
    ],
    protectedTempPrefixes: ['dsh-acl-locks', 'dsh-acl-recovery'],
  },
  hygiene: {
    enabled: true,
    mode: 'report',
    draftDirs: ['draft', 'temp', 'tmp', '.draft'],
    patterns: ['*.tmp', '~$*', '_check-*.js'],
    protectedGlobs: ['node_modules/**', '.git/**'],
  },
  recycleBin: {
    // S3：默认禁止模型自行清空整个系统回收站。
    // 该操作会删掉用户手动删除的、与本插件无关的文件，属于不可逆的全局破坏，
    // 必须由用户在面板上亲手触发。置 true 才允许模型工具执行。
    allowModelEmpty: false,
  },
}

const bool = (v, f) => (typeof v === 'boolean' ? v : f)
const int = (v, f, min, max) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return f
  return Math.min(max, Math.max(min, Math.trunc(n)))
}
const oneOf = (v, allowed, f) => (typeof v === 'string' && allowed.includes(v) ? v : f)
const strList = (v, f) => {
  if (!Array.isArray(v)) return f
  const out = v.filter((x) => typeof x === 'string' && x.length > 0)
  return out.length > 0 ? out : f
}

// allowPermanent 只供低层单测清理夹具使用；插件入口 apply 固定传 false，用户配置不能启用永久删除。
export function normalizeConfig(raw, { allowPermanent = true } = {}) {
  const cfg = raw !== null && typeof raw === 'object' ? raw : {}
  const s = cfg.session ?? {}
  const c = cfg.cache ?? {}
  const h = cfg.hygiene ?? {}
  const warnings=[]
  const drafts=h.draftDirs===undefined?DEFAULTS.hygiene.draftDirs:Array.isArray(h.draftDirs)?h.draftDirs:[]
  const draftDirs=[...new Set(drafts.filter(validDraftName))]
  if(!draftDirs.length || draftDirs.length!==drafts.length) warnings.push('invalid-draft-dir')
  const protectedGlobs=[...new Set([...DEFAULTS.hygiene.protectedGlobs,...(h.protectedGlobs===undefined?[]:Array.isArray(h.protectedGlobs)?h.protectedGlobs:[''])])]
  const invalid=compileProtection(protectedGlobs).invalid
  return {
    warnings, invalid,
    plan:{ttlMinutes:int(cfg.plan?.ttlMinutes,10,1,60)},
    history:{maxBytes:int(cfg.history?.maxBytes,5242880,1048576,104857600),keepFiles:int(cfg.history?.keepFiles,20,1,100)},
    deletion: allowPermanent ? oneOf(cfg.deletion, ['recycle', 'permanent'], DEFAULTS.deletion) : 'recycle',
    dryRunByDefault: bool(cfg.dryRunByDefault, DEFAULTS.dryRunByDefault),
    tombstoneRetentionDays: int(cfg.tombstoneRetentionDays, DEFAULTS.tombstoneRetentionDays, 1, 365),
    session: {
      enabled: bool(s.enabled, DEFAULTS.session.enabled),
      allowModelPurge: bool(s.allowModelPurge, DEFAULTS.session.allowModelPurge),
      // 已弃用、恒不生效；这里仍原样解析以便旧配置回显，不改变行为（方案 B）。
      requireExplicitConfirm: bool(s.requireExplicitConfirm, DEFAULTS.session.requireExplicitConfirm),
      cascadeSubagents: bool(s.cascadeSubagents, DEFAULTS.session.cascadeSubagents),
      maxCascadeDepth: int(s.maxCascadeDepth, DEFAULTS.session.maxCascadeDepth, 1, 16),
      purgeProjectionCache: bool(s.purgeProjectionCache, DEFAULTS.session.purgeProjectionCache),
      purgeWorkspaceAccounting: bool(s.purgeWorkspaceAccounting, DEFAULTS.session.purgeWorkspaceAccounting),
      sweepTempOutputs: bool(s.sweepTempOutputs, DEFAULTS.session.sweepTempOutputs),
      tempSweepMaxFiles: int(s.tempSweepMaxFiles, DEFAULTS.session.tempSweepMaxFiles, 1, 100000),
      tempSweepMaxBytes: int(s.tempSweepMaxBytes, DEFAULTS.session.tempSweepMaxBytes, 1048576, 10737418240),
    },
    cache: {
      enabled: bool(c.enabled, DEFAULTS.cache.enabled),
      requestImagesExpireDays: int(c.requestImagesExpireDays, DEFAULTS.cache.requestImagesExpireDays, 1, 3650),
      orphanProjCacheExpireDays: int(c.orphanProjCacheExpireDays, DEFAULTS.cache.orphanProjCacheExpireDays, 1, 3650),
      tempDirsExpireDays: int(c.tempDirsExpireDays, DEFAULTS.cache.tempDirsExpireDays, 1, 3650),
      tempDirsMaxFiles: int(c.tempDirsMaxFiles, DEFAULTS.cache.tempDirsMaxFiles, 1, 100000),
      tempDirsMaxBytes: int(c.tempDirsMaxBytes, DEFAULTS.cache.tempDirsMaxBytes, 1048576, 10737418240),
      tempDirPrefixes: strList(c.tempDirPrefixes, DEFAULTS.cache.tempDirPrefixes),
      protectedTempPrefixes: strList(c.protectedTempPrefixes, DEFAULTS.cache.protectedTempPrefixes),
    },
    hygiene: {
      enabled: bool(h.enabled, DEFAULTS.hygiene.enabled),
      mode: oneOf(h.mode, ['report', 'trash'], DEFAULTS.hygiene.mode),
      draftDirs,
      patterns: strList(h.patterns, DEFAULTS.hygiene.patterns),
      protectedGlobs,
    },
    recycleBin: {
      allowModelEmpty: bool(
        (cfg.recycleBin ?? {}).allowModelEmpty,
        DEFAULTS.recycleBin.allowModelEmpty,
      ),
    },
  }
}
