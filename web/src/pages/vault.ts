import { request } from "../core/api";
import { h } from "../core/dom";
import { formatBytes } from "../core/format";
import { openModal,confirmDialog } from "../core/modal";
import { toastError,toastOk } from "../core/toast";

const api="/admin/vault";
const names:Record<string,string>={
  "site-backup":"全站备份","site-snapshot":"全站快照","db-backup":"数据库备份","db-snapshot":"数据库快照",
  logs:"操作日志",sessions:"会话记录",actions:"账号变更记录","team-events":"团队事件",traffic:"图片流量"
};
type Plan={job:string;enabled:boolean;hour:number;minute:number;keep:number;targets:number[]};
type Version={id:string;time:number;job:string;bytes:number;added:number;rows:number};
type Transfer={protocol:string;host:string;port:number;folder:string;user:string};
type State={unreadable:number;plans:Plan[];versions:Version[];pending:string|null;remote:{choices:{id:number;name:string}[];transfer?:Transfer}};
type Maintenance={retention:number;thumbs:boolean;history:{time:string;action:string;detail:string}[]};
const actions:Record<string,string>={
 "vault.delete":"已删除本机版本","vault.cleanup":"保留全部版本，清理未完成","vault.run":"已完成","vault.partial":"本机成功，远端异常","vault.failed":"未完成","vault.plan":"计划已保存",
 "vault.push":"冗余已校验","vault.pull":"远端版本已取回","vault.target":"目标已修改","vault.import":"已导入","vault.export":"已导出",
 "vault.restore":"已恢复","vault.pending":"等待恢复","vault.cancel":"恢复已取消","thumbs.run":"缩略图补齐","thumbs.failed":"缩略图补齐失败"
};
const post=<T=unknown>(json:unknown)=>request<T>(api,{json});
const label=(text:string,control:HTMLElement)=>h("label.vault-field",null,h("span",{text}),control);
const note=(text:string)=>h("p.tip",{text});
const row=(...children:(Node|string|null)[])=>h("div.vault-row",null,...children);
const title=(text:string)=>h("h3",{text});
const check=(text:string,input:HTMLInputElement)=>h("label.vault-check",null,input,text);
const date=(t:number|string)=>new Date(t).toLocaleString("zh-CN",{hour12:false});
const versionName=(v:Version)=>names[v.job]+" · "+date(v.time);
const isRecords=(v:Version)=>!v.job.includes("-backup")&&!v.job.includes("-snapshot");
const download=(v:Version)=>h("a.btn.sm",{href:"/api/v1/admin/vault/"+v.id+"/download",download:"",text:isRecords(v)?"另存 JSONL":"导出备份"});
function select(options:[string,string][],value?:string){
  const el=h("select.f");
  for(const [id,text] of options)el.append(h("option",{value:id,text}));
  if(value!==undefined)el.value=value;
  return el;
}
function button(text:string,run:()=>Promise<void>,primary=false){
  const b=h("button.btn.sm",{type:"button",text});
  b.classList.toggle("pri",primary);
  b.onclick=async()=>{
    b.disabled=true;
    b.textContent="处理中…";
    try{await run()}catch(e){toastError(e)}
    finally{b.textContent=text;b.disabled=false}
  };
  return b;
}
function clock(max:number,v:number,aria:string){
  const el=select(Array.from({length:max},(_,i)=>[String(i),String(i).padStart(2,"0")]),String(v));
  el.setAttribute("aria-label",aria);
  return el;
}
const taskNote=(job:string)=>job.startsWith("db-")?"仅保存数据库。恢复时会核验外部图片，需保留原存储。":
  job.startsWith("site-")?"包含数据库、站点设置、原图和缩略图。恢复时将外部图片写入本机。":
  job==="sessions"?"包含设备、IP 和登录时间，排除登录凭据。":"按记录导出 JSONL，适合审计和离线分析。";

export function jobConsole(test:HTMLButtonElement,output:HTMLElement){
  const nav=h("div.vault-row.vault-tabs",{role:"group","aria-label":"后台任务分类"}),panel=h("div.vault-stack"),banner=h("div");
  const progress=h("div.vault-progress",{role:"status",hidden:true});
  const tabs=["备份与快照","定时计划","异地冗余","导入与恢复","维护与记录"];
  const root=h("div.vault-stack",null,nav,progress,banner,panel);
  let state:State,maintenance:Maintenance,active=0,selected="site-backup",target="",rev=0;
  async function reload(tab=active){
    const seq=++rev;
    try{
      const [data,settings]=await Promise.all([request<State>(api),request<Maintenance>("/admin/jobs/maintenance")]);
      if(seq!==rev)return;
      state=data;maintenance=settings;
      render(tab);
    }catch(e){toastError(e);panel.replaceChildren(note("任务读取失败，请检查主密钥和数据目录。"),button("重新读取",()=>reload(tab)))}
  }
  function targetSelect(){
    const options=state.remote.choices.map((v):[string,string]=>[String(v.id),v.name]);
    const control=select(options);
    if(options.some(([id])=>id===target))control.value=target;
    target=control.value;
    control.onchange=()=>{target=control.value};
    return control;
  }
  function versions(){
    const list=h("div.vault-list");
    const filter=select([["","全部类型"],...state.plans.map((p):[string,string]=>[p.job,names[p.job]!])]);
    filter.setAttribute("aria-label","筛选版本");
    const dest=targetSelect();
    function show(){
      list.replaceChildren();
      const entries=state.versions.filter(v=>!filter.value||v.job===filter.value);
      if(!entries.length)list.append(note(filter.value?"该类型还没有本机版本，试试其他类型。":"还没有本机版本。请先创建备份、快照，或导入已有文件。"));
      for(const v of entries){
        const verify=button("校验",async()=>{await post({action:"verify",id:v.id});toastOk("版本完整，所有数据块均已通过校验")});
        const restore=button("恢复",async()=>restoreDialog(v));
        const remove=button("删除",async()=>{
          const accepted=await confirmDialog({
            title:"删除本机版本？",danger:true,confirmText:"确认删除",
            message:h("div.vault-confirm",null,h("b",{text:versionName(v)}),h("code",{text:v.id}),
              note("删除后无法从本机恢复此版本。其他快照共用的数据块、远端副本和当前站点数据都会保留。"))
          });
          if(!accepted)return;
          await post({action:"delete",id:v.id});
          toastOk("已删除本机版本");await reload();
        });
        remove.classList.add("dgr");
        remove.setAttribute("aria-label","删除本机版本 "+versionName(v));
        const mirror=button("同步到远端",async()=>{
          if(!await confirmDialog({title:"同步到远端",message:versionName(v)+" 将加密同步到 "+dest.selectedOptions[0]?.text+"，完成后会回读校验。",confirmText:"开始同步"}))return;
          await post({action:"push",target:Number(dest.value),id:v.id});toastOk("远端版本已校验");await reload()
        });
        list.append(h("div.vault-entry",null,h("div",null,h("b",{text:versionName(v)}),
          note(isRecords(v)?v.rows+" 条记录 · "+formatBytes(v.bytes):formatBytes(v.bytes)+(v.job.endsWith("snapshot")?" · 新增 "+formatBytes(v.added):"")),
          h("code",{text:v.id})),row(download(v),verify,dest.value?mirror:null,!isRecords(v)&&!state.pending?restore:null,!state.pending?remove:null)));
      }
    }
    filter.onchange=show;show();
    return h("section.card.vault-stack",null,row(title("本机版本 · "+state.versions.length),filter,dest.value?label("同步目标",dest):null,button("刷新",()=>reload())),list);
  }
  function restoreDialog(v:Version){
    const pw=h("input.f",{type:"password",autocomplete:"current-password",placeholder:"输入当前管理员密码"});
    const ok=button("确认并等待重启",async()=>{
      if(!pw.value){pw.required=true;pw.reportValidity();return}
      await post({action:"restore",id:v.id,password:pw.value});
      pw.value="";dialog.close();await reload(3)
    },true);
    const dialog=openModal({title:"恢复至所选版本",body:[h("strong",{text:versionName(v)}),note(taskNote(v.job)),
      h("p",{text:"重启服务后将先保存保护快照，再覆盖当前数据库。此版本之后的更改将不再显示，所有用户需重新登录。请确认磁盘空间充足。"}),
      label("管理员密码",pw)],footer:[button("取消",async()=>dialog.close()),ok]});
    pw.focus();
  }
  function overview(){
    const grid=h("div.vault-grid");
    for(const [heading,keys] of [["全站数据",["site-backup","site-snapshot"]],["数据库",["db-backup","db-snapshot"]],["日志与会话",["logs","sessions","actions","team-events","traffic"]]] as const){
      const card=h("section.card.vault-stack",null,title(heading),note(taskNote(keys[0])));
      for(const job of keys){
        const p=state.plans.find(v=>v.job===job)!;
        const run=button(job.endsWith("-snapshot")?"创建快照":job.endsWith("-backup")?"立即备份":"立即归档",async()=>{
          if(!progress.hidden)return;
          progress.textContent="正在执行"+names[job]+"，完成后会自动刷新本机版本。";
          progress.hidden=false;
          grid.setAttribute("aria-busy","true");
          nav.querySelectorAll("button").forEach(b=>b.disabled=true);
          const controls=grid.querySelectorAll("button");
          controls.forEach(b=>b.disabled=true);
          try {
            const r=await post<{version:Version;failed:number[]}>({action:"run",job});
            if(r.failed.length)openModal({title:"已保留本机版本",body:"以下远端未通过校验，请在本机版本中重新同步。目标编号 "+r.failed.join("、")});
            else toastOk(names[job]+"已完成");
            await reload(active);
          } finally {
            progress.hidden=true;
            grid.removeAttribute("aria-busy");
            nav.querySelectorAll("button").forEach(b=>b.disabled=false);
            controls.forEach(b=>b.disabled=false);
          }
        });
        run.title=names[job]+" · "+(p.targets.length?"同时同步到已配置的远端":"仅保存到本机");
        card.append(h("div.vault-entry",null,h("div",null,h("b",{text:names[job]}),note((p.enabled?"每天 "+String(p.hour).padStart(2,"0")+":"+String(p.minute).padStart(2,"0"):"手动执行")+" · 本机"+(p.targets.length?" + "+p.targets.length+" 个远端":""))),run));
      }
      grid.append(card)
    }
    panel.append(note("备份可独立保存，快照复用未变化的内容。任务会限速执行，避免影响浏览和上传。请单独保管主密钥和服务器配置。"),grid,versions())
  }
  function plans(){
    const list=h("section.card.vault-stack",null,title("内置计划"),note("北京时间 · 每分钟检查一次。错过当日计划会在启动后补做一次。"));
    const form=h("section.card.vault-stack");
    function edit(job:string){
      selected=job;
      const p=state.plans.find(item=>item.job===job)!;
      const enabled=h("input",{type:"checkbox",checked:p.enabled});
      const hour=clock(24,p.hour,"小时"),minute=clock(60,p.minute,"分钟");
      const keep=h("input.f",{type:"number",min:1,max:365,value:String(p.keep)});
      const group=h("div.vault-row",null,check("本机数据目录",h("input",{type:"checkbox",checked:true,disabled:true})));
      const targets=state.remote.choices.map(t=>{
        const box=h("input",{type:"checkbox",checked:p.targets.includes(t.id)});
        group.append(check(t.name,box));return {id:t.id,box};
      });
      const save=button(job.endsWith("-backup")?"保存备份计划":job.endsWith("-snapshot")?"保存快照计划":"保存归档计划",async()=>{
        if(!keep.reportValidity()||!keep.value)return;
        if(keep.valueAsNumber<p.keep&&!await confirmDialog({title:"减少本机保留数量",message:"下次任务成功后，仅保留最近 "+keep.value+" 份同类版本。远端文件不受影响。",danger:true,confirmText:"确认调整"}))return;
        await post({action:"plan",plan:{job,enabled:enabled.checked,hour:Number(hour.value),minute:Number(minute.value),keep:keep.valueAsNumber,targets:targets.filter(t=>t.box.checked).map(t=>t.id)}});
        toastOk("计划已保存");await reload();
      },true);
      form.replaceChildren(title(names[job]!),note(taskNote(job)),check("每日自动执行",enabled),
        row(label("执行时间",row(hour,"∶",minute)),label("本机保留份数",keep)),
        h("b",{text:"同时保存到"}),group,note("每次手动或定时执行都使用已保存的目标。远端版本由存储服务管理。"),
        row(save,button("配置异地冗余",async()=>render(2))));
      for(const b of list.querySelectorAll("button"))b.classList.toggle("active",b.dataset.job===job);
    }
    for(const p of state.plans){
      const b=h("button.vault-job",{type:"button"},h("span",{text:names[p.job]}),h("small",{text:p.enabled?String(p.hour).padStart(2,"0")+":"+String(p.minute).padStart(2,"0"):"未开启"}));
      b.dataset.job=p.job;b.onclick=()=>edit(p.job);list.append(b)
    }
    edit(selected);panel.append(h("div.vault-split",null,list,form))
  }
  function remotes(){
    const c=state.remote.transfer;
    const protocol=select([["sftp","SFTP"],["ftps","显式 FTPS"],["ftp","FTP"]],c?.protocol??"sftp");
    const host=h("input.f",{value:c?.host??"",placeholder:"backup.example.com",required:true});
    const port=h("input.f",{type:"number",value:String(c?.port??22),min:1,max:65535,required:true});
    const folder=h("input.f",{value:c?.folder??"",placeholder:"例如 backups/pixora"});
    const user=h("input.f",{value:c?.user??"",autocomplete:"off",required:true});
    const password=h("input.f",{type:"password",placeholder:"地址未变时留空可沿用",autocomplete:"new-password"});
    const secret=label("密码",password),help=note("");
    const update=()=>{
      secret.hidden=protocol.value==="sftp";
      help.textContent=secret.hidden?"使用运行 Pixora 的系统账号所持 SSH 密钥和已验证的主机指纹。服务端需安装 OpenSSH 客户端。":
        protocol.value==="ftp"?"FTP 会明文传输登录凭据，仅适合隔离网络。建议改用 FTPS 或 SFTP。":"服务端需安装 curl。连接将校验证书并强制使用 TLS。";
    };
    protocol.onchange=()=>{port.value=protocol.value==="sftp"?"22":"21";update()};update();
    const save=button("保存传输目标",async()=>{
      if(![host,user,port].every(el=>el.reportValidity()))return;
      if(c&&!await confirmDialog({title:"更新传输目标",message:"已勾选此目标的任务将使用新地址。更改地址前请确认已保存原地址和访问凭据。",confirmText:"确认更新"}))return;
      await post({action:"transfer",config:{protocol:protocol.value,host:host.value.trim(),port:port.valueAsNumber,folder:folder.value.trim(),user:user.value.trim(),password:secret.hidden?"":password.value}});
      toastOk("目标已保存，请在定时计划中选择需要同步的任务");await reload();
    },true);
    const remove=button("移除目标",async()=>{
      if(state.plans.some(p=>p.targets.includes(-1))){openModal({title:"仍有计划在使用",body:"请先在定时计划中取消勾选此目标。"});return}
      if(await confirmDialog({title:"移除传输目标",message:"已上传的远端文件会保留。",confirmText:"移除",danger:true})){
        await post({action:"transfer",config:null});await reload()
      }
    });
    panel.append(h("div.vault-grid",null,
      h("section.card.vault-stack",null,title("S3 兼容存储与 WebDAV"),note("在存储管理中添加并启用节点，可用于兼容 S3 接口的 OSS、自建对象存储和 WebDAV。备份写入 pixora-vault 目录。"),
        ...state.remote.choices.map(v=>h("div.vault-entry",null,v.name,"已配置")),
        row(h("a.btn.sm",{href:"#/admin/storage",text:"管理存储节点"}),button("分配冗余目标",async()=>render(1))),
        note("每个计划可以同时选择多个目标。请为每个站点使用独立的私有存储目录，避免清理仍被快照引用的数据块。")),
      h("section.card.vault-stack",null,title("文件传输目标"),row(label("传输协议",protocol),label("端口",port)),label("主机名或 IPv4 地址",host),
        label("相对目录",folder),label("用户名",user),secret,help,row(save,c?remove:null))))
  }
  function recovery(){
    const file=h("input",{type:"file",accept:".pxb","aria-label":"选择加密备份"}),progress=h("progress",{max:100,value:0,hidden:true}) as HTMLProgressElement;
    const start=button("导入并校验",async()=>{
      const f=file.files?.[0];if(!f?.size){file.click();return}
      const token=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
      const size=4*1024*1024;
      progress.hidden=false;progress.value=0;file.disabled=true;
      try{
        for(let i=0;i<f.size;i+=size){
          const form=new FormData();form.append("file",f.slice(i,i+size),"backup.part");
          await request(api+"/import/"+token+"/"+i+"/"+(i+size>=f.size?1:0),{form});
          progress.value=Math.min(100,(i+size)*100/f.size)
        }
        toastOk("已导入本机版本，当前数据未变更");await reload()
      }finally{file.disabled=false;progress.hidden=true}
    },true);
    const dest=targetSelect(),id=h("input.f",{placeholder:"输入 32 位版本编号","aria-label":"远端版本编号",maxLength:32});
    const remoteList=h("div.vault-list");
    dest.addEventListener("change",()=>{remoteList.replaceChildren();id.value=""});
    const pull=async(key:string)=>{
      await post({action:"pull",target:Number(dest.value),id:key});toastOk("远端版本已取回并校验，当前数据未变更");await reload()
    };
    const list=button("浏览远端版本",async()=>{
      const res=await post<{versions:Version[]}>({action:"index",target:Number(dest.value)});
      remoteList.replaceChildren(...res.versions.map(v=>h("div.vault-entry",null,versionName(v),button("取回",()=>pull(v.id)))))
    });
    panel.append(h("div.vault-grid",null,
      h("section.card.vault-stack",null,title("从文件导入"),note("选择本站导出的 .pxb 加密备份。跨机器恢复需相同主密钥、数据库类型和兼容的表结构。"),file,progress,row(start)),
      h("section.card.vault-stack",null,title("从远端取回"),dest.value?row(dest,list):button("先配置存储目标",async()=>render(2)),
        dest.value?row(id,button("按编号取回",()=>pull(id.value.trim()))):null,remoteList)),
      note("导入和取回仅添加本机版本。需要切换时，请在下方选择恢复。日志和会话摘要仅供查阅。"),versions())
  }
  function history(){
    const m=maintenance;
    const thumbs=h("input",{type:"checkbox",checked:m.thumbs}),days=h("input.f",{type:"number",min:0,max:365,required:true,value:String(m.retention)});
    const save=button("保存维护设置",async()=>{
      if(!days.reportValidity())return;
      if(days.valueAsNumber<m.retention&&!await confirmDialog({title:"缩短回收站保留期",message:"已超期的图片可能被永久清理，设为 0 天后新删除的图片不再保留。",danger:true,confirmText:"确认缩短"}))return;
      await request("/admin/jobs/maintenance",{json:{thumbs:thumbs.checked,retention:days.valueAsNumber}});toastOk("维护设置已保存");await reload()
    },true);
    const run=button("补齐缩略图",async()=>{
      toastOk((await request<{last:string}>("/admin/jobs/thumbs/run",{method:"POST"})).last);await reload()
    });
    panel.append(h("section.card.vault-stack",null,title("资源维护"),check("自动补齐缺失的缩略图",thumbs),
      row(label("回收站保留天数",days),save,run,test),output),
      h("section.card.vault-stack",null,row(title("最近执行记录"),button("刷新",()=>reload())),
        m.history.length?h("div.vault-list",null,...m.history.map(item=>h("div.vault-entry",null,
          h("div",null,h("b",{text:actions[item.action]??item.action}),note((item.detail??"").split(" · ").map(v=>names[v]??v).join(" · "))),note(date(item.time))))):note("还没有任务记录。")))
  }
  function render(tab:number){
    active=tab;
    nav.replaceChildren(...tabs.map((t,i)=>{
      const control=button(t,async()=>render(i),i===tab);
      control.setAttribute("aria-pressed",String(i===tab));
      return control;
    }));
    banner.replaceChildren();
    if(state.unreadable)banner.append(h("p",{role:"alert",text:state.unreadable+" 个版本清单无法读取，已暂停自动清理。请检查主密钥、目录权限或取回远端版本。"}));
    if(state.pending)banner.append(h("section.card.vault-stack",null,title("已安排恢复"),note("版本 "+state.pending+" 将在下次服务重启时恢复，定时备份已暂停。"),row(button("取消恢复",async()=>{await post({action:"cancel"});await reload()}))));
    panel.replaceChildren();[overview,plans,remotes,recovery,history][tab]!()
  }
  panel.append(note("读取后台任务…"));void reload();
  return h("div.px-form.vault",null,root)
}
