import {openModal} from "../core/modal";
import type {ImageItem} from "../core/types";
import {canUpload} from "../ui/navigation";
import {setViewingUid} from "../core/state";
import {h} from "../core/dom";
import {toastError} from "../core/toast";
import {saveFile} from "../core/links";
import {formatBytes} from "../core/format";
import {getUploadQueue} from "../upload/queue";
import {navigate,type PageContext} from "../core/router";
import {pageHead} from "../ui/widgets";

export function toolsPage({outlet}:PageContext){
  buildTools(outlet);
}
export async function editPicture(item:ImageItem){
  const host=h("div");
  const dispose=buildTools(host);
  const modal=openModal({title:"图片工具",wide:true,body:host,onClose:dispose});
  try{
    const response=await fetch(item.url,{credentials:"same-origin"});
    if(!response.ok)throw new Error("无法读取原图，请检查访问权限。");
    const blob=await response.blob();
    if(!modal.root.isConnected)return;
    const dt=new DataTransfer();
    dt.items.add(new File([blob],item.original_name||"picture",{type:blob.type}));
    const input=host.querySelector<HTMLInputElement>('input[type="file"]')!;
    input.files=dt.files;
    input.dispatchEvent(new Event("change"));
  }catch{if(modal.root.isConnected)toastError(new Error("无法加载原图。可下载后选择本地文件。"))}
}
function buildTools(outlet:HTMLElement){
  const file=h("input.f",{type:"file",accept:"image/jpeg,image/png,image/webp"});
  const quality=h("input",{type:"range",min:"10",max:"100",value:"85"});
  const width=h("input.f",{type:"number",value:"1920",min:"16",max:"8192"});
  const watermark=h("input.f",{placeholder:"留空不添加",maxLength:100});
  const choose=(list:string[])=>h("select.f",null,...list.map(text=>h("option",{text})));
  const format=choose(["WebP","JPEG","PNG"]), crop=choose(["原比例","1:1","16:9","9:16","4:3","3:2"]);
  const rotation=choose(["0°","90°","180°","270°"]),flip=h("input",{type:"checkbox"});
  const canvas=document.createElement("canvas"),preview=h("div.tip",{text:"请选择一张静态图片"});
  const label=(name:string,control:HTMLElement)=>h("label",null,name,control);
  const download=h("button.btn.pri",{text:"保存副本",disabled:true}),send=h("button.btn",{text:"加入上传队列",disabled:true});
  const form=h("div.card",null,label("静态图片",file),label("输出格式",format),label("质量（PNG 无损）",quality),label("最长边，像素",width),label("居中裁剪",crop),label("顺时针旋转",rotation),h("label.flexline",null,flip,"水平翻转"),label("文字水印",watermark));
  outlet.append(pageHead("图片工具","图片在本机处理，另存为移除 EXIF 信息的新副本。动图只导出静态画面。"),h("div.px-tools",null,form,h("div.card",null,canvas,preview,h("div.flexline",null,download,canUpload()?send:null))));
  let source:ImageBitmap|undefined,version=0,result:File|undefined;
  canvas.hidden=true;
  const refresh=async()=>{
    const n=++version;
    download.disabled=send.disabled=true;
    if(!source)return;
    const max=width.valueAsNumber;
    if(!Number.isInteger(max)||max<16||max>8192){preview.textContent="最长边应为 16 到 8192 的整数";return}
    const {width:w,height:t}=source;
    const angle=rotation.selectedIndex;
    const [a,b]=crop.value.split(":").map(Number);
    const ratio=crop.selectedIndex?(angle%2?b/a:a/b):w/t;
    const sw=Math.min(w,t*ratio),sh=Math.min(t,w/ratio),scale=Math.min(1,max/Math.max(sw,sh));
    const x=Math.max(1,Math.round(sw*scale)),y=Math.max(1,Math.round(sh*scale));
    if(x*y>24000000){preview.textContent="请降低最长边，输出上限为 2400 万像素";return}
    canvas.width=angle%2?y:x;canvas.height=angle%2?x:y;canvas.hidden=false;
    const c=canvas.getContext("2d")!;
    if(format.value==="JPEG"){c.fillStyle="white";c.fillRect(0,0,canvas.width,canvas.height)}
    c.save();c.translate(canvas.width/2,canvas.height/2);c.scale(flip.checked?-1:1,1);c.rotate(angle*Math.PI/2);
    c.imageSmoothingQuality="high";c.drawImage(source,(w-sw)/2,(t-sh)/2,sw,sh,-x/2,-y/2,x,y);c.restore();
    const size=Math.max(1,Math.min(x,y)*.045);
    c.font="600 "+size+"px sans-serif";c.textAlign="right";c.fillStyle="#ffffffde";c.shadowColor="#0009";c.shadowBlur=size*.15;
    c.fillText(watermark.value,canvas.width-size,canvas.height-size,canvas.width*.85);
    const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,"image/"+format.value.toLowerCase(),quality.valueAsNumber/100));
    if(n!==version)return;
    if(!blob){preview.textContent="浏览器无法编码，请尝试 PNG";return}
    const ext=blob.type.split("/")[1];
    result=new File([blob],(file.files?.[0].name||"image").replace(/\.[^.]+$/,"")+"-pixora."+ext,{type:blob.type});
    preview.textContent=canvas.width+" × "+canvas.height+" · "+formatBytes(file.files?.[0].size)+" → "+formatBytes(blob.size)+" · "+ext.toUpperCase();
    download.disabled=send.disabled=false;
  };
  file.onchange=async()=>{
    const original=file.files?.[0];if(!original)return;
    source?.close();source=undefined;canvas.hidden=true;download.disabled=send.disabled=true;
    const n=++version;
    try{
      if(!["image/png","image/jpeg","image/webp"].includes(original.type))throw new Error("请选择静态 PNG、JPEG 或 WebP");
      const bitmap=await createImageBitmap(original);
      if(n!==version){bitmap.close();return}
      source=bitmap;await refresh();
    }catch(err){toastError(err)}
  };
  for(const el of [format,crop,rotation,flip,quality,width,watermark])el.onchange=()=>void refresh();
  download.onclick=()=>{if(result)saveFile(result.name,result)};
  send.onclick=()=>{if(result&&getUploadQueue().addFiles([{file:result}])){setViewingUid(null);navigate("/upload")}};
  const dispose=()=>{version++;source?.close();window.removeEventListener("hashchange",dispose)};
  window.addEventListener("hashchange",dispose,{once:true});
  return dispose;
}