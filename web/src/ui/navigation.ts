import { h } from "../core/dom";
import { currentPath } from "../core/router";
import { getState, isAdmin } from "../core/state";

export type NavItem = {path:string; label:string; icon:string; keywords:string; tabs:NavItem[]};
type Section=[string,NavItem[]];
function entry(path:string,label:string,icon="",keywords="",tabs:NavItem[]=[]):NavItem {
  return {path,label,icon,keywords,tabs};
}
export const workspace=entry("/workspace","我的图片","▧","工作台 文件 搜索 智能相册 定时回收");
export const plaza=entry("/plaza","公开广场","◎","首页 公开图库");
export const albums=entry("/albums","相册","▤","图库 批量管理",[
  entry("/albums","浏览相册"),entry("/albums/manage","整理相册","","新建 移动 删除")
]);
export const upload=entry("/upload","上传图片","↑","上传队列 粘贴");
export const account=entry("/account","个人设置","◇","账号信息 昵称 修改昵称 头像 个人资料",[
  entry("/account","基本资料","","头像 邮箱"),entry("/account/security","账号安全","","密码 登录 会话"),entry("/account/terms","服务条款")
]);
const personal:Section[]=[
  ["个人空间",[workspace,albums,entry("/favorites","收藏","♡"),entry("/shares","分享链接","↗","提取码 改码 停止分享 分享管理 项目分组 过期提醒 到期提醒 批量停止"),entry("/recycle","回收站","↶","恢复 永久删除")]],
  ["协作与发现",[entry("/teams","团队图库","◫"),plaza,entry("/reports","举报记录","⚐")]],
  ["账号与接入",[account,entry("/account/api","API 密钥","⌘","token 令牌 私有鉴权"),entry("/docs/api","接入文档","≡","API 文档 PicGo ShareX")]]
];
const admin:Section[]=[
  ["内容管理",[
    entry("/admin/operations","站点概览","⊞","运维总览 统计 流量 预警"),
    entry("/admin/images","全站图片","▧","按用户查找图库"),
    entry("/admin/reports","举报审核","⚐","违规 待处理")
  ]],
  ["用户与资源",[
    entry("/admin/users","用户管理","♙","账号 停用 封禁 用户配额",[
      entry("/admin/users","全部用户","","人员列表"),entry("/admin/users?usage=near_quota","容量预警","","调整配额 空间不足")
    ]),
    entry("/admin/teams","团队管理","◫","团队配额 申请 审批 解散"),
    entry("/admin/groups","用户组与权限","◫","分组 授权"),
    entry("/admin/storage","存储与配额","▱","存储管理 存储策略",[
      entry("/admin/storage","存储节点","","对象存储 S3 本地磁盘"),
      entry("/admin/storage-policy","上传限制","","格式 白名单 文件大小 像素 队列"),
      entry("/admin/quota","配额与容量","","默认空间 容量阈值")
    ])
  ]],
  ["安全与运维",[
    entry("/admin/sessions","访问安全","♢","防护",[
      entry("/admin/sessions","登录会话","","会话记录 强制下线"),entry("/admin/ip","IP 黑名单","","封禁地址"),
      entry("/admin/ratelimit","请求限速","","频率 限流 下载限制")
    ]),
    entry("/admin/jobs","后台任务","◷","备份 快照 恢复 导入 导出 异地冗余 OSS S3 WebDAV SFTP 巡检 归档 会话 定时任务"),
    entry("/admin/logs","操作日志","≡","系统日志 审计")
  ]],
  ["系统配置",[
    entry("/admin/settings","站点设置","⚙","系统设置",[
      entry("/admin/settings","站点信息","","关于站点 意见箱 反馈 注册 邮箱白名单 注册邮箱 域名 公告 维护 站点名称 广场 相册范围"),
      entry("/admin/settings?section=login","登录与会话","","第三方登录 OAuth 验证"),
      entry("/admin/settings?section=images","图片与审核","","防盗链 缩略图 内容审核"),
      entry("/admin/settings?section=appearance","外观与音乐","","页面配图 登录背景 概览背景 外观与广场 壁纸 背景 主题 音乐"),
      entry("/admin/terms","服务条款")
    ]),
    entry("/admin/avatars","默认头像合集","◇","站点 头像库 默认头像库 头像池 随机头像 公开相册 清理未引用素材 壁纸清理"),
    entry("/admin/mail","邮件与通知","✉","邮箱 发信 SMTP 模板"),
    entry("/admin/hooks","事件推送","⇄","扩展 Webhook 回调")
  ]]
];
export function sections(manage=currentPath().startsWith("/admin/")):Section[]{
  return manage&&isAdmin()?admin:personal;
}
export function currentEntry(){
  const path=currentPath();
  return sections().flatMap(([,rows])=>rows).find(row=>row.path===path||
    row.tabs.some(t=>t.path===path)||(path==="/"&&row===plaza)||
    (path.startsWith("/albums/")&&row===albums)||
    (path.startsWith("/admin/users/")&&row.path==="/admin/users"));
}
function anchor(item:NavItem,active:boolean){
  return h("a",{href:"#"+item.path,class:active?"active":"",text:item.label,"aria-current":active?"page":null});
}
export function tabs(){
  const row=currentEntry();
  if(!row?.tabs.length||currentPath().startsWith("/admin/users/"))return null;
  const query=new URLSearchParams(location.hash.split("?")[1]);
  const active=row.tabs.find(t=>{
    const [path,params]=t.path.split("?");
    return params&&path===currentPath()&&Array.from(new URLSearchParams(params)).every(([key,val])=>query.get(key)===val);
  })??row.tabs.find(t=>t.path===currentPath())??row.tabs[0];
  return h("nav.px-tabs",{"aria-label":row.label},...row.tabs.map(t=>anchor(t,t===active)));
}
export function canUpload(){
  const {site,user}=getState();
  return !!user&&user.group?.allow_upload!==false&&site?.site_mode!=="gallery"&&(!site?.maintenance?.enabled||isAdmin());
}
export function openDirectory(){
  if(!getState().user||getState().user?.must_change_password||document.querySelector("dialog.px-directory"))return;
  const dialog=h("dialog.px-directory",{"aria-label":"功能索引"}) as HTMLDialogElement;
  const input=h("input.f",{type:"search",placeholder:isAdmin()?"搜索功能、图片或用户":"搜索功能或图片","aria-label":"搜索功能",maxLength:120});
  const results=h("div.px-results");
  const shortcuts=h("div.flexline.px-jump",null,anchor(workspace,false),anchor(plaza,false));
  if(isAdmin())shortcuts.append(anchor(admin[0]![1][0]!,false));
  shortcuts.onclick=e=>{if((e.target as Element).closest("a"))dialog.close()};
  const close=()=>dialog.close();
  const render=()=>{
    results.replaceChildren();
    results.scrollTop=0;
    const term=input.value.trim().toLowerCase();
    const add=(label:string,path:string,scope:string)=>{
      const link=h("a",{href:"#"+path},h("strong",{text:label}),h("small",{text:scope}));
      link.onclick=close;
      results.append(link);
    };
    const listed=new Set<string>();
    const list:Section[]=[...sections(false),["常用操作",[...(canUpload()?[upload]:[]),entry("/tools","图片工具","","缩放 裁剪 压缩 水印 转换")]]];
    if(isAdmin()){
      if(currentPath().startsWith("/admin/"))list.unshift(...sections(true));
      else list.push(...sections(true));
    }
    for(const [group,items] of list){
      for(const row of items){
        for(const item of [row,...row.tabs]){
          if(item!==row&&row.path===item.path&&!term)continue;
          if(listed.has(item.path))continue;
          if(!term||[item.label,item.keywords,item.path].join(" ").toLowerCase().includes(term)){
            listed.add(item.path);
            add(item.label,item.path,item===row?group:row.label);
          }
        }
      }
    }
    if(term){
      const q=encodeURIComponent(input.value.trim());
      add("搜索我的图片","/workspace?q="+q,"文件名、标题");
      add("搜索公开图片","/plaza?q="+q,"公开广场");
      if(isAdmin())add("查找用户","/admin/users?q="+q,"邮箱、UID");
    }
  };
  input.oninput=render;
  input.onkeydown=e=>{
    if(e.isComposing)return;
    if(e.key==="Escape"){e.preventDefault();close()}
    else if(e.key==="Enter"){e.preventDefault();results.querySelector("a")?.click()}
  };
  dialog.append(h("div.flexline",null,input,h("button.btn",{text:"关闭",on:{click:close}})),shortcuts,results);
  dialog.onclick=e=>{
    if(e.target!==dialog)return;
    const r=dialog.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
  };
  dialog.onclose=()=>{window.removeEventListener("hashchange",close);dialog.remove()};
  window.addEventListener("hashchange",close);
  document.body.append(dialog);
  render();dialog.showModal();input.focus();
}
