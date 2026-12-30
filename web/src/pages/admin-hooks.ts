import {currentArt} from "../core/state";
import { request } from "../core/api";
import { h } from "../core/dom";
import { confirmDialog } from "../core/modal";
import type { PageContext } from "../core/router";
import { toastError,toastOk } from "../core/toast";
import { pageHead, qtip, responsiveTable, select } from "../ui/widgets";

const topics:Record<string,string>={
  "image.created":"新增图片","image.removed":"移除图片","image.restored":"恢复图片",
  "album.created":"创建相册","team.images_added":"团队加入图片"
};
const phases={pending:"等待投递",sending:"投递中",failed:"已失败",delivered:"已送达",cancelled:"已取消"};
type Delivery={id:number;destination:string;topic:string;attempts:number;phase:keyof typeof phases;outcome:string;created_at:number;due_at:number};
type Snapshot={allowed:Record<string,string[]>;targets:Record<string,string[]>;topics:string[];
  stale:{destination:string;topic:string}[];deliveries:Delivery[]};
const date=(v:number)=>new Date(v*1000).toLocaleString("zh-CN",{hour12:false});
const result=(s:string)=>({timeout:"请求超时",network:"连接失败",interrupted:"投递中断",unconfigured:"接收端配置变更"} as Record<string,string>)[s]||s||"—";

export async function hooks({outlet}:PageContext){
  const body=h("div");
  const refresh=h("button.btn.sm",{text:"刷新状态"});
  const filter=select([{value:"",label:"全部状态"},...Object.entries(phases).map(([value,label])=>({value,label}))]);
  filter.setAttribute("aria-label","按投递状态筛选");
  filter.style.maxWidth="155px";
  outlet.append(h("div.pad",null,pageHead("事件推送","管理 Webhook 订阅与投递记录。接收地址和密钥由服务器配置。"),
    h("div.flexline",null,refresh,h("a.btn.sm",{href:"#/account/api",text:"上传工具配置"}),h("a.btn.sm",{href:"#/docs/api",text:"API 中心"})),body));
  let busy=false;
  async function load(){
    if(busy)return;
    busy=refresh.disabled=true;
    try{render(await request<Snapshot>("/admin/hooks"))}
    catch(e){toastError(e)}finally{busy=refresh.disabled=false}
  }
  refresh.onclick=load;
  async function update(json:object){
    if(busy)return;
    busy=refresh.disabled=true;
    try{
      await request("/admin/hooks",{method:"POST",json});
      toastOk("操作已保存");
    }catch(e){toastError(e)}finally{busy=refresh.disabled=false}
    await load();
  }
  async function toggle(destination:string,topic:string,enabled:boolean){
    if(!await confirmDialog({title:enabled?"开启订阅":"关闭订阅",
      message:destination+" · "+topics[topic]+"。"+(enabled?"将发送全站此类事件的资源编号和时间，包括私有图库的变更。":"未发送的任务将取消，正在发送的请求可能仍会送达。"),
      confirmText:enabled?"开启":"关闭",danger:!enabled}))return;
    await update({action:"subscribe",destination,topic,enabled});
  }
  function render(data:Snapshot){
    const names=Object.keys(data.targets);
    const count=Object.values(data.targets).reduce((n,a)=>n+a.length,0);
    body.replaceChildren(h("section.px-hero.px-portrait",null,h("img",{src:currentArt("other")||"/firefly.webp",alt:""}),
      h("small",{text:"✦　流萤　/　开发者工具"}),h("h1",{text:names.length+" 个接收端 · "+count+" 项订阅"}),
      h("p",{text:"仅发送事件类型、编号和时间。失败后自动重试，最多投递 5 次。"})));
    if(!names.length)body.append(qtip("info","尚未配置接收端","在服务器设置 PIXORA_WEBHOOK_TARGETS 并重启。为每个接收端指定 HTTPS 地址、签名密钥和允许的事件，随后在此开启订阅。"));
    for(const entry of data.stale){
      body.append(h("div.card",null,qtip("warn","订阅配置已失效",entry.destination+" · "+entry.topic+"，请移除旧订阅后按需重新开启。"),
        h("button.btn.sm",{text:"移除旧订阅",on:{click:()=>toggle(entry.destination,entry.topic,false)}})));
    }
    for(const name of names){
      const active=data.targets[name]??[];
      const allowed=data.allowed[name]??[];
      body.append(h("section.card",null,h("h3",{text:name+" · "+active.length+" 项已启用"}),
        ...data.topics.map(topic=>{
          const enabled=active.includes(topic), permitted=allowed.includes(topic);
          return h("div.px-row",null,h("div",null,h("b",{text:topics[topic]??topic}),h("div.tip",{text:topic})),
            h("span.tag",{text:enabled?"已启用":permitted?"未启用":"未授权"}),
            h("button.btn.sm",{disabled:!permitted,text:enabled?"关闭":"开启",on:{click:()=>toggle(name,topic,!enabled)}}));
        })));
    }
    const rows=h("div");
    const draw=()=>{
      const list=data.deliveries.filter(d=>!filter.value||filter.value===d.phase);
      rows.replaceChildren(list.length?responsiveTable(["事件","接收端","状态","次数","结果","操作"],list.map(d=>[
        h("div",null,h("b",{text:"#"+d.id+" · "+(topics[d.topic]??d.topic)}),h("div.tip",{text:date(d.created_at)})),
        h("span",{text:d.destination}),h("div",null,h("span.tag",{text:phases[d.phase]}),
          d.phase==="pending"&&d.attempts>0?h("div.tip",{text:"重试 "+date(d.due_at)}):null),
        h("span",{text:String(d.attempts)}),h("span",{text:result(d.outcome)}),
        d.phase==="failed"&&data.targets[d.destination]?.includes(d.topic)?h("button.btn.sm",{text:"重新投递",on:{click:async()=>{
          if(await confirmDialog({title:"重新投递",message:"将用原事件 ID 开始新一轮投递，接收端需按 ID 去重。",confirmText:"重新投递"}))
            await update({action:"retry",id:d.id});
        }}}):h("span",{text:"—"})
      ])):h("p.tip",{text:"暂无符合条件的投递记录。"}));
    };
    filter.onchange=draw;draw();
    body.append(h("section.card",null,h("div.flexline",null,h("h3",{text:"最近 100 条投递记录"}),filter),rows));
  }
  await load();
}
