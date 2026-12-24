/**
 * SillyTavern 原生前端扩展兼容运行时构建器（sandbox="allow-scripts"，绝不放行 allow-same-origin）
 * - 为本地信任扩展提供 SillyTavern.getContext() 核心 API：
 *   extensionSettings / saveSettingsDebounced / eventSource / event_types /
 *   registerMacro / substituteParams / generateQuietPrompt / triggerSlash / DOM 挂载容器
 */
export interface ClientStExtensionBundle {
  id: string;
  displayName: string;
  author: string;
  version: string;
  description: string;
  hasCss: boolean;
  loadingOrder: number;
  contentHash: string;
  entryJs: string;
  styleCss: string;
}

function escapeInlineScript(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildStExtensionSrcDoc(
  extensions: ClientStExtensionBundle[],
  token: string,
  sessionId: string,
): string {
  const styles = extensions
    .filter((e) => e.styleCss)
    .map((e) => `/* ext:${e.id} */\n${e.styleCss.replace(/<\/style/gi, '<\\/style')}`)
    .join('\n');

  const blocks = extensions
    .map((e) => `
      <div class="jg-st-ext-item" data-ext-id="${escapeHtml(e.id)}">
        <div class="jg-st-ext-title">${escapeHtml(e.displayName)} <span class="jg-st-ext-ver">v${escapeHtml(e.version)}</span></div>
      </div>
    `)
    .join('');

  const scripts = extensions
    .map((e) => `\ntry {\n${escapeInlineScript(e.entryJs)}\n} catch (err) { console.error('[st-ext:${escapeHtml(e.id)}]', err); }\n`)
    .join('\n');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; padding: 8px; font-family: system-ui, sans-serif; color: #e2e8f0; background: #0f172a; font-size: 13px; }
  .jg-st-ext-header { font-size: 12px; color: #94a3b8; margin-bottom: 8px; }
  .jg-st-ext-item { border: 1px solid rgba(148,163,184,0.22); border-radius: 6px; padding: 8px; margin-bottom: 8px; }
  .jg-st-ext-title { font-weight: 600; margin-bottom: 4px; }
  .jg-st-ext-ver { font-weight: 400; color: #94a3b8; font-size: 11px; }
  ${styles}
</style>
</head>
<body>
<div class="jg-st-ext-header">SillyTavern 兼容扩展容器（独立沙箱） · 会话 ${escapeHtml(sessionId || '-')}</div>
<div id="extensionTopBar"></div>
<div id="extensions_settings">${blocks}</div>
<div id="extensions_settings2"></div>
<script>
(function(){
  var TOKEN = ${JSON.stringify(token)};
  var pending = new Map();
  var nextRpcId = 1;
  var listeners = new Map();
  var macros = new Map();
  var cachedCtx = { name1: '', name2: '', character: null, chat: [], worldbooks: [], extensionSettings: {} };

  function postHost(msg){
    try { window.parent.postMessage(Object.assign({ __jgfh: 'rpc', token: TOKEN }, msg), '*'); } catch {}
  }

  function rpc(ns, op, payload, timeoutMs){
    var id = nextRpcId++;
    return new Promise(function(resolve, reject){
      var timer = setTimeout(function(){
        pending.delete(id);
        reject(new Error('st-ext rpc timeout: ' + ns + '.' + op));
      }, timeoutMs || 15000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      postHost({ __jgfh: 'rpc', id: id, ns: ns, op: op, payload: payload || {} });
    });
  }

  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.__jgfh !== 'rpc') return;
    var entry = pending.get(d.id);
    if (!entry) return;
    pending.delete(d.id);
    clearTimeout(entry.timer);
    if (d.ok) entry.resolve(d.result);
    else entry.reject(new Error(d.error || 'rpc failed'));
  });

  function emit(name, payload){
    var arr = listeners.get(name) || [];
    arr.slice().forEach(function(fn){ try { fn(payload); } catch(e){ console.error(e); } });
  }

  var eventSource = {
    on: function(n, fn){
      var list = listeners.get(n) || [];
      list.push(fn);
      listeners.set(n, list);
      return function(){ eventSource.removeListener(n, fn); };
    },
    once: function(n, fn){
      var off = eventSource.on(n, function(p){ off(); fn(p); });
      return off;
    },
    removeListener: function(n, fn){
      var list = listeners.get(n) || [];
      listeners.set(n, list.filter(function(f){ return f !== fn; }));
    },
    emit: emit
  };

  var saveTimer = null;
  function saveSettingsDebounced(){
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function(){
      saveTimer = null;
      void rpc('ext', 'saveSettings', { settings: cachedCtx.extensionSettings }).catch(function(){});
    }, 150);
  }

  function registerMacro(key, valOrFn){ macros.set(String(key), valOrFn); }
  function unregisterMacro(key){ macros.delete(String(key)); }
  function substituteParams(text){
    var out = String(text || '');
    macros.forEach(function(fn, k){
      var val = typeof fn === 'function' ? fn() : fn;
      out = out.split('{{' + k + '}}').join(String(val == null ? '' : val));
    });
    return out;
  }

  function makeMiniEl(sel){
    var el = typeof sel === 'string' ? document.querySelector(sel) : sel;
    return {
      length: el ? 1 : 0,
      text: function(v){ if (!el) return ''; if (v === undefined) return el.textContent || ''; el.textContent = String(v); return this; },
      html: function(v){ if (!el) return ''; if (v === undefined) return el.innerHTML; el.innerHTML = String(v); return this; },
      append: function(child){ if (el && typeof child === 'string') el.insertAdjacentHTML('beforeend', child); return this; },
      empty: function(){ if (el) el.innerHTML = ''; return this; },
      on: function(ev, fn){ if (el) el.addEventListener(ev, fn); return this; }
    };
  }
  var jq = function(arg){
    if (typeof arg === 'function'){
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arg);
      else setTimeout(arg, 0);
      return makeMiniEl(document);
    }
    return makeMiniEl(arg);
  };
  window.$ = window.jQuery = jq;

  window.SillyTavern = {
    getContext: function(){
      return Object.assign({}, cachedCtx, {
        eventSource: eventSource,
        event_types: {
          MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
          MESSAGE_SENT: 'MESSAGE_SENT',
          CHAT_CHANGED: 'CHAT_CHANGED',
          GENERATION_ENDED: 'GENERATION_ENDED'
        },
        saveSettingsDebounced: saveSettingsDebounced,
        saveSettings: function(){ return rpc('ext', 'saveSettings', { settings: cachedCtx.extensionSettings }); },
        registerMacro: registerMacro,
        unregisterMacro: unregisterMacro,
        substituteParams: substituteParams,
        generateQuietPrompt: function(opts){
          var prompt = typeof opts === 'string' ? opts : (opts && opts.quietPrompt) || '';
          return rpc('ai', 'generate', { prompt: prompt }, 300000).then(function(r){ return (r && r.text) || ''; });
        },
        executeSlashCommandsWithOptions: function(script){
          return rpc('slash', 'execute', { script: String(script || '') }, 30000);
        }
      });
    }
  };
  window.triggerSlash = function(script){
    return rpc('slash', 'execute', { script: String(script || '') }, 30000).then(function(r){ return (r && r.pipe) || ''; });
  };

  Promise.all([
    rpc('session', 'getContext', {}).catch(function(){ return {}; }),
    rpc('ext', 'getSettings', {}).catch(function(){ return { settings: {} }; })
  ]).then(function(pair){
    Object.assign(cachedCtx, pair[0] || {});
    cachedCtx.extensionSettings = (pair[1] && pair[1].settings) || {};
    ${scripts}
  });
})();
</script>
</body>
</html>`;
}
