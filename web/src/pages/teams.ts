import {scheduleMasonry} from "../ui/masonry";
import {currentArt} from "../core/state";
import { request } from "../core/api";
import { h } from "../core/dom";
import { formatBytes } from "../core/format";
import { confirmDialog, openModal, promptDialog } from "../core/modal";
import { navigate, type PageContext } from "../core/router";
import { getState, setViewingUid, updateUser } from "../core/state";
import { toastError, toastOk } from "../core/toast";
import { field, pageHead, progressBar, select, textInput } from "../ui/widgets";

const labels={owner:"所有者",admin:"管理员",editor:"编辑者",viewer:"查看者"};
type Role=keyof typeof labels;
type Team={id:string;name:string;role:Role;pending:boolean;owner:string;sender:string;cover:number|null};
type Detail={
  role:Role;name:string;used:number;quota:number;total:number;page:number;
  images:{id:number;title:string;mine:boolean;size:number}[];
  members:{uid:string;user_id:number;pending:boolean;role:Role}[];
  events:{uid:string|null;time:number;text:string}[];
};
const base=(id:string)=>"/teams/"+id;
const url=(id:string,page=1)=>"/teams?id="+id+"&page="+page;
const btn=(text:string,fn:()=>void,cls="btn.sm")=>h("button",{class:cls.replaceAll("."," "),type:"button",text,on:{click:fn}});
const post=(id:string,action:string,data:object={})=>request<{added:number}>(base(id),{method:"POST",json:{action,...data}});
const roles=(owner:boolean,current="viewer")=>select(
  (owner?["viewer","editor","admin"]:["viewer","editor"]).map(value=>({value,label:labels[value as Role]})),current);

export async function copyToTeam(ids:number[]){
  if(!ids.length||ids.length>100)throw new Error("请选择 1–100 张个人图片");
  const group=getState().user?.group;
  if(group && (!group.allow_share||!group.allow_upload))throw new Error("所在用户组未开放分享或上传");
  const teams=(await request<Team[]>("/teams")).filter(t=>!t.pending&&t.role!=="viewer");
  if(!teams.length){
    if(await confirmDialog({title:"暂无可编辑的团队",message:"可以新建团队，或接受其他团队的邀请。",confirmText:"查看团队"}))navigate("/teams");
    return;
  }
  const picker=select(teams.map(t=>({value:t.id,label:t.name+" · "+labels[t.role]})));
  const submit=btn("加入团队",async()=>{
    submit.disabled=picker.disabled=true;
    try{
      const result=await post(picker.value,"add",{ids});
      modal.close();toastOk("已加入 "+result.added+" 张，跳过重复 "+(ids.length-result.added)+" 张");
      navigate(url(picker.value));
    }catch(e){toastError(e)}finally{submit.disabled=picker.disabled=false}
  },"btn.pri");
  const modal=openModal({title:"加入团队图库 · "+ids.length+" 张",body:[
    field("目标团队",picker),h("p.tip",{text:"团队成员可查看原图。删除个人图片或离开团队后，团队副本仍会保留。相同内容只计一次，额度不足时整批取消。"})
  ],footer:[submit]});
}

function quotaInput(slots:HTMLInputElement,size:HTMLInputElement,allowZero=false){
  const count=slots.valueAsNumber,bytes=Math.round(size.valueAsNumber*1048576);
  if(allowZero&&count===0&&size.valueAsNumber===0)return {slots:0,bytes:0};
  if(!Number.isInteger(count)||count<1||count>1000){
    slots.focus();toastError("团队数量须为 1–1,000 的整数"+(allowZero?"，取消额度请将两项都设为 0":""));return;
  }
  if(!Number.isSafeInteger(bytes)||bytes<=0){
    size.focus();toastError("请输入有效的团队总空间，单位为 MiB");return;
  }
  return {slots:count,bytes};
}

export async function teamsPage({outlet,query}:PageContext){
  const host=h("div.pad");
  outlet.append(host);
  const requested=query.get("id");
  const currentPage=Math.max(1,Number(query.get("page"))||1);
  const user=getState().user!;
  let generation=0;
  let allowance:Grant;
  function apply(){
    const slots=textInput({value:String(allowance.requested||allowance.slots||1),type:"number"});
    const size=textInput({value:String((allowance.requested_bytes||allowance.bytes||1073741824)/1048576),type:"number"});
    slots.min="1";slots.max="1000";size.min="0";size.step="any";
    const modal=openModal({title:"申请团队额度",body:[field("可创建团队总数",slots),field("团队总空间（MiB）",size),
      h("p.tip",{text:"按所需总额申请，管理员审批后生效，不占个人空间。"})],footer:[btn("提交申请",async()=>{
        const quota=quotaInput(slots,size);if(!quota)return;
        try{await request("/team-access",{json:{action:"apply",...quota}});
        modal.close();toastOk("已提交申请");await load()}catch(e){toastError(e)}
      },"btn.pri")]});
  }
  const library=()=>{setViewingUid(null);navigate("/albums")};

  function settings(id?:string,d?:Detail){
    const name=textInput({value:d?.name??"",placeholder:"例如 星海摄影组"});
    const cap=textInput({value:String((d?.quota??Math.min(allowance.bytes,1073741824))/1048576)});
    const save=btn(d?"保存":"创建团队",async()=>{
      const quota_bytes=Math.round(Number(cap.value)*1048576);
      if(!name.value.trim()||!Number.isSafeInteger(quota_bytes)||quota_bytes<=0)return toastError(new Error("请填写团队名称和有效上限"));
      save.disabled=true;
      try{
        const data={name:name.value.trim(),quota_bytes};
        if(id){await post(id,"settings",data);modal.close();await load()}
        else{
          const result=await request<{id:string}>("/teams",{method:"POST",json:data});
          modal.close();navigate(url(result.id));
        }
      }catch(e){toastError(e)}finally{save.disabled=false}
    },"btn.pri");
    const modal=openModal({title:d?"团队设置":"新建团队",body:[
      field("团队名称",name),field("共享上限（MiB）",cap,"1 MiB = 1,048,576 字节。团队总配额 "+formatBytes(allowance.bytes)),
      h("p.tip",{text:"团队配额独立于个人空间。各团队分配的上限之和不可超过获批额度。"})
    ],footer:[save]});
  }

  async function change(id:string,action:string,data:object={},confirm?:string){
    if(confirm&&!await confirmDialog({title:"确认操作",message:confirm,confirmText:"确认",danger:true}))return;
    try{
      await post(id,action,data);
      if((action==="dissolve"||action==="leave")&&requested===id)navigate("/teams");
      else if(action==="accept")navigate(url(id));
      else await load();
    }catch(e){toastError(e)}
  }

  function invite(id:string,owner:boolean){
    const email=textInput({type:"email",placeholder:"填写对方的注册邮箱"});
    const uid=textInput({placeholder:"填写对方账号的 UID"});
    const role=roles(owner);
    const send=btn("发出邀请",async()=>{
      if(!uid.value.trim()||!email.value.trim()||!email.checkValidity())return toastError(new Error("请同时填写正确的 UID 和注册邮箱"));
      if(!await confirmDialog({title:"发送站内邀请",message:"确认邀请 "+email.value.trim()+" 作为"+labels[role.value as Role]+"？",confirmText:"发送"}))return;
      send.disabled=true;
      try{
        await post(id,"invite",{email:email.value.trim(),uid:uid.value.trim(),role:role.value});
        modal.close();toastOk("已发送站内邀请");await load();
      }catch(e){toastError(e)}finally{send.disabled=false}
    },"btn.pri");
    const modal=openModal({title:"邀请成员",body:[
      field("注册邮箱",email),field("用户 UID",uid,"对方可在团队图库中接受或拒绝邀请。"),field("加入后的角色",role),
      h("p.tip",{text:"查看者可查看原图。编辑者还可加入图片、编辑和移除自己的团队副本。管理员可管理全部图片、编辑者和查看者。"})
    ],footer:[send]});
  }

  async function load(){
    const version=++generation;
    try{
      const [all,access]=await Promise.all([request<Team[]>("/teams"),request<Access>("/team-access")]);
      allowance=access.users.find(g=>g.id===user.id)!;
      if(version!==generation)return;
      const invitations=all.filter(t=>t.pending).length;
      if(user.invitations!==invitations)updateUser({invitations});
      const active=all.filter(t=>!t.pending);
      const external=access.teams.find(t=>t.id===requested&&!all.some(a=>a.id===t.id));
      if(external)active.push({...external,role:"admin",pending:false,sender:"",cover:null});
      const current=active.find(t=>t.id===requested);
      const hero=h("section.px-hero.px-portrait.team-banner",null,h("img",{src:currentArt("team")||"/firefly.webp",alt:""}),
        h("small",{text:"✦　流萤　/　团队空间"}),h("h1",{text:current?.name??"团队图库"}),
        h("p",{text:current?"我的角色 · "+labels[current.role]+"　所有者 · "+current.owner:"与伙伴一起整理图片，每个团队都有独立的图库和成员列表。"}),
        h("div.flexline",null,current?btn("返回团队列表",()=>navigate("/teams")):btn("申请额度",apply),allowance.slots>0?btn("新建团队",()=>settings(),"btn.pri"):null,btn("刷新",()=>void load(),"btn")));
      host.replaceChildren(hero);
      for(const t of all.filter(t=>t.pending)){
        host.append(h("div.card",null,h("b",{text:"团队邀请 · "+t.name}),h("p.tip",{text:"邀请人 "+t.sender+" · 受邀角色为"+labels[t.role]}),
          h("div.flexline",null,btn("接受",()=>change(t.id,"accept"),"btn.pri"),btn("拒绝",()=>change(t.id,"leave",{},"拒绝这份邀请？")))));
      }
      if(!current){
        host.append(h("p.tip",{text:"可创建 "+allowance.slots+" 个团队 · 团队总额度 "+formatBytes(allowance.bytes)+(allowance.requested?" · 申请待审核":"")+" · 我的 UID "+user.uid}));
        const cards=h("div.px-grid.team-covers");
        for(const t of active)cards.append(h("a.px-tile",{href:"#"+url(t.id)},
          h("img",{src:t.cover?"/api/v1"+base(t.id)+"/images/"+t.cover:currentArt("team")||"/firefly.webp",alt:t.name,loading:"lazy"}),
          h("b",{text:t.name}),h("small",{text:labels[t.role]+" · 所有者 "+t.owner})));
        host.append(active.length?cards:h("p",{text:"还没有加入团队。接受站内邀请或申请团队额度后创建图库。"}));
        return;
      }
      const id=current.id;
      const picker=select(active.map(t=>({value:t.id,label:t.name+" · "+labels[t.role]})),id);
      picker.setAttribute("aria-label","切换团队");
      picker.onchange=()=>navigate(url(picker.value));
      host.append(h("div.flexline",null,h("b",{text:"当前团队"}),picker));
      const d=await request<Detail>(base(id),{query:{page:requested===id?currentPage:1}});
      if(version!==generation)return;
      const owner=d.role==="owner",manager=owner||d.role==="admin";
      const tools=h("div.flexline");
      if(d.role!=="viewer") tools.append(btn("从个人图库加入",library,"btn.pri"));
      if(manager)tools.append(btn("邀请成员",()=>invite(id,owner)));
      if(owner||user.role==="admin")tools.append(btn("团队设置",()=>settings(id,d)));
      host.append(h("section.card",null,h("h3",{text:d.total+" 张图片 · "+formatBytes(d.used)+" / "+formatBytes(d.quota)}),
        progressBar(d.used,d.quota),h("p.tip",{text:d.used>=d.quota?"当前团队已达到共享上限。":d.role==="viewer"?"你可以查看团队图片和原图。":"进入个人图库，勾选图片后点击「加入团队」。团队副本使用独立配额。"}),tools));
      const grid=h("div.px-grid.px-wall.team-wall");
      host.append(grid);
      for(const image of d.images){
        const src="/api/v1"+base(id)+"/images/"+image.id;
        const view=()=>openModal({title:image.title,wide:true,body:h("img",{src,alt:image.title,style:{maxWidth:"100%",maxHeight:"72vh"}}),
          footer:[h("a.btn",{text:"查看原图",href:src,target:"_blank",rel:"noopener"})]});
        const actions=h("div.flexline",null,btn("预览",view));
        if(manager)actions.append(btn("设为封面",()=>change(id,"cover",{blob_id:image.id})));
        if(manager||(d.role==="editor"&&image.mine)){
          actions.append(btn("改名",async()=>{
            const title=await promptDialog({title:"修改团队副本名称",label:"图片名称",value:image.title});
            if(title!==null)await change(id,"rename",{blob_id:image.id,title});
          }),btn("移除",()=>change(id,"delete",{blob_id:image.id},"永久移除「"+image.title+"」的团队副本？个人图库不受影响。")));
        }
        grid.append(h("article.px-tile",null,h("img",{src,alt:image.title,loading:"lazy",on:{click:view,load:()=>scheduleMasonry(grid),error:()=>scheduleMasonry(grid)}}),h("b",{text:image.title}),h("small",{text:formatBytes(image.size)+(image.mine?" · 我加入的":"")}),actions));
      }
      scheduleMasonry(grid);
      if(!d.images.length)host.append(h("p.tip",{text:"这个团队还没有图片。"}));
      if(d.total>24)host.append(h("div.flexline",null,d.page>1?btn("上一页",()=>navigate(url(id,d.page-1))):null,
        h("span",{text:d.page+" / "+Math.ceil(d.total/24)}),d.page*24<d.total?btn("下一页",()=>navigate(url(id,d.page+1))):null));
      const members=h("details.card",null,h("summary",{text:"成员与邀请 · "+d.members.length}));
      for(const m of d.members){
        const line=h("div.flexline",{style:{marginTop:"10px",flexWrap:"wrap"}},h("b",{text:m.uid}),
          h("span.tip",{text:labels[m.role]+(m.pending?" · 等待接受":"")}));
        if(manager&&m.user_id!==user.id&&m.role!=="owner"&&(owner||m.role!=="admin")){
          const role=roles(owner,m.role);
          role.style.maxWidth="120px";
          role.setAttribute("aria-label","修改 "+m.uid+" 的角色");
          line.append(role,btn("保存角色",()=>change(id,"role",{user_id:m.user_id,role:role.value},"确认将 "+m.uid+" 调整为"+labels[role.value as Role]+"？")),
            btn(m.pending?"撤销邀请":"移出团队",()=>change(id,"remove",{user_id:m.user_id},"确认移除 "+m.uid+"？该成员的图片将隐藏 30 天，期间重新加入可自动恢复。")));
        }
        members.append(line);
      }
      host.append(members,h("details.card",null,h("summary",{text:"协作记录 · 最近 50 条"}),
        ...d.events.map(e=>h("p.tip",{text:new Date(e.time*1000).toLocaleString("zh-CN")+" · "+(e.uid?e.uid:"已注销账号")+" · "+e.text}))));
      if(!owner&&!external)host.append(btn("退出团队",()=>change(id,"leave",{},"退出后将失去访问权限，已加入的团队图片会保留。")));
      if(manager)host.append(btn("解散团队",()=>change(id,"dissolve",{},"解散「"+d.name+"」并永久清除团队副本、成员和协作记录？此操作无法撤销。")));
    }catch(e){if(version===generation)toastError(e)}
  }
  await load();
}

type Grant={id:number;label:string;slots:number;bytes:number;requested:number;requested_bytes:number};
type Access={users:Grant[];teams:{id:string;name:string;owner:string;used:number;quota:number}[]};
export async function teamAdmin({outlet}:PageContext){
  const host=h("div.pad.team-admin");outlet.append(host);
  const chosen=new Set<string>();
  let busy=false;
  async function run(json:object,message:string){
    if(busy)return;
    busy=true;host.inert=true;
    try{
      await request("/team-access",{json});
      chosen.clear();toastOk(message);await load();
    }catch(e){toastError(e)}finally{busy=false;host.inert=false}
  }
  async function load(){
    let data:Access;
    try{data=await request<Access>("/team-access")}catch(e){
      toastError(e);
      host.replaceChildren(h("p",{text:"暂时无法读取团队资料。"}),btn("重新加载",()=>void load()));
      return;
    }
    const pending=data.users.filter(g=>g.requested>0).length;
    const heading=pageHead("团队管理","审批用户的团队数量和总空间。调整后不能低于已创建团队的数量及已分配的总空间。");
    const search=h("input.f",{type:"search",placeholder:"搜索团队、用户或邮箱","aria-label":"搜索团队和额度"});
    const grants=h("div.team-grants"),teams=h("div.team-grants");
    const bulk=btn("批量解散",()=>void dissolve([...chosen]),"btn.sm.dgr");
    const cancel=btn("清空选择",()=>{chosen.clear();renderTeams()});
    const scope=h("summary",{text:"团队额度 · "+pending+" 项待审批"});
    const allowances=h("details.team-allowances",{open:pending>0||!data.teams.length},scope,grants);
    const number=h("h3");
    const rows=h("div.px-row",null,number,h("div.flexline",null,cancel,bulk));
    host.replaceChildren(heading,search,allowances,rows,teams);
    function sync(){
      bulk.disabled=!chosen.size;
      cancel.hidden=!chosen.size;
      bulk.textContent=chosen.size?"批量解散（"+chosen.size+"）":"批量解散";
    }
    async function dissolve(ids:string[]){
      const list=data.teams.filter(t=>ids.includes(t.id));
      if(!list.length)return;
      const names=h("ul.share-confirm",null,...list.map(t=>h("li",null,h("b",{text:t.name}),h("small",{text:t.owner+" · "+formatBytes(t.used)}))));
      if(await confirmDialog({title:"永久解散 "+list.length+" 个团队",danger:true,
        message:h("div",null,"将删除以下团队的所有副本、成员和协作记录，并通知成员。个人图库保留。此操作无法撤销。",names),
        confirmText:"确认解散"}))await run({action:"close",ids},"已解散 "+list.length+" 个团队");
    }
    const matches=(value:string)=>value.toLowerCase().includes(search.value.trim().toLowerCase());
    function grant(g:Grant){
      const slots=textInput({type:"number",value:String(g.requested||g.slots)});
      const space=textInput({type:"number",value:String((g.requested_bytes||g.bytes)/1048576)});
      slots.min="0";slots.max="1000";space.min="0";space.step="any";
      const save=btn(g.requested?"批准额度":"保存额度",async()=>{
        const quota=quotaInput(slots,space,true);if(!quota)return;
        if((quota.slots<g.slots||quota.bytes<g.bytes)&&!await confirmDialog({title:"确认下调额度",danger:true,
          message:"将 "+g.label+" 的额度改为 "+quota.slots+" 个团队、总计 "+formatBytes(quota.bytes)+"。",confirmText:"确认下调"}))return;
        await run({action:"allocate",user:g.id,...quota},"已更新团队额度");
      },"btn.pri.sm");
      slots.oninput=space.oninput=()=>{save.disabled=!g.requested&&slots.valueAsNumber===g.slots&&Math.round(space.valueAsNumber*1048576)===g.bytes};
      save.disabled=!g.requested;
      const reject=btn("拒绝申请",async()=>{
        if(await confirmDialog({title:"拒绝额度申请",message:"拒绝 "+g.label+" 的本次申请并保留原额度。",confirmText:"确认拒绝",danger:true}))
          await run({action:"allocate",user:g.id,slots:g.slots,bytes:g.bytes},"已拒绝本次申请");
      });
      return h("section.card",null,h("b",{text:g.label}),
        h("p.tip",{text:"已授权 "+g.slots+" 个 · "+formatBytes(g.bytes)+(g.requested?"　申请 "+g.requested+" 个 · "+formatBytes(g.requested_bytes):"")}),
        h("div.team-amount",null,field("团队数量",slots),field("总空间（MiB）",space)),
        h("div.flexline",null,save,g.requested?reject:null));
    }
    // Keep edited inputs mounted while filtering.
    const grantCards=data.users.map(g=>({user:g,node:grant(g)}));
    const none=h("p.tip",{text:"没有匹配的额度记录。"});
    grants.append(...grantCards.map(x=>x.node),none);
    function renderTeams(){
      const filtered=data.teams.filter(t=>matches(t.name+" "+t.owner));
      number.textContent="团队图库 · "+filtered.length;
      teams.replaceChildren();
      for(const t of filtered){
        const pick=h("input",{type:"checkbox","aria-label":"选择 "+t.name,checked:chosen.has(t.id)});
        pick.onchange=()=>{
          if(pick.checked&&chosen.size===100){pick.checked=false;return toastError("每次最多选择 100 个团队")}
          if(pick.checked)chosen.add(t.id);else chosen.delete(t.id);sync();
        };
        teams.append(h("div.card",null,h("label.flexline",null,pick,h("b",{text:t.name})),
          h("p.tip",{text:"所有者 "+t.owner}),h("p.tip",{text:formatBytes(t.used)+" / "+formatBytes(t.quota)}),
          h("div.flexline",null,h("a.btn.sm",{href:"#"+url(t.id),text:"管理图库"}),btn("解散",()=>void dissolve([t.id]),"btn.dgr.sm"))));
      }
      if(!filtered.length)teams.append(h("div.card.tip",{text:data.teams.length?"没有匹配的团队。":"还没有团队。用户获得额度后，可在「团队图库」创建。"}));
      rows.hidden=!data.teams.length;
      sync();
    }
    function filter(){
      chosen.clear();
      grantCards.forEach(x=>x.node.hidden=!matches(x.user.label));
      none.hidden=grantCards.some(x=>!x.node.hidden);
      if(search.value&&none.hidden)allowances.setAttribute("open","");
      renderTeams();
    }
    search.oninput=filter;filter();
  }
  await load();
}
