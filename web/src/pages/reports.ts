import {h} from "../core/dom";
import {request} from "../core/api";
import {openModal} from "../core/modal";
import {toastError,toastOk} from "../core/toast";
import type {PageContext} from "../core/router";
import {pageHead} from "../ui/widgets";

const reasons: Record<string,string> = {
  copyright:"版权问题", privacy:"侵犯隐私", inappropriate:"不适宜内容", spam:"垃圾广告", other:"其他问题",
};
const outcomes: Record<string,string> = {
  pending:"待处理", takedown:"已下架", private:"已转为私有", dismissed:"已驳回", unavailable:"已不可见",
};
type Report = {
  id:string; image_id:number; submitted_at:number; reason:string; detail:string;
  status:string; reply:string; url?:string;
};

export function reportImage(id:number) {
  const reason=h("select.f",{"aria-label":"举报原因"},
    ...Object.entries(reasons).map(([value,text])=>h("option",{value,text})));
  const detail=h("textarea.f",{maxLength:500,rows:4,placeholder:"请描述具体问题，最多 500 字。请勿填写密码或其他敏感信息。"});
  const submit=h("button.btn.pri",{text:"提交举报"});
  const modal=openModal({title:"举报广场图片 #"+id,body:[
    h("label.fld",null,"原因",reason),h("label.fld",null,"情况说明",detail),
    h("p.tip",{text:"管理员将审核这张图片。可在「我的举报」查看进度和反馈。"}),
  ],footer:[submit]});
  submit.onclick=async()=>{
    if(!detail.value.trim()){detail.focus();return}
    submit.disabled=true;
    try{
      await request("/reports",{json:{image_id:id,reason:reason.value,detail:detail.value.trim()}});
      modal.close();toastOk("举报已提交");
    }catch(e){toastError(e)}finally{submit.disabled=false}
  };
}

function review(item:Report,reload:()=>Promise<void>,quick=false) {
  const choice=h("select.f",{"aria-label":"处理方式"},
    h("option",{value:"",text:"请选择处理方式"}),
    h("option",{value:"takedown",text:"下架图片并停止公开访问"}),
    h("option",{value:"private",text:"将这张图片改为私有"}),
    h("option",{value:"unavailable",text:"图片已不公开或已删除"}),
    h("option",{value:"dismissed",text:"驳回举报"}));
  const reply=h("textarea.f",{maxLength:300,rows:4,placeholder:"填写处理理由，最多 300 字。"});
  const confirm=h("button.btn.pri",{text:quick?"确认下架":"确认处理",disabled:!quick});
  if(quick){choice.value="takedown";reply.value="经审核，图片涉及"+(reasons[item.reason]||"违规内容")+"，已下架。"}
  const tip=h("p.tip");
  const explain=()=>{tip.textContent=choice.value==="takedown"?"确认后立即从广场下架，禁止该记录再次公开，原有分享将不再提供这张图片。其他图片不受影响。":choice.value==="private"?"保留原图和独立分享，用户仍可重新公开。":"处理结果将在举报人的举报记录中显示。";confirm.textContent=choice.value==="takedown"?"确认下架":"确认处理"};
  explain();
  const update=()=>{confirm.disabled=!choice.value||!reply.value.trim()};
  choice.onchange=()=>{if(quick&&choice.value!=="takedown"&&reply.value.startsWith("经审核，图片涉及"))reply.value="";update();explain()};reply.oninput=update;
  const modal=openModal({title:"处理图片 #"+item.image_id+" 的举报",body:[
    item.url?h("img.px-preview",{src:item.url+"?thumb=2",alt:"举报图片",style:{maxHeight:"22vh"}}):h("span",{text:"图片不可用"}),
    h("p",{text:item.detail}),h("label.fld",null,"处理方式",choice),
    h("label.fld",null,"反馈给举报人",reply),
    tip,
  ],footer:[confirm]});
  confirm.onclick=async()=>{
    confirm.disabled=true;
    try{
      await request("/admin/reports/"+item.id,{json:{action:choice.value,reply:reply.value.trim()}});
      modal.close();toastOk(choice.value==="takedown"?"已下架图片并处理举报":"已记录处理结果");await reload();
    }catch(e){toastError(e)}finally{update()}
  };
}

export async function reports({outlet,path}:PageContext) {
  const admin=path==="/admin/reports";
  const host=h("div.pad");
  const rows=h("tbody");
  const filter=h("select.f",{"aria-label":"处理状态"},h("option",{value:"all",text:"全部状态"}),
    h("option",{value:"pending",text:"待处理"}),h("option",{value:"done",text:"已处理"}));
  filter.value=admin?"pending":"all";
  const prev=h("button.btn.sm",{text:"上一页"}),next=h("button.btn.sm",{text:"下一页"});
  const refresh=h("button.btn.sm",{text:"刷新"});
  const pageLabel=h("span.tip");
  let page=1;
  outlet.append(host);
  host.append(pageHead(admin?"举报审核":"举报记录",admin?"核对广场图片与举报说明。处理结果将反馈给举报人，并写入系统日志。":"在公开广场预览图片时可提交举报，在这里查看审核进度和处理结果。"),
    h("div.px-row",null,h("div.flexline",null,filter,refresh),h("div.flexline",null,prev,pageLabel,next)),h("div.px-table-wrap",null,h("table.px-records.px-reviews",null,h("thead",null,h("tr",null,...["涉及图片","举报原因","进度","操作"].map(text=>h("th",{text})))),rows)));
  async function load(){
    filter.disabled=refresh.disabled=next.disabled=prev.disabled=true;
    try{
      const data=await request<{items:Report[];more:boolean}>(admin?"/admin/reports":"/reports",{query:{status:filter.value,page}});
      if(page>1&&!data.items.length){page--;return await load()}
      rows.replaceChildren(...data.items.map(item=>{
        const picture=item.url?h("button.px-review-image",{type:"button","aria-label":"预览图片 #"+item.image_id,
          on:{click:()=>openModal({title:"图片 #"+item.image_id,wide:true,body:h("img",{src:item.url!,alt:"举报图片",style:{maxWidth:"100%",maxHeight:"70vh"}})})}},
          h("img",{src:item.url+"?thumb=2",alt:"图片 #"+item.image_id,loading:"lazy"})):null;
        return h("tr",null,
          h("td",null,h("div.px-share-mini",null,picture,"#"+item.image_id)),
          h("td",null,h("b",{text:reasons[item.reason]??item.reason}),h("div.tip",{text:item.detail}),h("small",{text:new Date(item.submitted_at*1000).toLocaleString()})),
          h("td",null,h("span",{class:item.status==="pending"?"px-live":"",text:outcomes[item.status]}),item.reply?h("p.px-feedback",{text:item.reply}):null),
          h("td",null,admin&&item.status==="pending"?h("div.flexline",null,h("button.btn.dgr.sm",{text:"下架图片",on:{click:()=>review(item,load,true)}}),h("button.btn.sm",{text:"其他处理",on:{click:()=>review(item,load)}})):"—"));
      }));
      if(!data.items.length)rows.append(h("tr",null,h("td.tip",{colSpan:4,text:admin?"当前没有符合条件的举报。":"目前没有符合条件的记录。"})));
      pageLabel.textContent="第 "+page+" 页";
      prev.disabled=page===1;next.disabled=!data.more;
    }catch(e){rows.replaceChildren(h("tr",null,h("td",{colSpan:4,text:"读取失败，请刷新重试"})));toastError(e);prev.disabled=page===1}
    finally{filter.disabled=refresh.disabled=false}
  }
  filter.onchange=()=>{page=1;void load()};
  refresh.onclick=load;
  prev.onclick=()=>{page--;void load()};
  next.onclick=()=>{page++;void load()};
  await load();
}
