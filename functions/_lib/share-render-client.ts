/**
 * 分享页渐进增强脚本（从 share-render.ts 拆出；无 JS 时页面完整可用）。
 *
 * 以字符串形式内联进 <script>（分享页 CSP：script-src 'self' 'unsafe-inline'，
 * script-src-attr 'none' —— 只能 addEventListener，禁止内联事件属性）。
 * 写成可读的多行 ES5（老浏览器也能跑），不要引入模板插值 / 箭头函数。
 *
 * 1) 主题切换按钮：写 data-theme + localStorage('lv_theme')
 * 2) favicon 降级：img[data-fb] 加载失败加 .*-img-err → CSS 隐藏、:has() 露出首字母
 * 3) taskItem 未完成项可点击勾选（纯前端视觉，不持久化）：点击切换 data-checked
 * 4) TOC scrollspy：滚动时给当前可见标题对应的导航项加 .active
 * 5) 组分享书签搜索：按 data-search 过滤，无结果显示空态
 * 6) 「复制全部链接」：复制当前可见书签的「标题 + URL」，按钮短暂显示已复制
 * 7) 分类分享布局切换（网格 / 列表 / 小宫格），移动端未指定 layout 时默认列表
 * 8) 分类分享 #focus-* 聚焦：隐藏卡片网格与分类头
 */
export const FALLBACK_JS = `(function(){
var tb=document.getElementById('themeToggle');
if(tb){tb.addEventListener('click',function(){
  var cur=document.documentElement.getAttribute('data-theme');
  if(!cur){cur=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}
  var next=cur==='dark'?'light':'dark';
  document.documentElement.setAttribute('data-theme',next);
  document.documentElement.style.colorScheme=next;
  try{localStorage.setItem('lv_theme',next)}catch(e){}
})}

var a=document.querySelectorAll('img[data-fb]');
function err(e){e.classList.add('img-err','bm-img-err','hero-img-err','bmcard-img-err','bmc-img-err','card-logo-img-err','gic-ic-img-err')}
for(var i=0;i<a.length;i++){(function(im){
  im.addEventListener('error',function(){err(im)});
  if(im.complete&&im.naturalWidth===0){err(im)}
})(a[i])}

var t=document.querySelectorAll('li[data-type="taskItem"]');
for(var j=0;j<t.length;j++){(function(li){
  li.style.cursor='pointer';
  li.addEventListener('click',function(){li.setAttribute('data-checked',li.getAttribute('data-checked')==='true'?'false':'true')});
})(t[j])}

var l=document.querySelectorAll('.toc-item');
if(l.length){
  var s=[];
  for(var k=0;k<l.length;k++){var el=document.getElementById(l[k].getAttribute('href').slice(1));if(el)s.push(el)}
  if(s.length){
    var onScroll=function(){
      var idx=0;
      for(var m=0;m<s.length;m++){if(s[m].getBoundingClientRect().top>=0){idx=m;break}}
      if(window.scrollY>=document.documentElement.scrollHeight-window.innerHeight-4){idx=s.length-1}
      for(var q=0;q<l.length;q++){l[q].classList.toggle('active',q===idx)}
    };
    window.addEventListener('scroll',onScroll,{passive:true});
    window.addEventListener('resize',onScroll,{passive:true});
    onScroll();
  }
}

var si=document.getElementById('bmSearchInput');
if(si){si.addEventListener('input',function(){
  var q=si.value.trim().toLowerCase();
  var bms=document.querySelectorAll('#bmList .bm');
  var f=0;
  for(var n=0;n<bms.length;n++){
    var sc=bms[n].getAttribute('data-search')||'';
    var m=!q||sc.indexOf(q)!==-1;
    bms[n].style.display=m?'':'none';
    if(m)f++;
  }
  var em=document.getElementById('bmEmptySearch');
  if(em){em.style.display=(f===0&&q)?'block':'none'}
})}

var cb=document.getElementById('bmCopyAll');
if(cb){
  cb.hidden=false;
  var label=cb.textContent;
  var timer=0;
  var flash=function(text){
    cb.textContent=text;cb.classList.add('done');
    clearTimeout(timer);
    timer=setTimeout(function(){cb.textContent=label;cb.classList.remove('done')},1800);
  };
  var legacyCopy=function(text){
    var ta=document.createElement('textarea');
    ta.value=text;ta.setAttribute('readonly','');
    ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.select();
    var ok=false;try{ok=document.execCommand('copy')}catch(e){}
    document.body.removeChild(ta);
    return ok;
  };
  cb.addEventListener('click',function(){
    var items=document.querySelectorAll('#bmList .bm');
    var lines=[];
    var add=function(title,href){
      if(!href||href==='#')return;
      lines.push(title?title+'\\n'+href:href);
    };
    for(var n=0;n<items.length;n++){
      var it=items[n];
      if(it.style.display==='none')continue;
      // 普通卡片本身是 <a>；带子书签的卡片是 div，链接在全卡热区 .bm-hit 上
      var hit=it.querySelector('.bm-hit');
      var te=it.querySelector('.bm-title');
      add(te?te.textContent.trim():'',(hit||it).getAttribute('href')||'');
      var kids=it.querySelectorAll('.sub-sites a');
      for(var kk=0;kk<kids.length;kk++){
        add(kids[kk].getAttribute('title')||kids[kk].textContent.trim(),kids[kk].getAttribute('href')||'');
      }
    }
    if(!lines.length)return;
    var text=lines.join('\\n\\n');
    var doneText=(cb.getAttribute('data-done')||'').replace('{n}',String(lines.length));
    var failText=cb.getAttribute('data-fail')||'';
    if(navigator.clipboard&&navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(function(){flash(doneText)},function(){flash(legacyCopy(text)?doneText:failText)});
    }else{
      flash(legacyCopy(text)?doneText:failText);
    }
  });
}

var lb=document.querySelectorAll('.cat-layout-btn');
if(lb.length){
  if(!new URLSearchParams(window.location.search).has('layout')){
    var isM=window.matchMedia&&window.matchMedia('(max-width: 768px)').matches;
    if(isM){for(var u=0;u<lb.length;u++){
      if(lb[u].getAttribute('data-layout')==='list'){lb[u].classList.add('active')}
      else if(lb[u].getAttribute('data-layout')==='grid'){lb[u].classList.remove('active')}
    }}
  }
  for(var p=0;p<lb.length;p++){(function(b){b.addEventListener('click',function(e){
    e.preventDefault();
    document.documentElement.classList.remove('share-mobile-list');
    var ly=b.getAttribute('data-layout')||'grid';
    var hf=b.getAttribute('href');
    for(var u=0;u<lb.length;u++){lb[u].classList.remove('active')}
    b.classList.add('active');
    var cg=document.querySelector('.cat-grid');
    if(cg){cg.classList.remove('list-view','mini-grid-view');if(ly!=='grid'){cg.classList.add(ly+'-view')}}
    if(window.history&&window.history.replaceState&&hf){window.history.replaceState(null,'',hf)}
  })})(lb[p])}
}

function syncFocusHash(){
  var h=window.location.hash||'';
  var isF=h.indexOf('#focus-')===0;
  var cg=document.getElementById('cardGrid');
  var ch=document.querySelector('.cat-hero');
  if(cg){cg.style.display=isF?'none':''}
  if(ch){ch.style.display=isF?'none':''}
}
window.addEventListener('hashchange',syncFocusHash);
syncFocusHash();
})()`

/**
 * 分享密码门的 PoW 解题器（ES5 字符串，内联进页面；2026-12-01，docs/CSP_ANTIABUSE_DESIGN.md §4.8 P-4）。
 *
 * 与服务端 cloudbase/_shared/pow.ts 同一语义：找 nonce 使 SHA-256(challenge + ':' + nonce)
 * 的十六进制摘要前导零位数 ≥ difficulty。正确性由 src/__tests__/views/share-pass-gate.test.ts
 * 对拍 node:crypto 并用真实服务端挑战端到端锤死——**改这里必须跑那个测试**。
 * 只定义函数、不碰 DOM，便于单测直接执行。
 */
export const POW_SOLVER_JS = `function lvSha256Hex(msg){
var K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
function r(x,n){return (x>>>n)|(x<<(32-n))}
var s=unescape(encodeURIComponent(msg)),l=s.length,i,w=[];
for(i=0;i<l;i++){w[i>>2]|=(s.charCodeAt(i)&255)<<(24-(i%4)*8)}
w[l>>2]|=128<<(24-(l%4)*8);
var nb=((l+8)>>6)+1;
w[nb*16-1]=l*8;
var H=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19],W=[];
for(var b=0;b<nb*16;b+=16){
var a=H[0],bb=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7];
for(var t=0;t<64;t++){
if(t<16){W[t]=w[b+t]|0}else{
var x=W[t-15],y=W[t-2];
W[t]=(W[t-16]+(r(x,7)^r(x,18)^(x>>>3))+W[t-7]+(r(y,17)^r(y,19)^(y>>>10)))|0}
var t1=(h+(r(e,6)^r(e,11)^r(e,25))+((e&f)^(~e&g))+K[t]+W[t])|0;
var t2=((r(a,2)^r(a,13)^r(a,22))+((a&bb)^(a&c)^(bb&c)))|0;
h=g;g=f;f=e;e=(d+t1)|0;d=c;c=bb;bb=a;a=(t1+t2)|0}
H[0]=(H[0]+a)|0;H[1]=(H[1]+bb)|0;H[2]=(H[2]+c)|0;H[3]=(H[3]+d)|0;
H[4]=(H[4]+e)|0;H[5]=(H[5]+f)|0;H[6]=(H[6]+g)|0;H[7]=(H[7]+h)|0}
var o='';for(i=0;i<8;i++){o+=('00000000'+(H[i]>>>0).toString(16)).slice(-8)}
return o}
function lvLz(h){var n=0;for(var i=0;i<h.length;i++){var v=parseInt(h.charAt(i),16);
if(v===0){n+=4;continue}if(v<2){n+=3}else if(v<4){n+=2}else if(v<8){n+=1}break}return n}
function lvSolve(ch,d,done){
var n=Math.floor(Math.random()*1000000),max=Math.pow(2,Math.min(d+4,27)),i=0;
(function step(){var end=i+4096;
for(;i<end&&i<max;i++,n++){if(lvLz(lvSha256Hex(ch+':'+n))>=d){done(String(n));return}}
if(i>=max){done(null);return}
setTimeout(step,0)})()}`

/**
 * 分享密码门的通行证流程（只在服务端要求通行证时随密码门下发，form[data-pow="1"]）。
 *
 * 该分享 10 分钟内的免费尝试次数用完后，服务端不再直接 429（那会把真实访客一起锁在门外），
 * 而是要求每次提交附带一张 share-pass 通行证：提交时先向 /account 领题、本地解题、换证，
 * 写进隐藏字段后再原生提交。文案放在 data-* 属性里，脚本不含语言分支。
 * 无 JS 的访客此时无法继续，页面文案会说明。
 */
export const PASS_GATE_JS = `(function(){
` + POW_SOLVER_JS + `
var f=document.querySelector('form.pw-form[data-pow="1"]');
if(!f){return}
var st=f.querySelector('.pw-pow'),busy=false;
function say(k){if(st){st.textContent=f.getAttribute(k)||'';st.hidden=false}}
function post(body,cb){var x=new XMLHttpRequest();x.open('POST','/account');
x.setRequestHeader('Content-Type','application/json');
x.onload=function(){var j=null;try{j=JSON.parse(x.responseText)}catch(e){}cb(x.status,j)};
x.onerror=function(){cb(0,null)};x.send(JSON.stringify(body))}
function fail(){busy=false;say('data-pow-failed')}
f.addEventListener('submit',function(ev){
var p=f.querySelector('input[name="pass"]');
if(p&&p.value){return}
ev.preventDefault();if(busy){return}busy=true;say('data-pow-working');
post({action:'pass_challenge',scope:'share-pass'},function(s,j){
if(s!==200||!j||!j.pow){fail();return}
var pw=j.pow;
lvSolve(pw.challenge,pw.difficulty,function(nonce){
if(!nonce){fail();return}
pw.nonce=nonce;
post({action:'pass_redeem',scope:'share-pass',solution:pw},function(s2,j2){
if(s2!==200||!j2||!j2.pass){fail();return}
p.value=j2.pass;f.submit()})})})})
})()`
