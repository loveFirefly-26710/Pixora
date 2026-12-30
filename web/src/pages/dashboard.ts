import {h} from "../core/dom";
import {request} from "../core/api";
import {formatBytes} from "../core/format";
import {navIcon} from "../ui/nav-icon";
import type {AdminStats} from "../core/types";

export type Hour={hour:number;requests:number;delegated:number;original:number;thumbnail:number;share:number};
type Stats={traffic:Hour[];series:Record<"users"|"uploads"|"storage",Record<string,number>>};
const colors=["#12a494","#638edc","#af7eda","#d99b47"];
const num=(v:number)=>v.toLocaleString("zh-CN");
const pad=(v:number)=>String(v).padStart(2,"0");
function node(tag:string,attrs:Record<string,string|number>={}){
  const el=document.createElementNS("http://www.w3.org/2000/svg",tag);
  for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));
  return el;
}
function line(svg:SVGElement,values:number[],color:string,x:(i:number)=>number,y:(v:number)=>number,base:number,r:number){
  const id="fill"+color.slice(1)+(r?"main":"mini");
  const grad=node("linearGradient",{id,x2:0,y2:1});
  grad.append(node("stop",{"stop-color":color,"stop-opacity":.24}),node("stop",{offset:1,"stop-color":color,"stop-opacity":0}));
  let d="M"+x(0)+" "+y(values[0]);
  values.forEach((v,i)=>{
    if(!i)return;
    const mid=(x(i-1)+x(i))/2;
    d+=" C"+[mid,y(values[i-1]),mid,y(v),x(i),y(v)].join(" ");
  });
  svg.append(grad,node("path",{d:d+" L"+x(values.length-1)+" "+base+" L"+x(0)+" "+base+"Z",fill:"url(#"+id+")"}),
    node("path",{d,stroke:color,"stroke-width":r?2.6:2,fill:"none"}));
  if(r)values.forEach((v,i)=>svg.append(node("circle",{cx:x(i),cy:y(v),r,stroke:color,"stroke-width":2,fill:"var(--surface-solid)"})));
}

export function dashboard(count:number,bytes:number,onData:(rows:Hour[])=>void){
  const cards=[["▧","图片总数","images"],["♙","注册用户","users"],["eye","今日访问","logs"],["▱","已用存储","storage"]].map(([icon,label,path])=>
    h("a.card.px-metric",{href:"#/admin/"+path},h("span",null,navIcon(icon),label),h("b",{text:"…"}),h("small")));
  const metrics=h("div.px-metrics",null,...cards);
  const range=h("select.f",{"aria-label":"流量时间范围"},...[24,168,720,4320,8760].map((v,i)=>h("option",{value:String(v),text:["今日","7 天","30 天","半年","一年"][i]})));
  range.value="168";
  const plot=h("div.px-curve.trend-plot");
  const hint=h("div.trend-hint",{role:"status"});
  const info=h("small.tip");
  const modes=["曲线图","柱形图"].map(text=>h("button",{type:"button",text}));
  const graph=h("section.card",null,h("div.trend-head",null,h("h3",{text:"站点趋势"}),h("div.trend-switch",null,...modes),range),
    h("div.trend-key",null,...["上传量","访问量"].map((text,i)=>h("span",null,h("i",{style:{background:colors[i]}}),text))),plot,info);
  let bars=false;
  let rows:{label:string;uploads:number;visits:number;size:number}[]=[];
  function render(){
    modes.forEach((b,i)=>b.setAttribute("aria-pressed",String(i===Number(bars))));
    const w=plot.clientWidth,n=rows.length;
    if(!w||!n)return;
    const svg=node("svg",{viewBox:"0 0 "+w+" 222","aria-hidden":"true"});
    const max=Math.max(1,...rows.flatMap(v=>[v.uploads,v.visits]));
    const unit=10**Math.floor(Math.log10(max/4));
    const step=Math.ceil([1,1.5,2,2.5,3,4,5,6,8,10].find(v=>v*unit*4>=max)!*unit);
    const left=Math.max(34,String(step*4).length*7+10),width=w-left-19;
    const dx=width/(bars||n===1?n:n-1);
    const x=(i:number)=>left+(i+(bars||n===1?.5:0))*dx;
    const y=(v:number)=>187-172*v/(4*step);
    function label(t:string,cx:number,cy:number,anchor="middle"){
      const el=node("text",{x:cx,y:cy,fill:"var(--muted)","font-size":11,"text-anchor":anchor});
      el.textContent=t;svg.append(el);
    }
    for(let i=0;i<=4;i++){
      const cy=y(step*i);
      svg.append(node("line",{x1:left,x2:w-19,y1:cy,y2:cy,stroke:"currentColor",opacity:.13,"stroke-dasharray":"5 5"}));
      label(String(step*i),0,cy+4,"start");
    }
    const ticks=Math.min(n,Math.max(2,Math.floor(width/48)));
    for(let i=0;i<ticks;i++){
      const k=Math.round(i*(n-1)/Math.max(1,ticks-1));
      label(rows[k].label.split(" – ")[0],x(k),214);
    }
    (["uploads","visits"] as const).forEach((key,j)=>{
      const values=rows.map(v=>v[key]);
      const bw=Math.min(18,dx*.37);
      if(bars)values.forEach((v,i)=>svg.append(node("rect",{x:x(i)+(j-1)*bw,y:y(v),width:bw,height:187-y(v),rx:Math.min(3,bw/3),fill:colors[j]})));
      else line(svg,values,colors[j],x,y,187,Math.min(j?4:5.5,dx*.23+j*-0.3));
    });
    hint.hidden=true;
    const hits=h("div.trend-hits");
    rows.forEach((v,i)=>{
      const text=v.label+"\n上传量 "+num(v.uploads)+" 张\n访问量 "+num(v.visits)+" 次\n流量 "+formatBytes(v.size);
      const show=()=>{
        hint.textContent=text;hint.hidden=false;
        hint.style.left=Math.max(0,Math.min(w-hint.offsetWidth,x(i)+(x(i)>w/2?-hint.offsetWidth-8:8)))+"px";
      };
      hits.append(h("button",{type:"button","aria-label":text,style:{left:x(i)-dx/2+"px",width:dx+"px"},on:{mouseenter:show,focus:show,click:show,blur:()=>{hint.hidden=true}}}));
    });
    plot.onmouseleave=()=>{hint.hidden=true};
    plot.replaceChildren(svg,hits,hint);
  }
  modes.forEach((b,i)=>b.onclick=()=>{bars=!!i;render()});
  const observer=new ResizeObserver(()=>plot.isConnected?render():observer.disconnect());
  observer.observe(plot);
  async function load(){
    range.disabled=true;
    try{
      const days=+range.value/24;
      const [{traffic,series},stats]=await Promise.all([
        request<Stats>("/admin/traffic",{query:{dashboard:"1",hours:String(Math.max(168,+range.value))}}),
        request<AdminStats>("/admin/stats")
      ]);
      const today=new Date(traffic[traffic.length-1].hour*1000);
      const date=(ago:number)=>new Date(today.getFullYear(),today.getMonth(),today.getDate()-ago);
      const stamp=(d:Date)=>pad(d.getMonth()+1)+"/"+pad(d.getDate());
      const daily=Array.from({length:Math.max(days,7)},(_,i)=>({uploads:0,users:0,storage:0,visits:0,size:0,label:stamp(date(Math.max(days,7)-1-i))}));
      const hourly:typeof daily=[];
      const raw=traffic.filter(v=>v.hour*1000>=date(days-1).getTime());
      onData(raw);
      for(const v of traffic){
        const d=new Date(v.hour*1000);
        const ago=Math.round((+date(0)-d.setHours(0,0,0,0))/86400000);
        const day=daily[daily.length-1-ago];
        if(!day)continue;
        const hour=new Date(v.hour*1000),k=hour.toISOString().slice(0,13);
        const row={uploads:series.uploads[k]||0,users:series.users[k]||0,storage:series.storage[k]||0,visits:v.requests+v.delegated,size:v.original+v.thumbnail+v.share,label:pad(hour.getHours())+":00"};
        if(!ago)hourly.push(row);
        for(const key of ["uploads","users","storage","visits","size"] as const)day[key]+=row[key];
      }
      rows=days===1?hourly:daily;
      if(days>30){
        rows=[];
        for(let i=0;i<days;i+=7){
          const group=daily.slice(i,i+7),row={...group[0]};
          for(const v of group.slice(1)){row.uploads+=v.uploads;row.visits+=v.visits;row.size+=v.size}
          row.label+=" – "+group[group.length-1].label;
          rows.push(row);
        }
      }
      cards.forEach((card,j)=>{
        const key=(["uploads","users","visits","storage"] as const)[j];
        let total=[count,stats.user_total,0,bytes][j];
        const values=daily.slice(-7).reverse().map(v=>{
          const result=j===2?v.visits:Math.max(0,total);total-=v[key];return result;
        }).reverse();
        const delta=values[6]-values[5],fmt=j===3?formatBytes:num;
        card.querySelector("b")!.textContent=fmt(values[6]);
        const change=j===2&&values[5]?(Math.abs(delta)*100/values[5]).toFixed(1)+"%":fmt(Math.abs(delta));
        card.querySelector("small")!.replaceChildren("较昨日　",h("strong",{text:delta?(delta>0?"↑ ":"↓ ")+change:"持平",style:{color:delta<0?"#cf8051":"var(--primary)"}}));
        const spark=node("svg",{viewBox:"0 0 100 40",class:"trend-spark","aria-hidden":"true"});
        const min=Math.min(...values),diff=Math.max(...values)-min;
        line(spark,values,colors[j],i=>i*100/6,v=>diff?34-(v-min)*29/diff:22,40,0);
        card.querySelector(".trend-spark")?.remove();card.append(spark);
        card.title=(j===2?"图片请求次数":"按现存记录的创建时间回推，未计已清除记录")+"\n"+daily.slice(-7).map((v,i)=>v.label+"  "+fmt(values[i])).join("\n");
      });
      info.textContent=(days===1?"按小时":days>30?"按周":"按日")+" · 访问量按图片请求统计 · 流量 "+formatBytes(rows.reduce((s,v)=>s+v.size,0));
      render();
    }catch{
      info.textContent="统计读取失败，请重试";
      range.value=String(previous);
    }finally{range.disabled=false}
  }
  let previous=range.value;
  range.onchange=()=>void load().then(()=>{previous=range.value});
  void load();
  return {metrics,graph};
}
