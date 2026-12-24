/**
 * Phase 4.3 · 轻量 ERA (era:*) 事件/变量兼容层（纯前端 ES5 IIFE 片段）
 *
 * 适用范围：ERA 类 SillyTavern 角色卡通过 `eventOn` / `eventEmit` 操作全局变量，
 * 例如：
 * - `era:insertByObject` / `era:updateByObject` / `era:deleteByObject`
 * - `era:insertByPath` / `era:updateByPath` / `era:deleteByPath`
 * - `era:getCurrentVars` / `era:forceSync` / `era:getSnapshotAtMk` / `era:getSnapshotAtMId`
 * - 返回结果事件：`era:writeDone` / `era:requestWriteDone` / `era:queryResult`
 *
 * 安全边界：
 * - 所有路径段与对象键强制校验，拒绝 `__proto__` / `constructor` / `prototype` 污染原型链
 * - 状态读写走宿主 `getVariables` / `replaceVariables`（必要时同步 `Mvu.replaceMvuData`）
 */
export function buildEraShimSnippet(): string {
  return `(function(onFn, emitFn, getVarsFn, replaceVarsFn, mvuObj){
  if (typeof onFn !== 'function' || typeof emitFn !== 'function') return;
  if (typeof getVarsFn !== 'function' || typeof replaceVarsFn !== 'function') return;
  function isSafeKey(k){
    return typeof k === 'string' && k.length > 0 && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
  }
  function isPlainObj(v){
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }
  function cloneSafe(val){
    if (Array.isArray(val)) return val.map(cloneSafe);
    if (!isPlainObj(val)) return val;
    var out = {};
    for (var k in val) {
      if (Object.prototype.hasOwnProperty.call(val, k) && isSafeKey(k)) {
        out[k] = cloneSafe(val[k]);
      }
    }
    return out;
  }
  function deepInsert(target, src){
    if (!isPlainObj(src)) return;
    for (var k in src) {
      if (!Object.prototype.hasOwnProperty.call(src, k) || !isSafeKey(k)) continue;
      if (target[k] === undefined) {
        target[k] = cloneSafe(src[k]);
      } else if (isPlainObj(target[k]) && isPlainObj(src[k])) {
        deepInsert(target[k], src[k]);
      }
    }
  }
  function deepUpdate(target, src){
    if (!isPlainObj(src)) return;
    for (var k in src) {
      if (!Object.prototype.hasOwnProperty.call(src, k) || !isSafeKey(k)) continue;
      if (isPlainObj(target[k]) && isPlainObj(src[k])) {
        deepUpdate(target[k], src[k]);
      } else {
        target[k] = cloneSafe(src[k]);
      }
    }
  }
  function deepDelete(target, mask){
    if (!isPlainObj(target) || !isPlainObj(mask)) return;
    for (var k in mask) {
      if (!Object.prototype.hasOwnProperty.call(mask, k) || !isSafeKey(k)) continue;
      if (isPlainObj(target[k]) && isPlainObj(mask[k]) && Object.keys(mask[k]).length > 0) {
        deepDelete(target[k], mask[k]);
      } else {
        delete target[k];
      }
    }
  }
  function parsePath(raw){
    if (Array.isArray(raw)) {
      var arr = [];
      for (var i = 0; i < raw.length; i++) {
        var seg = String(raw[i]);
        if (!isSafeKey(seg)) return null;
        arr.push(seg);
      }
      return arr.length ? arr : null;
    }
    var s = String(raw || '').trim();
    if (!s) return null;
    s = s.replace(/\\[(\\d+)\\]/g, '.$1').replace(/\\[['"]([^'"]+)['"]\\]/g, '.$1').replace(/^\\.+/, '');
    if (!s) return null;
    var parts = s.split('.');
    for (var j = 0; j < parts.length; j++) {
      if (!isSafeKey(parts[j])) return null;
    }
    return parts;
  }
  function getAtPath(target, parts){
    var cur = target;
    for (var i = 0; i < parts.length; i++) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }
  function setAtPath(target, parts, value, onlyIfMissing){
    var cur = target;
    for (var i = 0; i < parts.length - 1; i++) {
      var seg = parts[i];
      if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = {};
      cur = cur[seg];
    }
    var leaf = parts[parts.length - 1];
    if (onlyIfMissing && cur[leaf] !== undefined) return false;
    cur[leaf] = cloneSafe(value);
    return true;
  }
  function deleteAtPath(target, parts){
    var cur = target;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!cur || typeof cur !== 'object') return false;
      cur = cur[parts[i]];
    }
    if (!cur || typeof cur !== 'object') return false;
    var leaf = parts[parts.length - 1];
    if (Array.isArray(cur) && /^\\d+$/.test(leaf)) { cur.splice(Number(leaf), 1); return true; }
    delete cur[leaf];
    return true;
  }
  function readGlobal(){
    return cloneSafe(getVarsFn({ type: 'global' }) || {});
  }
  function writeGlobal(next, meta){
    replaceVarsFn(next, { type: 'global' });
    if (mvuObj && typeof mvuObj.replaceMvuData === 'function' && isPlainObj(next.stat_data)) {
      try { mvuObj.replaceMvuData({ stat_data: next.stat_data }, { type: 'message' }).catch(function(){}); } catch (e) {}
    }
    var done = { ok: true, data: next, requestId: meta && meta.requestId };
    emitFn('era:writeDone', done);
    emitFn('era:requestWriteDone', done);
    if (meta && typeof meta.callback === 'function') { try { meta.callback(done); } catch (e) {} }
    return next;
  }
  function emitFail(reason, meta){
    var res = { ok: false, error: reason, requestId: meta && meta.requestId };
    emitFn('era:writeDone', res);
    emitFn('era:requestWriteDone', res);
  }
  function handleObjWrite(mode, p){
    var meta = isPlainObj(p) ? p : {};
    var body = null;
    if (isPlainObj(meta.data)) {
      var keys = Object.keys(meta);
      var onlyMeta = keys.every(function(k){ return k === 'data' || k === 'requestId' || k === 'callback'; });
      body = onlyMeta ? meta.data : meta;
    } else if (isPlainObj(p)) {
      body = p;
    }
    if (!body) return emitFail('invalid ERA object payload', meta);
    var next = readGlobal();
    if (mode === 'insert') deepInsert(next, body);
    else if (mode === 'update') deepUpdate(next, body);
    else deepDelete(next, body);
    return writeGlobal(next, meta);
  }
  function handlePathWrite(mode, a, b){
    var p = isPlainObj(a) ? a : { path: a, value: b };
    var parts = parsePath(p.path);
    if (!parts) return emitFail('forbidden or invalid ERA path', p);
    var next = readGlobal();
    if (mode === 'delete') deleteAtPath(next, parts);
    else setAtPath(next, parts, ('value' in p) ? p.value : p.data, mode === 'insert');
    return writeGlobal(next, p);
  }
  function queryVars(p){
    var cur = readGlobal();
    var meta = isPlainObj(p) ? p : {};
    var val = meta.path ? (function(){ var ps = parsePath(meta.path); return ps ? getAtPath(cur, ps) : undefined; })() : cur;
    var res = { ok: true, data: val, vars: val, currentVars: val, queryId: meta.queryId };
    if (typeof meta.callback === 'function') { try { meta.callback(res); } catch (e) {} }
    emitFn('era:queryResult', res);
    return res;
  }
  onFn('era:insertByObject', function(a){ handleObjWrite('insert', a); });
  onFn('era:updateByObject', function(a){ handleObjWrite('update', a); });
  onFn('era:deleteByObject', function(a){ handleObjWrite('delete', a); });
  onFn('era:insertByPath', function(a, b){ handlePathWrite('insert', a, b); });
  onFn('era:updateByPath', function(a, b){ handlePathWrite('update', a, b); });
  onFn('era:deleteByPath', function(a){ handlePathWrite('delete', a); });
  onFn('era:getCurrentVars', queryVars);
  onFn('era:getSnapshotAtMk', queryVars);
  onFn('era:getSnapshotAtMId', queryVars);
  onFn('era:forceSync', function(p){
    var cur = readGlobal();
    var done = { ok: true, synced: true, data: cur, requestId: p && p.requestId };
    emitFn('era:writeDone', done);
  });
  var api = {
    getCurrentVars: function(path){ return queryVars(path ? { path: path } : {}).data; },
    insertByObject: function(d){ return handleObjWrite('insert', d); },
    updateByObject: function(d){ return handleObjWrite('update', d); },
    deleteByObject: function(d){ return handleObjWrite('delete', d); },
    insertByPath: function(path, val){ return handlePathWrite('insert', path, val); },
    updateByPath: function(path, val){ return handlePathWrite('update', path, val); },
    deleteByPath: function(path){ return handlePathWrite('delete', path); },
    forceSync: function(){ return writeGlobal(readGlobal(), {}); }
  };
  try { window.ERA = window.ERA || api; } catch (e) {}
})(jgOn, jgEmit, getVariablesImpl, replaceVariablesImpl, Mvu);`;
}
