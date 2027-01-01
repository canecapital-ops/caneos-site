import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const small = new Set(['a','an','the','and','or','of','to','in','on','for','with','by','at','as']);
const brands = ['CaneOS','Grok Bot','iPhone','iOS','iPad','macOS','X','GitHub','Netlify','Stripe'];

export function decode(s) {
  return s.replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;|&#x27;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&nbsp;/g,' ').replace(/&rarr;/g,'→').replace(/&larr;/g,'←').replace(/&mdash;/g,'—');
}

export function isEmailOrUrl(t) {
  const x = t.replace(/^[("“‘'\[]+|[)"”’'\].,;:!?]+$/g, '');
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x) || /^(https?:\/\/|www\.)/i.test(x) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|capital|ai|org|net|app|gov)(\/\S*)?$/i.test(x) || /^\/[\w/#.-]*\/?$/.test(x) && x.length > 1;
}

export function titleCase(input) {
  const tokens = input.split(/(\s+)/);
  const wordIdx = tokens.map((t,i) => t && !/^\s+$/.test(t) && /[A-Za-z0-9]/.test(t) ? i : -1).filter(i => i >= 0);
  if (!wordIdx.length) return input;
  let first = true;
  return tokens.map((t, i) => {
    if (!t || /^\s+$/.test(t) || !/[A-Za-z0-9]/.test(t)) return t;
    const isFirst = first;
    first = false;
    if (isEmailOrUrl(t)) return t;
    const bare = t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (/[a-z].*[A-Z]/.test(bare) || /^[A-Z0-9]{2,}$/.test(bare) || /^(macOS|iPhone|iOS|iPad|eSIM)$/.test(bare)) return t;
    const lower = bare.toLowerCase();
    if (!isFirst && small.has(lower)) return t;
    return t.replace(/(^|[-/(“"'‘])([a-z])/g, (m, p, c, off) => {
      return p + c.toUpperCase();
    }).replace(/^[a-z]/, c => c.toUpperCase());
  }).join('');
}

function walk(dir, out=[]) {
  for (const e of fs.readdirSync(dir,{withFileTypes:true})) {
    const p=path.join(dir,e.name);
    if(e.isDirectory()) walk(p,out);
    else out.push(p);
  }
  return out;
}

export function extract(content, file) {
  const rows=[];
  // Scan opening tags carefully to allow braces/arrows in attributes.
  const re=/<(a|button|summary|input|label|div|span)\b/gi;
  let m;
  while((m=re.exec(content))) {
    const tag=m[1].toLowerCase();
    let i=re.lastIndex, depth=0, quote=null;
    for(;i<content.length;i++){
      const c=content[i];
      if(quote){ if(c===quote) quote=null; continue; }
      if(c==='"'||c==="'"){quote=c;continue;}
      if(c==='{'){depth++;continue;}
      if(c==='}'){depth--;continue;}
      if(c==='>'&&depth===0)break;
    }
    const attrs=content.slice(re.lastIndex,i);
    const isCTA=/class(?:Name)?\s*=\s*(?:"[^"]*(?:btn|button|cta|link)[^"]*"|'[^']*(?:btn|button|cta|link)[^']*'|\{[^}]*(?:btn|button|cta)[^}]*\})/i.test(attrs) || /role\s*=\s*["'](?:button|link)["']/i.test(attrs);
    if(!(tag==='a'||tag==='button'||tag==='summary'||isCTA)) continue;
    const line=content.slice(0,m.index).split('\n').length;
    if(tag==='input'){
      if(/type\s*=\s*["'](?:submit|button)["']/i.test(attrs)){
        const v=attrs.match(/value\s*=\s*["']([^"']*)["']/);
        if(v) rows.push({file,line,tag,text:v[1],start:m.index});
      }
      continue;
    }
    const close=content.toLowerCase().indexOf('</'+tag+'>',i+1);
    if(close<0) continue;
    const inner=content.slice(i+1,close);
    if(['div','span','label'].includes(tag) && /<(a|button|div|p|h[1-6]|ul|ol)\b/i.test(inner)) continue;
    const clean=inner.replace(/<svg[\s\S]*?<\/svg>/gi,'').replace(/<img\b[^>]*>/gi,'').replace(/<[^>]+>/g,'');
    rows.push({file,line,tag,text:decode(clean).replace(/\s+/g,' ').trim(),inner,attrs,start:i+1,end:close});
  }
  return rows;
}

export function sourceFiles(repo) {
 return execFileSync('git',['ls-files','src','netlify','netlify-publish','public/attribution.js'],{cwd:repo,encoding:'utf8'}).trim().split('\n').filter(f=>/\.(astro|mjs|js|ts|html)$/.test(f));
}

if(process.argv[1] && path.resolve(process.argv[1])===path.resolve(new URL(import.meta.url).pathname)) {
 const [,,mode='source',...rest]=process.argv;
 const args=process.argv.slice(2);
 const kind=args[0]||'source';
 if(kind==='source'){
   const repo=args[1]||process.cwd();
   const rows=sourceFiles(repo).flatMap(f=>extract(fs.readFileSync(path.join(repo,f),'utf8'),f)).map(({inner,attrs,start,end,...r})=>({...r,proposed:titleCase(r.text)}));
   if(args[2]) fs.writeFileSync(args[2],JSON.stringify(rows,null,2));
   else for(const r of rows) console.log(`${r.file}:${r.line}\t${r.tag}\t${r.text}`);
 } else if(kind==='dist'){
   const dir=args[1];
   const rows=walk(dir).filter(f=>f.endsWith('.html')).flatMap(f=>extract(fs.readFileSync(f,'utf8'),path.relative(dir,f))).map(({inner,attrs,start,end,...r})=>r);
   if(args[2]) fs.writeFileSync(args[2],JSON.stringify(rows,null,2));
   else for(const r of rows) console.log(`${r.file}\t${r.tag}\t${r.text}`);
 } else if(kind==='compare'){
   const a=JSON.parse(fs.readFileSync(args[1],'utf8'));
   const b=JSON.parse(fs.readFileSync(args[2],'utf8'));
   const out=[];
   if(a.length!==b.length) console.error(`Count differs: before ${a.length}, after ${b.length}`);
   for(let i=0;i<Math.max(a.length,b.length);i++){
     const x=a[i]||{}, y=b[i]||{};
     out.push({file:x.file||y.file,line:x.line,tag:x.tag||y.tag,before:x.text,after:y.text,changed:x.text!==y.text});
   }
   if(args[3])fs.writeFileSync(args[3],JSON.stringify(out,null,2));
   for(const r of out) if(!process.env.CHANGED_ONLY || r.changed) console.log(`${r.file}:${r.line}\t${r.tag}\t${r.before}\t→\t${r.after}${r.changed?'\t[changed]':''}`);
   console.error(`Total: ${out.length}; changed: ${out.filter(r=>r.changed).length}`);
 }
}
