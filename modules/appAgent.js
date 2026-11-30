// =========================================================================
// APP AGENT: tiny script that runs INSIDE a launched app (day/night + keyboard)
// -------------------------------------------------------------------------
// Same-origin apps (srcdoc / service-worker runtime): the launcher injects it on load.
// Native-server apps (iOS, cross-origin): LocalServerPlugin.swift injects the same code
// and the launcher drives it with postMessage({ __wlctl: 1, op, ... }).
// Plain ES5 so it runs in any app. KEEP IN SYNC with the copy in LocalServerPlugin.swift.
//
// Apps can opt in to native theming with <meta name="weblauncher-theme" content="supported">:
// they then get data-theme="light|dark" on <html> (and a 'weblauncher:theme' event)
// instead of the automatic colour inversion.
// =========================================================================
export const AGENT_JS = String.raw`(function(W){if(W.__wlAgent)return;var D=W.document,last=null,natural;
function ed(e){if(!e||e===D.body||e===D.documentElement)return false;var t=(e.tagName||'').toLowerCase();if(t==='textarea')return!e.disabled&&!e.readOnly;if(t==='input'){var y=(e.type||'text').toLowerCase();return['text','search','email','url','tel','password','number'].indexOf(y)>=0&&!e.disabled&&!e.readOnly}return!!e.isContentEditable}
function vis(e){try{if(!e.getClientRects().length)return false;var s=W.getComputedStyle(e);return s.visibility!=='hidden'&&s.display!=='none'&&parseFloat(s.opacity||'1')>0.05}catch(x){return false}}
D.addEventListener('focusin',function(e){if(ed(e.target))last=e.target},true);
function lum(c){var m=/rgba?\(([^)]+)\)/.exec(c||'');if(!m)return null;var p=m[1].split(/[ ,\/]+/).map(parseFloat);if(p.length>3&&p[3]===0)return null;return(0.2126*p[0]+0.7152*p[1]+0.0722*p[2])/255}
function sup(){return!!D.querySelector('meta[name="weblauncher-theme"]')}
function isDark(){if(sup()){var dt=D.documentElement.getAttribute('data-theme');if(dt)return dt==='dark'}var st=D.getElementById('wl-theme-style');if(st)st.disabled=true;try{var a=[D.body,D.documentElement];for(var i=0;i<a.length;i++){if(!a[i])continue;var l=lum(W.getComputedStyle(a[i]).backgroundColor);if(l!==null)return l<0.45}return/dark/.test(W.getComputedStyle(D.documentElement).colorScheme||'')}catch(x){return false}finally{if(st)st.disabled=false}}
function theme(t){var r=D.documentElement;if(!r)return;if(natural===undefined)natural=isDark();var st=D.getElementById('wl-theme-style');var sp=sup();
if(!t){if(st)st.parentNode.removeChild(st);r.removeAttribute('data-wl-theme');if(sp){r.removeAttribute('data-theme');r.style.colorScheme=''}return}
var dark=t==='night';r.setAttribute('data-wl-theme',t);if(sp){r.setAttribute('data-theme',dark?'dark':'light');r.style.colorScheme=dark?'dark':'light'}
try{W.dispatchEvent(new W.CustomEvent('weblauncher:theme',{detail:{theme:dark?'dark':'light'}}))}catch(x){}
if(sp||dark===natural){if(st)st.parentNode.removeChild(st);return}
if(!st){st=D.createElement('style');st.id='wl-theme-style';(D.head||r).appendChild(st)}
st.textContent='html{filter:invert(1) hue-rotate(180deg)!important;background:'+(natural?'#000':'#fff')+'!important;min-height:100%}img,video,picture,canvas,svg image,iframe,embed,object,[style*="background-image"]{filter:invert(1) hue-rotate(180deg)!important}'}
function hide(){var a=D.activeElement;if(a&&a!==D.body&&a.blur)a.blur()}
function focusEd(){var e=(last&&D.contains(last)&&vis(last))?last:null;if(!e){var c=D.querySelectorAll('input,textarea,[contenteditable]');for(var i=0;i<c.length;i++){if(ed(c[i])&&vis(c[i])){e=c[i];break}}}if(!e)return false;try{e.focus({preventScroll:false})}catch(x){e.focus()}return D.activeElement===e}
var KC={Backspace:8,Tab:9,Enter:13,Escape:27,' ':32,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Delete:46};
function key(type,k,code){var tg=(D.activeElement&&D.activeElement!==D.body)?D.activeElement:(D.body||D.documentElement);var kc=KC[k]||(k.length===1?k.toUpperCase().charCodeAt(0):0);
var ev=new W.KeyboardEvent(type,{key:k,code:code||'',bubbles:true,cancelable:true,composed:true,shiftKey:k.length===1&&k!==k.toLowerCase()});
try{Object.defineProperty(ev,'keyCode',{get:function(){return type==='keypress'&&k.length===1?k.charCodeAt(0):kc}});Object.defineProperty(ev,'which',{get:function(){return type==='keypress'&&k.length===1?k.charCodeAt(0):kc}});Object.defineProperty(ev,'charCode',{get:function(){return type==='keypress'&&k.length===1?k.charCodeAt(0):0}})}catch(x){}
tg.dispatchEvent(ev)}
function tap(k,code){key('keydown',k,code);if(k.length===1||k==='Enter')key('keypress',k,code);key('keyup',k,code)}
W.__wlAgent={theme:theme,supports:sup,isDark:function(){return(sup()||natural===undefined)?isDark():natural},hideKeyboard:hide,focusEditable:focusEd,key:key,tap:tap};
if(W.parent&&W.parent!==W){W.addEventListener('message',function(e){if(e.source!==W.parent)return;var d=e.data;if(!d||!d.__wlctl)return;
if(d.op==='theme')theme(d.theme);else if(d.op==='kbd-hide')hide();else if(d.op==='kbd-focus')focusEd();else if(d.op==='key')tap(String(d.key),d.code);else if(d.op==='key-raw')key(d.type,String(d.key),d.code)});
var rep=function(){try{W.parent.postMessage({__wlagent:1,dark:W.__wlAgent.isDark(),supports:sup()},'*')}catch(x){}};if(D.readyState==='complete')setTimeout(rep,0);else W.addEventListener('load',rep);
try{var rt=0,lastDt=null;new W.MutationObserver(function(){if(!sup())return;var dt=D.documentElement.getAttribute('data-theme');if(!dt||dt===lastDt)return;lastDt=dt;clearTimeout(rt);rt=setTimeout(rep,30)}).observe(D.documentElement,{attributes:true,attributeFilter:['data-theme']})}catch(x){}}
})(window);`;
