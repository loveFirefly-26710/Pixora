import {openModal} from "../core/modal";
import {jobConsole} from "./vault";
import {accountLabel} from "../core/state";

import { getState } from "../core/state";
import { requestPage } from "../core/api";
import type { AdminUserRow } from "../core/types";
import { h } from "../core/dom";
import { request } from "../core/api";
import { saveFile } from "../core/links";
import { formatBytes } from "../core/format";
import { toastError } from "../core/toast";
import type { PageContext } from "../core/router";
import type { StorageAdmin } from "../core/types";
import { pageHead,qtip } from "../ui/widgets";

type Backup = {
  state:"unknown"|"invalid"|"ok"|"failed";
  last_success?:number; size_bytes?:number;
};

function backupCard(onData:(value:Backup|null)=>void){
  const body=h("div",{"aria-live":"polite"});
  const refresh=h("button.btn.sm",{text:"刷新状态"});
  const date=(seconds:number)=>new Date(seconds*1000).toLocaleString("zh-CN");
  const load=async()=>{
    refresh.disabled=true;
    try{
      const value=await request<Backup>("/admin/backup");
      onData(value);
      const labels={
        unknown:"还没有全站备份或快照",
        invalid:"部分版本无法读取，已暂停自动清理",
        ok:"最近一次备份已校验",failed:"最近一次任务未全部完成，请查看执行记录"
      };
      body.replaceChildren(h("p",{text:labels[value.state]}));
      if(value.last_success)body.append(h("p.tip",{text:"最近成功 "+date(value.last_success)+" · "+formatBytes(value.size_bytes??0)}));
    }catch{
      onData(null);
      body.replaceChildren(qtip("warn","无法读取备份状态","请稍后刷新。"));
    }finally{refresh.disabled=false}
  };
  refresh.onclick=load;
  void load();
  return h("section.card",null,h("div.flexline",null,h("h3",{text:"全站备份"}),refresh),body,
    h("a.btn.sm",{href:"#/admin/jobs",text:"备份、快照与恢复 →"}));
}

import {dashboard,type Hour} from "./dashboard";
export async function operations({outlet,path}:PageContext){
  const host=h("div.pad");
  outlet.append(host);
  try {
    const data=await request<StorageAdmin>("/admin/storage");
    const {capacity:c,totals:t,distribution:rows}=data;
    const ratio=c.total&&c.total>0?(c.host_used??c.used)/c.total:null;
    const warnings:string[]=[];
    if(ratio!==null&&ratio>=.85)warnings.push("容量已达 "+(ratio*100).toFixed(1)+"%，请及时扩容或清理。");
    if(!c.probe.trustworthy)warnings.push("容量探测不可靠，请核实手动设置的总量。");
    const enabled=data.backends.filter(b=>b.enabled);
    const test=h("button.btn.pri",{text:"巡检已启用的存储后端",disabled:!enabled.length});
    const output=h("div");
    const results: {label:string;ok:boolean;message:string}[]=[];
    test.onclick=async()=>{
      test.disabled=true;
      results.length=0;output.replaceChildren();
      for(const b of enabled){
        const status=h("div.px-row",null,b.label+" · 正在检测…");output.append(status);
        try{
          const res=await request<{ok:boolean;message:string}>("/admin/storage/backends/"+b.id+"/test",{method:"POST"});
          results.push({label:b.label,ok:res.ok,message:res.message});
          status.textContent=b.label+" · "+(res.ok?"正常":"异常")+" · "+res.message;
        }catch(e){
          results.push({label:b.label,ok:false,message:String(e)});
          status.textContent=b.label+" · "+String(e);
        }
      }
      test.disabled=false;
    };
    let traffic:Hour[]|null=null;
    let backup:Backup|null=null;

    const report=h("button.btn",{text:"导出运维报告",on:{click:()=>saveFile("pixora-operations.json",new Blob([JSON.stringify({
      generated:new Date().toISOString(),traffic,backup,totals:t,distribution:rows,trash:data.binned,pending:data.pending,
      capacity:{used:c.used,total:c.total},warnings,connections:results.map(({label,ok})=>({label,ok}))
    },null,2)],{type:"application/json"}))}});
    const section=(title:string,items:{label:string;bytes:number;count:number}[])=>h("div.card",null,h("h3",{text:title}),
      ...items.map(x=>h("div.px-row",null,h("span",{text:x.label}),h("progress",{max:Math.max(t.bytes,1),value:x.bytes}),h("span",{text:x.count+" 张 · "+formatBytes(x.bytes)}))));
    if(path==="/admin/jobs"){
      host.append(pageHead("后台任务",""),jobConsole(test,output));
      return;
    }
    const now=new Date();
    const who=getState().user?.nickname||getState().user?.email.split("@")[0]||"管理员";
    const inbox=h("a.px-task",{href:"#/admin/reports",text:"读取待审核举报…"});
    const quotas=h("a.px-task",{href:"#/admin/users?usage=near_quota",text:"检查用户容量…"});
    const jobs=h("a.px-task",{href:"#/admin/jobs",text:"检查备份…"});
    const {graph,metrics}=dashboard(t.count,t.bytes,hours=>{traffic=hours});
    const work=backupCard(value=>{
      backup=value;
      const issue=value?.state==="failed"||value?.state==="invalid";
      jobs.textContent=issue?"备份异常 · 查看详情 →":value?.state==="ok"?"备份已校验 · 查看任务 →":"查看备份与巡检 →";
      jobs.classList.toggle("warn",!!issue);
    });
    host.append(
      h("section.px-overview",null,h("h1",{text:(now.getHours()<12?"上午好，":now.getHours()<18?"下午好，":"晚上好，")+who}),
        h("p",{text:now.toLocaleDateString("zh-CN",{month:"long",day:"numeric",weekday:"long"})+" · 站点概览"})),
      metrics,
      h("div.px-over-grid",null,graph,h("section.card",null,h("h3",{text:"待办与检查"}),inbox,quotas,jobs,
        ...warnings.map(w=>h("a.px-task.warn",{href:"#/admin/quota",text:w+" →"})))),
      h("div.px-over-grid",null,recentUploads(),h("section.card",null,h("h3",{text:"存储空间"}),
        h("p",{text:ratio===null?"未配置总容量":"已用 "+(ratio*100).toFixed(1)+"% · 共 "+formatBytes(c.total!)}),
        ratio===null?null:h("progress",{max:1,value:ratio}),
        h("p.tip",{text:"回收站 "+formatBytes(data.binned.bytes)+" · 待清理 "+formatBytes(data.pending.bytes)}),
        h("a.btn.sm",{href:"#/admin/storage",text:"管理存储"}))),
      h("details.card",null,h("summary",{text:"格式分布、巡检与报告"}),section("存储节点",rows),section("图片格式",(data.mimes||[]).map(x=>({...x,label:x.mime}))),
        work,h("div.flexline",null,test,report),output));

    void requestPage<AdminUserRow>("/admin/users",{query:{usage:"near_quota",per_page:1}}).then(({meta})=>{
      quotas.textContent=meta.total?meta.total+" 位用户容量达到 90% · 调配额 →":"暂无容量预警 · 查看 →";
    }).catch(()=>quotas.textContent="容量读取失败 · 查看用户 →");
    void request<{items:unknown[];more:boolean}>("/admin/reports",{query:{status:"pending",page:1}}).then(d=>{
      inbox.textContent=d.items.length?d.items.length+(d.more?"+":"")+" 条举报待审核 · 去审核 →":"暂无待审核举报 · 查看 →";
    }).catch(()=>inbox.textContent="举报读取失败 · 查看 →");
  }catch(e){toastError(e)}
}
function recentUploads(){
  const list=h("div.px-latest",{text:"正在读取…"});
  request<{uid:string;url:string;name:string;email:string;nickname:string;visibility:string;time:string}[]>("/admin/recent").then(items=>{
    list.replaceChildren(...items.map(x=>{
      const title=x.name+" · "+accountLabel(x);
      const img=h("img",{src:x.url+"?thumb=2",alt:x.name,loading:"lazy"});
      img.onerror=()=>{img.onerror=null;img.src=x.url};
      return h("button",{title,"aria-label":title,on:{click:()=>{const modal=openModal({title:x.name,wide:true,body:[
        h("img.px-preview",{src:x.url,alt:x.name}),h("p",{text:accountLabel(x)+" · "+new Date(x.time).toLocaleString()}),
        h("a.btn",{href:"#/albums?uid="+encodeURIComponent(x.uid),text:"进入图库",on:{click:()=>modal.close()}})]})}}},img);
    }));
    if(!items.length)list.textContent="还没有上传记录";
  }).catch(()=>list.textContent="无法读取上传记录");
  return h("section.card",null,h("div.px-row",null,h("h3",{text:"最近上传"}),h("a",{href:"#/admin/images",text:"全部图片 ›"})),list);
}
