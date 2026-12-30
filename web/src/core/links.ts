import { getState } from "./state";
import { copyText, h } from "./dom";
import { toastError, toastOk } from "./toast";
import { openModal } from "./modal";

type Source = {url:string; thumb_url?:string|null; name?:string; title?:string|null; original_name?:string|null; visibility?:string};
export const modes = ["原图直链","Markdown","HTML","BBCode","缩略图","Markdown 缩略图","下载链接","自定义"];
const key = () => "pixora:links:" + getState().user?.uid;
const defaults = {mode:modes[0],template:"{name} {url}",auto:false};
function prefs(){
  const mode=defaults.mode;
  try { return {...defaults,mode,...JSON.parse(localStorage.getItem(key())||"{}")} as typeof defaults; }
  catch { return {...defaults,mode}; }
}
export function formatLink(p:Source,mode:string,template:string):string {
  const name=(p.title || p.original_name || p.name || "图片").replace(/[\r\n]/g," ");
  const md=name.replace(/[\\[\]]/g,"\\$&");
  const html=(s:string)=>s.replaceAll("&","&amp;").replaceAll('"',"&quot;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  const url=p.url, thumb=p.thumb_url || url;
  switch(mode){
    case "Markdown": return `![${md}](<${url}>)`;
    case "HTML": return `<img src="${html(url)}" alt="${html(name)}">`;
    case "BBCode": return "[img]"+url+"[/img]";
    case "缩略图": return thumb;
    case "Markdown 缩略图": return `[![${md}](<${thumb}>)](<${url}>)`;
    case "下载链接": return url+(url.includes("?")?"&":"?")+"download=1";
    case "自定义": return template.replace(/\{(name|url|thumb)\}/g,(_,k:string)=>k==="url"?url:k==="name"?name:thumb);
    default: return url;
  }
}
export function afterUpload(item:Source){
  const p=prefs();
  if(p.auto)void copyText(formatLink(item,p.mode,p.template)).then(ok=>{
    if(!ok)toastError(new Error("浏览器未允许自动复制，请在上传结果中手动复制"));
  });
}
export function saveFile(name:string,blob:Blob){
  const url=URL.createObjectURL(blob);
  h("a",{href:url,download:name}).click();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}
export function linkDialog(items:Source[]){
  if(!items.length)return;
  const p=prefs(),mode=h("select.f",{"aria-label":"链接格式"},...modes.map(text=>h("option",{text,value:text})));
  mode.value=defaults.mode;
  const template=h("input.f",{value:p.template,placeholder:"{name} {url} {thumb}",maxLength:600});
  const output=h("textarea.f",{rows:6,readOnly:true,"aria-label":"链接预览",style:{width:"100%",resize:"vertical"}});
  const auto=h("input",{type:"checkbox",checked:p.auto});
  function sync(save=true){
    template.hidden=mode.value!=="自定义";
    output.value=items.map(i=>formatLink(i,mode.value,template.value)).join("\n");
    if(!save)return;
    try{localStorage.setItem(key(),JSON.stringify({mode:mode.value,template:template.value,auto:auto.checked}));}catch{/* session only */}
  }
  mode.onchange=template.oninput=auto.onchange=()=>sync();
  sync(false);
  openModal({title:"获取链接 · "+items.length+" 张",body:[
    mode,template,output,getState().user?h("label.flexline",null,auto,"每张上传完成后自动复制（多张以最后完成的为准）"):h("span"),
    h("div.tip",{text:"私有图片仍需访问权限。无缩略图时使用原图。自定义模板支持 {name}、{url}、{thumb}。"})
  ],footer:[
    h("button.btn",{text:"导出 TXT",on:{click:()=>saveFile("pixora-links.txt",new Blob([output.value],{type:"text/plain"}))}}),
    h("button.btn.pri",{text:"复制全部",on:{click:async()=>{if(await copyText(output.value))toastOk("已复制 "+items.length+" 条链接");else{output.select();toastError(new Error("请按 Ctrl+C 复制"));}}}})
  ]});
}
