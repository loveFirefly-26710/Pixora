import {refreshAlerts} from "../ui/share-alerts";
import {shareFormOptions,shareManager,type Share} from "./share-manager";
import { field, select } from "../ui/widgets";
import { getState } from "../core/state";
import { h,copyText } from "../core/dom";
import { request } from "../core/api";
import { openModal,confirmDialog } from "../core/modal";
import { toastError,toastOk } from "../core/toast";
import { encodeQr,qrSvg } from "../core/qrcode";
import type { PageContext } from "../core/router";


const pinFormat=/^[A-Za-z0-9]{4,16}$/;
const pinRule="4–16 位英文字母或数字，区分大小写";
function pinInput(placeholder:string){
  const input=h("input.f",{type:"password",placeholder,autocomplete:"off",autocapitalize:"none",spellcheck:"false"});
  const toggle=h("button.pw-toggle",{type:"button"});
  function reveal(visible:boolean){
    input.type=visible?"text":"password";
    toggle.textContent=visible?"隐藏":"显示";
    toggle.setAttribute("aria-label",toggle.textContent+"提取码");
  }
  reveal(false);
  toggle.onclick=()=>{reveal(input.type==="password");input.focus()};
  return {input,node:h("div.pw-wrap",null,input,toggle)};
}

function protection(changing=false){
  const mode=select([{value:"random",label:"随机生成"},{value:"custom",label:"自定义"},{value:"none",label:"无需提取码"}],changing?"custom":"random");
  const {input,node}=pinInput("例如 Firefly07");
  const custom=field("自定义提取码",node,pinRule);
  const note=h("div.tip",{"aria-live":"polite"});
  const box=h("div.pin-choice",null,field("提取码",mode),custom,note);
  function sync(){
    custom.hidden=mode.value!=="custom";
    input.disabled=custom.hidden;
    note.classList.toggle("pin-warning",mode.value==="none");
    note.textContent=mode.value==="none"?"任何拿到链接的人都能查看并保存图片。":
      mode.value==="random"?"系统将生成 10 位数字，之后可在「分享链接」中查看。":"请勿使用登录密码。建议将提取码和链接分开发送。";
  }
  mode.onchange=()=>{sync();if(!custom.hidden)input.focus()};
  input.oninput=()=>input.setCustomValidity("");
  sync();
  function value(){
    const pin=mode.value==="custom"?input.value:undefined;
    if(pin!==undefined&&!pinFormat.test(pin)){
      input.setCustomValidity("请输入 "+pinRule+"，不能含空格。");
      input.reportValidity();
      return null;
    }
    return {protected:mode.value!=="none",pin};
  }
  return {box,value};
}

function copyButton(text:string,value:string,primary=false){
  const btn=h("button.btn",{class:primary?"pri":"",type:"button",text});
  btn.onclick=async()=>{
    if(await copyText(value))toastOk(text.slice(2)+"已复制");
    else {
      const area=h("textarea.f",{readOnly:true,rows:4,text:value});
      openModal({title:"请手动复制",body:area});
      area.select();
    }
  };
  return btn;
}

function showLink(title:string,secret:string,pin:string){
  const url=location.origin+"/#/s/"+secret;
  const qr=h("div.share-qr");
  try{qr.innerHTML=qrSvg(encodeQr(url),{size:152})}catch{qr.hidden=true}
  const footer=[copyButton("复制链接",url,!pin)];
  if(pin)footer.push(copyButton("复制提取码",pin),copyButton("复制分享信息",url+"\n提取码 "+pin,true));
  openModal({title,body:h("div.share-result",null,qr,
    h("div",null,field("分享链接",h("textarea.f",{rows:3,readOnly:true,text:url})),
      pin?h("div.share-code",null,"提取码",h("b",{text:pin})):null,
      h("p.tip",{text:pin?"二维码仅包含链接。建议单独发送提取码。":"无需提取码，任何拿到链接的人都能查看图片。"}),
      h("small.tip",{text:"可在「分享链接」中查看或更改提取码。"}))),footer});
}

function editPin(item:Share,refresh:()=>Promise<void>){
  const chooser=protection(true);
  const save=h("button.btn.pri",{text:"保存设置"});
  const dialog=openModal({title:item.protected?"修改提取码":"设置提取码",body:[
    h("b.share-name",{text:item.title}),chooser.box,
    h("p.tip",{text:"原链接、有效期和已用次数不变。保存后，正在浏览的人需要重新打开链接。"})],footer:[save]});
  save.onclick=async()=>{
    const settings=chooser.value();
    if(!settings)return;
    if(!settings.protected){
      if(!item.protected)return toastError("该分享已是免码访问");
      if(!await confirmDialog({title:"取消提取码保护？",message:"之前收到链接的人也可以直接查看图片。",confirmText:"取消保护",danger:true}))return;
    }
    save.disabled=true;
    try{
      const result=await request<{pin:string}>("/shares/"+item.code+"/pin",{json:settings});
      dialog.close();
      showLink(result.pin?"提取码已更新":"已取消提取码保护",item.secret!,result.pin);
      await refresh();
    }catch(e){toastError(e)}finally{save.disabled=false}
  };
}

export function shareImages(ids:number[],album?:{id:number;name:string;image_count:number}){
  if(getState().user?.group?.allow_share===false)return toastError("所在用户组暂未开放新建分享");
  if(album&&album.image_count>1000)return toastError("相册超过 1000 张，请分批选择图片分享");
  if(!album&&(!ids.length||ids.length>100))return toastError("请选择 1 至 100 张自己的图片");
  const title=h("input.f",{value:album?.name.slice(0,80)??"流萤 · 图片分享",maxLength:80,required:true});
  const duration=select([1,24,168,720,0].map((v,i)=>({label:["1 小时","1 天","7 天","30 天","长期有效"][i],value:String(v)})),"168");
  const extras=shareFormOptions(duration);
  const code=protection();
  const limit=h("input.f",{type:"number",min:"0",max:"10000",step:"1",placeholder:"不限制"});
  const create=h("button.btn.pri",{text:"创建分享"});
  const help=h("div.tip");
  function explain(){
    help.textContent=(album?"包含相册中现有的私有图片。新增图片不加入，移出的图片不再显示。":"不改变原图的公开范围。")+
      (limit.valueAsNumber>0?"每次打开最多浏览 30 分钟，刷新后重新打开会再计一次。":"接收者可保存已查看的图片。");
  }
  explain();
  limit.oninput=explain;
  const dialog=openModal({title:album?"分享相册 · "+album.image_count+" 张":"分享 "+ids.length+" 张图片",
    body:[field("分享标题",title),h("div.share-options",null,field("有效期",duration),field("最多打开次数",limit)),code.box,extras.node,help],footer:[create]});
  create.onclick=async()=>{
    if(!title.value.trim()){title.focus();return toastError("请填写分享标题")}
    if(!limit.checkValidity())return toastError("打开次数限 0–10000 的整数，留空或填 0 表示不限");
    if(!extras.valid())return;
    const settings=code.value();
    if(!settings)return;
    create.disabled=true;
    try{
      const result=await request<{secret:string;pin:string}>("/shares",{json:{title:title.value.trim(),ids,album_id:album?.id,max_views:limit.valueAsNumber||0,hours:Number(duration.value),...extras.value(),...settings}});
      dialog.close();
      void refreshAlerts();
      showLink("分享已创建",result.secret,result.pin);
    }catch(err){toastError(err)}finally{create.disabled=false}
  };
}
export function shares(ctx:PageContext){
  return shareManager(ctx,editPin,showLink);
}
export function shared({outlet,params,signal}:PageContext){
  const {input:pin,node}=pinInput("请输入提取码");
  const button=h("button.btn.pri",{text:"查看分享",disabled:true});
  const error=h("p.pin-warning",{role:"alert"});
  const prompt=field("提取码",node,"区分大小写，请向分享者获取提取码。");
  const status=h("p.tip",{role:"status",text:"正在检查链接…"});
  const card=h("div.card.share-receive",null,h("h2",{text:"收到一份图片分享"}),status,prompt,error,button);
  prompt.hidden=true;
  outlet.append(card);
  let required=false;
  // Link previews and refreshes must not use up limited visits.
  async function inspect(){
    status.hidden=false;
    try{
      const check=await fetch("/api/v1/shared",{method:"HEAD",signal,headers:{"X-Pixora-Share":params.secret},credentials:"omit",cache:"no-store"});
      if(check.status===404){
        status.textContent="该链接不可用，可能已停止、过期或用完次数。请联系分享者获取新链接。";
        button.hidden=true;prompt.hidden=true;
        return;
      }
      if(!check.ok||!check.headers.has("x-pixora-protected"))throw new Error();
      prompt.hidden=check.headers.get("x-pixora-protected")==="0";
      required=!prompt.hidden;
      if(prompt.hidden)pin.value="";
      status.textContent=(prompt.hidden?"无需提取码。":"")+
        (check.headers.get("x-pixora-limited")==="1"?"点击查看将使用 1 次打开机会，本次浏览最长 30 分钟。":"");
      status.hidden=!status.textContent;
    }catch{
      // Allow opening through proxies without HEAD support.
      required=false;
      status.textContent="请按分享者提供的信息查看，免码分享可留空。";
      prompt.hidden=false;
    }
    button.disabled=false;
  }
  void inspect();
  pin.oninput=()=>{error.textContent=""};
  pin.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing)button.click()};
  button.onclick=async()=>{
    if(button.hidden)return;
    if(required&&!pin.value.trim()){error.textContent="请输入提取码";pin.focus();return}
    if(pin.value.trim()&&!pinFormat.test(pin.value.trim())){
      error.textContent=pinRule;pin.focus();return;
    }
    button.disabled=true;
    error.textContent="";
    const headers:Record<string,string>={"X-Pixora-Share":params.secret+":"+pin.value.trim()};
    try{
      const res=await fetch("/api/v1/shared",{signal,headers,credentials:"omit",cache:"no-store"});
      if(res.status===429){
        const retry=Number(res.headers.get("Retry-After"));
        throw new Error(retry>0?"尝试次数过多，请在 "+Math.ceil(retry)+" 秒后重试。":"尝试次数过多，请稍后再试。");
      }
      if(!res.ok){
        if(res.status===404){await inspect();throw new Error(button.hidden?"":required?"请核对提取码和字母大小写，或联系分享者确认图片是否可用。":"图片暂不可用，请向分享者确认。")}
        throw new Error("暂时无法读取分享，请稍后重试。");
      }
      card.classList.remove("share-receive");
      const {data}=await res.json() as {data:{title:string;ids:number[];ticket:string|null}};
      if(data.ticket)headers["X-Pixora-Visit"]=data.ticket;
      const grid=h("div.px-grid.shared-wall");
      card.replaceChildren(h("h2.share-name",{text:data.title}),h("p.tip",{text:data.ids.length+" 张图片 · 点击查看原图"+(data.ticket?" · 本次浏览最多 30 分钟，刷新后需重新打开":"")}),grid);
      const urls:string[]=[];
      const controller=new AbortController();
      const read=async(id:number,preview:boolean,signal:AbortSignal)=>{
        const response=await fetch("/api/v1/shared/"+id,{headers:preview?{...headers,"X-Pixora-Preview":"1"}:headers,credentials:"omit",signal,cache:"no-store"});
        if(!response.ok)throw new Error("图片不可用或已过期");
        const blob=await response.blob();
        if(signal.aborted)throw new Error("已关闭");
        return {url:URL.createObjectURL(blob),thumbnail:response.headers.get("X-Pixora-Preview")==="1"};
      };
      const observer=new IntersectionObserver(entries=>{
        for(const e of entries)if(e.isIntersecting){
          observer.unobserve(e.target);
          const tile=e.target as HTMLButtonElement;
          const id=Number(tile.dataset.id);
          async function load(){
            tile.disabled=true;
            try{
              const {url,thumbnail}=await read(id,true,controller.signal);
              urls.push(url);
              const img=h("img",{src:url,alt:"查看分享图片"});
              await img.decode();
              tile.replaceChildren(img);
              tile.onclick=()=>{
                const original=h("img.share-full",{src:url,alt:"分享图片"});
                const note=h("div.tip",{text:thumbnail?"正在加载原图…":""});
                const full=new AbortController();
                let temporary="";
                const viewer=openModal({title:data.title,wide:true,body:[original,note],onClose:()=>{
                  controller.signal.removeEventListener("abort",viewer.close);
                  full.abort();
                  if(temporary)URL.revokeObjectURL(temporary);
                }});
                controller.signal.addEventListener("abort",viewer.close,{once:true});
                if(thumbnail)void read(id,false,full.signal).then(asset=>{
                  temporary=asset.url;original.src=temporary;note.textContent="";
                }).catch(()=>{note.textContent="原图加载失败，当前显示预览图。"});
              };
            }catch{
              tile.textContent="图片暂时不可用，点击重试";
              tile.onclick=load;
            }finally{tile.disabled=false}
          }
          void load();
        }
      },{rootMargin:"180px"});
      for(const id of data.ids){
        const tile=h("button",{type:"button","data-id":String(id),text:"正在读取图片…",disabled:true});grid.append(tile);observer.observe(tile);
      }
      const cleanup=()=>{observer.disconnect();controller.abort();urls.forEach(url=>URL.revokeObjectURL(url))};
      if(signal.aborted||!card.isConnected)cleanup();else signal.addEventListener("abort",cleanup,{once:true});
    }catch(e){
      error.textContent=e instanceof Error&&!(e instanceof TypeError)?e.message:"暂时无法连接站点，请检查网络后重试。";
      button.disabled=false;
      if(!prompt.hidden){pin.focus();pin.select()}
    }
  };
}