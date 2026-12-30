import { request } from "../core/api";
import { h } from "../core/dom";
import { formatBytes } from "../core/format";
import { confirmDialog, openModal } from "../core/modal";
import { toastError, toastOk } from "../core/toast";
import type { AdminUserRow, UserGroup } from "../core/types";
import { field, select, switchRow, textInput } from "../ui/widgets";

type Group = UserGroup & { members:number };

export function groupControls(initial:string, refresh:()=>Promise<void>, filter:()=>void,
                              parseQuota:(s:string)=>number|null) {
  let groups:Group[]=[];
  const panel=h("details.card");
  const summary=h("summary",{text:"用户组与权限",style:{cursor:"pointer"}});
  const list=h("div");
  const picker=select([{value:"",label:"全部用户组"}]);
  picker.setAttribute("aria-label","按用户组筛选");
  picker.style.maxWidth="155px";
  let current=initial;
  picker.onchange=()=>{current=picker.value;filter()};
  const add=h("button.btn.sm",{text:"新建用户组",on:{click:()=>edit()}});
  panel.append(summary,h("p.tip",{text:"普通账号可加入一个组。配额取个人额度和组上限的较小值，移出后恢复个人额度。组策略不会授予管理员权限。"}),list,add);

  async function load(){
    try {
      groups=await request<Group[]>("/admin/groups");
      summary.textContent="用户组与权限 · "+groups.length+" 个组";
      if(current && current!=="0" && !groups.some(g=>String(g.id)===current)) current="";
      picker.replaceChildren(...[{id:"",name:"全部用户组"},{id:0,name:"未分组"},...groups]
        .map(g=>h("option",{value:String(g.id),text:g.name})));
      picker.value=current;
      list.replaceChildren(...groups.map(g=>{
        const enabled=[g.allow_upload&&"上传",g.allow_share&&"新建分享",g.allow_token&&"API 令牌"].filter(Boolean);
        return h("div.flexline",{style:{marginBottom:"12px",flexWrap:"wrap"}},
          h("button.btn.sm",{text:g.name+" · "+g.members+" 人",on:{click:()=>{
            picker.value=current=String(g.id);filter();
          }}}),
          h("span.tip",{text:(g.quota_cap?formatBytes(g.quota_cap):"沿用个人配额")+" · "+(enabled.join(" / ")||"三项权限均关闭")}),
          h("span.spacer"),h("button.btn.sm",{text:"编辑",on:{click:()=>edit(g)}}),
          h("button.btn.sm",{text:"删除",disabled:g.members>0,title:g.members?"请先移出全部成员":"删除空组",on:{click:async()=>{
            if(!await confirmDialog({title:"删除空组",message:"确认删除「"+g.name+"」？",danger:true,confirmText:"删除"}))return;
            try{
              await request("/admin/groups/"+g.id,{method:"DELETE"});
              await refresh();
            }catch(e){toastError(e)}
          }}}));
      }));
    }catch(e){toastError(e)}
  }

  function edit(group?:Group){
    const name=textInput({value:group?.name??"",placeholder:"例如 创作者"});
    const cap=textInput({value:group?.quota_cap?group.quota_cap/1048576+" MB":"",placeholder:"留空沿用个人配额"});
    const policy={allow_upload:group?.allow_upload??true,allow_share:group?.allow_share??true,allow_token:group?.allow_token??true};
    const save=h("button.btn.pri",{text:"保存策略"});
    const modal=openModal({title:group?"编辑用户组 · "+group.members+" 人":"新建用户组",body:[
      field("组名",name),field("每人存储上限",cap,"可填 500 MB 或 2 GB。降额不会删除已有图片。"),
      switchRow("上传图片","关闭后仍可管理已有图片。",policy.allow_upload,v=>policy.allow_upload=v),
      switchRow("新建分享","已生成的分享链接保持有效。",policy.allow_share,v=>policy.allow_share=v),
      switchRow("API 令牌","关闭后停止签发和使用令牌，重新开启可恢复未过期、未撤销的令牌。",policy.allow_token,v=>policy.allow_token=v)
    ],footer:[save]});
    save.onclick=async()=>{
      const quota_cap=cap.value.trim()?parseQuota(cap.value):0;
      if(!name.value.trim() || quota_cap===null || !Number.isSafeInteger(quota_cap) || (cap.value.trim() && !quota_cap)){
        toastError(new Error("请填写组名和有效的配额上限"));return;
      }
      save.disabled=true;
      try{
        await request("/admin/groups"+(group?"/"+group.id:""),{method:group?"PUT":"POST",json:{name:name.value,quota_cap,...policy}});
        modal.close();toastOk("用户组已保存");await refresh();
      }catch(e){toastError(e)}finally{save.disabled=false}
    };
  }

  function assign(targets:AdminUserRow[]){
    const eligible=targets.filter(t=>!t.guest && t.role==="user");
    if(!eligible.length){toastError(new Error("请选择普通注册用户"));return}
    const dest=select([{value:"",label:"请选择目标组"},...groups.map(g=>({value:String(g.id),label:g.name})),{value:"0",label:"移出用户组"}]);
    const apply=h("button.btn.pri",{text:"确认调整",disabled:true});
    const errors=h("div.tip");
    const modal=openModal({title:"调整用户组",body:[
      h("p",{text:eligible.length+" 个普通账号，跳过 "+(targets.length-eligible.length)+" 个管理员或访客账号。"}),
      field("目标组",dest,"立即生效，替换已选账号原有的分组。"),errors
    ],footer:[apply]});
    dest.onchange=()=>{apply.disabled=!dest.value};
    apply.onclick=async()=>{
      apply.disabled=dest.disabled=true;
      const failures:string[]=[];
      for(const t of eligible){
        try{
          await request("/admin/users/"+t.id+"/group",{method:"PUT",json:{group_id:Number(dest.value)}});
        }catch(e){failures.push(t.email+" · "+String(e))}
      }
      if(failures.length){
        errors.textContent="未完成 "+failures.length+" 个账号。"+failures.join(" / ");
        apply.disabled=dest.disabled=false;
      }else{modal.close();toastOk("已调整 "+eligible.length+" 个账号")}
      await refresh();
    };
  }
  return {panel,picker,load,assign,current:()=>current,find:(id?:number|null)=>groups.find(g=>g.id===id)};
}
